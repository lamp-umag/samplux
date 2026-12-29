// ─────────────────────────────────────────────────────────────
// samplux Field Lab — offline-first IndexedDB store, Firebase sync,
// Data Mule (.zip) export/import, and QR compact packet codec.
// ─────────────────────────────────────────────────────────────
// Completely isolated from production `samplux-outbox` IndexedDB.
// Syncs to existing Firestore `responses/<surveyId>/{entries,paradata}/<runId>`
// with zero changes required to `firestore.rules`.

import {
  doc, getDoc, setDoc, getDocs, collection, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.1.0/firebase-firestore.js';
import { makeZip } from '../../js/zip.js';
import {
  isNativeApp, mirrorOutboxEnqueue, mirrorOutboxRemove, shareNativeFile
} from '../../js/nativeBridge.js';
import { createChainedRecord, verifyChain } from './cryptoChain.js';
import {
  computeQualityIndex, analyzeGnssTrack, readZipEntries, runsToCsv, runsToGeoJson
} from './qualityMetrics.js';

export const DEFAULT_LAB_SURVEY_ID = 'field_lab_v1';
const DB_NAME = 'samplux-field-lab';
const DB_VERSION = 1;
const STORE_RUNS = 'runs';
const STORE_AUDIO = 'audio';
const STORE_META = 'meta';
const LS_DEVICE_ID = 'samplux.lab.deviceId';
const LS_DEVICE_LABEL = 'samplux.lab.deviceLabel';
const LS_SURVEY_ID = 'samplux.lab.surveyId';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_RUNS)) db.createObjectStore(STORE_RUNS, { keyPath: 'runId' });
      if (!db.objectStoreNames.contains(STORE_AUDIO)) db.createObjectStore(STORE_AUDIO, { keyPath: 'runId' });
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbTx(storeName, mode, fn) {
  const idb = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const t = idb.transaction(storeName, mode);
      const req = fn(t.objectStore(storeName));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = t.onabort = () => reject(t.error);
    });
  } finally {
    idb.close();
  }
}

export function generateRunId() {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `lab_${ts}_${rand}`;
}

export async function getOrCreateDeviceId() {
  try {
    const meta = await idbTx(STORE_META, 'readonly', s => s.get('deviceId'));
    if (meta?.value) {
      try { localStorage.setItem(LS_DEVICE_ID, meta.value); } catch {}
      return meta.value;
    }
  } catch {}
  let id = null;
  try { id = localStorage.getItem(LS_DEVICE_ID); } catch {}
  if (!id) {
    const raw = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : (Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    id = `dev_${raw}`;
  }
  try { localStorage.setItem(LS_DEVICE_ID, id); } catch {}
  try { await idbTx(STORE_META, 'readwrite', s => s.put({ key: 'deviceId', value: id })); } catch {}
  return id;
}

export function getSavedDeviceLabel() {
  try { return localStorage.getItem(LS_DEVICE_LABEL) || ''; } catch { return ''; }
}
export function setSavedDeviceLabel(label) {
  try { localStorage.setItem(LS_DEVICE_LABEL, String(label || '').trim()); } catch {}
}
export function getSyncSurveyId() {
  try { return localStorage.getItem(LS_SURVEY_ID) || DEFAULT_LAB_SURVEY_ID; } catch { return DEFAULT_LAB_SURVEY_ID; }
}
export function setSyncSurveyId(id) {
  try { localStorage.setItem(LS_SURVEY_ID, String(id || DEFAULT_LAB_SURVEY_ID).trim() || DEFAULT_LAB_SURVEY_ID); } catch {}
}

export async function listLocalRuns() {
  const rows = await idbTx(STORE_RUNS, 'readonly', s => s.getAll());
  return (rows || []).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function getLocalAudio(runId) {
  try { return await idbTx(STORE_AUDIO, 'readonly', s => s.get(runId)); } catch { return null; }
}

export async function deleteLocalRun(runId) {
  await idbTx(STORE_RUNS, 'readwrite', s => s.delete(runId));
  try { await idbTx(STORE_AUDIO, 'readwrite', s => s.delete(runId)); } catch {}
  mirrorOutboxRemove(runId);
}

export async function clearAllLocalRuns() {
  const all = await listLocalRuns();
  for (const r of all) mirrorOutboxRemove(r.runId);
  await idbTx(STORE_RUNS, 'readwrite', s => s.clear());
  await idbTx(STORE_AUDIO, 'readwrite', s => s.clear());
}

/**
 * Seals (SHA-256 append-only chain), scores (Quality Index), persists to IndexedDB,
 * and mirrors to Android SQLite DurableOutbox when running inside the APK.
 */
export async function saveLabRun(rawRun, audioBlob = null) {
  const deviceId = rawRun.device?.deviceId || await getOrCreateDeviceId();
  const surveyId = rawRun.surveyId || getSyncSurveyId();
  const runId = rawRun.runId || generateRunId();

  // Compute GNSS track analysis if breadcrumbs exist
  const gnss = rawRun.gnss ? { ...rawRun.gnss } : { source: 'none', status: 'skipped', breadcrumbs: [] };
  if (!gnss.trackAnalysis) {
    gnss.trackAnalysis = analyzeGnssTrack(gnss.breadcrumbs || [], gnss.primaryFix || null);
  }

  const run = {
    ...rawRun,
    runId,
    surveyId,
    createdAt: rawRun.createdAt || new Date().toISOString(),
    completedAt: rawRun.completedAt || new Date().toISOString(),
    device: { ...(rawRun.device || {}), deviceId },
    gnss
  };

  run.quality = computeQualityIndex(run);

  // Append to this device's local SHA-256 chain unless already sealed (e.g., imported record)
  if (!run.integrity) {
    const existing = await listLocalRuns();
    const myRuns = existing
      .filter(r => (r.integrity?.deviceId || r.device?.deviceId) === deviceId && r.integrity?.seq)
      .sort((a, b) => (b.integrity.seq || 0) - (a.integrity.seq || 0));
    const prevRecord = myRuns[0] || null;
    run.integrity = await createChainedRecord({
      prevRecord,
      deviceId,
      runId,
      payload: run,
      wallStartMs: run.paradata?.clockWallStartMs ?? Date.now(),
      wallEndMs: run.paradata?.clockWallEndMs ?? Date.now(),
      monoDurationMs: run.paradata?.clockMonoDurationMs ?? null
    });
  }

  run.sync = run.sync || { status: 'local', syncedAt: null, lastError: null, source: 'local' };

  await idbTx(STORE_RUNS, 'readwrite', s => s.put(run));
  if (audioBlob) {
    await idbTx(STORE_AUDIO, 'readwrite', s => s.put({
      runId,
      mime: audioBlob.type || 'audio/webm',
      size: audioBlob.size || 0,
      blob: audioBlob
    }));
  }

  // Mirror to Android native SQLite DurableOutbox so Data Mule (.zip) includes field lab runs
  if (isNativeApp()) {
    const { entry, paradata } = buildFirestorePair(run);
    const clips = audioBlob ? [{
      itemId: 'voice_note',
      docId: `${runId}__voice_note`,
      mime: audioBlob.type || 'audio/webm',
      durationMs: run.voiceHandoff?.audioMeta?.durationMs || 0,
      blob: audioBlob
    }] : [];
    mirrorOutboxEnqueue({ surveyId, responseId: runId, entry, paradata, clips }).catch(() => {});
  }

  return run;
}

/**
 * Strips undefined values recursively (Firestore rejects `undefined`) and caps very large
 * arrays so documents stay comfortably below Firestore's 1 MiB limit.
 */
function sanitizeForFirestore(val) {
  if (val === undefined) return null;
  if (val === null || typeof val !== 'object') {
    if (typeof val === 'number' && !Number.isFinite(val)) return null;
    return val;
  }
  if (Array.isArray(val)) return val.map(sanitizeForFirestore);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (v === undefined) continue;
    out[k] = sanitizeForFirestore(v);
  }
  return out;
}

/**
 * Builds the `{ entry, paradata }` pair strictly matching `samplux`'s existing
 * `firestore.rules` (entries <= 30 keys, paradata <= 40 keys, `answers` is map).
 */
export function buildFirestorePair(run) {
  const fix = run.gnss?.primaryFix || null;
  const surveyId = run.surveyId || DEFAULT_LAB_SURVEY_ID;
  const answers = {
    ...(run.scale?.answers || {}),
    _lab_platform: run.platform || 'web',
    _lab_device: run.device?.label || run.device?.model || run.device?.deviceId || 'unknown',
    _lab_site: run.context?.siteTag || '',
    _lab_condition: run.context?.conditionTag || '',
    _lab_quality: run.quality?.score ?? null,
    _lab_rt_ms: run.tasks?.rt?.summary?.mean_rt_ms ?? null,
    _lab_stroop_ms: run.tasks?.stroop?.summary?.stroop_effect_ms ?? null,
    _lab_gonogo_hit: run.tasks?.gonogo?.summary?.hit_rate ?? null
  };

  // Entry doc: 11 keys (rules limit: 30)
  const entry = sanitizeForFirestore({
    surveyId,
    answers,
    presentationOrder: run.scale?.presentationOrder || run.modulesRun || [],
    surveyRevision: 1,
    labVersion: '1.0',
    platform: run.platform || 'web',
    deviceId: run.device?.deviceId || null,
    deviceLabel: run.device?.label || null,
    siteTag: run.context?.siteTag || '',
    conditionTag: run.context?.conditionTag || '',
    chainSeq: run.integrity?.seq ?? null
  });

  // Cap breadcrumbs to 150 points in Firestore doc to stay well under 1 MiB
  const trimmedBreadcrumbs = Array.isArray(run.gnss?.breadcrumbs) && run.gnss.breadcrumbs.length > 150
    ? downsampleArray(run.gnss.breadcrumbs, 150)
    : (run.gnss?.breadcrumbs || []);

  // Standard `geo` field compatible with samplux's existing paradata convention
  const geo = fix ? {
    status: 'granted',
    precision: 'precise',
    lat: fix.lat,
    lon: fix.lon,
    accuracyM: fix.accuracyM ?? null,
    altitudeM: fix.altitudeM ?? null,
    isMock: !!fix.isMock,
    provider: fix.provider || run.gnss?.source || 'unknown',
    at: fix.fixIso || run.createdAt
  } : { status: run.gnss?.status || 'skipped' };

  // Paradata doc: 20 keys (rules limit: 40)
  const paradata = sanitizeForFirestore({
    surveyId,
    schema: 3,
    submittedAt: run.completedAt || run.createdAt || new Date().toISOString(),
    runId: run.runId,
    createdAt: run.createdAt,
    completedAt: run.completedAt,
    platform: run.platform || 'web',
    device: run.device || null,
    context: run.context || null,
    modulesRun: run.modulesRun || [],
    geo,
    gnss: run.gnss ? { ...run.gnss, breadcrumbs: trimmedBreadcrumbs } : null,
    sensors: run.sensors || null,
    scale: run.scale || null,
    tasks: run.tasks || null,
    voiceHandoff: run.voiceHandoff || null,
    stress: run.stress || null,
    paradata: run.paradata || null,
    quality: run.quality || null,
    integrity: run.integrity || null
  });

  return { entry, paradata };
}

function downsampleArray(arr, maxLen) {
  if (arr.length <= maxLen) return arr;
  const out = [];
  const step = (arr.length - 1) / (maxLen - 1);
  for (let i = 0; i < maxLen; i++) out.push(arr[Math.round(i * step)]);
  return out;
}

/**
 * Ensures the unlisted lab survey doc exists in Firestore so anonymous/offline devices
 * can write to `responses/<surveyId>/{entries,paradata}` under existing `firestore.rules`.
 * Requires signed-in staff (@umag.cl) or super-admin user.
 */
export async function ensureLabSurveyPublished(db, user, surveyId = DEFAULT_LAB_SURVEY_ID) {
  const ref = doc(db, 'surveys', surveyId);
  const snap = await getDoc(ref);
  if (snap.exists() && snap.data()?.published === true) {
    return { existed: true, published: true, id: surveyId };
  }
  const ownerEmail = String(user?.email || '').trim().toLowerCase();
  const payload = {
    id: surveyId,
    title: 'samplux Field Lab (Pruebas de Terreno)',
    description: 'Encuesta técnica no listada para pruebas offline de GNSS, sensores, paradata e integridad criptográfica (/lab/).',
    published: true,
    ownerEmail,
    adminEmails: [],
    settings: {
      collect: { geolocation: 'precise', deviceInfo: true },
      lab: true
    },
    items: [
      { id: 'l1', type: 'likert', prompt: 'Claridad / facilidad de lectura en terreno (1-5)' },
      { id: 'l2', type: 'likert', prompt: 'Comodidad de respuesta táctil en este equipo (1-5)' },
      { id: 'l3', type: 'likert', prompt: 'Nivel de alerta / energía en este momento (1-5)' },
      { id: 'slik1', type: 'slider', prompt: 'SLIK 1: Esfuerzo percibido del entorno (0-100)' },
      { id: 'slik2', type: 'slider', prompt: 'SLIK 2: Confianza en la señal / estabilidad (0-100)' }
    ],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
  await setDoc(ref, payload, { merge: true });
  return { existed: snap.exists(), published: true, id: surveyId };
}

export async function checkLabSurveyReady(db, surveyId = DEFAULT_LAB_SURVEY_ID) {
  try {
    const snap = await getDoc(doc(db, 'surveys', surveyId));
    return snap.exists() && snap.data()?.published === true;
  } catch {
    return false;
  }
}

/**
 * Uploads all pending local runs to Firestore under `responses/<surveyId>/{entries,paradata}`.
 */
export async function syncLocalRunsToFirebase(db, surveyId = null, onProgress = () => {}) {
  const targetSurvey = surveyId || getSyncSurveyId();
  if (!navigator.onLine) {
    return { sent: 0, left: (await listLocalRuns()).filter(r => r.sync?.status !== 'synced').length, error: 'offline', needsSurveyActivation: false };
  }

  const all = await listLocalRuns();
  const pending = all.filter(r => r.sync?.status !== 'synced');
  let sent = 0;
  let error = null;
  let needsSurveyActivation = false;

  for (let i = 0; i < pending.length; i++) {
    const run = pending[i];
    const runTargetSurvey = targetSurvey || run.surveyId || DEFAULT_LAB_SURVEY_ID;
    const runForSync = { ...run, surveyId: runTargetSurvey };
    const { entry, paradata } = buildFirestorePair(runForSync);

    try {
      await setDoc(doc(db, 'responses', runTargetSurvey, 'entries', run.runId), {
        ...entry,
        createdAt: serverTimestamp()
      });
      await setDoc(doc(db, 'responses', runTargetSurvey, 'paradata', run.runId), paradata);

      const updated = {
        ...runForSync,
        sync: {
          status: 'synced',
          syncedAt: new Date().toISOString(),
          lastError: null,
          source: run.sync?.source || 'local'
        }
      };
      await idbTx(STORE_RUNS, 'readwrite', s => s.put(updated));
      mirrorOutboxRemove(run.runId);
      sent += 1;
      onProgress({ done: i + 1, total: pending.length, sent });
    } catch (e) {
      const code = e?.code || e?.message || 'error';
      error = code;
      if (code === 'permission-denied') {
        const ready = await checkLabSurveyReady(db, runTargetSurvey);
        if (!ready) needsSurveyActivation = true;
      }
      const failed = {
        ...run,
        sync: {
          status: 'error',
          syncedAt: null,
          lastError: code,
          source: run.sync?.source || 'local'
        }
      };
      await idbTx(STORE_RUNS, 'readwrite', s => s.put(failed));
      if (code === 'unavailable' || code === 'permission-denied') break;
    }
  }

  const remaining = (await listLocalRuns()).filter(r => r.sync?.status !== 'synced').length;
  return { sent, left: remaining, error: remaining ? error : null, needsSurveyActivation };
}

/**
 * Fetches runs from Firestore `responses/<surveyId>/{entries,paradata}`.
 * Works natively for `field_lab_v1` AND adapts any regular samplux survey with `geo` data!
 */
export async function fetchFirebaseLabRuns(db, surveyId = DEFAULT_LAB_SURVEY_ID) {
  const [entrySnap, paraSnap] = await Promise.all([
    getDocs(collection(db, 'responses', surveyId, 'entries')),
    getDocs(collection(db, 'responses', surveyId, 'paradata')).catch(() => null)
  ]);

  const paraMap = new Map();
  if (paraSnap) {
    paraSnap.forEach(d => paraMap.set(d.id, d.data()));
  }

  const runs = [];
  entrySnap.forEach(d => {
    const e = d.data() || {};
    if (e.withdrawn) return;
    const p = paraMap.get(d.id) || {};
    runs.push(normalizeFirestoreDocToRun(d.id, surveyId, e, p));
  });

  return runs.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function normalizeFirestoreDocToRun(docId, surveyId, entry, para) {
  const createdIso = para.createdAt
    || para.submittedAt
    || (entry.createdAt?.toDate ? entry.createdAt.toDate().toISOString() : null)
    || new Date().toISOString();

  // If this came from `/lab/` (schema 3), preserve full structured object
  if (para.schema === 3 && (para.gnss || para.integrity || para.device)) {
    const run = {
      runId: para.runId || docId,
      surveyId,
      createdAt: createdIso,
      completedAt: para.completedAt || para.submittedAt || createdIso,
      platform: para.platform || entry.platform || 'web',
      device: para.device || { deviceId: entry.deviceId || 'unknown', label: entry.deviceLabel || 'Unknown' },
      context: para.context || { siteTag: entry.siteTag || '', conditionTag: entry.conditionTag || '', notes: '' },
      modulesRun: para.modulesRun || [],
      gnss: para.gnss || { source: 'none', status: 'skipped', breadcrumbs: [] },
      sensors: para.sensors || null,
      scale: para.scale || null,
      tasks: para.tasks || null,
      voiceHandoff: para.voiceHandoff || null,
      stress: para.stress || null,
      paradata: para.paradata || {},
      quality: para.quality || null,
      integrity: para.integrity || null,
      sync: { status: 'synced', syncedAt: para.submittedAt || createdIso, lastError: null, source: 'firebase' }
    };
    if (!run.quality) run.quality = computeQualityIndex(run);
    return run;
  }

  // Otherwise adapt a regular production samplux response so the map can inspect any survey!
  const geo = para.geo || entry.geo || null;
  const devInfo = para.deviceInfo || entry.deviceInfo || null;
  const nativeEnv = devInfo?.nativeEnv || null;
  const fix = (geo && geo.status === 'granted' && Number.isFinite(geo.lat) && Number.isFinite(geo.lon)) ? {
    lat: geo.lat,
    lon: geo.lon,
    accuracyM: geo.accuracyM ?? null,
    altitudeM: geo.altitudeM ?? null,
    provider: geo.precision || 'web_geo',
    isMock: !!geo.isMock,
    fixIso: geo.at || createdIso
  } : null;

  const model = devInfo?.uaData?.model || devInfo?.uaData?.platform || (nativeEnv ? 'Android APK' : 'Web Browser');
  const adapted = {
    runId: docId,
    surveyId,
    createdAt: createdIso,
    completedAt: createdIso,
    platform: nativeEnv ? 'android_apk' : 'web',
    device: {
      deviceId: `srv_${surveyId}_${String(model).replace(/\W+/g, '_')}`,
      label: `${model} (${surveyId})`,
      model,
      os: devInfo?.uaData?.platform || 'Unknown',
      refreshHz: nativeEnv?.displayRefreshHz ?? null,
      batteryPct: nativeEnv?.batteryPct ?? null,
      batteryTempC: nativeEnv?.batteryTempC ?? null
    },
    context: {
      siteTag: para.interviewer?.mode ? 'Modo encuestador' : surveyId,
      conditionTag: 'Encuesta regular',
      notes: ''
    },
    modulesRun: fix ? ['gnss', 'scale'] : ['scale'],
    gnss: {
      source: nativeEnv ? 'android_native' : 'web_geolocation',
      status: fix ? 'locked' : (geo?.status || 'skipped'),
      ttffMs: null,
      primaryFix: fix,
      satellites: null,
      breadcrumbs: fix ? [fix] : [],
      trackAnalysis: analyzeGnssTrack(fix ? [fix] : [], fix)
    },
    sensors: { nativeEnv, webEnv: { deviceInfo: devInfo }, postureSnapshot: null },
    scale: {
      answers: entry.answers || {},
      presentationOrder: entry.presentationOrder || [],
      itemTimes: para.itemTimes || {},
      answerChangeCount: para.answerChangeCount || 0,
      navBackCount: para.navBackCount || 0
    },
    tasks: null,
    voiceHandoff: null,
    stress: null,
    paradata: {
      totalTimeMs: para.totalTime || 0,
      tabHiddenCount: para.tabHiddenCount || 0,
      tabHiddenMs: para.tabHiddenMs || 0,
      missTapCount: para.missTapCount || 0
    },
    integrity: null,
    sync: { status: 'synced', syncedAt: createdIso, lastError: null, source: 'firebase' }
  };
  adapted.quality = computeQualityIndex(adapted);
  return adapted;
}

/**
 * Packages runs + chain audit + CSV + GeoJSON (+ any local audio blobs) into a Data Mule `.zip`.
 * Triggers Android Share Sheet inside the APK or browser download on Web.
 */
export async function exportDataMuleZip(runs, filenamePrefix = 'samplux-field-lab') {
  const audit = await verifyChain(runs);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename = `${filenamePrefix}-${stamp}.zip`;

  const files = [
    {
      name: 'lab_runs.json',
      data: JSON.stringify({
        exportedAt: new Date().toISOString(),
        source: 'samplux-field-lab',
        version: 1,
        totalRuns: runs.length,
        runs
      }, null, 2)
    },
    { name: 'runs.csv', data: runsToCsv(runs) },
    { name: 'runs.geojson', data: JSON.stringify(runsToGeoJson(runs), null, 2) },
    { name: 'chain_audit.json', data: JSON.stringify(audit, null, 2) }
  ];

  // Attach any raw local audio clips
  for (const r of runs) {
    const clip = await getLocalAudio(r.runId);
    if (clip?.blob) {
      try {
        const bytes = new Uint8Array(await clip.blob.arrayBuffer());
        const ext = (clip.mime || '').includes('mp4') ? 'm4a' : (clip.mime || '').includes('ogg') ? 'ogg' : 'webm';
        files.push({ name: `audio/${r.runId}.${ext}`, data: bytes });
      } catch {}
    }
  }

  const blob = makeZip(files);

  if (isNativeApp()) {
    const b64 = await blobToBase64(blob);
    const shared = shareNativeFile(filename, 'application/zip', b64);
    if (shared) return { filename, method: 'android_share', count: runs.length };
  }

  // Browser download fallback
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { filename, method: 'download', count: runs.length };
}

/**
 * Imports and merges runs from a `.zip` (Field Lab OR Android DurableOutbox) or `.json` file.
 */
export async function importRunsFromFile(file, { persist = true } = {}) {
  const name = String(file.name || '').toLowerCase();
  let extracted = [];

  if (name.endsWith('.zip')) {
    const buf = await file.arrayBuffer();
    const entries = await readZipEntries(buf);
    const labJson = entries.find(e => e.name.endsWith('lab_runs.json'));
    const subJson = entries.find(e => e.name.endsWith('submissions.json'));
    const anyJson = entries.find(e => e.name.endsWith('.json') && !e.name.includes('chain_audit') && !e.name.endsWith('.geojson'));

    if (labJson) {
      const parsed = JSON.parse(labJson.text());
      extracted = extractRunsFromParsedJson(parsed);
    } else if (subJson) {
      const parsed = JSON.parse(subJson.text());
      extracted = extractRunsFromParsedJson(parsed);
    } else if (anyJson) {
      const parsed = JSON.parse(anyJson.text());
      extracted = extractRunsFromParsedJson(parsed);
    }
  } else {
    const text = await file.text();
    const parsed = JSON.parse(text);
    extracted = extractRunsFromParsedJson(parsed);
  }

  return mergeImportedRuns(extracted, { persist });
}

export function extractRunsFromParsedJson(parsed) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed.map(coerceImportedItem).filter(Boolean);
  if (Array.isArray(parsed.runs)) return parsed.runs.map(coerceImportedItem).filter(Boolean);
  if (Array.isArray(parsed.records)) return parsed.records.map(coerceImportedItem).filter(Boolean);
  const single = coerceImportedItem(parsed);
  return single ? [single] : [];
}

function coerceImportedItem(item) {
  if (!item || typeof item !== 'object') return null;
  // Already a Field Lab run
  if (item.runId && (item.device || item.gnss || item.integrity)) {
    return item;
  }
  // Compact QR packet (`{ t: 'samplux_qr_v1', ... }`)
  if (item.t === 'samplux_qr_v1' && item.id) {
    const fix = (Number.isFinite(item.lat) && Number.isFinite(item.lon)) ? {
      lat: item.lat, lon: item.lon, accuracyM: item.acc ?? null, altitudeM: item.alt ?? null,
      provider: 'qr_handoff', isMock: !!item.mock, fixIso: item.at || new Date().toISOString()
    } : null;
    return {
      runId: item.id,
      surveyId: DEFAULT_LAB_SURVEY_ID,
      createdAt: item.at || new Date().toISOString(),
      completedAt: item.at || new Date().toISOString(),
      platform: item.plat || 'web',
      device: { deviceId: item.dev || 'qr_device', label: item.lbl || item.dev || 'QR Device', model: item.mod || null },
      context: { siteTag: item.site || 'QR Transfer', conditionTag: item.cond || '', notes: 'Importado vía QR compacto (resumen).' },
      modulesRun: fix ? ['gnss'] : [],
      gnss: {
        source: 'qr_handoff',
        status: fix ? 'locked' : 'skipped',
        ttffMs: item.ttff ?? null,
        primaryFix: fix,
        satellites: item.sats != null ? { usedInFix: item.sats, inView: item.sats } : null,
        breadcrumbs: fix ? [fix] : [],
        trackAnalysis: analyzeGnssTrack(fix ? [fix] : [], fix)
      },
      sensors: null,
      scale: null,
      tasks: item.rt != null ? { rt: { engine: 'qr_summary', summary: { mean_rt_ms: item.rt }, trials: [] } } : null,
      voiceHandoff: null,
      stress: null,
      paradata: {},
      quality: { score: item.q ?? null, tier: 'imported_qr', flags: ['qr_compact_summary'], features: {} },
      integrity: item.hash ? {
        v: 1, algo: 'SHA-256', deviceId: item.dev || 'qr_device', seq: item.seq || 1,
        prevHash: item.prev || 'PARTIAL_QR', recordHash: item.hash, payloadHash: null,
        createdAtIso: item.at || new Date().toISOString(), qrCompact: true
      } : null,
      sync: { status: 'local', syncedAt: null, lastError: null, source: 'import' }
    };
  }
  // Android DurableOutbox / samplux exportBackup record (`{ responseId, surveyId, entry, paradata }`)
  if (item.responseId && (item.entry || item.paradata)) {
    return normalizeFirestoreDocToRun(item.responseId, item.surveyId || DEFAULT_LAB_SURVEY_ID, item.entry || {}, item.paradata || {});
  }
  return null;
}

export async function mergeImportedRuns(runs, { persist = true } = {}) {
  const existing = persist ? await listLocalRuns() : [];
  const byId = new Map(existing.map(r => [r.runId, r]));
  let imported = 0;
  let skipped = 0;
  const mergedRuns = [];

  for (const r of runs) {
    if (!r?.runId) continue;
    if (byId.has(r.runId)) {
      skipped += 1;
      continue;
    }
    const copy = {
      ...r,
      sync: {
        ...(r.sync || {}),
        status: r.sync?.status === 'synced' ? 'synced' : 'local',
        source: 'import'
      }
    };
    if (persist) {
      await idbTx(STORE_RUNS, 'readwrite', s => s.put(copy));
    }
    byId.set(copy.runId, copy);
    mergedRuns.push(copy);
    imported += 1;
  }

  return { imported, skipped, total: byId.size, runs: mergedRuns };
}

/**
 * Builds a compact (< 450 bytes) JSON string suitable for a QR code transfer between devices offline.
 */
export function buildCompactQrPacket(run) {
  const fix = run.gnss?.primaryFix || null;
  const pkt = {
    t: 'samplux_qr_v1',
    id: run.runId,
    at: run.createdAt,
    plat: run.platform || 'web',
    dev: run.device?.deviceId || 'unknown',
    lbl: String(run.device?.label || '').slice(0, 28),
    mod: run.device?.model ? String(run.device.model).slice(0, 24) : undefined,
    site: String(run.context?.siteTag || '').slice(0, 24),
    cond: String(run.context?.conditionTag || '').slice(0, 24),
    lat: fix ? Math.round(fix.lat * 1e6) / 1e6 : undefined,
    lon: fix ? Math.round(fix.lon * 1e6) / 1e6 : undefined,
    acc: fix?.accuracyM != null ? Math.round(fix.accuracyM * 10) / 10 : undefined,
    alt: fix?.altitudeM != null ? Math.round(fix.altitudeM) : undefined,
    mock: fix?.isMock ? 1 : undefined,
    ttff: run.gnss?.ttffMs ?? undefined,
    sats: run.gnss?.satellites?.usedInFix ?? undefined,
    rt: run.tasks?.rt?.summary?.mean_rt_ms ?? undefined,
    q: run.quality?.score ?? undefined,
    seq: run.integrity?.seq ?? undefined,
    hash: run.integrity?.recordHash ? run.integrity.recordHash.slice(0, 24) : undefined
  };
  return JSON.stringify(pkt);
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
