// ─────────────────────────────────────────────────────────────
// samplux /lab — Lab Admin & GPS Map Visualizer
// ─────────────────────────────────────────────────────────────
// Offline-first multi-device field data analyzer, Leaflet + HTML5
// Canvas Geo-Plot visualizer, SLIK/NDK inspector, SHA-256 chain
// auditor, and CSV/GeoJSON/JSON/Data-Mule exporter.
// ─────────────────────────────────────────────────────────────

import { app, db } from '../../js/firebaseClient.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  onAuthStateChanged,
  signOut
} from 'https://www.gstatic.com/firebasejs/12.1.0/firebase-auth.js';
import { collection, getDocs } from 'https://www.gstatic.com/firebasejs/12.1.0/firebase-firestore.js';
import { resolveAccess, fetchMySurveys } from '../../js/access.js';
import {
  DEFAULT_LAB_SURVEY_ID,
  listLocalRuns,
  ensureLabSurveyPublished,
  checkLabSurveyReady,
  fetchFirebaseLabRuns,
  importRunsFromFile,
  exportDataMuleZip
} from './labStore.js';
import { verifyChain, runAdversarialTamperTest } from './cryptoChain.js';
import {
  runsToCsv,
  runsToGeoJson,
  analyzeGnssTrack,
  computeQualityIndex,
  haversineM
} from './qualityMetrics.js';

// ── Color Palettes ────────────────────────────────────────────

const DEVICE_PALETTE = [
  '#2563eb', '#16a34a', '#dc2626', '#9333ea', '#ea580c',
  '#0891b2', '#db2777', '#ca8a04', '#4f46e5', '#0d9488'
];

const EARTH_CIRCUMFERENCE_M = 40_075_016.686;

// ── Application State ─────────────────────────────────────────

const state = {
  runsById: new Map(),
  filteredRuns: [],
  chainAudit: null,
  selectedRunId: null,
  activeTab: 'map',
  filters: {
    device: 'all',
    platform: 'all',
    site: 'all',
    condition: 'all',
    quality: 'all'
  },
  sort: {
    key: 'createdAt',
    dir: 'desc'
  },
  map: {
    basemap: 'osm',
    colorBy: 'device',
    showAccuracy: true,
    showBreadcrumbs: true,
    forceCanvas: false,
    effectiveMode: 'canvas',
    leafletMap: null,
    tileLayer: null,
    overlayGroup: null,
    leafletBoundsFittedOnce: false,
    canvasView: {
      centerX: 0.5,
      centerY: 0.5,
      zoom: 2,
      initialized: false
    },
    canvasHitTargets: [],
    canvasSelectedRunId: null,
    canvasHoveredRunId: null
  },
  auth: {
    authInstance: null,
    user: null,
    access: null,
    surveys: []
  },
  deviceColorMap: new Map()
};

// ── DOM References ────────────────────────────────────────────

const el = id => document.getElementById(id);

const dom = {
  pillNetwork: el('pill-network'),
  pillTotalRuns: el('pill-total-runs'),
  pillGeoRuns: el('pill-geo-runs'),
  pillDevices: el('pill-devices'),

  dropzone: el('import-dropzone'),
  fileInput: el('file-import-input'),
  chkPersistIdb: el('chk-persist-idb'),
  btnReloadLocal: el('btn-reload-local'),
  localImportStatus: el('local-import-status'),

  btnSignIn: el('btn-signin'),
  btnSignOut: el('btn-signout'),
  authUserChip: el('auth-user-chip'),
  selectSurvey: el('select-survey'),
  btnFetchFirebase: el('btn-fetch-firebase'),
  activateBanner: el('activate-survey-banner'),
  btnActivateSurvey: el('btn-activate-lab-survey'),
  firebaseStatus: el('firebase-status'),

  filterDevice: el('filter-device'),
  filterPlatform: el('filter-platform'),
  filterSite: el('filter-site'),
  filterCondition: el('filter-condition'),
  filterQuality: el('filter-quality'),

  kpiTotal: el('kpi-total'),
  kpiGeo: el('kpi-geo'),
  kpiDevices: el('kpi-devices'),
  kpiAcc: el('kpi-acc'),
  kpiTtff: el('kpi-ttff'),
  kpiAlerts: el('kpi-alerts'),
  kpiChain: el('kpi-chain'),
  kpiQuality: el('kpi-quality'),

  tabBtns: Array.from(document.querySelectorAll('.tab-btn[data-tab]')),
  tabPanels: {
    map: el('panel-map'),
    devices: el('panel-devices'),
    records: el('panel-records'),
    integrity: el('panel-integrity')
  },

  mapBasemap: el('map-basemap'),
  mapColorBy: el('map-color-by'),
  chkShowAccuracy: el('chk-show-accuracy'),
  chkShowBreadcrumbs: el('chk-show-breadcrumbs'),
  btnToggleCanvas: el('btn-toggle-canvas'),
  btnFitPoints: el('btn-fit-points'),
  mapContainer: el('map-container'),
  leafletDiv: el('leaflet-map'),
  offlineCanvas: el('offline-canvas'),
  canvasHud: el('canvas-hud'),
  canvasModePill: el('canvas-mode-pill'),
  btnCanvasZoomIn: el('btn-canvas-zoom-in'),
  btnCanvasZoomOut: el('btn-canvas-zoom-out'),
  canvasTooltip: el('canvas-tooltip'),
  canvasPopup: el('canvas-popup'),
  mapLegend: el('map-legend'),

  devicesSummaryNote: el('devices-summary-note'),
  devicesTableBody: el('devices-table-body'),
  sensorMatrixBody: el('sensor-matrix-body'),
  chartAccBars: el('chart-acc-bars'),
  chartRtBars: el('chart-rt-bars'),

  recordsTableBody: el('records-table-body'),
  sortableHeaders: Array.from(document.querySelectorAll('th.sortable[data-sort]')),

  chainGlobalPill: el('chain-global-pill'),
  chainTableBody: el('chain-table-body'),
  btnRunAdversarial: el('btn-run-adversarial'),
  adversarialSummary: el('adversarial-summary'),
  adversarialTableWrap: el('adversarial-table-wrap'),
  adversarialTableBody: el('adversarial-table-body'),
  exportCountNote: el('export-count-note'),
  btnExportCsv: el('btn-export-csv'),
  btnExportGeoJson: el('btn-export-geojson'),
  btnExportJson: el('btn-export-json'),
  btnExportZip: el('btn-export-zip'),
  exportStatus: el('export-status'),

  inspectorDrawer: el('run-inspector-drawer')
};

// ── Escaping & Formatting Utilities ───────────────────────────

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(val, digits = 1) {
  const n = Number(val);
  if (val == null || val === '' || !Number.isFinite(n)) return '—';
  const f = 10 ** digits;
  return String(Math.round(n * f) / f);
}

function fmtInt(val) {
  const n = Number(val);
  if (val == null || val === '' || !Number.isFinite(n)) return '—';
  return String(Math.round(n));
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('es-CL', {
    year: '2-digit', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
}

function median(values) {
  const valid = values.map(Number).filter(Number.isFinite);
  if (!valid.length) return null;
  const s = [...valid].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function percentile(values, p) {
  const valid = values.map(Number).filter(Number.isFinite);
  if (!valid.length) return null;
  const s = [...valid].sort((a, b) => a - b);
  if (s.length === 1) return s[0];
  const idx = (p / 100) * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

function avg(values) {
  const valid = values.map(Number).filter(Number.isFinite);
  if (!valid.length) return null;
  return valid.reduce((s, v) => s + v, 0) / valid.length;
}

function triggerDownload(filename, content, mime) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ── Run Normalization Helpers ─────────────────────────────────

function getDeviceId(r) {
  return r?.integrity?.deviceId || r?.device?.deviceId || r?.device?.id || 'unknown';
}

function getDeviceLabel(r) {
  return r?.device?.label || r?.device?.model || getDeviceId(r);
}

function getPlatform(r) {
  const p = r?.platform || r?.device?.platform || 'web';
  return p === 'android_apk' ? 'android_apk' : 'web';
}

function getPlatformLabel(r) {
  return getPlatform(r) === 'android_apk' ? 'Android APK' : 'Webapp';
}

function getSiteTag(r) {
  return String(r?.context?.siteTag ?? r?.context?.site ?? r?.interviewer?.site ?? '').trim();
}

function getConditionTag(r) {
  return String(r?.context?.conditionTag ?? r?.context?.condition ?? '').trim();
}

function getRunSource(r) {
  const src = r?.sync?.source;
  if (src === 'firebase' || src === 'import' || src === 'local') return src;
  return r?.sync?.status === 'synced' ? 'firebase' : 'local';
}

function normalizePoint(pt) {
  if (!pt || typeof pt !== 'object') return null;
  const lat = Number(pt.lat ?? pt.latitude);
  const lon = Number(pt.lon ?? pt.lng ?? pt.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const accRaw = pt.accuracyM ?? pt.accuracy ?? pt.acc;
  const accuracyM = (accRaw != null && Number.isFinite(Number(accRaw))) ? Number(accRaw) : null;
  const altRaw = pt.altitudeM ?? pt.altitude ?? pt.alt;
  const altitudeM = (altRaw != null && Number.isFinite(Number(altRaw))) ? Number(altRaw) : null;
  return {
    ...pt,
    lat,
    lon,
    accuracyM,
    altitudeM,
    isMock: Boolean(pt.isMock || pt.mock)
  };
}

function getPrimaryFix(r) {
  return normalizePoint(r?.gnss?.primaryFix ?? r?.gnss?.fix ?? r?.primaryFix ?? r?.geo);
}

function getBreadcrumbs(r) {
  const raw = r?.gnss?.breadcrumbs ?? r?.breadcrumbs ?? [];
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizePoint).filter(Boolean);
}

function getTrackAnalysis(r) {
  if (r?.gnss?.trackAnalysis) return r.gnss.trackAnalysis;
  return analyzeGnssTrack(r?.gnss?.breadcrumbs ?? r?.breadcrumbs ?? [], getPrimaryFix(r));
}

function getQuality(r) {
  if (r?.quality && typeof r.quality.score === 'number' && r.quality.features) {
    return r.quality;
  }
  const fix = getPrimaryFix(r);
  const slik = extractSlikItems(r);
  return computeQualityIndex({
    ...r,
    primaryFix: r?.primaryFix ?? fix,
    slik: r?.slik ?? (slik.length ? slik : undefined)
  });
}

function getRtSummary(r) {
  const cog = r?.tasks || r?.cognitive || {};
  const rt = cog.rt || cog.task_rt || r?.answers?.task_rt || null;
  if (!rt) return null;
  const summary = rt.summary || rt;
  const trials = Array.isArray(rt.trials) ? rt.trials : [];
  const hwUs = summary.mean_rt_hw_us ?? avg(trials.map(t => t?.rt_hw_us));
  const jitterUs = summary.onset_jitter_us ?? avg(trials.map(t => t?.onset_jitter_us));
  const tapImpulseG = summary.tap_impulse_g ?? avg(trials.map(t => t?.tap_impulse_g));
  return {
    engine: rt.engine || (hwUs != null ? 'cpp_ndk' : 'web_js'),
    meanMs: summary.mean_rt_ms ?? null,
    medianMs: summary.median_rt_ms ?? null,
    nTrials: summary.n_trials ?? (trials.length || null),
    hwUs: hwUs != null ? Math.round(hwUs) : null,
    jitterUs: jitterUs != null ? Math.round(jitterUs) : null,
    tapImpulseG: tapImpulseG != null ? Number(tapImpulseG) : null,
    raw: rt
  };
}

function getStroopSummary(r) {
  const cog = r?.tasks || r?.cognitive || {};
  const st = cog.stroop || cog.task_stroop || r?.answers?.task_stroop || null;
  if (!st) return null;
  const summary = st.summary || st;
  const trials = Array.isArray(st.trials) ? st.trials : [];
  const hwUs = summary.mean_rt_hw_us ?? avg(trials.map(t => t?.rt_hw_us));
  const jitterUs = summary.onset_jitter_us ?? avg(trials.map(t => t?.onset_jitter_us));
  return {
    engine: st.engine || (hwUs != null ? 'cpp_ndk' : 'web_js'),
    congruentMs: summary.mean_rt_congruent ?? null,
    incongruentMs: summary.mean_rt_incongruent ?? null,
    effectMs: summary.stroop_effect_ms ?? null,
    accCongruent: summary.accuracy_congruent ?? null,
    accIncongruent: summary.accuracy_incongruent ?? null,
    hwUs: hwUs != null ? Math.round(hwUs) : null,
    jitterUs: jitterUs != null ? Math.round(jitterUs) : null,
    raw: st
  };
}

function getGonogoSummary(r) {
  const cog = r?.tasks || r?.cognitive || {};
  const gg = cog.gonogo || cog.task_gonogo || r?.answers?.task_gonogo || null;
  if (!gg) return null;
  const summary = gg.summary || gg;
  const trials = Array.isArray(gg.trials) ? gg.trials : [];
  const hwUs = summary.mean_rt_hw_us ?? avg(trials.map(t => t?.rt_hw_us));
  const jitterUs = summary.onset_jitter_us ?? avg(trials.map(t => t?.onset_jitter_us));
  const microflinchG = summary.nogo_microflinch_g ?? avg(trials.map(t => t?.nogo_microflinch_g));
  return {
    engine: gg.engine || (hwUs != null ? 'cpp_ndk' : 'web_js'),
    hitRate: summary.hit_rate ?? null,
    falseAlarmRate: summary.false_alarm_rate ?? null,
    meanRtHitsMs: summary.mean_rt_hits ?? null,
    microflinches: summary.nogo_microflinches ?? null,
    microflinchG: microflinchG != null ? Number(microflinchG) : null,
    hwUs: hwUs != null ? Math.round(hwUs) : null,
    jitterUs: jitterUs != null ? Math.round(jitterUs) : null,
    raw: gg
  };
}

function hasCppNdk(r) {
  const rt = getRtSummary(r);
  const st = getStroopSummary(r);
  const gg = getGonogoSummary(r);
  const eng = [rt?.engine, st?.engine, gg?.engine].some(e => e && String(e).toLowerCase().includes('cpp'));
  return Boolean(eng || rt?.hwUs != null || st?.hwUs != null || gg?.hwUs != null || r?.sensors?.nativeEnv?.cppNdkReady);
}

function extractSensorSummary(r) {
  const s = r?.sensors || {};
  const ps = s.postureSnapshot || {};
  const ne = s.nativeEnv || r?.deviceInfo?.nativeEnv || {};
  const wm = s.webMotion || {};
  const wb = s.webBattery || {};
  const dev = r?.device || {};

  return {
    posture: ps.posture ?? s.posture ?? ne.posture ?? wm.posture ?? null,
    pitchDeg: ps.pitchDeg ?? s.pitchDeg ?? ne.pitchDeg ?? wm.pitchDeg ?? null,
    rollDeg: ps.rollDeg ?? s.rollDeg ?? ne.rollDeg ?? wm.rollDeg ?? null,
    stabilityScore: ps.stabilityScore ?? s.stabilityScore ?? null,
    meanAccelG: ps.meanAccelG ?? s.meanAccelG ?? wm.meanG ?? null,
    stdAccelG: ps.stdAccelG ?? s.stdAccelG ?? wm.stdG ?? null,
    pressureHpa: ps.pressureHpa ?? s.pressureHpa ?? ne.pressureHpa ?? null,
    baroAltitudeM: ps.baroAltitudeM ?? s.baroAltitudeM ?? ne.baroAltitudeM ?? null,
    compassDeg: ps.compassDeg ?? s.compassDeg ?? ne.compassDeg ?? wm.compassDeg ?? null,
    proximityCm: ps.proximityCm ?? s.proximityCm ?? ne.proximityCm ?? null,
    ambientLux: ps.ambientLux ?? s.ambientLux ?? ne.ambientLux ?? null,
    ambientDbMean: ps.ambientDbMean ?? s.ambientDbMean ?? ne.ambientDbMean ?? s.webNoiseDb ?? null,
    ambientDbPeak: ps.ambientDbPeak ?? s.ambientDbPeak ?? ne.ambientDbPeak ?? null,
    batteryPct: ps.batteryPct ?? s.batteryPct ?? ne.batteryPct ?? dev.batteryPct ?? wb.levelPct ?? null,
    batteryTempC: ps.batteryTempC ?? s.batteryTempC ?? ne.batteryTempC ?? dev.batteryTempC ?? null,
    thermalStatus: ne.thermalStatus ?? s.thermalStatus ?? dev.thermalStatus ?? null,
    refreshHz: ne.displayRefreshHz ?? dev.displayRefreshHz ?? dev.refreshHz ?? null,
    hasBarometer: Boolean(ne.hasBarometer || dev.sensors?.hasBarometer || ps.pressureHpa != null || s.pressureHpa != null),
    hasMagnetometer: Boolean(ne.hasMagnetometer || dev.sensors?.hasMagnetometer || ps.compassDeg != null || wm.compassDeg != null),
    hasProximity: Boolean(ne.hasProximity || dev.sensors?.hasProximity || ps.proximityCm != null || s.proximityCm != null)
  };
}

function extractSlikItems(r) {
  const candidates = r?.scale?.slik ?? r?.slik ?? null;
  if (!candidates) return [];
  if (Array.isArray(candidates)) return candidates.filter(Boolean);
  if (Array.isArray(candidates.items)) return candidates.items.filter(Boolean);
  if (typeof candidates === 'object') {
    return Object.entries(candidates)
      .filter(([, v]) => v && typeof v === 'object' && ('trace' in v || 'value' in v || 'dragDurationMs' in v))
      .map(([k, v]) => ({ id: v.id || k, ...v }));
  }
  return [];
}

function isRunChainBroken(r, chainAudit) {
  if (!r?.integrity) return true;
  const devId = getDeviceId(r);
  const devAudit = chainAudit?.devices?.[devId];
  if (!devAudit) return false;
  if (devAudit.ok) return false;
  const seq = r.integrity.seq;
  return devAudit.issues.some(iss => iss.severity === 'error' && (iss.seq == null || iss.seq === seq));
}

function isRunMockOrAlert(r, chainAudit) {
  const fix = getPrimaryFix(r);
  const track = getTrackAnalysis(r);
  const q = getQuality(r);
  return Boolean(
    fix?.isMock ||
    track?.anyMockFlag ||
    (track?.teleportFlags ?? 0) > 0 ||
    r?.integrity?.clockAnomaly ||
    isRunChainBroken(r, chainAudit) ||
    (q?.score != null && q.score < 60)
  );
}

// ── Color Assignment ──────────────────────────────────────────

function getDeviceColor(devId) {
  if (!state.deviceColorMap.has(devId)) {
    const idx = state.deviceColorMap.size % DEVICE_PALETTE.length;
    state.deviceColorMap.set(devId, DEVICE_PALETTE[idx]);
  }
  return state.deviceColorMap.get(devId);
}

function getRunMarkerColor(r) {
  const mode = state.map.colorBy;
  if (mode === 'platform') {
    return getPlatform(r) === 'android_apk' ? '#16a34a' : '#2563eb';
  }
  if (mode === 'integrity') {
    const fix = getPrimaryFix(r);
    const track = getTrackAnalysis(r);
    if (fix?.isMock || track?.anyMockFlag || (track?.teleportFlags ?? 0) > 0) return '#dc2626';
    if (isRunChainBroken(r, state.chainAudit)) return '#d97706';
    return '#16a34a';
  }
  if (mode === 'quality') {
    const score = getQuality(r)?.score ?? 0;
    if (score >= 80) return '#16a34a';
    if (score >= 60) return '#ca8a04';
    if (score >= 40) return '#ea580c';
    return '#dc2626';
  }
  return getDeviceColor(getDeviceId(r));
}

// ── Data Loading & Merging ────────────────────────────────────

function mergeRunsIntoState(incomingRuns, explicitSource = null) {
  let added = 0;
  let updated = 0;

  for (const raw of incomingRuns) {
    if (!raw || !raw.runId) continue;
    const prev = state.runsById.get(raw.runId);
    const src = explicitSource || raw.sync?.source || 'local';
    const nextRun = {
      ...raw,
      sync: {
        ...(raw.sync || {}),
        source: prev?.sync?.source === 'local' && src === 'firebase' ? 'firebase' : src
      }
    };
    if (!nextRun.quality) nextRun.quality = computeQualityIndex(nextRun);

    if (!prev) {
      state.runsById.set(raw.runId, nextRun);
      added += 1;
    } else {
      // Preserve richer record (e.g., local run with >150 breadcrumbs or audio)
      const prevCrumbs = prev.gnss?.breadcrumbs?.length || 0;
      const nextCrumbs = nextRun.gnss?.breadcrumbs?.length || 0;
      const merged = {
        ...prev,
        ...nextRun,
        gnss: (prevCrumbs > nextCrumbs) ? prev.gnss : (nextRun.gnss || prev.gnss),
        scale: nextRun.scale || prev.scale,
        tasks: nextRun.tasks || prev.tasks,
        sensors: nextRun.sensors || prev.sensors,
        sync: {
          ...(prev.sync || {}),
          ...(nextRun.sync || {}),
          source: explicitSource || nextRun.sync?.source || prev.sync?.source || 'local'
        }
      };
      state.runsById.set(raw.runId, merged);
      updated += 1;
    }
  }
  return { added, updated };
}

async function loadLocalIndexedDbRuns() {
  try {
    const localRuns = await listLocalRuns();
    mergeRunsIntoState(localRuns, 'local');
    dom.localImportStatus.textContent = `IndexedDB: ${localRuns.length} registro(s) local(es).`;
  } catch (err) {
    console.warn('[labAdmin] IndexedDB load error:', err);
    dom.localImportStatus.textContent = 'IndexedDB no disponible.';
  }
  await recomputeAndRenderAll({ fitMap: true });
}

async function handleImportFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const persist = Boolean(dom.chkPersistIdb.checked);

  let totalAdded = 0;
  let totalDupes = 0;
  let errors = [];

  dom.localImportStatus.textContent = `Importando ${files.length} archivo(s)…`;

  for (const file of files) {
    try {
      const res = await importRunsFromFile(file, { persist });
      const { added, updated } = mergeRunsIntoState(res.runs || [], 'import');
      totalAdded += added;
      totalDupes += (res.skipped || 0) + updated;
    } catch (err) {
      errors.push(`${file.name}: ${err?.message || err}`);
    }
  }

  if (errors.length) {
    dom.localImportStatus.textContent = `Importados ${totalAdded} nuevos, ${totalDupes} duplicados. Errores: ${errors.join('; ')}`;
  } else {
    dom.localImportStatus.textContent = `Importados ${totalAdded} nuevo(s), ${totalDupes} ya existente(s)${persist ? ' (guardados en IDB)' : ''}.`;
  }

  await recomputeAndRenderAll({ fitMap: totalAdded > 0 });
}

// ── Filtering & Recompute Pipeline ────────────────────────────

function populateFilterOptions() {
  const allRuns = Array.from(state.runsById.values());

  const devicesMap = new Map();
  const sites = new Set();
  const conditions = new Set();

  for (const r of allRuns) {
    const devId = getDeviceId(r);
    const label = getDeviceLabel(r);
    if (!devicesMap.has(devId)) devicesMap.set(devId, label);
    getDeviceColor(devId);
    const st = getSiteTag(r);
    if (st) sites.add(st);
    const cd = getConditionTag(r);
    if (cd) conditions.add(cd);
  }

  const fillSelect = (selectEl, currentVal, options) => {
    const html = ['<option value="all">Todos</option>']
      .concat(options.map(([val, text]) => `<option value="${escapeHtml(val)}">${escapeHtml(text)}</option>`))
      .join('');
    selectEl.innerHTML = html;
    if (options.some(([v]) => v === currentVal)) {
      selectEl.value = currentVal;
    } else {
      selectEl.value = 'all';
    }
  };

  fillSelect(
    dom.filterDevice,
    state.filters.device,
    Array.from(devicesMap.entries()).sort((a, b) => a[1].localeCompare(b[1]))
  );
  state.filters.device = dom.filterDevice.value;

  fillSelect(
    dom.filterSite,
    state.filters.site,
    Array.from(sites).sort().map(s => [s, s])
  );
  state.filters.site = dom.filterSite.value;

  fillSelect(
    dom.filterCondition,
    state.filters.condition,
    Array.from(conditions).sort().map(c => [c, c])
  );
  state.filters.condition = dom.filterCondition.value;
}

async function recomputeAndRenderAll({ fitMap = false } = {}) {
  populateFilterOptions();

  const allRuns = Array.from(state.runsById.values());
  // First verify full chain across all loaded runs per device so quality filter can spot broken chains
  const fullAudit = await verifyChain(allRuns);

  const f = state.filters;
  state.filteredRuns = allRuns.filter(r => {
    if (f.device !== 'all' && getDeviceId(r) !== f.device) return false;
    if (f.platform !== 'all' && getPlatform(r) !== f.platform) return false;
    if (f.site !== 'all' && getSiteTag(r) !== f.site) return false;
    if (f.condition !== 'all' && getConditionTag(r) !== f.condition) return false;
    if (f.quality === 'gps_only' && !getPrimaryFix(r)) return false;
    if (f.quality === 'mock_or_alerts' && !isRunMockOrAlert(r, fullAudit)) return false;
    if (f.quality === 'broken_chain' && !isRunChainBroken(r, fullAudit)) return false;
    return true;
  });

  state.chainAudit = await verifyChain(state.filteredRuns);

  renderHeaderPills();
  renderKpis();
  renderMap({ fit: fitMap });
  renderDevicesComparison();
  renderRecordsTable();
  renderIntegrityTab();

  if (state.selectedRunId) {
    const selected = state.runsById.get(state.selectedRunId);
    if (selected) renderInspector(selected);
    else closeInspector();
  }
}

// ── Header & KPIs ─────────────────────────────────────────────

function updateNetworkStatus() {
  const online = navigator.onLine;
  dom.pillNetwork.className = `pill ${online ? 'ok' : 'warn'}`;
  dom.pillNetwork.innerHTML = `<span class="dot"></span><span>${online ? 'En línea' : 'Sin internet (Offline)'}</span>`;
  resolveMapModeAndRender({ fit: false });
}

function renderHeaderPills() {
  const runs = state.filteredRuns;
  const geoCount = runs.filter(r => getPrimaryFix(r) !== null).length;
  const devCount = new Set(runs.map(getDeviceId)).size;

  dom.pillTotalRuns.textContent = `${runs.length} registro${runs.length === 1 ? '' : 's'}`;
  dom.pillGeoRuns.textContent = `${geoCount} con GPS`;
  dom.pillDevices.textContent = `${devCount} dispositivo${devCount === 1 ? '' : 's'}`;
}

function renderKpis() {
  const runs = state.filteredRuns;
  const fixes = runs.map(getPrimaryFix).filter(Boolean);
  const devCount = new Set(runs.map(getDeviceId)).size;
  const accs = fixes.map(fx => fx.accuracyM).filter(v => v != null && Number.isFinite(v));
  const ttffs = runs.map(r => r?.gnss?.ttffMs).filter(v => v != null && Number.isFinite(v));
  const alerts = runs.filter(r => isRunMockOrAlert(r, state.chainAudit)).length;
  const qualities = runs.map(r => getQuality(r)?.score).filter(v => v != null && Number.isFinite(v));

  const medAcc = median(accs);
  const medTtff = median(ttffs);
  const medQual = median(qualities);

  dom.kpiTotal.textContent = String(runs.length);
  dom.kpiGeo.textContent = String(fixes.length);
  dom.kpiDevices.textContent = String(devCount);
  dom.kpiAcc.textContent = medAcc != null ? `${fmtNum(medAcc, 1)} m` : '—';
  dom.kpiTtff.textContent = medTtff != null ? `${fmtInt(medTtff)} ms` : '—';
  dom.kpiAlerts.textContent = String(alerts);
  dom.kpiAlerts.style.color = alerts > 0 ? 'var(--err)' : 'var(--ok)';

  if (!runs.length) {
    dom.kpiChain.textContent = '—';
    dom.kpiChain.style.color = 'var(--muted)';
  } else if (state.chainAudit?.ok) {
    dom.kpiChain.textContent = '✅ Intacta';
    dom.kpiChain.style.color = 'var(--ok)';
  } else {
    dom.kpiChain.textContent = `⚠️ ${state.chainAudit?.brokenCount || 0} rotura(s)`;
    dom.kpiChain.style.color = 'var(--err)';
  }

  dom.kpiQuality.textContent = medQual != null ? `${fmtInt(medQual)}/100` : '—';
}

// ── Tab 1: Map Visualizer (Leaflet + 100% Offline Canvas) ─────

function shouldUseCanvas() {
  return Boolean(
    state.map.forceCanvas ||
    state.map.basemap === 'canvas' ||
    !navigator.onLine ||
    typeof window.L === 'undefined'
  );
}

function resolveMapModeAndRender({ fit = false } = {}) {
  const nextMode = shouldUseCanvas() ? 'canvas' : 'leaflet';
  state.map.effectiveMode = nextMode;

  if (state.map.forceCanvas) {
    dom.btnToggleCanvas.classList.add('primary');
    dom.btnToggleCanvas.textContent = '🗺️ Volver a Mapa Online';
  } else {
    dom.btnToggleCanvas.classList.remove('primary');
    dom.btnToggleCanvas.textContent = '📡 Modo Canvas Offline';
  }

  renderMap({ fit });
}

function renderMap({ fit = false } = {}) {
  const useCanvas = shouldUseCanvas();
  state.map.effectiveMode = useCanvas ? 'canvas' : 'leaflet';

  if (useCanvas) {
    dom.leafletDiv.classList.add('hidden');
    dom.offlineCanvas.classList.remove('hidden');
    dom.canvasHud.classList.remove('hidden');

    let reason = 'Modo Canvas Offline';
    if (!navigator.onLine) reason = 'Sin internet · Canvas Offline';
    else if (typeof window.L === 'undefined') reason = 'Leaflet no cargado · Canvas Offline';
    dom.canvasModePill.textContent = `📡 ${reason}`;

    if (fit || !state.map.canvasView.initialized) {
      fitCanvasToPoints();
    }
    drawOfflineCanvas();
  } else {
    dom.offlineCanvas.classList.add('hidden');
    dom.canvasHud.classList.add('hidden');
    dom.canvasTooltip.classList.add('hidden');
    dom.canvasPopup.classList.add('hidden');
    dom.leafletDiv.classList.remove('hidden');

    renderLeafletMap({ fit: fit || !state.map.leafletBoundsFittedOnce });
  }

  renderMapLegend();
}

function renderMapLegend() {
  const mode = state.map.colorBy;
  let items = [];

  if (mode === 'platform') {
    items = [
      ['#16a34a', 'Android APK'],
      ['#2563eb', 'Webapp']
    ];
  } else if (mode === 'integrity') {
    items = [
      ['#16a34a', 'Cadena íntegra / GNSS válido'],
      ['#d97706', 'Cadena rota o sin hash'],
      ['#dc2626', 'Mock GPS o teletransporte']
    ];
  } else if (mode === 'quality') {
    items = [
      ['#16a34a', 'Alta (80–100)'],
      ['#ca8a04', 'Moderada (60–79)'],
      ['#ea580c', 'Esfuerzo bajo (40–59)'],
      ['#dc2626', 'Alertada (<40)']
    ];
  } else {
    const seen = new Map();
    for (const r of state.filteredRuns) {
      const id = getDeviceId(r);
      if (!seen.has(id)) seen.set(id, getDeviceLabel(r));
    }
    items = Array.from(seen.entries()).map(([id, lbl]) => [getDeviceColor(id), lbl]);
  }

  if (!items.length) {
    dom.mapLegend.innerHTML = '<span class="small">Sin puntos cargados para la leyenda.</span>';
    return;
  }

  dom.mapLegend.innerHTML = `<span class="small" style="font-weight:700;">Leyenda:</span>` + items
    .map(([color, label]) => (
      `<span class="legend-item"><span class="legend-swatch" style="background:${escapeHtml(color)};"></span><span>${escapeHtml(label)}</span></span>`
    ))
    .join('');
}

function buildPopupHtml(r) {
  const fix = getPrimaryFix(r);
  const q = getQuality(r);
  const sats = r?.gnss?.satellites;
  const satTxt = sats ? `${sats.usedInFix ?? '?'} / ${sats.inView ?? '?'} sats` : '—';
  const site = getSiteTag(r) || 'Sin sitio';
  const cond = getConditionTag(r);
  const mockBadge = fix?.isMock ? '<span class="pill err">⚠️ MOCK GPS</span>' : '<span class="pill ok">GNSS Real</span>';

  return `
    <div style="min-width:210px;font-family:inherit;line-height:1.4;">
      <div style="font-weight:800;font-size:13px;margin-bottom:4px;">${escapeHtml(getDeviceLabel(r))}</div>
      <div class="small" style="margin-bottom:6px;">${escapeHtml(fmtDateTime(r.createdAt))} · ${escapeHtml(getPlatformLabel(r))}</div>
      <div style="font-size:12px;margin-bottom:6px;">
        <strong>Sitio:</strong> ${escapeHtml(site)}${cond ? ` (${escapeHtml(cond)})` : ''}<br/>
        <strong>Precisión:</strong> ${fix?.accuracyM != null ? `${fmtNum(fix.accuracyM, 1)} m` : '—'} · <strong>Sats:</strong> ${escapeHtml(satTxt)}<br/>
        <strong>Calidad:</strong> ${q?.score ?? '—'}/100 · ${mockBadge}
      </div>
      <button type="button" class="btn sm primary block" data-inspect-run="${escapeHtml(r.runId)}">
        Inspeccionar registro completo
      </button>
    </div>
  `;
}

// ── Leaflet Renderer ──────────────────────────────────────────

function ensureLeafletInitialized() {
  const L = window.L;
  if (!L) return null;

  if (!state.map.leafletMap) {
    const map = L.map(dom.leafletDiv, { zoomControl: true }).setView([-53.1638, -70.9171], 13);
    state.map.overlayGroup = L.layerGroup().addTo(map);
    state.map.leafletMap = map;

    map.on('popupopen', ev => {
      const node = ev.popup?.getElement();
      if (!node) return;
      const btn = node.querySelector('[data-inspect-run]');
      if (btn) {
        btn.addEventListener('click', () => {
          const runId = btn.getAttribute('data-inspect-run');
          if (runId) openInspectorById(runId);
        });
      }
    });
  }

  const targetBasemap = state.map.basemap === 'esri' ? 'esri' : 'osm';
  if (!state.map.tileLayer || state.map.tileLayer._sampluxKey !== targetBasemap) {
    if (state.map.tileLayer) {
      state.map.leafletMap.removeLayer(state.map.tileLayer);
    }
    const url = targetBasemap === 'esri'
      ? 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
      : 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
    const attribution = targetBasemap === 'esri'
      ? 'Tiles &copy; Esri'
      : '&copy; OpenStreetMap contributors';
    const layer = L.tileLayer(url, { maxZoom: 19, attribution });
    layer._sampluxKey = targetBasemap;
    layer.addTo(state.map.leafletMap);
    state.map.tileLayer = layer;
  }

  return state.map.leafletMap;
}

function renderLeafletMap({ fit = false } = {}) {
  const map = ensureLeafletInitialized();
  const L = window.L;
  if (!map || !L) return;

  const group = state.map.overlayGroup;
  group.clearLayers();

  const boundsPts = [];

  for (const r of state.filteredRuns) {
    const color = getRunMarkerColor(r);
    const fix = getPrimaryFix(r);
    const crumbs = getBreadcrumbs(r);

    if (state.map.showBreadcrumbs && crumbs.length >= 2) {
      const latlngs = crumbs.map(pt => [pt.lat, pt.lon]);
      L.polyline(latlngs, {
        color,
        weight: 2.5,
        opacity: 0.75,
        dashArray: '5 5'
      }).addTo(group);
      for (const ll of latlngs) boundsPts.push(ll);
    }

    if (fix) {
      boundsPts.push([fix.lat, fix.lon]);

      if (state.map.showAccuracy && fix.accuracyM != null && fix.accuracyM > 0) {
        L.circle([fix.lat, fix.lon], {
          radius: fix.accuracyM,
          color,
          weight: 1.5,
          opacity: 0.65,
          fillColor: color,
          fillOpacity: 0.14
        }).addTo(group);
      }

      const marker = L.circleMarker([fix.lat, fix.lon], {
        radius: 7,
        color: fix.isMock ? '#000000' : '#ffffff',
        weight: fix.isMock ? 2.5 : 2,
        fillColor: color,
        fillOpacity: 0.95
      });
      marker.bindPopup(buildPopupHtml(r), { maxWidth: 300 });
      marker.addTo(group);
    }
  }

  if (state.activeTab === 'map') {
    setTimeout(() => map.invalidateSize(), 30);
  }

  if (fit && boundsPts.length > 0) {
    const bounds = L.latLngBounds(boundsPts);
    if (boundsPts.length === 1) {
      map.setView(boundsPts[0], 16);
    } else {
      map.fitBounds(bounds.pad(0.18), { maxZoom: 18 });
    }
    state.map.leafletBoundsFittedOnce = true;
  }
}

// ── 100% Offline HTML5 Canvas Geo-Plot Renderer ───────────────

function clampLat(lat) {
  return Math.max(-85, Math.min(85, lat));
}

function latLonToMerc(lat, lon) {
  const cLat = clampLat(lat);
  const x = (lon + 180) / 360;
  const sinLat = Math.sin((cLat * Math.PI) / 180);
  const y = 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI);
  return { x, y };
}

function mercToLatLon(x, y) {
  const lon = x * 360 - 180;
  const n = Math.PI - 2 * Math.PI * y;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lon };
}

function getCanvasSize() {
  const rect = dom.mapContainer.getBoundingClientRect();
  return {
    w: Math.max(300, Math.round(rect.width || 800)),
    h: Math.max(260, Math.round(rect.height || 470))
  };
}

function fitCanvasToPoints() {
  const allPts = [];
  for (const r of state.filteredRuns) {
    const fix = getPrimaryFix(r);
    if (fix) allPts.push(fix);
    for (const b of getBreadcrumbs(r)) allPts.push(b);
  }

  if (!allPts.length) {
    const fallback = latLonToMerc(-53.1638, -70.9171);
    state.map.canvasView = { centerX: fallback.x, centerY: fallback.y, zoom: 13, initialized: true };
    return;
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of allPts) {
    const m = latLonToMerc(p.lat, p.lon);
    if (m.x < minX) minX = m.x;
    if (m.x > maxX) maxX = m.x;
    if (m.y < minY) minY = m.y;
    if (m.y > maxY) maxY = m.y;
  }

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const spanX = maxX - minX;
  const spanY = maxY - minY;

  let zoom = 16.5;
  if (spanX > 1e-7 || spanY > 1e-7) {
    const { w, h } = getCanvasSize();
    const targetW = w * 0.72;
    const targetH = h * 0.72;
    const scaleX = spanX > 1e-9 ? targetW / spanX : Infinity;
    const scaleY = spanY > 1e-9 ? targetH / spanY : Infinity;
    const worldScale = Math.min(scaleX, scaleY);
    zoom = Math.max(2, Math.min(18.5, Math.log2(worldScale / 256)));
  }

  state.map.canvasView = { centerX, centerY, zoom, initialized: true };
}

function mercToScreen(mx, my, w, h) {
  const { centerX, centerY, zoom } = state.map.canvasView;
  const worldScale = 256 * (2 ** zoom);
  return {
    sx: w / 2 + (mx - centerX) * worldScale,
    sy: h / 2 + (my - centerY) * worldScale
  };
}

function chooseNiceStepDeg(spanDeg) {
  const steps = [0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20];
  const target = spanDeg / 5;
  for (const s of steps) {
    if (s >= target) return s;
  }
  return 20;
}

function chooseScaleBarMeters(metersPerPx) {
  const nice = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 25000, 50000, 100000];
  const targetM = metersPerPx * 95;
  let best = nice[0];
  for (const m of nice) {
    if (m <= targetM * 1.35) best = m;
  }
  return best;
}

function drawOfflineCanvas() {
  const canvas = dom.offlineCanvas;
  if (!canvas || canvas.classList.contains('hidden')) return;

  const { w, h } = getCanvasSize();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);

  // Dark tactical background
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, w, h);

  const { centerX, centerY, zoom } = state.map.canvasView;
  const worldScale = 256 * (2 ** zoom);
  const topLeft = mercToLatLon(centerX - (w / 2) / worldScale, centerY - (h / 2) / worldScale);
  const botRight = mercToLatLon(centerX + (w / 2) / worldScale, centerY + (h / 2) / worldScale);
  const centerGeo = mercToLatLon(centerX, centerY);

  // Graticule grid
  const latSpan = Math.max(0.0005, Math.abs(topLeft.lat - botRight.lat));
  const lonSpan = Math.max(0.0005, Math.abs(botRight.lon - topLeft.lon));
  const stepLat = chooseNiceStepDeg(latSpan);
  const stepLon = chooseNiceStepDeg(lonSpan);
  const decLat = stepLat < 0.01 ? 4 : stepLat < 0.1 ? 3 : 2;
  const decLon = stepLon < 0.01 ? 4 : stepLon < 0.1 ? 3 : 2;

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';

  const minLonLine = Math.floor(topLeft.lon / stepLon) * stepLon;
  for (let lon = minLonLine; lon <= botRight.lon + stepLon; lon += stepLon) {
    const m = latLonToMerc(centerGeo.lat, lon);
    const { sx } = mercToScreen(m.x, m.y, w, h);
    if (sx < 0 || sx > w) continue;
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, h);
    ctx.stroke();
    ctx.fillText(`${lon.toFixed(decLon)}°`, sx + 3, 12);
  }

  const minLatLine = Math.floor(botRight.lat / stepLat) * stepLat;
  for (let lat = minLatLine; lat <= topLeft.lat + stepLat; lat += stepLat) {
    const m = latLonToMerc(lat, centerGeo.lon);
    const { sy } = mercToScreen(m.x, m.y, w, h);
    if (sy < 16 || sy > h - 16) continue;
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(w, sy);
    ctx.stroke();
    ctx.fillText(`${lat.toFixed(decLat)}°`, 6, sy - 3);
  }

  const metersPerPxCenter = (EARTH_CIRCUMFERENCE_M * Math.cos((centerGeo.lat * Math.PI) / 180)) / worldScale;
  const hitTargets = [];

  // 1. Breadcrumb tracks
  if (state.map.showBreadcrumbs) {
    for (const r of state.filteredRuns) {
      const crumbs = getBreadcrumbs(r);
      if (crumbs.length < 2) continue;
      const color = getRunMarkerColor(r);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.globalAlpha = 0.8;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      crumbs.forEach((pt, idx) => {
        const m = latLonToMerc(pt.lat, pt.lon);
        const { sx, sy } = mercToScreen(m.x, m.y, w, h);
        if (idx === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.stroke();
      ctx.restore();
    }
  }

  // 2. Accuracy circles
  if (state.map.showAccuracy) {
    for (const r of state.filteredRuns) {
      const fix = getPrimaryFix(r);
      if (!fix || fix.accuracyM == null || fix.accuracyM <= 0) continue;
      const color = getRunMarkerColor(r);
      const m = latLonToMerc(fix.lat, fix.lon);
      const { sx, sy } = mercToScreen(m.x, m.y, w, h);
      const mpp = (EARTH_CIRCUMFERENCE_M * Math.cos((fix.lat * Math.PI) / 180)) / worldScale;
      const radPx = Math.max(2, fix.accuracyM / Math.max(0.01, mpp));

      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, radPx, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.14;
      ctx.fill();
      ctx.globalAlpha = 0.65;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.restore();
    }
  }

  // 3. Primary fix markers
  for (const r of state.filteredRuns) {
    const fix = getPrimaryFix(r);
    if (!fix) continue;
    const color = getRunMarkerColor(r);
    const m = latLonToMerc(fix.lat, fix.lon);
    const { sx, sy } = mercToScreen(m.x, m.y, w, h);
    const isSel = state.map.canvasSelectedRunId === r.runId;
    const isHov = state.map.canvasHoveredRunId === r.runId;
    const radius = isSel ? 9 : isHov ? 8 : 6.5;

    ctx.save();
    ctx.beginPath();
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = fix.isMock || isSel ? 2.5 : 1.75;
    ctx.strokeStyle = fix.isMock ? '#fef08a' : '#ffffff';
    ctx.stroke();

    if (fix.isMock) {
      ctx.strokeStyle = '#dc2626';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sx - 4, sy - 4);
      ctx.lineTo(sx + 4, sy + 4);
      ctx.moveTo(sx + 4, sy - 4);
      ctx.lineTo(sx - 4, sy + 4);
      ctx.stroke();
    }

    if (zoom >= 15 || isSel || isHov) {
      ctx.font = 'bold 11px system-ui, sans-serif';
      const lbl = getDeviceLabel(r).slice(0, 18);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
      const tw = ctx.measureText(lbl).width + 8;
      ctx.fillRect(sx + 9, sy - 9, tw, 17);
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(lbl, sx + 13, sy + 3);
    }
    ctx.restore();

    hitTargets.push({ run: r, sx, sy, radius: radius + 7 });
  }

  state.map.canvasHitTargets = hitTargets;

  // Empty state overlay
  const geoRunsCount = hitTargets.length;
  if (geoRunsCount === 0) {
    ctx.save();
    ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
    ctx.fillRect(w / 2 - 170, h / 2 - 34, 340, 68);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.4)';
    ctx.strokeRect(w / 2 - 170, h / 2 - 34, 340, 68);
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Sin puntos GNSS georreferenciados en el filtro actual', w / 2, h / 2 - 4);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '11.5px system-ui, sans-serif';
    ctx.fillText('Carga un ZIP/JSON, sincroniza Firebase o ajusta los filtros.', w / 2, h / 2 + 16);
    ctx.restore();
  }

  // Metric Scale Bar (bottom right)
  const scaleM = chooseScaleBarMeters(Math.max(0.01, metersPerPxCenter));
  const scalePx = Math.max(24, scaleM / Math.max(0.01, metersPerPxCenter));
  const sbX = w - scalePx - 16;
  const sbY = h - 18;
  const scaleLabel = scaleM >= 1000 ? `${scaleM / 1000} km` : `${scaleM} m`;

  ctx.save();
  ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.fillRect(sbX - 8, sbY - 20, scalePx + 16, 28);
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(sbX, sbY - 5);
  ctx.lineTo(sbX, sbY);
  ctx.lineTo(sbX + scalePx, sbY);
  ctx.lineTo(sbX + scalePx, sbY - 5);
  ctx.stroke();
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 11px ui-monospace, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.fillText(scaleLabel, sbX + scalePx / 2, sbY - 6);
  ctx.restore();

  ctx.restore();
}

function showCanvasPopupForRun(r) {
  if (!r) {
    state.map.canvasSelectedRunId = null;
    dom.canvasPopup.classList.add('hidden');
    drawOfflineCanvas();
    return;
  }
  state.map.canvasSelectedRunId = r.runId;
  dom.canvasPopup.innerHTML = `
    <div style="display:flex;justify-content:flex-end;">
      <button type="button" id="btn-close-canvas-popup" class="btn sm" style="min-height:24px;padding:2px 8px;font-size:11px;">✕</button>
    </div>
    ${buildPopupHtml(r)}
  `;
  dom.canvasPopup.classList.remove('hidden');

  const closeBtn = dom.canvasPopup.querySelector('#btn-close-canvas-popup');
  if (closeBtn) closeBtn.addEventListener('click', () => showCanvasPopupForRun(null));
  const inspBtn = dom.canvasPopup.querySelector('[data-inspect-run]');
  if (inspBtn) inspBtn.addEventListener('click', () => openInspectorById(r.runId));

  drawOfflineCanvas();
}

function setupCanvasInteractions() {
  const canvas = dom.offlineCanvas;
  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let startCenterX = 0;
  let startCenterY = 0;

  const findHit = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let closest = null;
    let bestD = Infinity;
    for (const t of state.map.canvasHitTargets) {
      const d = Math.hypot(x - t.sx, y - t.sy);
      if (d <= t.radius && d < bestD) {
        bestD = d;
        closest = t.run;
      }
    }
    return { hit: closest, x, y };
  };

  canvas.addEventListener('pointerdown', e => {
    dragging = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    startCenterX = state.map.canvasView.centerX;
    startCenterY = state.map.canvasView.centerY;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
  });

  canvas.addEventListener('pointermove', e => {
    if (dragging) {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.hypot(dx, dy) > 4) moved = true;
      const worldScale = 256 * (2 ** state.map.canvasView.zoom);
      state.map.canvasView.centerX = startCenterX - dx / worldScale;
      state.map.canvasView.centerY = startCenterY - dy / worldScale;
      dom.canvasTooltip.classList.add('hidden');
      drawOfflineCanvas();
      return;
    }

    const { hit, x, y } = findHit(e.clientX, e.clientY);
    if (hit) {
      canvas.style.cursor = 'pointer';
      if (state.map.canvasHoveredRunId !== hit.runId) {
        state.map.canvasHoveredRunId = hit.runId;
        drawOfflineCanvas();
      }
      const fix = getPrimaryFix(hit);
      dom.canvasTooltip.textContent = `${getDeviceLabel(hit)} · ±${fmtNum(fix?.accuracyM, 1)} m · Q:${getQuality(hit)?.score ?? '—'}`;
      dom.canvasTooltip.style.left = `${Math.min(x + 12, canvas.clientWidth - 180)}px`;
      dom.canvasTooltip.style.top = `${Math.max(8, y - 28)}px`;
      dom.canvasTooltip.classList.remove('hidden');
    } else {
      canvas.style.cursor = 'grab';
      if (state.map.canvasHoveredRunId !== null) {
        state.map.canvasHoveredRunId = null;
        drawOfflineCanvas();
      }
      dom.canvasTooltip.classList.add('hidden');
    }
  });

  const endPointer = e => {
    if (!dragging) return;
    dragging = false;
    try { canvas.releasePointerCapture(e.pointerId); } catch {}
    if (!moved) {
      const { hit } = findHit(e.clientX, e.clientY);
      showCanvasPopupForRun(hit);
    }
  };

  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('pointerleave', () => {
    dom.canvasTooltip.classList.add('hidden');
  });

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 0.6 : -0.6;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const { w, h } = getCanvasSize();

    const oldScale = 256 * (2 ** state.map.canvasView.zoom);
    const worldX = state.map.canvasView.centerX + (mx - w / 2) / oldScale;
    const worldY = state.map.canvasView.centerY + (my - h / 2) / oldScale;

    const nextZoom = Math.max(2, Math.min(19.5, state.map.canvasView.zoom + factor));
    const newScale = 256 * (2 ** nextZoom);

    state.map.canvasView.zoom = nextZoom;
    state.map.canvasView.centerX = worldX - (mx - w / 2) / newScale;
    state.map.canvasView.centerY = worldY - (my - h / 2) / newScale;
    drawOfflineCanvas();
  }, { passive: false });

  dom.btnCanvasZoomIn.addEventListener('click', () => {
    state.map.canvasView.zoom = Math.min(19.5, state.map.canvasView.zoom + 1);
    drawOfflineCanvas();
  });
  dom.btnCanvasZoomOut.addEventListener('click', () => {
    state.map.canvasView.zoom = Math.max(2, state.map.canvasView.zoom - 1);
    drawOfflineCanvas();
  });

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (state.map.effectiveMode === 'canvas' && state.activeTab === 'map') {
        drawOfflineCanvas();
      }
    });
    ro.observe(dom.mapContainer);
  }
}

function fitActiveMapToPoints() {
  if (state.map.effectiveMode === 'canvas') {
    fitCanvasToPoints();
    drawOfflineCanvas();
  } else {
    state.map.leafletBoundsFittedOnce = false;
    renderLeafletMap({ fit: true });
  }
}

// ── Tab 2: Multi-Device Comparison ────────────────────────────

function renderDevicesComparison() {
  const runs = state.filteredRuns;
  const groups = new Map();

  for (const r of runs) {
    const devId = getDeviceId(r);
    if (!groups.has(devId)) groups.set(devId, []);
    groups.get(devId).push(r);
  }

  if (!groups.size) {
    dom.devicesSummaryNote.textContent = '0 dispositivos en el filtro actual.';
    dom.devicesTableBody.innerHTML = '<tr><td colspan="12" class="small">Sin registros para comparar.</td></tr>';
    dom.sensorMatrixBody.innerHTML = '<tr><td colspan="11" class="small">Sin registros para evaluar capacidades.</td></tr>';
    dom.chartAccBars.innerHTML = '<div class="small">Sin datos GNSS.</div>';
    dom.chartRtBars.innerHTML = '<div class="small">Sin datos cognitivos de RT.</div>';
    return;
  }

  dom.devicesSummaryNote.textContent = `${groups.size} dispositivo(s) · ${runs.length} corrida(s)`;

  const deviceStats = [];

  for (const [devId, list] of groups.entries()) {
    const rep = list[0];
    const label = getDeviceLabel(rep);
    const plat = getPlatformLabel(rep);
    const model = rep?.device?.model || rep?.deviceInfo?.uaData?.model || '—';
    const os = rep?.device?.os
      ? `${rep.device.os}${rep.device.osVersion ? ' ' + rep.device.osVersion : ''}`
      : (rep?.deviceInfo?.uaData?.platform || '—');

    const fixes = list.map(getPrimaryFix).filter(Boolean);
    const accs = fixes.map(fx => fx.accuracyM).filter(v => v != null && Number.isFinite(v));
    const ttffs = list.map(r => r?.gnss?.ttffMs).filter(v => v != null && Number.isFinite(v));
    const sats = list.map(r => r?.gnss?.satellites?.usedInFix).filter(v => v != null && Number.isFinite(v));
    const mockCount = list.filter(r => getPrimaryFix(r)?.isMock || getTrackAnalysis(r)?.anyMockFlag).length;

    const rts = list.map(r => getRtSummary(r)).filter(Boolean);
    const rtMsList = rts.map(x => x.meanMs).filter(v => v != null && Number.isFinite(v));
    const rtUsList = rts.map(x => x.hwUs).filter(v => v != null && Number.isFinite(v));
    const qualities = list.map(r => getQuality(r)?.score).filter(v => v != null && Number.isFinite(v));

    const devAudit = state.chainAudit?.devices?.[devId];
    const chainOk = devAudit ? devAudit.ok : false;

    const sensorSummaries = list.map(extractSensorSummary);
    const caps = {
      gnss: fixes.length > 0,
      sats: sats.length > 0 || list.some(r => r?.gnss?.satellites?.inView != null),
      imu: sensorSummaries.some(s => s.posture != null || s.pitchDeg != null || s.stabilityScore != null),
      baro: sensorSummaries.some(s => s.hasBarometer || s.pressureHpa != null),
      compass: sensorSummaries.some(s => s.hasMagnetometer || s.compassDeg != null),
      prox: sensorSummaries.some(s => s.hasProximity || s.proximityCm != null),
      lux: sensorSummaries.some(s => s.ambientLux != null),
      noise: sensorSummaries.some(s => s.ambientDbMean != null || s.ambientDbPeak != null),
      battery: sensorSummaries.some(s => s.batteryPct != null || s.batteryTempC != null),
      ndk: list.some(hasCppNdk)
    };

    deviceStats.push({
      devId,
      label,
      color: getDeviceColor(devId),
      plat,
      modelOs: `${model} / ${os}`,
      count: list.length,
      geoCount: fixes.length,
      medAcc: median(accs),
      p95Acc: percentile(accs, 95),
      medTtff: median(ttffs),
      medSats: median(sats),
      mockCount,
      medRtMs: median(rtMsList),
      medRtUs: median(rtUsList),
      medQual: median(qualities),
      chainOk,
      caps
    });
  }

  deviceStats.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  dom.devicesTableBody.innerHTML = deviceStats.map(d => {
    const accTxt = d.medAcc != null
      ? `${fmtNum(d.medAcc, 1)} / ${fmtNum(d.p95Acc, 1)}`
      : '—';
    const rtTxt = d.medRtMs != null
      ? `${fmtInt(d.medRtMs)} ms${d.medRtUs != null ? ` (${fmtInt(d.medRtUs)} µs)` : ''}`
      : (d.medRtUs != null ? `${fmtInt(d.medRtUs)} µs` : '—');
    const chainPill = d.chainOk
      ? '<span class="pill ok">OK</span>'
      : '<span class="pill err">Rota</span>';

    return `
      <tr>
        <td>
          <div class="row" style="gap:6px;flex-wrap:nowrap;">
            <span class="legend-swatch" style="background:${escapeHtml(d.color)};"></span>
            <div>
              <div style="font-weight:700;">${escapeHtml(d.label)}</div>
              <div class="mono small">${escapeHtml(d.devId)}</div>
            </div>
          </div>
        </td>
        <td><span class="pill ${d.plat === 'Android APK' ? 'ok' : 'info'}">${escapeHtml(d.plat)}</span></td>
        <td>${escapeHtml(d.modelOs)}</td>
        <td><strong>${d.count}</strong></td>
        <td>${d.geoCount}</td>
        <td class="mono">${escapeHtml(accTxt)}</td>
        <td class="mono">${d.medTtff != null ? `${fmtInt(d.medTtff)}` : '—'}</td>
        <td class="mono">${d.medSats != null ? fmtNum(d.medSats, 1) : '—'}</td>
        <td>${d.mockCount > 0 ? `<span class="pill err">${d.mockCount}</span>` : '<span class="small">0</span>'}</td>
        <td class="mono">${escapeHtml(rtTxt)}</td>
        <td><strong>${d.medQual != null ? `${fmtInt(d.medQual)}/100` : '—'}</strong></td>
        <td>${chainPill}</td>
      </tr>
    `;
  }).join('');

  const chkCell = ok => ok
    ? '<td class="matrix-ok" style="text-align:center;">✓</td>'
    : '<td class="matrix-no" style="text-align:center;">—</td>';

  dom.sensorMatrixBody.innerHTML = deviceStats.map(d => `
    <tr>
      <td><strong>${escapeHtml(d.label)}</strong></td>
      ${chkCell(d.caps.gnss)}
      ${chkCell(d.caps.sats)}
      ${chkCell(d.caps.imu)}
      ${chkCell(d.caps.baro)}
      ${chkCell(d.caps.compass)}
      ${chkCell(d.caps.prox)}
      ${chkCell(d.caps.lux)}
      ${chkCell(d.caps.noise)}
      ${chkCell(d.caps.battery)}
      ${chkCell(d.caps.ndk)}
    </tr>
  `).join('');

  // Bar charts
  const accList = deviceStats.filter(d => d.medAcc != null);
  const maxAcc = Math.max(1, ...accList.map(d => d.medAcc));
  dom.chartAccBars.innerHTML = accList.length
    ? accList.map(d => {
      const pct = Math.max(4, Math.min(100, (d.medAcc / maxAcc) * 100));
      return `
        <div class="bar-row bar-row-wide">
          <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;" title="${escapeHtml(d.label)}">${escapeHtml(d.label)}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%;background:${escapeHtml(d.color)};"></div></div>
          <div class="mono" style="text-align:right;">${fmtNum(d.medAcc, 1)} m</div>
        </div>
      `;
    }).join('')
    : '<div class="small">Sin mediciones GNSS en el filtro actual.</div>';

  const rtList = deviceStats.filter(d => d.medRtMs != null);
  const maxRt = Math.max(1, ...rtList.map(d => d.medRtMs));
  dom.chartRtBars.innerHTML = rtList.length
    ? rtList.map(d => {
      const pct = Math.max(4, Math.min(100, (d.medRtMs / maxRt) * 100));
      return `
        <div class="bar-row bar-row-wide">
          <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;" title="${escapeHtml(d.label)}">${escapeHtml(d.label)}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%;background:${escapeHtml(d.color)};"></div></div>
          <div class="mono" style="text-align:right;">${fmtInt(d.medRtMs)} ms</div>
        </div>
      `;
    }).join('')
    : '<div class="small">Sin tareas de tiempo de reacción (RT) en el filtro actual.</div>';
}

// ── Tab 3: Sortable Records Table ─────────────────────────────

function sortKeyVal(r, key) {
  if (key === 'createdAt') return String(r.createdAt || '');
  if (key === 'device') return getDeviceLabel(r).toLowerCase();
  if (key === 'platform') return getPlatformLabel(r);
  if (key === 'site') return `${getSiteTag(r)} ${getConditionTag(r)}`.toLowerCase();
  if (key === 'accuracy') return getPrimaryFix(r)?.accuracyM ?? 9e9;
  if (key === 'quality') return getQuality(r)?.score ?? -1;
  if (key === 'rt') return getRtSummary(r)?.meanMs ?? 9e9;
  if (key === 'chainSeq') return r?.integrity?.seq ?? -1;
  if (key === 'source') return getRunSource(r);
  return String(r.runId || '');
}

function renderRecordsTable() {
  const { key, dir } = state.sort;
  const mult = dir === 'asc' ? 1 : -1;

  const sorted = [...state.filteredRuns].sort((a, b) => {
    const va = sortKeyVal(a, key);
    const vb = sortKeyVal(b, key);
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * mult;
    return String(va).localeCompare(String(vb)) * mult;
  });

  dom.sortableHeaders.forEach(th => {
    const k = th.getAttribute('data-sort');
    const base = th.dataset.baseLabel || th.textContent.replace(/[▲▼]\s*$/, '').trim();
    th.dataset.baseLabel = base;
    th.textContent = k === key ? `${base} ${dir === 'asc' ? '▲' : '▼'}` : base;
  });

  if (!sorted.length) {
    dom.recordsTableBody.innerHTML = '<tr><td colspan="9" class="small">No hay registros que coincidan con los filtros.</td></tr>';
    return;
  }

  dom.recordsTableBody.innerHTML = sorted.map(r => {
    const fix = getPrimaryFix(r);
    const q = getQuality(r);
    const rt = getRtSummary(r);
    const src = getRunSource(r);
    const site = getSiteTag(r) || '—';
    const cond = getConditionTag(r);
    const seq = r?.integrity?.seq;
    const hash = r?.integrity?.recordHash;
    const broken = isRunChainBroken(r, state.chainAudit);
    const selectedCls = state.selectedRunId === r.runId ? 'selected-row' : '';

    const gpsCell = fix
      ? `<div class="mono">${fix.lat.toFixed(5)}, ${fix.lon.toFixed(5)}</div>
         <div class="small">±${fmtNum(fix.accuracyM, 1)} m ${fix.isMock ? '<span class="pill err">MOCK</span>' : ''}</div>`
      : '<span class="small">Sin GPS</span>';

    const qTone = (q?.score ?? 0) >= 80 ? 'ok' : (q?.score ?? 0) >= 60 ? 'warn' : 'err';
    const chainCell = seq != null
      ? `<span class="pill ${broken ? 'err' : 'ok'}">#${seq}</span> <span class="mono small">${escapeHtml(String(hash || '').slice(0, 8))}</span>`
      : '<span class="pill warn">Sin cadena</span>';
    const srcPill = src === 'firebase'
      ? '<span class="pill info">Firebase</span>'
      : src === 'import'
        ? '<span class="pill warn">Import</span>'
        : '<span class="pill">Local</span>';

    return `
      <tr class="clickable ${selectedCls}" data-run-row="${escapeHtml(r.runId)}">
        <td class="mono">${escapeHtml(fmtDateTime(r.createdAt))}</td>
        <td><strong>${escapeHtml(getDeviceLabel(r))}</strong></td>
        <td>${escapeHtml(getPlatformLabel(r))}</td>
        <td>${escapeHtml(site)}${cond ? `<div class="small">${escapeHtml(cond)}</div>` : ''}</td>
        <td>${gpsCell}</td>
        <td><span class="pill ${qTone}">${q?.score ?? '—'}/100</span></td>
        <td class="mono">${rt?.meanMs != null ? `${fmtInt(rt.meanMs)} ms` : '—'}</td>
        <td>${chainCell}</td>
        <td>${srcPill}</td>
      </tr>
    `;
  }).join('');
}

// ── Run Inspector Drawer ──────────────────────────────────────

function openInspectorById(runId) {
  const run = state.runsById.get(runId);
  if (!run) return;
  state.selectedRunId = runId;
  renderRecordsTable();
  renderInspector(run);
  dom.inspectorDrawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function closeInspector() {
  state.selectedRunId = null;
  dom.inspectorDrawer.classList.add('hidden');
  dom.inspectorDrawer.innerHTML = '';
  renderRecordsTable();
}

function kv(label, value, mono = false) {
  return `
    <div class="kv-item">
      <div class="k">${escapeHtml(label)}</div>
      <div class="v ${mono ? 'mono' : ''}">${value}</div>
    </div>
  `;
}

function renderSlikSparklineSvg(trace) {
  const pts = Array.isArray(trace) ? trace.filter(p => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))) : [];
  if (pts.length < 2) {
    return '<div class="small" style="padding:10px;text-align:center;">Traza insuficiente (&lt; 2 puntos)</div>';
  }
  const W = 280;
  const H = 84;
  const padX = 10;
  const padY = 10;
  const t0 = Number(pts[0][0]);
  const tMax = Math.max(t0 + 1, Number(pts[pts.length - 1][0]));

  const coords = pts.map(([t, v]) => {
    const nx = (Number(t) - t0) / (tMax - t0);
    const ny = Math.max(0, Math.min(100, Number(v))) / 100;
    const x = padX + nx * (W - padX * 2);
    const y = H - padY - ny * (H - padY * 2);
    return [x, y];
  });

  const polylinePts = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const [sx, sy] = coords[0];
  const [ex, ey] = coords[coords.length - 1];

  return `
    <svg class="slik-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Traza cinética SLIK">
      <line x1="${padX}" y1="${H / 2}" x2="${W - padX}" y2="${H / 2}" stroke="#cbd5e1" stroke-dasharray="3 3" stroke-width="1" />
      <line x1="${padX}" y1="${padY}" x2="${W - padX}" y2="${padY}" stroke="#e2e8f0" stroke-width="1" />
      <line x1="${padX}" y1="${H - padY}" x2="${W - padX}" y2="${H - padY}" stroke="#e2e8f0" stroke-width="1" />
      <polyline fill="none" stroke="#1d4ed8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${polylinePts}" />
      <circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="3.2" fill="#16a34a" />
      <circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="3.6" fill="#0f172a" />
    </svg>
  `;
}

function formatConstellations(constellations) {
  if (!constellations) return '—';
  if (typeof constellations === 'string') return escapeHtml(constellations);
  if (Array.isArray(constellations)) return escapeHtml(constellations.join(', ') || '—');
  if (typeof constellations === 'object') {
    const entries = Object.entries(constellations).map(([k, v]) => `${k}: ${v}`);
    return escapeHtml(entries.join(', ') || '—');
  }
  return '—';
}

function renderInspector(r) {
  const q = getQuality(r);
  const fix = getPrimaryFix(r);
  const webComp = normalizePoint(r?.gnss?.webComparisonFix);
  const track = getTrackAnalysis(r);
  const sats = r?.gnss?.satellites;
  const sens = extractSensorSummary(r);
  const rt = getRtSummary(r);
  const stroop = getStroopSummary(r);
  const gonogo = getGonogoSummary(r);
  const slikItems = extractSlikItems(r);
  const pd = r?.paradata || {};
  const integ = r?.integrity || {};

  let webVsNativeDelta = '—';
  if (fix && webComp) {
    const dM = haversineM(fix.lat, fix.lon, webComp.lat, webComp.lon);
    const accDelta = (fix.accuracyM != null && webComp.accuracyM != null)
      ? `${fmtNum(webComp.accuracyM - fix.accuracyM, 1)} m dif. acc`
      : '';
    webVsNativeDelta = `${Number.isFinite(dM) ? `${fmtNum(dM, 2)} m` : '—'} ${accDelta ? `(${accDelta})` : ''}`;
  } else if (r?.gnss?.webVsNativeDelta != null) {
    webVsNativeDelta = `${fmtNum(r.gnss.webVsNativeDelta, 2)} m`;
  }

  const qTone = q.score >= 80 ? 'ok' : q.score >= 60 ? 'warn' : 'err';
  const flagsHtml = (q.flags && q.flags.length)
    ? q.flags.map(fl => `<span class="pill warn">${escapeHtml(fl)}</span>`).join('')
    : '<span class="pill ok">Sin alertas</span>';

  const answersEntries = Object.entries(r?.scale?.answers || {})
    .filter(([k]) => !k.startsWith('_lab_'));
  const itemTimes = r?.scale?.itemTimes || pd.itemTimes || {};

  const answersHtml = answersEntries.length
    ? `<div class="kv-list">${answersEntries.map(([k, v]) => {
      const tMs = itemTimes[k] != null ? ` · ${fmtInt(itemTimes[k])} ms` : '';
      return kv(`${k}${tMs}`, escapeHtml(typeof v === 'object' ? JSON.stringify(v) : String(v)), true);
    }).join('')}</div>`
    : '<div class="small">Sin respuestas Likert/escala registradas.</div>';

  const slikHtml = slikItems.length
    ? `<div class="grid-2 mt-8">${slikItems.map(item => `
        <div class="slik-card">
          <div class="between" style="margin-bottom:6px;">
            <strong class="mono">${escapeHtml(item.id || 'slik')}</strong>
            <span class="pill dark">Valor: ${item.value ?? '—'}</span>
          </div>
          ${renderSlikSparklineSvg(item.trace)}
          <div class="small mono mt-8">
            Reversals: ${item.reversals ?? 0} · Hesitación: ${item.hesitationBeforeMoveMs ?? '—'} ms ·
            Arrastre: ${item.dragDurationMs ?? '—'} ms · Vel. máx: ${item.maxVelocity ?? '—'} ·
            Recorrido: ${item.pathLength ?? '—'} · Presión: ${item.finalPressure ?? '—'}
          </div>
        </div>
      `).join('')}</div>`
    : '<div class="small mt-8">Sin trazas SLIK registradas.</div>';

  const cogBlocks = [];
  if (rt) {
    cogBlocks.push(kv('RT Simple (ms)', `${fmtInt(rt.meanMs)} ms (med: ${fmtInt(rt.medianMs)} ms, n=${rt.nTrials ?? '—'})`, true));
    if (rt.hwUs != null || rt.jitterUs != null) {
      cogBlocks.push(kv('RT NDK C++17 (µs)', `rt_hw_us: ${rt.hwUs ?? '—'} µs · onset_jitter_us: ${rt.jitterUs ?? '—'} µs`, true));
    }
    if (rt.tapImpulseG != null) {
      cogBlocks.push(kv('Impulso toque (IMU)', `${fmtNum(rt.tapImpulseG, 3)} g`, true));
    }
  }
  if (stroop) {
    cogBlocks.push(kv('Stroop (ms / efecto)', `Cong: ${fmtInt(stroop.congruentMs)} · Incong: ${fmtInt(stroop.incongruentMs)} · Efecto: ${fmtInt(stroop.effectMs)} ms`, true));
    cogBlocks.push(kv('Stroop Precisión', `Cong: ${fmtNum(stroop.accCongruent, 1)}% · Incong: ${fmtNum(stroop.accIncongruent, 1)}%`, true));
    if (stroop.hwUs != null) {
      cogBlocks.push(kv('Stroop NDK (µs)', `rt_hw_us: ${stroop.hwUs} µs · jitter: ${stroop.jitterUs ?? '—'} µs`, true));
    }
  }
  if (gonogo) {
    cogBlocks.push(kv('Go/No-Go', `Hits: ${fmtNum(gonogo.hitRate, 1)}% · Falsas alarmas: ${fmtNum(gonogo.falseAlarmRate, 1)}% · RT Hits: ${fmtInt(gonogo.meanRtHitsMs)} ms`, true));
    if (gonogo.hwUs != null || gonogo.microflinches != null || gonogo.microflinchG != null) {
      cogBlocks.push(kv('Go/No-Go NDK (µs / IMU)', `rt_hw_us: ${gonogo.hwUs ?? '—'} µs · microflinches: ${gonogo.microflinches ?? '—'} (${gonogo.microflinchG != null ? fmtNum(gonogo.microflinchG, 3) + ' g' : '—'})`, true));
    }
  }

  const rawJson = JSON.stringify(r, null, 2);

  dom.inspectorDrawer.innerHTML = `
    <div class="between" style="padding-bottom:10px;border-bottom:1px solid var(--border);margin-bottom:12px;">
      <div>
        <div class="row">
          <strong style="font-size:16px;">🔎 Inspector: <span class="mono">${escapeHtml(r.runId)}</span></strong>
          <span class="pill ${getPlatform(r) === 'android_apk' ? 'ok' : 'info'}">${escapeHtml(getPlatformLabel(r))}</span>
          <span class="pill ${qTone}">Calidad ${q.score}/100 (${escapeHtml(q.tier)})</span>
        </div>
        <div class="small mt-8">
          <strong>Dispositivo:</strong> ${escapeHtml(getDeviceLabel(r))} (<span class="mono">${escapeHtml(getDeviceId(r))}</span>) ·
          <strong>Sitio:</strong> ${escapeHtml(getSiteTag(r) || '—')} ·
          <strong>Condición:</strong> ${escapeHtml(getConditionTag(r) || '—')} ·
          <strong>Fecha:</strong> ${escapeHtml(fmtDateTime(r.createdAt))}
        </div>
        <div class="row mt-8">${flagsHtml}</div>
      </div>
      <button id="btn-close-inspector" class="btn sm" type="button">✕ Cerrar</button>
    </div>

    <div class="grid-2">
      <div class="inspector-section">
        <h4>🛰️ GNSS &amp; Trayectoria</h4>
        <div class="kv-list">
          ${kv('Coordenadas (Lat, Lon)', fix ? `${fix.lat.toFixed(6)}, ${fix.lon.toFixed(6)}` : 'Sin GPS', true)}
          ${kv('Altitud / Precisión H / V', fix ? `${fmtNum(fix.altitudeM, 1)} m · ±${fmtNum(fix.accuracyM, 1)} m · V:±${fmtNum(fix.verticalAccuracyM, 1)} m` : '—', true)}
          ${kv('Velocidad / Proveedor', fix ? `${fmtNum(fix.speedMps, 2)} m/s · ${escapeHtml(fix.provider || r?.gnss?.source || '—')}` : '—', true)}
          ${kv('Mock GPS / TTFF', `${fix?.isMock ? '⚠️ SÍ (MOCK)' : 'No'} · TTFF: ${r?.gnss?.ttffMs != null ? fmtInt(r.gnss.ttffMs) + ' ms' : '—'}`, true)}
          ${kv('Satélites (uso / vista)', sats ? `${sats.usedInFix ?? '—'} / ${sats.inView ?? '—'}` : '—', true)}
          ${kv('Constelaciones', formatConstellations(sats?.constellations), true)}
          ${kv('Delta Web vs Nativo', escapeHtml(webVsNativeDelta), true)}
          ${kv('Análisis Track', `Fixes: ${track.fixCount} · Dist: ${fmtNum(track.totalDistanceM, 1)} m · Vel máx: ${fmtNum(track.maxImpliedSpeedMps, 1)} m/s · Cinemática: ${track.kinematicOk ? '✅ OK' : '⚠️ Anomalía'}`, true)}
        </div>
      </div>

      <div class="inspector-section">
        <h4>📡 Sensores &amp; Hardware</h4>
        <div class="kv-list">
          ${kv('Postura / Estabilidad', `${escapeHtml(sens.posture || '—')} · Score: ${sens.stabilityScore ?? '—'}`, true)}
          ${kv('Pitch / Roll', `${fmtNum(sens.pitchDeg, 1)}° / ${fmtNum(sens.rollDeg, 1)}°`, true)}
          ${kv('Barómetro (hPa / Alt)', `${fmtNum(sens.pressureHpa, 2)} hPa / ${fmtNum(sens.baroAltitudeM, 1)} m`, true)}
          ${kv('Brújula / Proximidad', `${fmtNum(sens.compassDeg, 1)}° / ${fmtNum(sens.proximityCm, 1)} cm`, true)}
          ${kv('Luz / Ruido dBA', `${fmtNum(sens.ambientLux, 1)} lx · ${fmtNum(sens.ambientDbMean, 1)} dBA (pico ${fmtNum(sens.ambientDbPeak, 1)})`, true)}
          ${kv('Batería / Temp / Térmico', `${sens.batteryPct != null ? sens.batteryPct + '%' : '—'} · ${fmtNum(sens.batteryTempC, 1)} °C · ${escapeHtml(sens.thermalStatus || '—')}`, true)}
          ${kv('Pantalla / Modelo / SO', `${sens.refreshHz != null ? sens.refreshHz + ' Hz' : '—'} · ${escapeHtml(r?.device?.model || '—')} · ${escapeHtml(r?.device?.os || '—')}`, true)}
        </div>
      </div>
    </div>

    <div class="inspector-section mt-12">
      <h4>🎚️ Escala Likert &amp; Cinética SLIK</h4>
      ${answersHtml}
      ${slikHtml}
    </div>

    <div class="grid-2 mt-12">
      <div class="inspector-section">
        <h4>⚡ Tareas Cognitivas</h4>
        ${cogBlocks.length ? `<div class="kv-list">${cogBlocks.join('')}</div>` : '<div class="small">Sin tareas cognitivas registradas.</div>'}
      </div>

      <div class="inspector-section">
        <h4>🔐 Integridad SHA-256 &amp; Paradata</h4>
        <div class="kv-list">
          ${kv('Seq / Estado', `${integ.seq ?? '—'} · ${isRunChainBroken(r, state.chainAudit) ? '⚠️ Rota' : '✅ Válida'}`, true)}
          ${kv('prevHash', escapeHtml(integ.prevHash || '—'), true)}
          ${kv('payloadHash', escapeHtml(integ.payloadHash || '—'), true)}
          ${kv('recordHash', escapeHtml(integ.recordHash || '—'), true)}
          ${kv('Clock Drift / Duración', `Drift: ${integ.clockDriftMs ?? '—'} ms · Wall: ${integ.wallDurationMs ?? '—'} ms · Mono: ${integ.monoDurationMs ?? '—'} ms`, true)}
          ${kv('Foco (Tab Hidden) / Miss-taps', `Oculta: ${pd.tabHiddenCount ?? 0}x (${fmtInt(pd.tabHiddenMs ?? 0)} ms) · Miss-taps: ${pd.missTapCount ?? 0}`, true)}
          ${kv('Rotación Real vs Teclado', `Rotaciones: ${pd.realOrientationChanges ?? pd.orientationChangeCount ?? 0} · Eventos teclado: ${pd.keyboardResizeEvents ?? pd.keyboardOpenCount ?? 0}`, true)}
        </div>
      </div>
    </div>

    <details class="mt-12">
      <summary style="cursor:pointer;font-weight:700;font-size:13px;">🧾 Ver JSON completo (Raw)</summary>
      <div class="row mt-8" style="justify-content:flex-end;">
        <button id="btn-copy-raw-json" class="btn sm" type="button">📋 Copiar JSON</button>
      </div>
      <pre class="code-box mt-8">${escapeHtml(rawJson)}</pre>
    </details>
  `;

  dom.inspectorDrawer.classList.remove('hidden');

  dom.inspectorDrawer.querySelector('#btn-close-inspector')?.addEventListener('click', closeInspector);
  const copyBtn = dom.inspectorDrawer.querySelector('#btn-copy-raw-json');
  copyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(rawJson);
      copyBtn.textContent = '✅ Copiado';
      setTimeout(() => { copyBtn.textContent = '📋 Copiar JSON'; }, 1600);
    } catch {
      copyBtn.textContent = '⚠️ Error al copiar';
    }
  });
}

// ── Tab 4: Integrity & Exports ────────────────────────────────

function renderIntegrityTab() {
  const audit = state.chainAudit;
  const runs = state.filteredRuns;
  dom.exportCountNote.textContent = `${runs.length} registro(s) listo(s) para exportar`;

  if (!audit || !runs.length) {
    dom.chainGlobalPill.className = 'pill';
    dom.chainGlobalPill.textContent = 'Sin registros';
    dom.chainTableBody.innerHTML = '<tr><td colspan="6" class="small">Sin registros para verificar cadena SHA-256.</td></tr>';
    return;
  }

  dom.chainGlobalPill.className = `pill ${audit.ok ? 'ok' : 'err'}`;
  dom.chainGlobalPill.textContent = audit.ok
    ? `✅ Cadena intacta (${audit.validCount}/${audit.totalRecords})`
    : `⚠️ ${audit.brokenCount} rotura(s) detectada(s)`;

  const rows = Object.entries(audit.devices).map(([devId, info]) => {
    const sampleRun = runs.find(r => getDeviceId(r) === devId);
    const label = sampleRun ? getDeviceLabel(sampleRun) : devId;
    const statusPill = info.ok
      ? (info.issues.length ? '<span class="pill warn">OK (Advertencias)</span>' : '<span class="pill ok">✅ Válida</span>')
      : '<span class="pill err">❌ Rota</span>';
    const issuesHtml = info.issues.length
      ? info.issues.map(i => `<div class="small"><strong>[${escapeHtml(i.severity)}]</strong> ${escapeHtml(i.message)}</div>`).join('')
      : '<span class="small">Sin anomalías</span>';

    return `
      <tr>
        <td><strong>${escapeHtml(label)}</strong><div class="mono small">${escapeHtml(devId)}</div></td>
        <td class="mono">${info.validCount}/${info.count}</td>
        <td class="mono">${info.headSeq != null ? `#${info.headSeq}` : '—'}</td>
        <td class="mono" title="${escapeHtml(info.headHash || '')}">${info.headHash ? escapeHtml(info.headHash.slice(0, 16) + '…') : '—'}</td>
        <td>${statusPill}</td>
        <td>${issuesHtml}</td>
      </tr>
    `;
  });

  dom.chainTableBody.innerHTML = rows.join('');
}

async function handleRunAdversarial() {
  dom.btnRunAdversarial.disabled = true;
  dom.adversarialSummary.textContent = 'Ejecutando 5 ataques sobre copias clonadas…';
  try {
    const report = await runAdversarialTamperTest(state.filteredRuns);
    dom.adversarialSummary.innerHTML = `
      <strong>Resultado:</strong> ${report.detectedCount}/${report.totalAttacks} ataques detectados
      (<span class="pill ${report.detectionRatePct === 100 ? 'ok' : 'err'}">${report.detectionRatePct}% detección</span>)
    `;
    dom.adversarialTableBody.innerHTML = report.results.map(res => {
      const detPill = res.detected
        ? '<span class="pill ok">✅ Detectado</span>'
        : '<span class="pill err">❌ No detectado</span>';
      const issTxt = res.issues.map(i => `${i.type}: ${i.message}`).join(' | ') || '—';
      return `
        <tr>
          <td class="mono">${escapeHtml(res.attack)}</td>
          <td>${escapeHtml(res.label)}</td>
          <td>${detPill}</td>
          <td class="small">${escapeHtml(issTxt)}</td>
        </tr>
      `;
    }).join('');
    dom.adversarialTableWrap.classList.remove('hidden');
  } catch (err) {
    dom.adversarialSummary.textContent = `Error en prueba adversaria: ${err?.message || err}`;
  } finally {
    dom.btnRunAdversarial.disabled = false;
  }
}

// ── Firebase Auth & Survey Fetching ───────────────────────────

function initFirebaseAuth() {
  try {
    state.auth.authInstance = getAuth(app);
  } catch (err) {
    console.warn('[labAdmin] Firebase Auth init failed:', err);
    dom.firebaseStatus.textContent = 'Firebase Auth no disponible en este entorno.';
    return;
  }

  onAuthStateChanged(state.auth.authInstance, async user => {
    state.auth.user = user || null;
    if (!user) {
      dom.authUserChip.classList.add('hidden');
      dom.btnSignIn.classList.remove('hidden');
      dom.btnSignOut.classList.add('hidden');
      dom.activateBanner.classList.add('hidden');
      dom.firebaseStatus.textContent = 'Inicia sesión para cargar encuestas desde Firestore (opcional en modo offline).';
      return;
    }

    dom.btnSignIn.classList.add('hidden');
    dom.btnSignOut.classList.remove('hidden');
    dom.authUserChip.textContent = user.email || 'Sesión iniciada';
    dom.authUserChip.classList.remove('hidden');
    dom.firebaseStatus.textContent = 'Verificando permisos y encuestas…';

    try {
      const access = await resolveAccess(db, user);
      state.auth.access = access;
      dom.authUserChip.textContent = `${user.email} (${access.role})`;
      dom.authUserChip.className = `pill ${access.role === 'super' || access.role === 'staff' ? 'ok' : 'warn'}`;

      let surveys = [];
      if (access.role === 'super') {
        const snap = await getDocs(collection(db, 'surveys'));
        surveys = snap.docs.map(d => ({ id: d.id, ...d.data() }))
          .sort((a, b) => String(a.title || a.id).localeCompare(String(b.title || b.id)));
      } else if (access.role === 'staff') {
        surveys = await fetchMySurveys(db, user.email);
      }
      state.auth.surveys = surveys;
      populateSurveyDropdown(surveys);

      const ready = await checkLabSurveyReady(db, DEFAULT_LAB_SURVEY_ID);
      if (!ready && (access.role === 'super' || access.role === 'staff')) {
        dom.activateBanner.classList.remove('hidden');
      } else {
        dom.activateBanner.classList.add('hidden');
      }

      dom.firebaseStatus.textContent = `Conectado como ${access.role}. ${surveys.length} encuesta(s) disponible(s).`;
    } catch (err) {
      console.warn('[labAdmin] Error cargando encuestas:', err);
      dom.firebaseStatus.textContent = `Sesión iniciada, sin acceso a Firestore (${err?.code || err?.message || 'offline'}).`;
    }
  });
}

function populateSurveyDropdown(surveys) {
  const prevVal = dom.selectSurvey.value || DEFAULT_LAB_SURVEY_ID;
  const opts = [`<option value="${escapeHtml(DEFAULT_LAB_SURVEY_ID)}">${escapeHtml(DEFAULT_LAB_SURVEY_ID)} (Field Lab predeterminada)</option>`];
  for (const s of surveys) {
    if (s.id === DEFAULT_LAB_SURVEY_ID) continue;
    const title = s.title ? `${s.title} (${s.id})` : s.id;
    opts.push(`<option value="${escapeHtml(s.id)}">${escapeHtml(title)}</option>`);
  }
  dom.selectSurvey.innerHTML = opts.join('');
  if (Array.from(dom.selectSurvey.options).some(o => o.value === prevVal)) {
    dom.selectSurvey.value = prevVal;
  }
}

async function handleSignIn() {
  if (typeof window !== 'undefined' && window.SampluxNative) {
    dom.firebaseStatus.textContent = 'Google bloquea el inicio de sesión dentro del WebView de Android. Aquí puedes ver y mapear tus datos locales y .zip 100% offline; para entrar con Google/Firebase abre https://lamp-umag.github.io/samplux/lab/admin.html en Chrome.';
    return;
  }
  if (!state.auth.authInstance) return;
  try {
    const provider = new GoogleAuthProvider();
    await signInWithPopup(state.auth.authInstance, provider);
  } catch (err) {
    dom.firebaseStatus.textContent = `Error al iniciar sesión: ${err?.message || err}`;
  }
}

async function handleSignOut() {
  if (!state.auth.authInstance) return;
  try {
    await signOut(state.auth.authInstance);
  } catch (err) {
    dom.firebaseStatus.textContent = `Error al cerrar sesión: ${err?.message || err}`;
  }
}

async function handleActivateLabSurvey() {
  if (!state.auth.user) {
    dom.firebaseStatus.textContent = 'Debes iniciar sesión primero para activar field_lab_v1.';
    return;
  }
  dom.btnActivateSurvey.disabled = true;
  try {
    await ensureLabSurveyPublished(db, state.auth.user, DEFAULT_LAB_SURVEY_ID);
    dom.activateBanner.classList.add('hidden');
    dom.firebaseStatus.textContent = `✅ Encuesta ${DEFAULT_LAB_SURVEY_ID} creada/publicada en Firestore (no listada).`;
  } catch (err) {
    dom.firebaseStatus.textContent = `Error al activar ${DEFAULT_LAB_SURVEY_ID}: ${err?.message || err}`;
  } finally {
    dom.btnActivateSurvey.disabled = false;
  }
}

async function handleFetchFirebase() {
  const surveyId = dom.selectSurvey.value || DEFAULT_LAB_SURVEY_ID;
  if (!navigator.onLine) {
    dom.firebaseStatus.textContent = 'Sin conexión a internet. Usa archivos locales o Data Mule (.zip).';
    return;
  }
  dom.btnFetchFirebase.disabled = true;
  dom.firebaseStatus.textContent = `Cargando registros de ${surveyId}…`;
  try {
    const remoteRuns = await fetchFirebaseLabRuns(db, surveyId);
    const { added, updated } = mergeRunsIntoState(remoteRuns, 'firebase');
    dom.firebaseStatus.textContent = `☁️ ${surveyId}: ${remoteRuns.length} leído(s) (${added} nuevo(s), ${updated} actualizado(s)).`;
    await recomputeAndRenderAll({ fitMap: added > 0 });
  } catch (err) {
    const code = err?.code || err?.message || 'error';
    dom.firebaseStatus.textContent = `Error cargando ${surveyId}: ${code}`;
    if (surveyId === DEFAULT_LAB_SURVEY_ID && state.auth.user) {
      const ready = await checkLabSurveyReady(db, DEFAULT_LAB_SURVEY_ID);
      if (!ready) dom.activateBanner.classList.remove('hidden');
    }
  } finally {
    dom.btnFetchFirebase.disabled = false;
  }
}

// ── Event Wiring ──────────────────────────────────────────────

function wireEvents() {
  // Network status
  window.addEventListener('online', updateNetworkStatus);
  window.addEventListener('offline', updateNetworkStatus);

  // If Leaflet finishes loading async after startup, switch from fallback if online
  const leafletScript = document.getElementById('leaflet-script');
  if (leafletScript) {
    leafletScript.addEventListener('load', () => {
      if (navigator.onLine && !state.map.forceCanvas && state.map.basemap !== 'canvas') {
        resolveMapModeAndRender({ fit: true });
      }
    });
  }

  // Tabs
  dom.tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab');
      if (!target || !dom.tabPanels[target]) return;
      state.activeTab = target;
      dom.tabBtns.forEach(b => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      Object.entries(dom.tabPanels).forEach(([k, panel]) => {
        panel.classList.toggle('active', k === target);
      });
      if (target === 'map') {
        renderMap({ fit: false });
      }
    });
  });

  // File dropzone & input
  dom.dropzone.addEventListener('dragover', e => {
    e.preventDefault();
    dom.dropzone.classList.add('drag');
  });
  dom.dropzone.addEventListener('dragleave', () => dom.dropzone.classList.remove('drag'));
  dom.dropzone.addEventListener('drop', e => {
    e.preventDefault();
    dom.dropzone.classList.remove('drag');
    handleImportFiles(e.dataTransfer?.files);
  });
  dom.fileInput.addEventListener('change', e => {
    handleImportFiles(e.target.files);
    e.target.value = '';
  });
  dom.btnReloadLocal.addEventListener('click', loadLocalIndexedDbRuns);

  // Firebase controls
  dom.btnSignIn.addEventListener('click', handleSignIn);
  dom.btnSignOut.addEventListener('click', handleSignOut);
  dom.btnActivateSurvey.addEventListener('click', handleActivateLabSurvey);
  dom.btnFetchFirebase.addEventListener('click', handleFetchFirebase);

  // Filters
  const onFilterChange = () => {
    state.filters = {
      device: dom.filterDevice.value,
      platform: dom.filterPlatform.value,
      site: dom.filterSite.value,
      condition: dom.filterCondition.value,
      quality: dom.filterQuality.value
    };
    recomputeAndRenderAll({ fitMap: true });
  };
  [dom.filterDevice, dom.filterPlatform, dom.filterSite, dom.filterCondition, dom.filterQuality]
    .forEach(sel => sel.addEventListener('change', onFilterChange));

  // Map toolbar
  dom.mapBasemap.addEventListener('change', () => {
    state.map.basemap = dom.mapBasemap.value;
    if (state.map.basemap === 'canvas') state.map.forceCanvas = true;
    else if (state.map.forceCanvas && navigator.onLine && window.L) state.map.forceCanvas = false;
    resolveMapModeAndRender({ fit: false });
  });
  dom.mapColorBy.addEventListener('change', () => {
    state.map.colorBy = dom.mapColorBy.value;
    renderMap({ fit: false });
  });
  dom.chkShowAccuracy.addEventListener('change', () => {
    state.map.showAccuracy = dom.chkShowAccuracy.checked;
    renderMap({ fit: false });
  });
  dom.chkShowBreadcrumbs.addEventListener('change', () => {
    state.map.showBreadcrumbs = dom.chkShowBreadcrumbs.checked;
    renderMap({ fit: false });
  });
  dom.btnToggleCanvas.addEventListener('click', () => {
    state.map.forceCanvas = !state.map.forceCanvas;
    if (state.map.forceCanvas) {
      dom.mapBasemap.value = 'canvas';
    } else if (dom.mapBasemap.value === 'canvas') {
      dom.mapBasemap.value = 'osm';
      state.map.basemap = 'osm';
    }
    resolveMapModeAndRender({ fit: false });
  });
  dom.btnFitPoints.addEventListener('click', fitActiveMapToPoints);

  // Records table sorting & row click
  dom.sortableHeaders.forEach(th => {
    th.addEventListener('click', () => {
      const k = th.getAttribute('data-sort');
      if (!k) return;
      if (state.sort.key === k) {
        state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
      } else {
        state.sort.key = k;
        state.sort.dir = k === 'createdAt' ? 'desc' : 'asc';
      }
      renderRecordsTable();
    });
  });

  dom.recordsTableBody.addEventListener('click', e => {
    const tr = e.target.closest('tr[data-run-row]');
    if (!tr) return;
    const runId = tr.getAttribute('data-run-row');
    if (runId) openInspectorById(runId);
  });

  // Integrity & exports
  dom.btnRunAdversarial.addEventListener('click', handleRunAdversarial);

  const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  dom.btnExportCsv.addEventListener('click', () => {
    const csv = runsToCsv(state.filteredRuns);
    const filename = `samplux-lab-${stamp()}.csv`;
    triggerDownload(filename, csv, 'text/csv;charset=utf-8');
    dom.exportStatus.textContent = `CSV descargado: ${filename} (${state.filteredRuns.length} filas).`;
  });

  dom.btnExportGeoJson.addEventListener('click', () => {
    const gj = runsToGeoJson(state.filteredRuns);
    const filename = `samplux-lab-${stamp()}.geojson`;
    triggerDownload(filename, JSON.stringify(gj, null, 2), 'application/geo+json;charset=utf-8');
    dom.exportStatus.textContent = `GeoJSON descargado: ${filename} (${gj.features.length} geometrías).`;
  });

  dom.btnExportJson.addEventListener('click', () => {
    const filename = `samplux-lab-${stamp()}.json`;
    triggerDownload(filename, JSON.stringify({ exportedAt: new Date().toISOString(), runs: state.filteredRuns }, null, 2), 'application/json;charset=utf-8');
    dom.exportStatus.textContent = `JSON descargado: ${filename} (${state.filteredRuns.length} registros).`;
  });

  dom.btnExportZip.addEventListener('click', async () => {
    dom.btnExportZip.disabled = true;
    dom.exportStatus.textContent = 'Generando paquete Data Mule (.zip)…';
    try {
      const res = await exportDataMuleZip(state.filteredRuns, 'samplux-field-lab');
      dom.exportStatus.textContent = `📦 Data Mule exportado: ${res.filename} (${res.count} registros, método: ${res.method}).`;
    } catch (err) {
      dom.exportStatus.textContent = `Error exportando ZIP: ${err?.message || err}`;
    } finally {
      dom.btnExportZip.disabled = false;
    }
  });
}

// ── Boot ──────────────────────────────────────────────────────

async function boot() {
  setupCanvasInteractions();
  wireEvents();
  updateNetworkStatus();
  initFirebaseAuth();
  await loadLocalIndexedDbRuns();
}

boot();
