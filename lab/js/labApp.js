// ─────────────────────────────────────────────────────────────
// samplux /lab — Field Lab Runner Application
// ─────────────────────────────────────────────────────────────

import { db } from '../../js/firebaseClient.js';
import {
  isNativeApp,
  hasNativeTasks,
  runNativeTaskIfAvailable,
  notifyRespondentHandoff,
  getNativeInterviewerTelemetry,
  requestNativeLocationPermission
} from '../../js/nativeBridge.js';
import { sleep, rand, shuffle, mean, pct, nextPaint, eventRtMs } from '../../js/tasks/helpers.js';
import { audioSupported, mountAudioWidget } from '../../js/audioRecorder.js';
import qrcode from '../../js/vendor/qrcode.js';
import {
  DEFAULT_LAB_SURVEY_ID,
  generateRunId,
  getOrCreateDeviceId,
  getSavedDeviceLabel,
  setSavedDeviceLabel,
  getSyncSurveyId,
  setSyncSurveyId,
  listLocalRuns,
  deleteLocalRun,
  clearAllLocalRuns,
  saveLabRun,
  syncLocalRunsToFirebase,
  exportDataMuleZip,
  importRunsFromFile,
  extractRunsFromParsedJson,
  mergeImportedRuns,
  buildCompactQrPacket
} from './labStore.js';
import { FieldSensorManager, createRunParadataTracker } from './sensors.js';
import { mountSlikSlider } from './slikWidget.js';
import { verifyChain, runAdversarialTamperTest } from './cryptoChain.js';
import { haversineM } from './qualityMetrics.js';

const SHELL_CACHE_NAME = 'samplux-shell-v2';
const OFFLINE_ASSETS = [
  './',
  './index.html',
  './lab.css',
  './admin.html',
  './js/labApp.js',
  './js/labStore.js',
  './js/sensors.js',
  './js/slikWidget.js',
  './js/cryptoChain.js',
  './js/qualityMetrics.js',
  './js/labAdmin.js',
  '../js/access.js',
  '../js/firebaseClient.js',
  '../js/connections.js',
  '../js/nativeBridge.js',
  '../js/deviceInfo.js',
  '../js/zip.js',
  '../js/audioRecorder.js',
  '../js/vendor/qrcode.js',
  '../js/tasks/helpers.js',
  '../js/tasks/rt.js',
  '../js/tasks/stroop.js',
  '../js/tasks/gonogo.js'
];

const MODULE_LABELS = {
  gnss: '🛰️ GNSS & Ubicación',
  sensors: '📡 Sensores & Postura',
  scale: '📝 Escala Breve',
  tasks: '⚡ Tareas Cognitivas',
  voice_handoff: '🎙️ Voz & Traspaso IMU',
  stress: '🔥 Estrés SHA-256'
};

const SCALE_ITEMS = [
  { id: 'l1', type: 'likert', prompt: 'La pantalla es fácil de leer en estas condiciones' },
  { id: 'l2', type: 'likert', prompt: 'Me resulta cómodo responder con una mano o en esta postura' },
  { id: 'l3', type: 'likert', prompt: 'En este momento me siento alerta y concentrado/a' },
  {
    id: 'slik1',
    type: 'slik',
    prompt: 'Nivel de incomodidad o ruido del entorno (0 = Ninguno, 100 = Máximo)',
    leftLabel: '0 · Ninguno',
    rightLabel: '100 · Máximo'
  },
  {
    id: 'slik2',
    type: 'slik',
    prompt: 'Confianza subjetiva en el funcionamiento de este equipo ahora (0 = Baja, 100 = Alta)',
    leftLabel: '0 · Baja',
    rightLabel: '100 · Alta'
  }
];

const LIKERT_OPTIONS = [
  { value: 1, short: 'Muy en desac.' },
  { value: 2, short: 'En desac.' },
  { value: 3, short: 'Neutro' },
  { value: 4, short: 'De acuerdo' },
  { value: 5, short: 'Muy de ac.' }
];

const STROOP_COLORS = {
  rojo: { label: 'Rojo', hex: '#EF4444' },
  azul: { label: 'Azul', hex: '#3B82F6' },
  verde: { label: 'Verde', hex: '#22C55E' },
  amarillo: { label: 'Amarillo', hex: '#EAB308' }
};

const $ = (id) => document.getElementById(id);

function esc(val) {
  return String(val ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function fmtNum(val, dec = 1, suffix = '') {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—';
  return `${Number(val).toFixed(dec)}${suffix}`;
}

function fmtTimeShort(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return String(iso).slice(11, 19);
  }
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m ${rem}s` : `${rem}s`;
}

// ── Global App State ──────────────────────────────────────────

const sensorMgr = new FieldSensorManager();
const liveSensorMgr = new FieldSensorManager();

let appDeviceId = null;
let cachedDeviceSummary = null;
let activeRun = null;
let liveMonitor = {
  running: false,
  timer: null,
  rafId: null,
  hz: null,
  frameTimes: []
};
let lastQrJson = '';

// ── Service Worker & Offline Cache ────────────────────────────

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.hostname === 'appassets.androidplatform.net' || location.protocol === 'file:') return;
  try {
    await navigator.serviceWorker.register('../sw.js');
  } catch (e) {
    console.warn('[lab] SW registration skipped:', e);
  }
}

async function checkOfflineCacheReady() {
  if (!('caches' in window)) {
    $('btnPrepOffline').classList.add('hidden');
    return;
  }
  try {
    const cache = await caches.open(SHELL_CACHE_NAME);
    const checks = await Promise.all([
      cache.match('./index.html', { ignoreSearch: true }),
      cache.match('./lab.css', { ignoreSearch: true }),
      cache.match('./js/labApp.js', { ignoreSearch: true })
    ]);
    const ready = checks.every(Boolean);
    $('hdrCachePill').classList.toggle('hidden', !ready);
    if (ready) {
      $('btnPrepOffline').textContent = '↻ Actualizar caché offline';
    }
  } catch {
    // ignore
  }
}

async function prepareOfflineCache() {
  const btn = $('btnPrepOffline');
  if (!('caches' in window)) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '⏳ Cacheando recursos…';

  try {
    const cache = await caches.open(SHELL_CACHE_NAME);
    let okCount = 0;
    const urls = [
      ...OFFLINE_ASSETS,
      'https://www.gstatic.com/firebasejs/12.1.0/firebase-app.js',
      'https://www.gstatic.com/firebasejs/12.1.0/firebase-firestore.js'
    ];
    await Promise.allSettled(
      urls.map(async (url) => {
        try {
          const req = new Request(url, { cache: 'reload' });
          const res = await fetch(req);
          if (res && res.ok) {
            await cache.put(url, res.clone());
            okCount += 1;
          }
        } catch {
          // Non-critical optional file (e.g. admin.html not deployed yet or external CDN offline)
        }
      })
    );
    await checkOfflineCacheReady();
    if (okCount > 0) {
      $('hdrCachePill').classList.remove('hidden');
      $('hdrCachePill').textContent = `✅ Offline listo (${okCount})`;
    }
  } finally {
    btn.disabled = false;
    if (btn.textContent.startsWith('⏳')) btn.textContent = orig;
  }
}

// ── Header & Status Badges ────────────────────────────────────

function updateOnlineHeader() {
  const el = $('hdrOnline');
  const online = navigator.onLine;
  el.className = `pill ${online ? 'ok' : 'warn'}`;
  el.innerHTML = `<span class="dot"></span> ${online ? '🟢 En línea' : '🟠 Sin internet'}`;
}

async function refreshPendingAndList() {
  const runs = await listLocalRuns();
  const pending = runs.filter((r) => r.sync?.status !== 'synced').length;
  const hdr = $('hdrPending');
  hdr.textContent = `${pending} en cola`;
  hdr.className = `pill ${pending > 0 ? 'warn' : ''}`;
  $('syncSummaryPill').textContent = `${runs.length} registros locales (${pending} pendientes)`;
  renderLocalRunsTable(runs);
  return runs;
}

// ── Tabs ──────────────────────────────────────────────────────

function setupTabs() {
  const btns = document.querySelectorAll('.tab-btn');
  const panels = document.querySelectorAll('.tab-panel');
  btns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      btns.forEach((b) => {
        const active = b.dataset.tab === target;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      panels.forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
      if (target === 'sync') refreshPendingAndList();
    });
  });
}

// ── Setup Form & Context ──────────────────────────────────────

function setupChipGroup(containerId, customInputId) {
  const box = $(containerId);
  const custom = $(customInputId);
  box.querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const wasActive = btn.classList.contains('active');
      box.querySelectorAll('.chip-btn').forEach((b) => b.classList.remove('active'));
      if (!wasActive) btn.classList.add('active');
    });
  });
  return () => {
    const activeChip = box.querySelector('.chip-btn.active')?.dataset.val || '';
    const customText = custom.value.trim();
    if (activeChip && customText) return `${activeChip} · ${customText}`;
    return customText || activeChip || '';
  };
}

let getSiteValue = () => '';
let getConditionValue = () => '';

async function initSetupContext() {
  appDeviceId = await getOrCreateDeviceId();
  $('setupDeviceIdBadge').textContent = `dev: ${appDeviceId}`;

  cachedDeviceSummary = await sensorMgr.buildDeviceSummary(appDeviceId, getSavedDeviceLabel());
  const savedLabel = getSavedDeviceLabel();
  if (savedLabel) {
    $('ctxDeviceLabel').value = savedLabel;
  } else {
    const d = cachedDeviceSummary?.device || {};
    const autoLabel = [d.manufacturer, d.model || d.os].filter(Boolean).join(' ').trim() ||
      (isNativeApp() ? 'Android APK' : 'Navegador Web');
    $('ctxDeviceLabel').value = autoLabel;
    setSavedDeviceLabel(autoLabel);
  }

  $('ctxDeviceLabel').addEventListener('input', (e) => {
    setSavedDeviceLabel(e.target.value);
  });

  $('ctxSurveyId').value = getSyncSurveyId() || DEFAULT_LAB_SURVEY_ID;
  $('ctxSurveyId').addEventListener('input', (e) => {
    setSyncSurveyId(e.target.value);
  });

  getSiteValue = setupChipGroup('siteChips', 'ctxSiteCustom');
  getConditionValue = setupChipGroup('condChips', 'ctxCondCustom');

  // Module checkboxes highlight
  document.querySelectorAll('#modList .mod-item').forEach((row) => {
    const chk = row.querySelector('input[type="checkbox"][id^="chkMod"]');
    if (!chk) return;
    const syncCls = () => row.classList.toggle('on', chk.checked);
    chk.addEventListener('change', syncCls);
    syncCls();
  });

  // Solo launch buttons
  document.querySelectorAll('#modList [data-solo]').forEach((btn) => {
    btn.addEventListener('click', () => startFieldRun([btn.dataset.solo]));
  });

  $('btnStartRun').addEventListener('click', () => {
    const mods = [];
    if ($('chkModGnss').checked) mods.push('gnss');
    if ($('chkModSensors').checked) mods.push('sensors');
    if ($('chkModScale').checked) mods.push('scale');
    if ($('chkModTasks').checked) mods.push('tasks');
    if ($('chkModVoice').checked) mods.push('voice_handoff');
    if ($('chkModStress').checked) mods.push('stress');
    if (!mods.length) {
      alert('Selecciona al menos un módulo para iniciar.');
      return;
    }
    startFieldRun(mods);
  });
}

// ── Active Run Orchestrator ───────────────────────────────────

function readTaskConfig() {
  const selected = [];
  if ($('chkTaskRt').checked) selected.push('rt');
  if ($('chkTaskStroop').checked) selected.push('stroop');
  if ($('chkTaskGonogo').checked) selected.push('gonogo');
  const nTest = Math.max(3, Math.min(20, Number($('selTaskTrials').value) || 6));
  return { selected: selected.length ? selected : ['rt'], nTest };
}

async function startFieldRun(modules) {
  if (activeRun) return;

  const deviceLabel = $('ctxDeviceLabel').value.trim() || getSavedDeviceLabel() || 'Dispositivo';
  setSavedDeviceLabel(deviceLabel);
  const surveyId = $('ctxSurveyId').value.trim() || DEFAULT_LAB_SURVEY_ID;
  setSyncSurveyId(surveyId);

  const siteTag = getSiteValue();
  const conditionTag = getConditionValue();
  const notes = $('ctxNotes').value.trim();

  const paradataTracker = createRunParadataTracker($('labMain'));
  const paradataTimer = setInterval(() => {
    if (!activeRun) return;
    const s = paradataTracker.snapshot();
    $('runParadataPill').textContent = `⏱ ${fmtDuration(s.elapsedMs)} · ${s.missTapCount} miss · ${s.tabHiddenCount} tab`;
  }, 500);

  activeRun = {
    runId: generateRunId(),
    surveyId,
    createdAt: new Date().toISOString(),
    platform: isNativeApp() ? 'android_apk' : 'web',
    deviceLabel,
    context: {
      siteTag,
      conditionTag,
      site: siteTag,
      tags: [siteTag, conditionTag].filter(Boolean),
      notes
    },
    modules,
    modulesCompleted: [],
    stepIndex: 0,
    taskConfig: readTaskConfig(),
    gnss: null,
    sensors: null,
    scale: null,
    tasks: null,
    voiceHandoff: null,
    audioBlob: null,
    stress: null,
    paradataTracker,
    paradataTimer,
    stepCleanup: null,
    cancelled: false
  };

  $('runnerSetup').classList.add('hidden');
  $('runnerComplete').classList.add('hidden');
  $('runnerActive').classList.remove('hidden');

  $('btnSkipStep').onclick = () => {
    if (!activeRun) return;
    cleanupCurrentStep();
    activeRun.stepIndex += 1;
    renderCurrentStep();
  };

  $('btnCancelRun').onclick = () => {
    if (!activeRun) return;
    cancelActiveRun();
  };

  renderCurrentStep();
}

function cleanupCurrentStep() {
  if (!activeRun) return;
  if (typeof activeRun.stepCleanup === 'function') {
    try { activeRun.stepCleanup(); } catch { /* ignore */ }
    activeRun.stepCleanup = null;
  }
  closeTaskOverlay();
}

function cancelActiveRun() {
  if (!activeRun) return;
  activeRun.cancelled = true;
  cleanupCurrentStep();
  clearInterval(activeRun.paradataTimer);
  activeRun.paradataTracker.stop();
  sensorMgr.stopGnss();
  sensorMgr.stopWebMotion();
  sensorMgr.stopWebNoiseProbe();
  activeRun = null;
  $('runnerActive').classList.add('hidden');
  $('runnerSetup').classList.remove('hidden');
}

function renderCurrentStep() {
  if (!activeRun || activeRun.cancelled) return;
  cleanupCurrentStep();

  const total = activeRun.modules.length;
  const idx = activeRun.stepIndex;
  if (idx >= total) {
    finishActiveRun();
    return;
  }

  const modId = activeRun.modules[idx];
  $('runStepBadge').textContent = `Paso ${idx + 1} de ${total} · ${MODULE_LABELS[modId] || modId}`;
  $('runProgressFill').style.width = `${Math.round((idx / total) * 100)}%`;

  const body = $('stageBody');
  body.innerHTML = '';

  if (modId === 'gnss') renderGnssStep(body);
  else if (modId === 'sensors') renderSensorsStep(body);
  else if (modId === 'scale') renderScaleStep(body);
  else if (modId === 'tasks') renderTasksStep(body);
  else if (modId === 'voice_handoff') renderVoiceHandoffStep(body);
  else if (modId === 'stress') renderStressStep(body);
}

function advanceFromStep(modId) {
  if (!activeRun || activeRun.cancelled) return;
  if (!activeRun.modulesCompleted.includes(modId)) {
    activeRun.modulesCompleted.push(modId);
  }
  cleanupCurrentStep();
  activeRun.stepIndex += 1;
  renderCurrentStep();
}

// ── Step 1: GNSS ──────────────────────────────────────────────

function renderGnssStep(container) {
  container.innerHTML = `
    <div class="stack">
      <div class="between">
        <div class="row">
          <span id="gnssStatusPill" class="pill info">Buscando fix…</span>
          <span id="gnssMockBadge" class="pill">—</span>
        </div>
        <span id="gnssSourceLbl" class="small mono">—</span>
      </div>

      <div class="grid-4">
        <div class="kpi"><div id="gnssLatLon" class="val mono" style="font-size:13px">—</div><div class="lbl">Lat / Lon</div></div>
        <div class="kpi"><div id="gnssAcc" class="val">—</div><div class="lbl">Precisión (m)</div></div>
        <div class="kpi"><div id="gnssAlt" class="val">—</div><div class="lbl">Altitud (m)</div></div>
        <div class="kpi"><div id="gnssTtff" class="val">—</div><div class="lbl">TTFF (ms)</div></div>
      </div>

      <div class="grid-3">
        <div class="kpi"><div id="gnssProvider" class="val" style="font-size:14px">—</div><div class="lbl">Proveedor</div></div>
        <div class="kpi"><div id="gnssSats" class="val" style="font-size:14px">—</div><div class="lbl">Satélites / Constelación</div></div>
        <div class="kpi"><div id="gnssCrumbs" class="val">0</div><div class="lbl">Puntos Breadcrumb</div></div>
      </div>

      <div id="gnssDeltaBox" class="small mono hidden"></div>

      <div class="row mt-8">
        <button id="btnGnssMark" type="button" class="btn">📍 Marcar punto manual</button>
        <button id="btnGnssPerm" type="button" class="btn">🔑 Pedir permiso GPS</button>
        <button id="btnGnssNext" type="button" class="btn primary">Continuar →</button>
      </div>
    </div>
  `;

  const updateUi = (state) => {
    const fix = state.primaryFix;
    const statusMap = {
      starting: ['Iniciando…', 'info'],
      acquiring: ['Adquiriendo satélites…', 'info'],
      tracking: ['Fix activo', 'ok'],
      permission_denied: ['Permiso denegado', 'err'],
      unavailable: ['GPS no disponible', 'warn'],
      error: ['Error GNSS', 'err']
    };
    const [stTxt, stCls] = statusMap[state.status] || [state.status, ''];
    const pill = $('gnssStatusPill');
    if (!pill) return;
    pill.textContent = stTxt;
    pill.className = `pill ${stCls}`;
    $('gnssSourceLbl').textContent = state.source || '—';

    if (fix && Number.isFinite(fix.lat) && Number.isFinite(fix.lon)) {
      $('gnssLatLon').textContent = `${fix.lat.toFixed(6)}, ${fix.lon.toFixed(6)}`;
      $('gnssAcc').textContent = fix.accuracyM != null ? `±${fmtNum(fix.accuracyM, 1)} m` : '—';
      $('gnssAlt').textContent = fix.altitudeM != null ? `${fmtNum(fix.altitudeM, 1)} m` : '—';
      $('gnssProvider').textContent = fix.provider || state.source || '—';

      const mockEl = $('gnssMockBadge');
      mockEl.textContent = fix.isMock ? '⚠️ MOCK' : '✅ Real';
      mockEl.className = `pill ${fix.isMock ? 'err' : 'ok'}`;
    } else {
      $('gnssMockBadge').textContent = 'Sin fix';
      $('gnssMockBadge').className = 'pill';
    }

    $('gnssTtff').textContent = state.ttffMs != null ? `${Math.round(state.ttffMs)} ms` : '—';

    const sats = state.satellites;
    if (sats) {
      const consts = Array.isArray(sats.constellations)
        ? sats.constellations.join(', ')
        : (sats.constellations && typeof sats.constellations === 'object'
          ? Object.entries(sats.constellations).map(([k, v]) => `${k}:${v}`).join(' ')
          : '');
      const cn0 = sats.avgCn0DbHz != null ? ` · ${fmtNum(sats.avgCn0DbHz, 1)} dBHz` : '';
      $('gnssSats').textContent = `${sats.usedInFix ?? '?'}/${sats.inView ?? '?'}${cn0}${consts ? ` (${consts})` : ''}`;
    }

    $('gnssCrumbs').textContent = String((state.breadcrumbs || []).length);

    if (fix && state.webComparisonFix && Number.isFinite(state.webComparisonFix.lat)) {
      const deltaM = haversineM(fix.lat, fix.lon, state.webComparisonFix.lat, state.webComparisonFix.lon);
      const box = $('gnssDeltaBox');
      box.classList.remove('hidden');
      box.textContent = `Comparación Nativo vs Web: Δ ${fmtNum(deltaM, 2)} m (Web ±${fmtNum(state.webComparisonFix.accuracyM, 1)} m)`;
    }
  };

  const initial = sensorMgr.startGnss({
    compareWebInNative: true,
    onUpdate: updateUi
  });
  updateUi(initial);

  $('btnGnssMark').addEventListener('click', () => {
    sensorMgr.markManualPoint('manual_field_mark');
  });

  $('btnGnssPerm').addEventListener('click', () => {
    if (isNativeApp()) {
      requestNativeLocationPermission();
    } else if (navigator.geolocation?.getCurrentPosition) {
      navigator.geolocation.getCurrentPosition(
        () => sensorMgr.startGnss({ compareWebInNative: false, onUpdate: updateUi }),
        () => updateUi(sensorMgr.getGnssState()),
        { enableHighAccuracy: true, timeout: 10000 }
      );
    }
  });

  $('btnGnssNext').addEventListener('click', () => {
    const snap = sensorMgr.getGnssState();
    sensorMgr.stopGnss();
    activeRun.gnss = { ...snap, fix: snap.primaryFix };
    advanceFromStep('gnss');
  });

  activeRun.stepCleanup = () => {
    sensorMgr.stopGnss();
  };
}

// ── Step 2: Sensors & Posture ─────────────────────────────────

function renderSensorsStep(container) {
  const canRequestIosMotion = typeof DeviceMotionEvent !== 'undefined' &&
    typeof DeviceMotionEvent.requestPermission === 'function';

  container.innerHTML = `
    <div class="stack">
      <div class="between">
        <span class="sub">Lectura ambiental, postura IMU y estabilidad en ventana de 4 s.</span>
        <div class="row">
          ${canRequestIosMotion ? '<button id="btnSenIosPerm" type="button" class="btn sm">📱 Permiso IMU (iOS)</button>' : ''}
          <button id="btnSenNoiseProbe" type="button" class="btn sm">🎤 Medir ruido dBA</button>
        </div>
      </div>

      <div class="grid-4">
        <div class="kpi"><div id="senPosture" class="val" style="font-size:14px">—</div><div class="lbl">Postura / Pitch·Roll</div></div>
        <div class="kpi"><div id="senBaro" class="val" style="font-size:14px">—</div><div class="lbl">Barómetro / Alt</div></div>
        <div class="kpi"><div id="senCompass" class="val">—</div><div class="lbl">Brújula (°)</div></div>
        <div class="kpi"><div id="senProx" class="val">—</div><div class="lbl">Proximidad</div></div>
        <div class="kpi"><div id="senLux" class="val">—</div><div class="lbl">Luz (lux)</div></div>
        <div class="kpi"><div id="senDb" class="val">—</div><div class="lbl">Ruido dBA</div></div>
        <div class="kpi"><div id="senBat" class="val" style="font-size:14px">—</div><div class="lbl">Batería / Temp</div></div>
        <div class="kpi"><div id="senStab" class="val">—</div><div class="lbl">Estabilidad (4s)</div></div>
      </div>

      <div class="card" style="background:#fafafa;padding:12px;">
        <div class="between">
          <strong id="senCapTitle" style="font-size:13px;">Ventana de postura IMU (4 s)</strong>
          <span id="senCapPct" class="small mono">0%</span>
        </div>
        <div class="progress-track mt-8">
          <div id="senCapFill" class="progress-fill" style="width:0%"></div>
        </div>
        <div id="senCapSummary" class="small mt-8">Listo para capturar.</div>
      </div>

      <div class="row">
        <button id="btnSenCapture" type="button" class="btn">▶ Capturar ventana 4s</button>
        <button id="btnSenNext" type="button" class="btn primary">Continuar →</button>
      </div>
    </div>
  `;

  sensorMgr.startWebMotion();
  let capturing = false;
  let capturedWindow = null;
  let closed = false;

  const pollTimer = setInterval(async () => {
    if (closed) return;
    const snap = await sensorMgr.readLiveSnapshot();
    if (closed) return;
    const ne = snap.nativeEnv || {};
    const wm = snap.webMotion || {};

    const posture = (ne.posture && ne.posture !== 'unknown') ? ne.posture : (wm.posture || 'unknown');
    const pitch = ne.pitchDeg ?? wm.pitchDeg;
    const roll = ne.rollDeg ?? wm.rollDeg;
    if ($('senPosture')) {
      $('senPosture').textContent = `${posture} (${pitch ?? '—'}° / ${roll ?? '—'}°)`;
      $('senBaro').textContent = ne.hasBarometer && ne.pressureHpa != null
        ? `${fmtNum(ne.pressureHpa, 1)} hPa · ${fmtNum(ne.baroAltitudeM, 0)}m`
        : 'N/D';
      const compass = (ne.hasMagnetometer && ne.compassDeg >= 0) ? ne.compassDeg : wm.compassDeg;
      $('senCompass').textContent = compass != null ? `${fmtNum(compass, 0)}°` : 'N/D';
      $('senProx').textContent = ne.hasProximity && ne.proximityCm != null ? `${fmtNum(ne.proximityCm, 1)} cm` : 'N/D';
      $('senLux').textContent = ne.ambientLux != null ? `${fmtNum(ne.ambientLux, 0)}` : 'N/D';
      const dbVal = snap.webNoiseDb ?? (ne.ambientDbMean > 0 ? ne.ambientDbMean : null);
      $('senDb').textContent = dbVal != null ? `${fmtNum(dbVal, 1)}` : 'N/D';
      const batPct = (ne.batteryPct != null && ne.batteryPct >= 0) ? ne.batteryPct : snap.webBattery?.levelPct;
      const batTemp = (ne.batteryTempC != null && ne.batteryTempC > -50) ? `${fmtNum(ne.batteryTempC, 1)}°C` : '';
      $('senBat').textContent = batPct != null ? `${batPct}% ${batTemp}`.trim() : 'N/D';
    }
  }, 250);

  if (canRequestIosMotion) {
    $('btnSenIosPerm')?.addEventListener('click', async () => {
      const res = await sensorMgr.requestWebMotionPermission();
      if (res.granted) {
        sensorMgr.stopWebMotion();
        sensorMgr.startWebMotion();
        $('btnSenIosPerm').textContent = '✅ IMU activado';
      }
    });
  }

  $('btnSenNoiseProbe').addEventListener('click', async () => {
    const btn = $('btnSenNoiseProbe');
    if (sensorMgr._noise?.active) {
      sensorMgr.stopWebNoiseProbe();
      btn.textContent = '🎤 Medir ruido dBA';
    } else {
      const ok = await sensorMgr.startWebNoiseProbe();
      btn.textContent = ok ? '🔇 Detener sonda dBA' : '⚠️ Mic no disponible';
    }
  });

  const runWindowCapture = async () => {
    if (capturing || closed) return;
    capturing = true;
    $('btnSenCapture').disabled = true;
    $('senCapSummary').textContent = 'Mantén el equipo en tu postura actual durante 4 segundos…';

    const win = await sensorMgr.capturePostureWindow(4000, ({ progress, samples }) => {
      if (closed) return;
      const p = Math.round(progress * 100);
      $('senCapFill').style.width = `${p}%`;
      $('senCapPct').textContent = `${p}% (${samples} muestras)`;
    });

    if (closed) return;
    capturedWindow = win;
    capturing = false;
    $('btnSenCapture').disabled = false;
    $('btnSenCapture').textContent = '🔁 Re-capturar 4s';
    $('senStab').textContent = win.stabilityScore != null ? `${win.stabilityScore}/100` : '—';
    $('senCapSummary').textContent =
      `Listo: postura=${win.posture}, estabilidad=${win.stabilityScore ?? '—'}/100, ` +
      `meanG=${win.meanAccelG ?? '—'}, stdG=${win.stdAccelG ?? '—'}, muestras=${win.samples}.`;
  };

  $('btnSenCapture').addEventListener('click', runWindowCapture);
  // Auto-trigger initial 4s posture window
  runWindowCapture();

  $('btnSenNext').addEventListener('click', async () => {
    const live = await sensorMgr.readLiveSnapshot();
    const base = capturedWindow || {
      durationMs: 0,
      samples: live.webMotion?.samples || 0,
      posture: live.nativeEnv?.posture || live.webMotion?.posture || 'unknown',
      stabilityScore: null,
      meanAccelG: live.webMotion?.meanG ?? null,
      stdAccelG: live.webMotion?.stdG ?? null,
      pitchDeg: live.nativeEnv?.pitchDeg ?? live.webMotion?.pitchDeg ?? null,
      rollDeg: live.nativeEnv?.rollDeg ?? live.webMotion?.rollDeg ?? null,
      pressureHpa: live.nativeEnv?.hasBarometer ? live.nativeEnv.pressureHpa : null,
      baroAltitudeM: live.nativeEnv?.hasBarometer ? live.nativeEnv.baroAltitudeM : null,
      compassDeg: live.nativeEnv?.hasMagnetometer ? live.nativeEnv.compassDeg : live.webMotion?.compassDeg ?? null,
      proximityCm: live.nativeEnv?.hasProximity ? live.nativeEnv.proximityCm : null,
      ambientLux: live.nativeEnv?.ambientLux ?? null,
      ambientDbMean: live.webNoiseDb ?? live.nativeEnv?.ambientDbMean ?? null,
      batteryPct: live.nativeEnv?.batteryPct ?? live.webBattery?.levelPct ?? null,
      batteryTempC: live.nativeEnv?.batteryTempC ?? null
    };

    activeRun.sensors = {
      ...base,
      nativeEnv: live.nativeEnv || null,
      webMotion: live.webMotion || null,
      webBattery: live.webBattery || null,
      webStorage: live.webStorage || null,
      connection: live.connection || null
    };
    advanceFromStep('sensors');
  });

  activeRun.stepCleanup = () => {
    closed = true;
    clearInterval(pollTimer);
    sensorMgr.stopWebMotion();
    sensorMgr.stopWebNoiseProbe();
  };
}

// ── Step 3: Brief Scale (Likert + SLIK) ───────────────────────

function renderScaleStep(container) {
  const presentationOrder = SCALE_ITEMS.map((it) => it.id);
  const answers = {};
  const itemTimes = {};
  const itemChars = {};
  const slikKinetics = {};
  let answerChangeCount = 0;
  let navBackCount = 0;
  let subIdx = 0;
  let shownAt = performance.now();
  let slikHandle = null;

  for (const it of SCALE_ITEMS) {
    itemTimes[it.id] = 0;
    itemChars[it.id] = it.prompt.length;
  }

  const recordItemTime = () => {
    const it = SCALE_ITEMS[subIdx];
    if (!it) return;
    itemTimes[it.id] = Math.round((itemTimes[it.id] || 0) + Math.max(0, performance.now() - shownAt));
  };

  const renderItem = () => {
    if (slikHandle) {
      slikKinetics[SCALE_ITEMS[subIdx]?.id] = slikHandle.getKinetics();
      slikHandle.destroy();
      slikHandle = null;
    }

    const it = SCALE_ITEMS[subIdx];
    shownAt = performance.now();

    container.innerHTML = `
      <div class="stack">
        <div class="between">
          <span class="pill">Ítem ${subIdx + 1} de ${SCALE_ITEMS.length}</span>
          <span class="small mono">Cambios: ${answerChangeCount}</span>
        </div>

        <div id="scaleItemHost"></div>

        <div class="between mt-8">
          <button id="btnScaleBack" type="button" class="btn" ${subIdx === 0 ? 'disabled' : ''}>← Anterior</button>
          <div class="row">
            <button id="btnScaleSkipItem" type="button" class="btn sm">Saltar ítem</button>
            <button id="btnScaleNext" type="button" class="btn primary">
              ${subIdx === SCALE_ITEMS.length - 1 ? 'Continuar →' : 'Siguiente →'}
            </button>
          </div>
        </div>
      </div>
    `;

    const host = $('scaleItemHost');
    if (it.type === 'likert') {
      const box = document.createElement('div');
      box.className = 'stack';
      const title = document.createElement('div');
      title.className = 'slik-prompt';
      title.textContent = it.prompt;
      const row = document.createElement('div');
      row.className = 'likert-row';

      LIKERT_OPTIONS.forEach((opt) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `likert-btn${answers[it.id] === opt.value ? ' selected' : ''}`;
        btn.innerHTML = `${opt.value}<small>${esc(opt.short)}</small>`;
        btn.addEventListener('click', () => {
          if (answers[it.id] !== undefined && answers[it.id] !== opt.value) {
            answerChangeCount += 1;
          }
          answers[it.id] = opt.value;
          row.querySelectorAll('.likert-btn').forEach((b) => b.classList.remove('selected'));
          btn.classList.add('selected');
        });
        row.appendChild(btn);
      });

      box.append(title, row);
      host.appendChild(box);
    } else {
      const box = document.createElement('div');
      box.className = 'slik-box';
      const title = document.createElement('div');
      title.className = 'slik-prompt';
      title.textContent = it.prompt;
      const mountEl = document.createElement('div');
      const readout = document.createElement('div');
      readout.className = 'slik-readout';
      readout.textContent = answers[it.id] != null ? `Valor actual: ${answers[it.id]}` : 'Desliza sobre la barra para responder';
      box.append(title, mountEl, readout);
      host.appendChild(box);

      let hadPriorValue = answers[it.id] != null;
      slikHandle = mountSlikSlider(mountEl, {
        id: it.id,
        min: 0,
        max: 100,
        step: 1,
        leftLabel: it.leftLabel,
        rightLabel: it.rightLabel,
        initialValue: answers[it.id] ?? null,
        onChange: (val, kin) => {
          if (hadPriorValue && answers[it.id] !== val) {
            // Only count discrete re-touches after first touch
            if (kin.touchCount > 1 && answers[it.id] !== undefined) {
              answerChangeCount += 1;
            }
            hadPriorValue = false;
          }
          answers[it.id] = val;
          readout.textContent = `Valor: ${val} · Toques: ${kin.touchCount} · Reversiones: ${kin.reversals} · Vel máx: ${kin.maxVelocity}/s`;
        }
      });
    }

    $('btnScaleBack').addEventListener('click', () => {
      if (subIdx <= 0) return;
      recordItemTime();
      if (slikHandle) {
        slikKinetics[it.id] = slikHandle.getKinetics();
        slikHandle.destroy();
        slikHandle = null;
      }
      navBackCount += 1;
      subIdx -= 1;
      renderItem();
    });

    const commitAndGoNext = () => {
      recordItemTime();
      if (slikHandle) {
        slikKinetics[it.id] = slikHandle.getKinetics();
        const v = slikHandle.getValue();
        if (v != null) answers[it.id] = v;
        slikHandle.destroy();
        slikHandle = null;
      }
      if (subIdx < SCALE_ITEMS.length - 1) {
        subIdx += 1;
        renderItem();
      } else {
        const slikList = Object.values(slikKinetics);
        const totalReversals = slikList.reduce((s, k) => s + (k?.reversals || 0), 0);
        const durs = slikList.map((k) => k?.dragDurationMs).filter((n) => Number.isFinite(n) && n > 0);
        activeRun.scale = {
          answers,
          presentationOrder,
          itemTimes,
          itemChars,
          answerChangeCount,
          navBackCount,
          slikKinetics
        };
        activeRun.slik = {
          items: slikList,
          reversals: totalReversals,
          avgDurationMs: durs.length ? Math.round(durs.reduce((s, v) => s + v, 0) / durs.length) : null
        };
        advanceFromStep('scale');
      }
    };

    $('btnScaleNext').addEventListener('click', commitAndGoNext);
    $('btnScaleSkipItem').addEventListener('click', commitAndGoNext);
  };

  renderItem();

  activeRun.stepCleanup = () => {
    if (slikHandle) {
      try { slikHandle.destroy(); } catch { /* ignore */ }
      slikHandle = null;
    }
  };
}

// ── Step 4: Cognitive Tasks (Native C++17 or Web VSYNC) ───────

let taskAbortController = null;

function closeTaskOverlay() {
  if (taskAbortController) {
    taskAbortController.abort();
    taskAbortController = null;
  }
  $('taskOverlay').classList.add('hidden');
  $('taskOverlayBody').innerHTML = '';
}

function renderTasksStep(container) {
  const { selected, nTest } = activeRun.taskConfig;
  const results = {};

  const renderSummaryView = (statusMsg = '') => {
    const cards = selected.map((key) => {
      const r = results[key];
      let metric = 'Pendiente';
      if (r?.skipped) metric = 'Saltada';
      else if (r?.summary) {
        if (key === 'rt') metric = `TR medio: ${r.summary.mean_rt_ms ?? '—'} ms (${r.summary.n_trials} ensayos)`;
        if (key === 'stroop') metric = `Efecto Stroop: ${r.summary.stroop_effect_ms ?? '—'} ms · Cong ${r.summary.accuracy_congruent ?? '—'}%`;
        if (key === 'gonogo') metric = `Hits: ${r.summary.hit_rate ?? '—'}% · Falsas alarmas: ${r.summary.false_alarm_rate ?? '—'}%`;
      }
      const engineBadge = r?.engine ? `<span class="pill info">${esc(r.engine)}</span>` : '';
      return `
        <div class="kpi">
          <div class="between"><strong>${esc(key.toUpperCase())}</strong>${engineBadge}</div>
          <div class="small mt-8">${esc(metric)}</div>
        </div>
      `;
    }).join('');

    container.innerHTML = `
      <div class="stack">
        <div class="between">
          <span class="sub">Micro-batería: ${esc(selected.join(', ').toUpperCase())} · ${nTest} ensayos por tarea</span>
          <span class="pill">${hasNativeTasks() ? '📱 Motor C++17 NDK' : '🌐 Web VSYNC'}</span>
        </div>
        ${statusMsg ? `<div class="small">${esc(statusMsg)}</div>` : ''}
        <div class="grid-3">${cards}</div>
        <div class="row mt-8">
          <button id="btnRunTasksNow" type="button" class="btn primary">⚡ Ejecutar batería cognitiva</button>
          <button id="btnTasksNext" type="button" class="btn">Continuar →</button>
        </div>
      </div>
    `;

    $('btnRunTasksNow').addEventListener('click', runAllSelectedTasks);
    $('btnTasksNext').addEventListener('click', () => {
      activeRun.tasks = { ...results };
      advanceFromStep('tasks');
    });
  };

  const runAllSelectedTasks = async () => {
    const overlay = $('taskOverlay');
    const body = $('taskOverlayBody');
    const exitBtn = $('btnTaskExit');
    let abortedAll = false;

    taskAbortController = new AbortController();
    const onExit = () => {
      abortedAll = true;
      taskAbortController?.abort();
    };
    exitBtn.addEventListener('click', onExit, { once: true });
    overlay.classList.remove('hidden');

    try {
      for (let i = 0; i < selected.length; i++) {
        if (abortedAll || !activeRun || activeRun.cancelled) break;
        const key = selected[i];
        const titleMap = { rt: '⚡ Tiempo de Reacción (RT)', stroop: '🎨 Test de Stroop', gonogo: '🚦 Go / No-Go' };
        $('taskOverlayTitle').textContent = titleMap[key] || key;
        $('taskOverlayProgress').textContent = `${i + 1} / ${selected.length}`;

        let res = null;
        if (hasNativeTasks()) {
          res = await runNativeTaskIfAvailable(`task_${key}`, { nTest, nPractice: 1 });
          if (res) {
            res = { engine: 'android_ndk_120hz', trials: res.trials, summary: res.summary };
          }
        }
        if (!res && !abortedAll) {
          res = await runWebCognitiveTask(key, body, nTest, taskAbortController.signal);
        }
        results[key] = res || { skipped: true };
      }
    } finally {
      exitBtn.removeEventListener('click', onExit);
      taskAbortController = null;
      overlay.classList.add('hidden');
      body.innerHTML = '';
    }

    if (activeRun && !activeRun.cancelled) {
      activeRun.tasks = { ...results };
      renderSummaryView(abortedAll ? 'Batería interrumpida por el usuario.' : 'Batería completada.');
    }
  };

  renderSummaryView();
}

async function runWebCognitiveTask(kind, container, nTest, signal) {
  if (signal?.aborted) return { skipped: true };
  if (kind === 'rt') return runFastWebRt(container, nTest, signal);
  if (kind === 'stroop') return runFastWebStroop(container, nTest, signal);
  if (kind === 'gonogo') return runFastWebGonogo(container, nTest, signal);
  return { skipped: true };
}

function waitClickOrAbort(btn, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(false); return; }
    const onAbort = () => {
      btn.removeEventListener('click', onClick);
      resolve(false);
    };
    const onClick = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    };
    btn.addEventListener('click', onClick, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function abortableSleep(ms, signal) {
  if (signal?.aborted) return false;
  return new Promise((resolve) => {
    const tid = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(tid);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runFastWebRt(container, nTest, signal) {
  container.innerHTML = `
    <div class="test-intro">
      <div class="test-intro-icon" style="background:#F59E0B22;color:#F59E0B">⚡</div>
      <h2>Tiempo de respuesta</h2>
      <p>Cuando aparezca el <strong>círculo verde</strong>, tócalo lo más rápido posible.</p>
      <p class="small">${nTest} ensayos rápidos (Web VSYNC).</p>
      <button class="btn-task-primary" id="btnLabTaskGo" type="button">Iniciar (${nTest} ensayos) →</button>
    </div>
  `;
  const ok = await waitClickOrAbort(container.querySelector('#btnLabTaskGo'), signal);
  if (!ok) return { skipped: true };

  const trials = [];
  let failures = 0;
  let endedEarly = false;

  for (let i = 0; i < nTest; i++) {
    if (signal?.aborted) { endedEarly = true; break; }
    container.innerHTML = `
      <div class="trial-wrap">
        <header class="trial-header">
          <span class="phase-badge">RT</span>
          <div class="progress-track"><div class="progress-fill" style="width:${(i / nTest) * 100}%"></div></div>
          <span class="trial-counter">${i + 1} / ${nTest}</span>
        </header>
        <div class="stimulus-area" id="rtZone">
          <div id="rtInner">
            <div class="rt-ring"></div>
            <p class="rt-label">Espera…</p>
          </div>
        </div>
      </div>
    `;

    const zone = container.querySelector('#rtZone');
    const delay = rand(700, 1900);

    const raceRes = await new Promise((resolve) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(tid);
        zone.removeEventListener('pointerdown', onEarly);
        signal?.removeEventListener('abort', onAbort);
      };
      const onEarly = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve('early');
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve('abort');
      };
      const tid = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve('ready');
      }, delay);
      zone.addEventListener('pointerdown', onEarly);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    if (raceRes === 'abort') { endedEarly = true; break; }
    if (raceRes === 'early') {
      const inner = container.querySelector('#rtInner');
      if (inner) inner.innerHTML = `<p class="rt-label early">¡Muy pronto!</p><p class="rt-sublabel">Espera la señal verde.</p>`;
      if (!await abortableSleep(700, signal)) { endedEarly = true; break; }
      i -= 1;
      failures += 1;
      if (failures >= 4) { endedEarly = true; break; }
      continue;
    }

    const inner = container.querySelector('#rtInner');
    if (inner) inner.innerHTML = `<div class="rt-circle"></div><p class="rt-label">¡Toca!</p>`;
    const t0 = await nextPaint();

    const rt = await new Promise((resolve) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(tid);
        zone.removeEventListener('pointerdown', onTap);
        signal?.removeEventListener('abort', onAbort);
      };
      const onTap = (e) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(eventRtMs(e, t0));
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve('abort');
      };
      const tid = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve(null);
      }, 1500);
      zone.addEventListener('pointerdown', onTap);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    if (rt === 'abort') { endedEarly = true; break; }
    if (rt != null) {
      trials.push({ trial_index: trials.length, rt_ms: rt });
      if (inner) inner.innerHTML = `<p class="rt-label">${rt} ms</p>`;
      if (!await abortableSleep(260, signal)) { endedEarly = true; break; }
    } else {
      failures += 1;
      if (!await abortableSleep(260, signal)) { endedEarly = true; break; }
    }
  }

  const valid = trials.map((t) => t.rt_ms).filter(Boolean);
  const rawMean = valid.length ? valid.reduce((s, v) => s + v, 0) / valid.length : null;
  const summary = {
    n_trials: trials.length,
    n_failed: failures,
    ended_early: endedEarly,
    mean_rt_ms: mean(valid),
    min_rt_ms: valid.length ? Math.min(...valid) : null,
    max_rt_ms: valid.length ? Math.max(...valid) : null,
    sd_rt_ms: valid.length > 1
      ? Math.round(Math.sqrt(valid.reduce((s, v) => s + (v - rawMean) ** 2, 0) / (valid.length - 1)))
      : null
  };

  return { engine: 'web_vsync', trials, summary };
}

async function runFastWebStroop(container, nTest, signal) {
  container.innerHTML = `
    <div class="test-intro">
      <div class="test-intro-icon" style="background:#6366F122;color:#6366F1">🎨</div>
      <h2>Test de Stroop</h2>
      <p>Toca el botón del color de la <strong>tinta</strong>, no lo que dice la palabra.</p>
      <p class="small">${nTest} ensayos rápidos (Web VSYNC).</p>
      <button class="btn-task-primary" id="btnLabTaskGo" type="button">Iniciar (${nTest} ensayos) →</button>
    </div>
  `;
  const ok = await waitClickOrAbort(container.querySelector('#btnLabTaskGo'), signal);
  if (!ok) return { skipped: true };

  const keys = Object.keys(STROOP_COLORS);
  const pool = [];
  for (const ink of keys) {
    for (const word of keys) {
      pool.push({ word, ink, condition: word === ink ? 'congruent' : 'incongruent' });
    }
  }
  const seq = [];
  while (seq.length < nTest) seq.push(...shuffle(pool));
  const testTrials = shuffle(seq.slice(0, nTest));
  const trials = [];

  for (let i = 0; i < testTrials.length; i++) {
    if (signal?.aborted) break;
    const tr = testTrials[i];
    container.innerHTML = `
      <div class="trial-wrap">
        <header class="trial-header">
          <span class="phase-badge">Stroop</span>
          <div class="progress-track"><div class="progress-fill" style="width:${(i / nTest) * 100}%"></div></div>
          <span class="trial-counter">${i + 1} / ${nTest}</span>
        </header>
        <div class="stimulus-area">
          <div id="stFix" class="fixation">+</div>
          <div id="stWord" class="stimulus-word hidden"></div>
        </div>
        <div class="stroop-buttons" id="stBtns">
          ${keys.map((c) => `<button type="button" class="stroop-btn" data-color="${c}" style="border-color:${STROOP_COLORS[c].hex}" disabled>${STROOP_COLORS[c].label}</button>`).join('')}
        </div>
      </div>
    `;

    if (!await abortableSleep(350, signal)) break;
    container.querySelector('#stFix')?.classList.add('hidden');
    const wordEl = container.querySelector('#stWord');
    if (wordEl) {
      wordEl.textContent = tr.word.toUpperCase();
      wordEl.style.color = STROOP_COLORS[tr.ink].hex;
      wordEl.classList.remove('hidden');
    }
    const btns = container.querySelectorAll('.stroop-btn');
    btns.forEach((b) => { b.disabled = false; });

    const t0 = await nextPaint();
    const res = await new Promise((resolve) => {
      let done = false;
      const btnBox = container.querySelector('#stBtns');
      const cleanup = () => {
        clearTimeout(tid);
        btnBox?.removeEventListener('pointerdown', onPick);
        signal?.removeEventListener('abort', onAbort);
      };
      const onPick = (e) => {
        const b = e.target.closest('.stroop-btn');
        if (!b || b.disabled || done) return;
        done = true;
        cleanup();
        resolve({ response: b.dataset.color, rt: eventRtMs(e, t0) });
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ response: null, rt: null, aborted: true });
      };
      const tid = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ response: null, rt: 3000 });
      }, 3000);
      btnBox?.addEventListener('pointerdown', onPick);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    if (res.aborted) break;
    trials.push({
      trial_index: i,
      word: tr.word,
      ink_color: tr.ink,
      condition: tr.condition,
      response: res.response,
      correct: res.response === tr.ink,
      rt_ms: res.response ? res.rt : null
    });

    if (!await abortableSleep(rand(220, 400), signal)) break;
  }

  const byC = (cond) => trials.filter((t) => t.condition === cond && t.rt_ms !== null);
  const cong = byC('congruent');
  const incong = byC('incongruent');
  const rtC = mean(cong.map((t) => t.rt_ms));
  const rtI = mean(incong.map((t) => t.rt_ms));

  const summary = {
    n_trials: trials.length,
    mean_rt_congruent: rtC,
    mean_rt_incongruent: rtI,
    stroop_effect_ms: rtC !== null && rtI !== null ? rtI - rtC : null,
    accuracy_congruent: pct(cong.filter((t) => t.correct).length, trials.filter((t) => t.condition === 'congruent').length),
    accuracy_incongruent: pct(incong.filter((t) => t.correct).length, trials.filter((t) => t.condition === 'incongruent').length)
  };

  return { engine: 'web_vsync', trials, summary };
}

async function runFastWebGonogo(container, nTest, signal) {
  container.innerHTML = `
    <div class="test-intro">
      <div class="test-intro-icon" style="background:#22C55E22;color:#22C55E">🚦</div>
      <h2>Go / No-Go</h2>
      <p>Toca cuando veas el <strong>círculo verde</strong>. <strong>No toques</strong> cuando veas el círculo rojo ✕.</p>
      <p class="small">${nTest} ensayos rápidos (Web VSYNC).</p>
      <button class="btn-task-primary" id="btnLabTaskGo" type="button">Iniciar (${nTest} ensayos) →</button>
    </div>
  `;
  const ok = await waitClickOrAbort(container.querySelector('#btnLabTaskGo'), signal);
  if (!ok) return { skipped: true };

  const nGo = Math.max(1, Math.round(nTest * 0.7));
  const seq = shuffle([...Array(nGo).fill('go'), ...Array(nTest - nGo).fill('nogo')]);
  const trials = [];

  for (let i = 0; i < seq.length; i++) {
    if (signal?.aborted) break;
    const type = seq[i];
    container.innerHTML = `
      <div class="trial-wrap">
        <header class="trial-header">
          <span class="phase-badge">Go / No-Go</span>
          <div class="progress-track"><div class="progress-fill" style="width:${(i / nTest) * 100}%"></div></div>
          <span class="trial-counter">${i + 1} / ${nTest}</span>
        </header>
        <div class="stimulus-area" id="ggZone">
          <div id="ggFix" class="fixation">+</div>
          <div id="ggStim" class="hidden"></div>
        </div>
      </div>
    `;

    if (!await abortableSleep(320, signal)) break;
    container.querySelector('#ggFix')?.classList.add('hidden');
    const stim = container.querySelector('#ggStim');
    if (stim) {
      stim.innerHTML = type === 'go'
        ? '<div class="gg-circle go-circle"></div>'
        : '<div class="gg-circle nogo-circle" style="display:flex;align-items:center;justify-content:center;font-size:48px;font-weight:900;color:#fff;">✕</div>';
      stim.classList.remove('hidden');
    }

    const t0 = await nextPaint();
    const zone = container.querySelector('#ggZone');
    const res = await new Promise((resolve) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(tid);
        zone?.removeEventListener('pointerdown', onTap);
        signal?.removeEventListener('abort', onAbort);
      };
      const onTap = (e) => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ tapped: true, rt: eventRtMs(e, t0) });
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ aborted: true });
      };
      const tid = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ tapped: false, rt: null });
      }, 1000);
      zone?.addEventListener('pointerdown', onTap);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    if (res.aborted) break;
    const correct = type === 'go' ? res.tapped : !res.tapped;
    const outcome = type === 'go'
      ? (res.tapped ? 'hit' : 'miss')
      : (res.tapped ? 'false_alarm' : 'correct_rejection');
    trials.push({ trial_index: i, type, outcome, correct, rt_ms: res.rt });

    if (!await abortableSleep(rand(180, 320), signal)) break;
  }

  const hits = trials.filter((t) => t.outcome === 'hit').length;
  const misses = trials.filter((t) => t.outcome === 'miss').length;
  const fas = trials.filter((t) => t.outcome === 'false_alarm').length;
  const crs = trials.filter((t) => t.outcome === 'correct_rejection').length;

  const summary = {
    n_trials: trials.length,
    hits,
    misses,
    false_alarms: fas,
    correct_rejections: crs,
    hit_rate: pct(hits, hits + misses),
    false_alarm_rate: pct(fas, fas + crs),
    mean_rt_hits: mean(trials.filter((t) => t.outcome === 'hit').map((t) => t.rt_ms).filter(Boolean))
  };

  return { engine: 'web_vsync', trials, summary };
}

// ── Step 5: Voice Note & IMU Handoff ──────────────────────────

function renderVoiceHandoffStep(container) {
  let clipState = null;
  let handoffResult = null;
  let unmountAudio = null;

  container.innerHTML = `
    <div class="stack">
      <div>
        <label class="field-lbl" for="vhNote">Nota de texto breve (opcional)</label>
        <textarea id="vhNote" class="textarea" maxlength="400" placeholder="Ej: Mucho viento en terreno, audio con ruido ambiente…"></textarea>
      </div>

      <div class="card" style="background:#fafafa;padding:12px;">
        <div class="between">
          <strong style="font-size:13px;">🎙️ Clip de audio local (máx 15 s)</strong>
          <span class="small">${audioSupported() ? 'Disponible' : 'No soportado'}</span>
        </div>
        <div id="vhAudioMount" class="mt-8"></div>
      </div>

      <div class="card" style="background:#fafafa;padding:12px;">
        <div class="between">
          <div>
            <strong style="font-size:13px;">🤝 Prueba de movimiento de traspaso IMU (3 s)</strong>
            <div class="small">Mide transición física del dispositivo al entregarlo/recibirlo.</div>
          </div>
          <button id="btnVhHandoff" type="button" class="btn">🤝 Probar traspaso IMU</button>
        </div>
        <div id="vhHandoffOut" class="small mono mt-8">Sin probar aún.</div>
      </div>

      <div class="row mt-8">
        <button id="btnVhNext" type="button" class="btn primary">Continuar →</button>
      </div>
    </div>
  `;

  if (audioSupported()) {
    unmountAudio = mountAudioWidget($('vhAudioMount'), {
      maxSeconds: 15,
      clip: null,
      onChange: (c) => { clipState = c; }
    });
  } else {
    $('vhAudioMount').textContent = 'MediaRecorder no disponible en este navegador.';
  }

  $('btnVhHandoff').addEventListener('click', async () => {
    const btn = $('btnVhHandoff');
    const out = $('vhHandoffOut');
    btn.disabled = true;
    out.textContent = 'Mueve o entrega el dispositivo durante 3 segundos…';

    if (isNativeApp()) {
      notifyRespondentHandoff(true, 'lab_handoff');
      await sleep(3000);
      notifyRespondentHandoff(false, 'lab_handoff');
      const tel = getNativeInterviewerTelemetry();
      handoffResult = { source: 'android_imu_400hz', telemetry: tel };
      out.textContent = `Nativo: ${JSON.stringify(tel || { ok: true })}`;
    } else {
      await sensorMgr.requestWebMotionPermission();
      sensorMgr.startWebMotion();
      const samples = [];
      let postureStart = null;
      let postureEnd = null;
      const t0 = performance.now();
      while (performance.now() - t0 < 3000) {
        const wm = sensorMgr.getWebMotionSnapshot();
        if (postureStart == null && wm.posture && wm.posture !== 'unknown') postureStart = wm.posture;
        if (wm.posture && wm.posture !== 'unknown') postureEnd = wm.posture;
        if (Number.isFinite(wm.meanG)) samples.push(wm.meanG);
        await sleep(100);
      }
      sensorMgr.stopWebMotion();
      const minG = samples.length ? Math.min(...samples) : null;
      const maxG = samples.length ? Math.max(...samples) : null;
      const peakDeltaG = (minG != null && maxG != null) ? Math.round((maxG - minG) * 1000) / 1000 : null;
      const postureChanged = Boolean(postureStart && postureEnd && postureStart !== postureEnd);
      const handoffDetected = postureChanged || (peakDeltaG != null && peakDeltaG > 0.25);
      handoffResult = {
        source: 'web_devicemotion',
        samples: samples.length,
        peakDeltaG,
        postureStart,
        postureEnd,
        postureChanged,
        handoffDetected
      };
      out.textContent = `Web IMU: deltaG=${peakDeltaG ?? '—'}, postura=${postureStart ?? '?'}→${postureEnd ?? '?'}, detectado=${handoffDetected ? 'SÍ' : 'NO'}`;
    }
    btn.disabled = false;
  });

  $('btnVhNext').addEventListener('click', () => {
    const note = $('vhNote').value.trim();
    activeRun.voiceHandoff = {
      note,
      audioMeta: clipState ? {
        mime: clipState.mime,
        durationMs: clipState.durationMs,
        size: clipState.blob?.size || 0,
        reRecords: clipState.reRecords || 0
      } : null,
      handoffTest: handoffResult
    };
    activeRun.audioBlob = clipState?.blob || null;
    advanceFromStep('voice_handoff');
  });

  activeRun.stepCleanup = () => {
    if (unmountAudio) {
      try { unmountAudio(); } catch { /* ignore */ }
      unmountAudio = null;
    }
  };
}

// ── Step 6: Offline Stress Burst (SHA-256) ────────────────────

function renderStressStep(container) {
  let lastBurstResult = null;
  let lastSavedStressRun = null;

  container.innerHTML = `
    <div class="stack">
      <div class="row">
        <label class="field-lbl" for="selStressCount" style="margin:0;">Cantidad de registros sintéticos:</label>
        <select id="selStressCount" class="select" style="width:auto;">
          <option value="10">10</option>
          <option value="25" selected>25</option>
          <option value="50">50</option>
          <option value="100">100</option>
        </select>
        <button id="btnRunStress" type="button" class="btn primary">🔥 Ejecutar burst</button>
      </div>

      <div class="progress-track">
        <div id="stressFill" class="progress-fill" style="width:0%"></div>
      </div>
      <div id="stressLog" class="small mono">Listo para ejecutar prueba de durabilidad SHA-256 + IndexedDB.</div>

      <div class="row mt-8">
        <button id="btnStressNext" type="button" class="btn">Continuar / Finalizar →</button>
      </div>
    </div>
  `;

  $('btnRunStress').addEventListener('click', async () => {
    const n = Number($('selStressCount').value) || 25;
    const btn = $('btnRunStress');
    btn.disabled = true;
    const t0 = performance.now();
    const runIds = [];

    try {
      for (let i = 0; i < n; i++) {
        if (!activeRun || activeRun.cancelled) break;
        const synthetic = {
          runId: generateRunId(),
          surveyId: activeRun.surveyId,
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          platform: activeRun.platform,
          device: {
            ...(cachedDeviceSummary?.device || {}),
            deviceId: appDeviceId,
            label: activeRun.deviceLabel
          },
          context: {
            ...activeRun.context,
            conditionTag: activeRun.context.conditionTag || 'Stress SHA-256',
            notes: `Burst sintético #${i + 1}/${n}`
          },
          modulesRun: ['stress'],
          gnss: { source: 'none', status: 'skipped', breadcrumbs: [] },
          scale: {
            answers: { l1: (i % 5) + 1, l2: ((i + 1) % 5) + 1, l3: ((i + 2) % 5) + 1 },
            itemTimes: { l1: 950 + i * 10, l2: 1100, l3: 1050 }
          },
          stress: { synthetic: true, burstIndex: i + 1, burstTotal: n },
          paradata: {
            clockWallStartMs: Date.now() - 1200,
            clockWallEndMs: Date.now(),
            clockMonoDurationMs: 1200,
            totalTimeMs: 1200
          }
        };
        const saved = await saveLabRun(synthetic, null);
        runIds.push(saved.runId);
        lastSavedStressRun = saved;
        const pctDone = Math.round(((i + 1) / n) * 100);
        $('stressFill').style.width = `${pctDone}%`;
        $('stressLog').textContent = `Guardando y encadenando ${i + 1}/${n} (${pctDone}%)…`;
      }

      const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
      const hashesPerSec = Math.round((runIds.length / (elapsedMs / 1000)) * 10) / 10;
      lastBurstResult = {
        burstCount: runIds.length,
        elapsedMs,
        hashesPerSec,
        lastRunId: runIds[runIds.length - 1] || null,
        lastSavedRun: lastSavedStressRun
      };
      $('stressLog').textContent = `✅ Burst completado: ${runIds.length} registros encadenados en ${elapsedMs} ms (${hashesPerSec} hashes/s).`;
      await refreshPendingAndList();
    } finally {
      btn.disabled = false;
    }
  });

  $('btnStressNext').addEventListener('click', () => {
    activeRun.stress = lastBurstResult;
    advanceFromStep('stress');
  });
}

// ── Finalize & Completion Card ────────────────────────────────

async function finishActiveRun() {
  if (!activeRun || activeRun.cancelled) return;
  const runCtx = activeRun;
  activeRun = null;

  clearInterval(runCtx.paradataTimer);
  const pdSnap = runCtx.paradataTracker.snapshot();
  runCtx.paradataTracker.stop();

  const isSoloStress = runCtx.modules.length === 1 &&
    runCtx.modules[0] === 'stress' &&
    runCtx.stress?.lastSavedRun;

  let finalRun;
  if (isSoloStress) {
    finalRun = runCtx.stress.lastSavedRun;
  } else {
    const devSummary = await sensorMgr.buildDeviceSummary(appDeviceId, runCtx.deviceLabel);
    const nativeEnv = devSummary.nativeEnv || null;
    const rawRun = {
      runId: runCtx.runId,
      surveyId: runCtx.surveyId,
      createdAt: runCtx.createdAt,
      completedAt: new Date().toISOString(),
      platform: runCtx.platform,
      device: {
        ...devSummary.device,
        deviceId: appDeviceId,
        label: runCtx.deviceLabel,
        refreshHz: devSummary.device?.displayRefreshHz ?? null,
        batteryPct: nativeEnv?.batteryPct ?? null,
        batteryTempC: nativeEnv?.batteryTempC ?? null
      },
      context: runCtx.context,
      modulesRun: runCtx.modulesCompleted.length ? runCtx.modulesCompleted : runCtx.modules,
      gnss: runCtx.gnss || { source: 'none', status: 'skipped', breadcrumbs: [] },
      sensors: runCtx.sensors || null,
      scale: runCtx.scale || null,
      slik: runCtx.slik || null,
      tasks: runCtx.tasks || null,
      voiceHandoff: runCtx.voiceHandoff || null,
      stress: runCtx.stress ? {
        burstCount: runCtx.stress.burstCount,
        elapsedMs: runCtx.stress.elapsedMs,
        hashesPerSec: runCtx.stress.hashesPerSec
      } : null,
      paradata: {
        clockWallStartMs: pdSnap.clockWallStartMs,
        clockWallEndMs: Date.now(),
        clockMonoDurationMs: pdSnap.elapsedMs,
        totalTimeMs: pdSnap.elapsedMs,
        tabHiddenCount: pdSnap.tabHiddenCount,
        tabHiddenMs: pdSnap.tabHiddenMs,
        missTapCount: pdSnap.missTapCount,
        missTaps: pdSnap.missTaps,
        orientationChangeCount: pdSnap.orientationChangeCount,
        orientationEvents: pdSnap.orientationEvents,
        keyboardOpenCount: pdSnap.keyboardOpenCount,
        keyboardEvents: pdSnap.keyboardEvents,
        itemTimes: runCtx.scale?.itemTimes || {},
        itemChars: runCtx.scale?.itemChars || {},
        answerChangeCount: runCtx.scale?.answerChangeCount || 0,
        navBackCount: runCtx.scale?.navBackCount || 0
      }
    };
    finalRun = await saveLabRun(rawRun, runCtx.audioBlob || null);
  }

  await refreshPendingAndList();

  $('runnerActive').classList.add('hidden');
  renderCompletionCard(finalRun, runCtx.stress);
}

function renderCompletionCard(run, stressSummary) {
  const card = $('runnerComplete');
  card.classList.remove('hidden');

  const q = run.quality || { score: null, tier: '—', flags: [] };
  const tierCls = q.score >= 80 ? 'ok' : q.score >= 60 ? 'warn' : 'err';
  const fix = run.gnss?.primaryFix;
  const integ = run.integrity || {};
  const flagsStr = (q.flags && q.flags.length) ? q.flags.join(', ') : 'sin alertas';

  card.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div>
          <h2>✅ Prueba guardada en cola offline</h2>
          <p class="sub mono">${esc(run.runId)}</p>
        </div>
        <span class="pill ${tierCls}">Calidad: ${q.score ?? '—'}/100 (${esc(q.tier)})</span>
      </div>

      <div class="grid-4">
        <div class="kpi">
          <div class="val">${q.score ?? '—'}/100</div>
          <div class="lbl">Quality Index</div>
        </div>
        <div class="kpi">
          <div class="val" style="font-size:15px">${fix ? `±${fmtNum(fix.accuracyM, 1)} m` : 'Sin fix'}</div>
          <div class="lbl">${fix?.isMock ? '⚠️ MOCK GPS' : 'GNSS Precisión'}</div>
        </div>
        <div class="kpi">
          <div class="val mono" style="font-size:14px">#${integ.seq ?? '—'} · ${esc((integ.recordHash || '').slice(0, 10))}…</div>
          <div class="lbl">Cadena SHA-256</div>
        </div>
        <div class="kpi">
          <div class="val">${integ.clockDriftMs != null ? `${integ.clockDriftMs} ms` : '—'}</div>
          <div class="lbl">Deriva de reloj</div>
        </div>
      </div>

      <div class="small mt-12">
        <strong>Banderas QC:</strong> ${esc(flagsStr)}
        ${stressSummary ? `<br/><strong>Burst SHA-256:</strong> ${stressSummary.burstCount} registros en ${stressSummary.elapsedMs} ms (${stressSummary.hashesPerSec} h/s)` : ''}
      </div>

      <div id="completeSyncMsg" class="small mt-8"></div>

      <div class="row mt-16">
        <button id="btnCompleteSyncNow" type="button" class="btn primary" ${navigator.onLine ? '' : 'disabled'}>☁️ Sincronizar ahora</button>
        <button id="btnCompleteNewRun" type="button" class="btn">🆕 Nueva prueba</button>
        <a class="btn" href="./admin.html">🗺️ Ver en Mapa</a>
      </div>
    </div>
  `;

  $('btnCompleteSyncNow').addEventListener('click', async () => {
    const btn = $('btnCompleteSyncNow');
    btn.disabled = true;
    $('completeSyncMsg').textContent = 'Sincronizando con Firebase…';
    const res = await syncLocalRunsToFirebase(db, getSyncSurveyId());
    await refreshPendingAndList();
    if (res.needsSurveyActivation) {
      $('completeSyncMsg').innerHTML = `⚠️ Permiso denegado: abre <a href="./admin.html">Admin &amp; Mapa</a>, inicia sesión y activa la encuesta <code>${esc(getSyncSurveyId())}</code>.`;
    } else if (res.error) {
      $('completeSyncMsg').textContent = `Error al sincronizar: ${res.error} (${res.sent} enviados, ${res.left} pendientes).`;
    } else {
      $('completeSyncMsg').textContent = `✅ Sincronizados ${res.sent} registros (${res.left} pendientes).`;
    }
    btn.disabled = !navigator.onLine;
  });

  $('btnCompleteNewRun').addEventListener('click', () => {
    card.classList.add('hidden');
    card.innerHTML = '';
    $('runnerSetup').classList.remove('hidden');
  });
}

// ── Tab 2: Live Sensors Monitor ───────────────────────────────

function setupLiveSensorsTab() {
  if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
    $('btnLiveIosMotion').classList.remove('hidden');
    $('btnLiveIosMotion').addEventListener('click', async () => {
      const res = await liveSensorMgr.requestWebMotionPermission();
      if (res.granted) {
        liveSensorMgr.stopWebMotion();
        liveSensorMgr.startWebMotion();
        $('btnLiveIosMotion').textContent = '✅ IMU activado';
      }
    });
  }

  $('btnLiveNoiseToggle').addEventListener('click', async () => {
    const btn = $('btnLiveNoiseToggle');
    if (liveSensorMgr._noise?.active) {
      liveSensorMgr.stopWebNoiseProbe();
      btn.textContent = '🎤 Sonda dBA (Web)';
    } else {
      const ok = await liveSensorMgr.startWebNoiseProbe();
      btn.textContent = ok ? '🔇 Detener dBA (Web)' : '⚠️ Mic denegado';
    }
  });

  $('btnLiveToggle').addEventListener('click', () => {
    if (liveMonitor.running) stopLiveMonitor();
    else startLiveMonitor();
  });
}

function startLiveMonitor() {
  if (liveMonitor.running) return;
  liveMonitor.running = true;
  liveMonitor.frameTimes = [];
  liveMonitor.hz = null;
  $('btnLiveToggle').textContent = '⏹️ Detener monitoreo';
  $('liveSensorsStatus').textContent = 'Estado: monitoreando GNSS + IMU + entorno en tiempo real…';

  liveSensorMgr.startGnss({ compareWebInNative: true });
  liveSensorMgr.startWebMotion();

  const tickRaf = (ts) => {
    if (!liveMonitor.running) return;
    liveMonitor.frameTimes.push(ts);
    while (liveMonitor.frameTimes.length > 2 && liveMonitor.frameTimes[liveMonitor.frameTimes.length - 1] - liveMonitor.frameTimes[0] > 1000) {
      liveMonitor.frameTimes.shift();
    }
    if (liveMonitor.frameTimes.length >= 10) {
      const span = liveMonitor.frameTimes[liveMonitor.frameTimes.length - 1] - liveMonitor.frameTimes[0];
      if (span > 200) {
        liveMonitor.hz = Math.round(((liveMonitor.frameTimes.length - 1) * 1000) / span);
      }
    }
    liveMonitor.rafId = requestAnimationFrame(tickRaf);
  };
  liveMonitor.rafId = requestAnimationFrame(tickRaf);

  const poll = async () => {
    if (!liveMonitor.running) return;
    const snap = await liveSensorMgr.readLiveSnapshot();
    if (!liveMonitor.running) return;
    const gnss = liveSensorMgr.getGnssState();
    renderLiveSnapshot(snap, gnss);
  };

  poll();
  liveMonitor.timer = setInterval(poll, 500);
}

function stopLiveMonitor() {
  if (!liveMonitor.running) return;
  liveMonitor.running = false;
  clearInterval(liveMonitor.timer);
  liveMonitor.timer = null;
  if (liveMonitor.rafId != null) cancelAnimationFrame(liveMonitor.rafId);
  liveMonitor.rafId = null;
  liveSensorMgr.stopGnss();
  liveSensorMgr.stopWebMotion();
  liveSensorMgr.stopWebNoiseProbe();
  $('btnLiveToggle').textContent = '▶ Iniciar monitoreo en vivo';
  $('btnLiveNoiseToggle').textContent = '🎤 Sonda dBA (Web)';
  $('liveSensorsStatus').textContent = 'Estado: detenido.';
}

function renderLiveSnapshot(snap, gnss) {
  const fix = gnss.primaryFix;
  const ne = snap.nativeEnv || {};
  const nd = snap.nativeDevice || {};
  const wm = snap.webMotion || {};

  $('lvLatLon').textContent = (fix && Number.isFinite(fix.lat))
    ? `${fix.lat.toFixed(6)}, ${fix.lon.toFixed(6)}`
    : (gnss.status || '—');
  $('lvAcc').textContent = fix?.accuracyM != null ? `±${fmtNum(fix.accuracyM, 1)} m` : '—';
  $('lvTtff').textContent = gnss.ttffMs != null ? `${Math.round(gnss.ttffMs)} ms` : '—';

  const sats = gnss.satellites;
  if (sats) {
    const consts = Array.isArray(sats.constellations)
      ? sats.constellations.join(', ')
      : (sats.constellations && typeof sats.constellations === 'object' ? Object.keys(sats.constellations).join(', ') : '');
    $('lvSats').textContent = `${sats.usedInFix ?? '?'}/${sats.inView ?? '?'} ${consts ? `(${consts})` : ''}`;
  } else {
    $('lvSats').textContent = '—';
  }

  $('lvMock').textContent = fix ? (fix.isMock ? '⚠️ MOCK' : '✅ Real') : '—';
  const posture = (ne.posture && ne.posture !== 'unknown') ? ne.posture : (wm.posture || '—');
  $('lvPosture').textContent = `${posture} · ${ne.pitchDeg ?? wm.pitchDeg ?? '—'}° / ${ne.rollDeg ?? wm.rollDeg ?? '—'}°`;
  $('lvBaro').textContent = ne.hasBarometer && ne.pressureHpa != null
    ? `${fmtNum(ne.pressureHpa, 1)} hPa / ${fmtNum(ne.baroAltitudeM, 0)} m`
    : 'N/D';
  const compass = (ne.hasMagnetometer && ne.compassDeg >= 0) ? ne.compassDeg : wm.compassDeg;
  $('lvCompass').textContent = compass != null ? `${fmtNum(compass, 0)}°` : 'N/D';
  $('lvProx').textContent = ne.hasProximity && ne.proximityCm != null ? `${fmtNum(ne.proximityCm, 1)} cm` : 'N/D';
  $('lvLux').textContent = ne.ambientLux != null ? `${fmtNum(ne.ambientLux, 0)}` : 'N/D';
  const dbVal = snap.webNoiseDb ?? (ne.ambientDbMean > 0 ? ne.ambientDbMean : null);
  $('lvDb').textContent = dbVal != null ? `${fmtNum(dbVal, 1)} dBA` : 'N/D';

  const batPct = (ne.batteryPct != null && ne.batteryPct >= 0) ? ne.batteryPct : snap.webBattery?.levelPct;
  const batTemp = (ne.batteryTempC != null && ne.batteryTempC > -50) ? `${fmtNum(ne.batteryTempC, 1)}°C` : '';
  const thermal = ne.thermalStatus || '';
  $('lvBat').textContent = [batPct != null ? `${batPct}%` : null, batTemp, thermal].filter(Boolean).join(' · ') || 'N/D';

  const hz = ne.displayRefreshHz ?? liveMonitor.hz;
  $('lvHz').textContent = hz != null ? `${hz} Hz` : '—';

  const dev = cachedDeviceSummary?.device || {};
  const modelStr = [nd.manufacturer || dev.manufacturer, nd.model || dev.model || dev.os].filter(Boolean).join(' ');
  $('lvModel').textContent = modelStr || navigator.platform || 'Web';

  const netType = snap.connection?.effectiveType || snap.connection?.type || (snap.online ? 'online' : 'offline');
  $('lvNet').textContent = `${snap.online ? '🟢' : '🟠'} ${netType}`;
  $('lvUpdatedAt').textContent = new Date().toLocaleTimeString('es-CL');

  $('liveJsonBox').textContent = JSON.stringify({ gnss, snapshot: snap, measuredHz: liveMonitor.hz }, null, 2);
}

// ── Tab 3: Queue, Sync, Data Mule, QR & Crypto Audit ──────────

function setupSyncTab() {
  $('btnRefreshRuns').addEventListener('click', refreshPendingAndList);

  $('btnSyncFirebase').addEventListener('click', async () => {
    const surveyId = $('ctxSurveyId').value.trim() || getSyncSurveyId();
    const banner = $('syncBanner');
    banner.classList.remove('hidden');
    banner.className = 'card mt-12';
    banner.textContent = `Sincronizando pendientes hacia "${surveyId}"…`;

    const res = await syncLocalRunsToFirebase(db, surveyId, ({ done, total }) => {
      banner.textContent = `Subiendo ${done} / ${total}…`;
    });
    await refreshPendingAndList();

    if (res.needsSurveyActivation) {
      banner.innerHTML = `
        <div class="stack">
          <strong>⚠️ Falta activar la encuesta destino en Firestore</strong>
          <div class="small">
            Firebase rechazó la escritura porque <code>surveys/${esc(surveyId)}</code> aún no existe o no está publicada.
            Abre <a href="./admin.html" class="btn sm">🗺️ Admin &amp; Mapa →</a>, inicia sesión con tu cuenta autorizada y pulsa
            <strong>"Activar encuesta ${esc(surveyId)}"</strong> una sola vez.
          </div>
        </div>
      `;
    } else if (res.error) {
      banner.textContent = `⚠️ Sync detenido (${res.error}): ${res.sent} enviados, ${res.left} pendientes.`;
    } else {
      banner.textContent = `✅ Sincronización completa: ${res.sent} enviados, ${res.left} pendientes.`;
    }
  });

  $('btnExportZip').addEventListener('click', async () => {
    const runs = await listLocalRuns();
    if (!runs.length) {
      alert('No hay registros locales para exportar.');
      return;
    }
    const res = await exportDataMuleZip(runs);
    const banner = $('syncBanner');
    banner.classList.remove('hidden');
    banner.className = 'card mt-12';
    banner.textContent = `📦 Exportado ${res.filename} (${res.count} registros, método: ${res.method}).`;
  });

  const handleFiles = async (files) => {
    if (!files || !files.length) return;
    const banner = $('syncBanner');
    banner.classList.remove('hidden');
    banner.className = 'card mt-12';
    let totalImp = 0;
    let totalSkip = 0;
    for (const f of files) {
      try {
        const res = await importRunsFromFile(f, { persist: true });
        totalImp += res.imported;
        totalSkip += res.skipped;
      } catch (e) {
        banner.textContent = `❌ Error importando ${f.name}: ${e?.message || e}`;
        return;
      }
    }
    await refreshPendingAndList();
    banner.textContent = `📥 Importación lista: ${totalImp} nuevos, ${totalSkip} duplicados omitidos.`;
  };

  $('btnImportPick').addEventListener('click', () => $('fileImportInput').click());
  $('fileImportInput').addEventListener('change', (e) => {
    handleFiles(e.target.files);
    e.target.value = '';
  });

  const dz = $('syncDropzone');
  dz.addEventListener('click', () => $('fileImportInput').click());
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('drag');
    handleFiles(e.dataTransfer?.files);
  });

  $('btnVerifyChain').addEventListener('click', async () => {
    const runs = await listLocalRuns();
    const report = await verifyChain(runs);
    renderAuditVerify(report);
  });

  $('btnTamperTest').addEventListener('click', async () => {
    const runs = await listLocalRuns();
    const report = await runAdversarialTamperTest(runs);
    renderAuditTamper(report);
  });

  $('btnClearLocal').addEventListener('click', async () => {
    if (!confirm('¿Eliminar TODOS los registros locales de IndexedDB en este dispositivo?')) return;
    await clearAllLocalRuns();
    await refreshPendingAndList();
    $('syncBanner').classList.add('hidden');
    $('auditResults').classList.add('hidden');
  });

  // QR Transfer
  $('btnGenQr').addEventListener('click', async () => {
    const runs = await listLocalRuns();
    if (!runs.length) {
      $('qrWrap').innerHTML = '<span class="small">No hay registros locales aún.</span>';
      return;
    }
    const pkt = buildCompactQrPacket(runs[0]);
    lastQrJson = pkt;
    const qr = qrcode(0, 'M');
    qr.addData(pkt);
    qr.make();
    const svg = qr.createSvgTag(4, 2);
    $('qrWrap').innerHTML = `
      ${svg}
      <div class="small mono">${esc(runs[0].runId)} · ${pkt.length} bytes</div>
      <pre class="code-box" style="width:100%;max-height:120px;">${esc(pkt)}</pre>
    `;
    $('btnCopyQrJson').classList.remove('hidden');
  });

  $('btnCopyQrJson').addEventListener('click', async () => {
    if (!lastQrJson) return;
    try {
      await navigator.clipboard.writeText(lastQrJson);
      $('btnCopyQrJson').textContent = '✅ Copiado';
      setTimeout(() => { $('btnCopyQrJson').textContent = '📋 Copiar JSON'; }, 2000);
    } catch {
      alert('No se pudo copiar automáticamente.');
    }
  });

  $('btnImportQrText').addEventListener('click', async () => {
    const raw = $('qrPasteInput').value.trim();
    const msg = $('qrImportMsg');
    if (!raw) {
      msg.textContent = 'Pega primero un JSON de paquete QR.';
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      const extracted = extractRunsFromParsedJson(parsed);
      if (!extracted.length) {
        msg.textContent = '⚠️ JSON válido, pero no coincide con el esquema de Field Lab.';
        return;
      }
      const res = await mergeImportedRuns(extracted, { persist: true });
      await refreshPendingAndList();
      msg.textContent = `✅ Importados: ${res.imported} · Omitidos (ya existían): ${res.skipped}.`;
      $('qrPasteInput').value = '';
    } catch (e) {
      msg.textContent = `❌ JSON inválido: ${e?.message || e}`;
    }
  });
}

function renderAuditVerify(report) {
  const box = $('auditResults');
  box.classList.remove('hidden');
  const devRows = Object.entries(report.devices || {}).map(([devId, d]) => {
    const issuesHtml = (d.issues || []).map((iss) =>
      `<li class="small">${esc(iss.severity.toUpperCase())}: ${esc(iss.message)}</li>`
    ).join('');
    return `
      <div class="kpi mt-8">
        <div class="between">
          <strong class="mono">${esc(devId)}</strong>
          <span class="pill ${d.ok ? 'ok' : 'err'}">${d.ok ? '✅ Cadena íntegra' : '❌ Corrupción detectada'}</span>
        </div>
        <div class="small mono mt-8">Registros: ${d.count} (válidos: ${d.validCount}, rotos: ${d.brokenCount}) · Head #${d.headSeq ?? '—'} (${esc((d.headHash || '').slice(0, 14))}…)</div>
        ${issuesHtml ? `<ul style="margin:6px 0 0 18px;padding:0;">${issuesHtml}</ul>` : ''}
      </div>
    `;
  }).join('');

  box.innerHTML = `
    <div class="card" style="background:#fafafa;">
      <div class="between">
        <h3>🔐 Verificación de Cadena SHA-256</h3>
        <span class="pill ${report.ok ? 'ok' : 'err'}">${report.ok ? '✅ ÍNTEGRA' : '❌ FALLOS'} · ${report.validCount}/${report.totalRecords} válidos (${report.warningCount} avisos)</span>
      </div>
      ${devRows || '<div class="small mt-8">No hay registros encadenados para auditar.</div>'}
    </div>
  `;
}

function renderAuditTamper(report) {
  const box = $('auditResults');
  box.classList.remove('hidden');
  const rows = (report.results || []).map((r) => `
    <tr>
      <td><strong>${esc(r.label)}</strong><div class="small mono">${esc(r.attack)}</div></td>
      <td><span class="pill ${r.detected ? 'ok' : 'err'}">${r.detected ? '🛡️ Detectado' : '⚠️ No detectado'}</span></td>
      <td class="small">${esc((r.issues || []).map((i) => i.type || i.message).join(', '))}</td>
    </tr>
  `).join('');

  box.innerHTML = `
    <div class="card" style="background:#fafafa;">
      <div class="between">
        <h3>🧪 Simulación de 5 Ataques Adversarios (sobre copias en memoria)</h3>
        <span class="pill ${report.detectedCount === report.totalAttacks ? 'ok' : 'warn'}">${report.detectedCount}/${report.totalAttacks} detectados (${report.detectionRatePct}%)</span>
      </div>
      <div class="table-wrap mt-8">
        <table>
          <thead><tr><th>Ataque</th><th>Resultado</th><th>Alertas SHA-256</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
  `;
}

function renderLocalRunsTable(runs) {
  const tbody = $('localRunsTbody');
  if (!runs.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="small">Sin registros locales en IndexedDB.</td></tr>';
    return;
  }

  tbody.innerHTML = runs.map((r) => {
    const fix = r.gnss?.primaryFix;
    const gpsText = fix
      ? `±${fmtNum(fix.accuracyM, 1)}m ${fix.isMock ? '<span class="pill err">MOCK</span>' : '<span class="pill ok">Real</span>'}`
      : '<span class="small">—</span>';
    const q = r.quality?.score;
    const qCls = q >= 80 ? 'ok' : q >= 60 ? 'warn' : 'err';
    const seq = r.integrity?.seq;
    const shortHash = (r.integrity?.recordHash || '').slice(0, 8);
    const syncSt = r.sync?.status || 'local';
    const syncBadge = syncSt === 'synced'
      ? '<span class="pill ok">Sincronizado</span>'
      : syncSt === 'error'
        ? `<span class="pill err" title="${esc(r.sync?.lastError || '')}">Error</span>`
        : '<span class="pill warn">Local</span>';

    return `
      <tr>
        <td class="mono small">${esc(fmtTimeShort(r.createdAt))}</td>
        <td><strong>${esc(r.device?.label || r.device?.model || '—')}</strong><div class="small mono">${esc(r.platform || '')}</div></td>
        <td>${esc(r.context?.siteTag || '—')}<div class="small">${esc(r.context?.conditionTag || '')}</div></td>
        <td>${gpsText}</td>
        <td><span class="pill ${qCls}">${q ?? '—'}</span></td>
        <td class="mono small">#${seq ?? '—'} ${esc(shortHash)}</td>
        <td>${syncBadge}</td>
        <td><button type="button" class="btn sm danger" data-del-run="${esc(r.runId)}" title="Eliminar">🗑️</button></td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-del-run]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.delRun;
      if (!confirm(`¿Eliminar el registro ${id}?`)) return;
      await deleteLocalRun(id);
      await refreshPendingAndList();
    });
  });
}

// ── Boot ──────────────────────────────────────────────────────

async function boot() {
  const platEl = $('hdrPlatform');
  if (isNativeApp()) {
    platEl.textContent = '📱 Android APK C++17';
    platEl.className = 'pill info';
  } else {
    platEl.textContent = '🌐 Webapp';
    platEl.className = 'pill';
  }

  updateOnlineHeader();
  window.addEventListener('online', updateOnlineHeader);
  window.addEventListener('offline', updateOnlineHeader);

  $('btnPrepOffline').addEventListener('click', prepareOfflineCache);

  registerServiceWorker();
  checkOfflineCacheReady();
  setupTabs();
  await initSetupContext();
  setupLiveSensorsTab();
  setupSyncTab();
  await refreshPendingAndList();
}

boot();
