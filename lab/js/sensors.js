// ─────────────────────────────────────────────────────────────
// samplux Lab — Unified Field Sensor, GNSS & Paradata Manager
// ─────────────────────────────────────────────────────────────
// Zero-dependency browser ES module supporting both the Android APK
// (`window.SampluxNative` via `../../js/nativeBridge.js`) and standard
// mobile/desktop browsers (Chrome, Safari/iOS, Firefox).
// ─────────────────────────────────────────────────────────────

import * as nativeBridge from '../../js/nativeBridge.js';
import { collectDeviceInfo } from '../../js/deviceInfo.js';

const MAX_BREADCRUMBS = 500;
const MAX_MISS_TAPS = 60;
const MAX_PARADATA_EVENTS = 60;
const MOTION_WINDOW_SIZE = 120;
const KEYBOARD_DELTA_PX = 120;

const round = (n, decimals = 2) => {
  if (n == null || !Number.isFinite(Number(n))) return null;
  const f = 10 ** decimals;
  return Math.round(Number(n) * f) / f;
};

function callNative(fnName, ...args) {
  try {
    const fn = nativeBridge?.[fnName];
    return typeof fn === 'function' ? fn(...args) : null;
  } catch {
    return null;
  }
}

function checkIsNativeApp() {
  return Boolean(callNative('isNativeApp'));
}

function classifyPostureFromAccel(ax, ay, az) {
  if (![ax, ay, az].every(Number.isFinite)) return 'unknown';
  if (Math.abs(az) > 7.8 && Math.abs(ax) < 4.0 && Math.abs(ay) < 4.0) {
    return az > 0 ? 'flat_face_up' : 'flat_face_down';
  }
  return Math.abs(ay) > Math.abs(ax) ? 'portrait_held' : 'landscape_held';
}

function classifyPostureFromOrientation(beta, gamma) {
  if (!Number.isFinite(beta) || !Number.isFinite(gamma)) return 'unknown';
  if (Math.abs(beta) < 25 && Math.abs(gamma) < 25) return 'flat_face_up';
  if (Math.abs(beta) > 155 && Math.abs(gamma) < 25) return 'flat_face_down';
  return Math.abs(gamma) > Math.abs(beta) ? 'landscape_held' : 'portrait_held';
}

function formatWebGeoFix(pos, startMonoMs) {
  const c = pos?.coords || {};
  const ts = Number.isFinite(pos?.timestamp) ? pos.timestamp : Date.now();
  return {
    lat: c.latitude ?? null,
    lon: c.longitude ?? null,
    accuracyM: round(c.accuracy, 2),
    altitudeM: round(c.altitude, 2),
    verticalAccuracyM: round(c.altitudeAccuracy, 2),
    speedMps: round(c.speed, 2),
    bearingDeg: round(c.heading, 2),
    provider: 'web_geo',
    isMock: false,
    fixTimeMs: ts,
    fixIso: new Date(ts).toISOString(),
    tMs: startMonoMs != null ? Math.round(performance.now() - startMonoMs) : 0
  };
}

function readConnectionInfo() {
  if (typeof navigator === 'undefined') return null;
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (!conn) return null;
  return {
    type: conn.type ?? null,
    effectiveType: conn.effectiveType ?? null,
    downlinkMbps: conn.downlink ?? null,
    rttMs: conn.rtt ?? null,
    saveData: conn.saveData ?? null
  };
}

async function readWebBattery(timeoutMs = 400) {
  if (typeof navigator === 'undefined' || typeof navigator.getBattery !== 'function') return null;
  try {
    const bat = await Promise.race([
      navigator.getBattery(),
      new Promise(res => setTimeout(() => res(null), timeoutMs))
    ]);
    if (!bat) return null;
    return {
      levelPct: Number.isFinite(bat.level) ? Math.round(bat.level * 100) : null,
      charging: typeof bat.charging === 'boolean' ? bat.charging : null,
      chargingTime: Number.isFinite(bat.chargingTime) ? bat.chargingTime : null,
      dischargingTime: Number.isFinite(bat.dischargingTime) ? bat.dischargingTime : null
    };
  } catch {
    return null;
  }
}

async function readWebStorage(timeoutMs = 400) {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null;
  try {
    const est = await Promise.race([
      navigator.storage.estimate(),
      new Promise(res => setTimeout(() => res(null), timeoutMs))
    ]);
    if (!est) return null;
    const quotaBytes = est.quota ?? null;
    const usageBytes = est.usage ?? null;
    return {
      quotaBytes,
      usageBytes,
      usagePct: quotaBytes ? round((usageBytes / quotaBytes) * 100, 2) : null
    };
  } catch {
    return null;
  }
}

function computeStabilityScore(stdAccelG) {
  if (stdAccelG == null || !Number.isFinite(stdAccelG)) return null;
  return Math.max(0, Math.min(100, Math.round(100 * Math.exp(-stdAccelG * 12))));
}

function describeElementTarget(el) {
  if (!el || !el.tagName) return 'unknown';
  let desc = el.tagName.toLowerCase();
  if (el.id) desc += `#${el.id}`;
  const cls = typeof el.className === 'string'
    ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.')
    : '';
  if (cls) desc += `.${cls}`;
  return desc.slice(0, 80);
}

/**
 * Gen-3 Paradata & Keyboard-vs-Rotation Tracker.
 * Distinguishes real screen orientation changes from virtual keyboard viewport resizes,
 * tracks tab visibility loss, and captures non-interactive background miss-taps.
 */
export function createRunParadataTracker(rootEl) {
  const clockWallStartMs = Date.now();
  const clockMonoStartMs = performance.now();

  let stopped = false;
  let tabHiddenCount = 0;
  let tabHiddenMs = 0;
  let hiddenSinceMs = typeof document !== 'undefined' && document.visibilityState === 'hidden'
    ? performance.now()
    : null;

  let missTapCount = 0;
  const missTaps = [];

  let orientationChangeCount = 0;
  const orientationEvents = [];
  let keyboardOpenCount = 0;
  const keyboardEvents = [];

  const getViewportDims = () => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    return {
      w: vv?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 0),
      h: vv?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 0)
    };
  };

  let { w: baseW, h: baseH } = getViewportDims();
  let lastAspectLandscape = baseW > baseH;
  let keyboardOpen = false;
  let lastOrientationEventAt = -Infinity;

  const getScreenOrientation = () => {
    if (typeof screen === 'undefined') return { type: null, angle: null };
    return {
      type: screen.orientation?.type ?? null,
      angle: screen.orientation?.angle ?? null
    };
  };

  const recordOrientationChange = (source) => {
    const now = performance.now();
    if (now - lastOrientationEventAt < 150) return;
    lastOrientationEventAt = now;

    const dims = getViewportDims();
    baseW = dims.w;
    baseH = dims.h;
    lastAspectLandscape = dims.w > dims.h;
    keyboardOpen = false;

    orientationChangeCount += 1;
    if (orientationEvents.length < MAX_PARADATA_EVENTS) {
      const ori = getScreenOrientation();
      orientationEvents.push({
        t: Math.round(now - clockMonoStartMs),
        source,
        type: ori.type,
        angle: ori.angle,
        w: Math.round(dims.w),
        h: Math.round(dims.h)
      });
    }
  };

  const onVisibilityChange = () => {
    if (stopped) return;
    const now = performance.now();
    if (document.visibilityState === 'hidden') {
      tabHiddenCount += 1;
      hiddenSinceMs = now;
    } else if (hiddenSinceMs !== null) {
      tabHiddenMs += Math.max(0, now - hiddenSinceMs);
      hiddenSinceMs = null;
    }
  };

  const INTERACTIVE_SELECTOR = [
    'button', 'a', 'input', 'select', 'textarea', 'label', 'summary',
    '[role="button"]', '[role="slider"]', '[role="checkbox"]', '[role="radio"]',
    '[role="tab"]', '[contenteditable="true"]', '[data-interactive]',
    '.slik-slider', '.slik-track'
  ].join(', ');

  const onPointerDown = (e) => {
    if (stopped || !rootEl) return;
    const target = e.target;
    if (!(target instanceof Element) || !rootEl.contains(target)) return;
    if (target.closest(INTERACTIVE_SELECTOR)) return;

    missTapCount += 1;
    if (missTaps.length < MAX_MISS_TAPS) {
      const rect = rootEl.getBoundingClientRect();
      const x = rect.width > 0 ? round((e.clientX - rect.left) / rect.width, 4) : null;
      const y = rect.height > 0 ? round((e.clientY - rect.top) / rect.height, 4) : null;
      missTaps.push({
        t: Math.round(performance.now() - clockMonoStartMs),
        x,
        y,
        target: describeElementTarget(target)
      });
    }
  };

  const onOrientationEvent = () => {
    if (stopped) return;
    recordOrientationChange('screen.orientation');
  };

  const onViewportResize = () => {
    if (stopped) return;
    const { w, h } = getViewportDims();
    const widthDelta = Math.abs(w - baseW);
    const heightDrop = baseH - h;
    const aspectLandscape = w > h;

    if (widthDelta <= 24) {
      if (!keyboardOpen && heightDrop > KEYBOARD_DELTA_PX) {
        keyboardOpen = true;
        keyboardOpenCount += 1;
        if (keyboardEvents.length < MAX_PARADATA_EVENTS) {
          keyboardEvents.push({
            t: Math.round(performance.now() - clockMonoStartMs),
            kind: 'keyboard_open',
            deltaPx: Math.round(heightDrop),
            height: Math.round(h)
          });
        }
      } else if (keyboardOpen && heightDrop <= 60) {
        keyboardOpen = false;
        if (keyboardEvents.length < MAX_PARADATA_EVENTS) {
          keyboardEvents.push({
            t: Math.round(performance.now() - clockMonoStartMs),
            kind: 'keyboard_close',
            deltaPx: Math.round(heightDrop),
            height: Math.round(h)
          });
        }
      } else if (!keyboardOpen && h > baseH) {
        baseH = h;
      }
      return;
    }

    if (aspectLandscape !== lastAspectLandscape) {
      recordOrientationChange('viewport_aspect');
    } else {
      baseW = w;
      baseH = h;
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (rootEl && typeof rootEl.addEventListener === 'function') {
    rootEl.addEventListener('pointerdown', onPointerDown, { passive: true });
  }
  const orientationObj = typeof screen !== 'undefined' ? screen.orientation : null;
  if (orientationObj && typeof orientationObj.addEventListener === 'function') {
    orientationObj.addEventListener('change', onOrientationEvent);
  } else if (typeof window !== 'undefined') {
    window.addEventListener('orientationchange', onOrientationEvent);
  }
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  if (vv && typeof vv.addEventListener === 'function') {
    vv.addEventListener('resize', onViewportResize);
  } else if (typeof window !== 'undefined') {
    window.addEventListener('resize', onViewportResize);
  }

  const snapshot = () => {
    const now = performance.now();
    const activeHiddenMs = hiddenSinceMs !== null ? Math.max(0, now - hiddenSinceMs) : 0;
    return {
      clockWallStartMs,
      clockMonoStartMs: round(clockMonoStartMs, 2),
      elapsedMs: Math.round(now - clockMonoStartMs),
      wallElapsedMs: Date.now() - clockWallStartMs,
      tabHiddenCount,
      tabHiddenMs: Math.round(tabHiddenMs + activeHiddenMs),
      missTapCount,
      missTaps: missTaps.map(ev => ({ ...ev })),
      orientationChangeCount,
      orientationEvents: orientationEvents.map(ev => ({ ...ev })),
      keyboardOpenCount,
      keyboardOpen,
      keyboardEvents: keyboardEvents.map(ev => ({ ...ev })),
      currentOrientation: getScreenOrientation()
    };
  };

  const stop = () => {
    if (stopped) return;
    if (hiddenSinceMs !== null) {
      tabHiddenMs += Math.max(0, performance.now() - hiddenSinceMs);
      hiddenSinceMs = null;
    }
    stopped = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (rootEl && typeof rootEl.removeEventListener === 'function') {
      rootEl.removeEventListener('pointerdown', onPointerDown);
    }
    if (orientationObj && typeof orientationObj.removeEventListener === 'function') {
      orientationObj.removeEventListener('change', onOrientationEvent);
    } else if (typeof window !== 'undefined') {
      window.removeEventListener('orientationchange', onOrientationEvent);
    }
    if (vv && typeof vv.removeEventListener === 'function') {
      vv.removeEventListener('resize', onViewportResize);
    } else if (typeof window !== 'undefined') {
      window.removeEventListener('resize', onViewportResize);
    }
  };

  return { snapshot, stop };
}

/**
 * Unified GNSS, IMU, Environmental & Device sensor manager across Android APK and Web.
 */
export class FieldSensorManager {
  constructor() {
    this._gnss = {
      source: checkIsNativeApp() ? 'android_native' : 'web_geo',
      status: 'idle',
      ttffMs: null,
      primaryFix: null,
      webComparisonFix: null,
      satellites: null,
      breadcrumbs: []
    };
    this._manualBreadcrumbs = [];
    this._gnssStartMonoMs = null;
    this._gnssWatchId = null;
    this._nativeGnssPollTimer = null;
    this._gnssOnUpdate = null;

    this._motion = {
      active: false,
      samples: 0,
      accelWindowG: [],
      meanG: null,
      stdG: null,
      pitchDeg: null,
      rollDeg: null,
      posture: 'unknown',
      compassDeg: null,
      lastUpdateMs: null
    };
    this._onDeviceMotion = null;
    this._onDeviceOrientation = null;

    this._noise = {
      active: false,
      db: null,
      stream: null,
      audioCtx: null,
      analyser: null,
      sourceNode: null,
      rafId: null,
      samples: []
    };
  }

  // ── GNSS ──────────────────────────────────────────────────

  startGnss({ onUpdate, minTimeMs = 1000, compareWebInNative = false } = {}) {
    this.stopGnss();

    const nativeMode = checkIsNativeApp();
    this._gnssStartMonoMs = performance.now();
    this._gnssOnUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this._manualBreadcrumbs = [];
    this._gnss = {
      source: nativeMode ? 'android_native' : 'web_geo',
      status: 'starting',
      ttffMs: null,
      primaryFix: null,
      webComparisonFix: null,
      satellites: null,
      breadcrumbs: []
    };

    if (nativeMode) {
      Promise.resolve(callNative('requestNativeLocationPermission')).catch(() => {});
      callNative('clearNativeGnssBreadcrumbs');
      callNative('startNativeGnss', minTimeMs);

      const pollNative = () => {
        const snap = callNative('getNativeGnssSnapshot');
        if (snap && typeof snap === 'object') {
          if (snap.source) this._gnss.source = snap.source;
          if (snap.fix) {
            this._gnss.primaryFix = snap.fix;
            this._gnss.status = 'tracking';
            if (snap.ttffMs != null) {
              this._gnss.ttffMs = snap.ttffMs;
            } else if (this._gnss.ttffMs == null) {
              this._gnss.ttffMs = Math.round(performance.now() - this._gnssStartMonoMs);
            }
          } else if (snap.permissionGranted === false) {
            this._gnss.status = 'permission_denied';
          } else {
            this._gnss.status = snap.tracking ? 'acquiring' : 'starting';
          }
          if (snap.satellites) this._gnss.satellites = snap.satellites;
        }

        const nativeCrumbs = callNative('getNativeGnssBreadcrumbs');
        if (Array.isArray(nativeCrumbs)) {
          const merged = [...nativeCrumbs, ...this._manualBreadcrumbs];
          this._gnss.breadcrumbs = merged.slice(-MAX_BREADCRUMBS);
        }

        this._emitGnssUpdate();
      };

      pollNative();
      this._nativeGnssPollTimer = setInterval(pollNative, 1000);

      if (compareWebInNative && typeof navigator !== 'undefined' && navigator.geolocation?.getCurrentPosition) {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            this._gnss.webComparisonFix = formatWebGeoFix(pos, this._gnssStartMonoMs);
            this._emitGnssUpdate();
          },
          () => { /* comparison optional */ },
          { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
        );
      }
      return this.getGnssState();
    }

    // Web Geolocation path
    if (typeof navigator === 'undefined' || !navigator.geolocation?.watchPosition) {
      this._gnss.status = 'unavailable';
      this._emitGnssUpdate();
      return this.getGnssState();
    }

    this._gnssWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (this._gnss.ttffMs == null) {
          this._gnss.ttffMs = Math.round(performance.now() - this._gnssStartMonoMs);
        }
        const fix = formatWebGeoFix(pos, this._gnssStartMonoMs);
        this._gnss.primaryFix = fix;
        this._gnss.status = 'tracking';
        this._pushBreadcrumb(fix);
        this._emitGnssUpdate();
      },
      (err) => {
        this._gnss.status = err?.code === 1 ? 'permission_denied' : 'error';
        this._gnss.error = err?.message || `Geolocation error (${err?.code ?? 'unknown'})`;
        this._emitGnssUpdate();
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );

    return this.getGnssState();
  }

  stopGnss() {
    if (this._nativeGnssPollTimer != null) {
      clearInterval(this._nativeGnssPollTimer);
      this._nativeGnssPollTimer = null;
    }
    if (this._gnssWatchId != null && typeof navigator !== 'undefined' && navigator.geolocation?.clearWatch) {
      try { navigator.geolocation.clearWatch(this._gnssWatchId); } catch { /* ignore */ }
      this._gnssWatchId = null;
    }
    if (checkIsNativeApp()) {
      callNative('stopNativeGnss');
    }
    if (this._gnss.status !== 'idle' && this._gnss.status !== 'unavailable') {
      this._gnss.status = 'stopped';
    }
    this._gnssOnUpdate = null;
  }

  markManualPoint(label = 'waypoint') {
    const base = this._gnss.primaryFix ? { ...this._gnss.primaryFix } : {
      lat: null,
      lon: null,
      accuracyM: null,
      altitudeM: null,
      speedMps: null,
      bearingDeg: null,
      provider: this._gnss.source,
      isMock: false
    };
    const now = Date.now();
    const pt = {
      ...base,
      manual: true,
      label: String(label || 'waypoint'),
      fixIso: base.fixIso || new Date(now).toISOString(),
      markedAtIso: new Date(now).toISOString(),
      tMs: this._gnssStartMonoMs != null ? Math.round(performance.now() - this._gnssStartMonoMs) : 0
    };
    this._manualBreadcrumbs.push(pt);
    if (this._manualBreadcrumbs.length > MAX_BREADCRUMBS) {
      this._manualBreadcrumbs.shift();
    }
    this._pushBreadcrumb(pt);
    this._emitGnssUpdate();
    return pt;
  }

  getGnssState() {
    return {
      source: this._gnss.source,
      status: this._gnss.status,
      ttffMs: this._gnss.ttffMs,
      primaryFix: this._gnss.primaryFix ? { ...this._gnss.primaryFix } : null,
      webComparisonFix: this._gnss.webComparisonFix ? { ...this._gnss.webComparisonFix } : null,
      satellites: this._gnss.satellites ? { ...this._gnss.satellites } : null,
      breadcrumbs: this._gnss.breadcrumbs.map(b => ({ ...b }))
    };
  }

  _pushBreadcrumb(pt) {
    this._gnss.breadcrumbs.push(pt);
    if (this._gnss.breadcrumbs.length > MAX_BREADCRUMBS) {
      this._gnss.breadcrumbs.shift();
    }
  }

  _emitGnssUpdate() {
    if (typeof this._gnssOnUpdate === 'function') {
      try {
        this._gnssOnUpdate(this.getGnssState());
      } catch { /* ignore listener errors */ }
    }
  }

  // ── Web Motion & Orientation ──────────────────────────────

  async requestWebMotionPermission() {
    const result = { motion: 'not_required', orientation: 'not_required', granted: true };
    try {
      if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
        result.motion = await DeviceMotionEvent.requestPermission();
        if (result.motion !== 'granted') result.granted = false;
      }
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        result.orientation = await DeviceOrientationEvent.requestPermission();
        if (result.orientation !== 'granted') result.granted = false;
      }
    } catch (err) {
      return {
        motion: result.motion,
        orientation: result.orientation,
        granted: false,
        error: err?.message || String(err)
      };
    }
    return result;
  }

  startWebMotion() {
    if (this._motion.active || typeof window === 'undefined') return;
    this._motion.active = true;
    this._motion.samples = 0;
    this._motion.accelWindowG = [];

    this._onDeviceMotion = (e) => {
      const a = e.accelerationIncludingGravity || e.acceleration;
      if (!a) return;
      const ax = a.x;
      const ay = a.y;
      const az = a.z;
      if (![ax, ay, az].every(Number.isFinite)) return;

      const g = Math.sqrt(ax * ax + ay * ay + az * az) / 9.80665;
      const win = this._motion.accelWindowG;
      win.push(g);
      if (win.length > MOTION_WINDOW_SIZE) win.shift();

      const n = win.length;
      const mean = win.reduce((s, v) => s + v, 0) / n;
      const variance = win.reduce((s, v) => s + (v - mean) ** 2, 0) / n;

      const pitchDeg = Math.atan2(ay, Math.sqrt(ax * ax + az * az)) * (180 / Math.PI);
      const rollDeg = Math.atan2(-ax, az) * (180 / Math.PI);

      this._motion.samples += 1;
      this._motion.meanG = round(mean, 4);
      this._motion.stdG = round(Math.sqrt(variance), 4);
      this._motion.pitchDeg = round(pitchDeg, 2);
      this._motion.rollDeg = round(rollDeg, 2);
      this._motion.posture = classifyPostureFromAccel(ax, ay, az);
      this._motion.lastUpdateMs = Date.now();
    };

    this._onDeviceOrientation = (e) => {
      if (Number.isFinite(e.webkitCompassHeading)) {
        this._motion.compassDeg = round(e.webkitCompassHeading, 2);
      } else if (e.absolute && Number.isFinite(e.alpha)) {
        this._motion.compassDeg = round((360 - e.alpha) % 360, 2);
      }
      if (this._motion.samples === 0 && Number.isFinite(e.beta) && Number.isFinite(e.gamma)) {
        this._motion.pitchDeg = round(e.beta, 2);
        this._motion.rollDeg = round(e.gamma, 2);
        this._motion.posture = classifyPostureFromOrientation(e.beta, e.gamma);
        this._motion.lastUpdateMs = Date.now();
      }
    };

    window.addEventListener('devicemotion', this._onDeviceMotion);
    window.addEventListener('deviceorientation', this._onDeviceOrientation);
  }

  stopWebMotion() {
    if (!this._motion.active || typeof window === 'undefined') return;
    if (this._onDeviceMotion) window.removeEventListener('devicemotion', this._onDeviceMotion);
    if (this._onDeviceOrientation) window.removeEventListener('deviceorientation', this._onDeviceOrientation);
    this._onDeviceMotion = null;
    this._onDeviceOrientation = null;
    this._motion.active = false;
  }

  getWebMotionSnapshot() {
    return {
      active: this._motion.active,
      samples: this._motion.samples,
      meanG: this._motion.meanG,
      stdG: this._motion.stdG,
      pitchDeg: this._motion.pitchDeg,
      rollDeg: this._motion.rollDeg,
      posture: this._motion.posture,
      compassDeg: this._motion.compassDeg,
      lastUpdateMs: this._motion.lastUpdateMs
    };
  }

  // ── Web Audio Noise Probe (RMS dB only, never records) ───

  async startWebNoiseProbe() {
    if (this._noise.active) return true;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return false;
    const AudioCtx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!AudioCtx) return false;

    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      const audioCtx = new AudioCtx();
      const sourceNode = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 2048;
      sourceNode.connect(analyser);

      const buf = new Float32Array(analyser.fftSize);
      this._noise = {
        active: true,
        db: null,
        stream,
        audioCtx,
        analyser,
        sourceNode,
        rafId: null,
        samples: []
      };

      const tick = () => {
        if (!this._noise.active) return;
        analyser.getFloatTimeDomainData(buf);
        let sumSq = 0;
        for (let i = 0; i < buf.length; i++) sumSq += buf[i] * buf[i];
        const rms = Math.sqrt(sumSq / buf.length);
        if (rms > 1e-6) {
          const dbfs = 20 * Math.log10(rms);
          const approxSpl = Math.max(20, Math.min(120, dbfs + 94));
          const val = round(approxSpl, 1);
          this._noise.db = val;
          this._noise.samples.push(val);
          if (this._noise.samples.length > 120) this._noise.samples.shift();
        }
        this._noise.rafId = requestAnimationFrame(tick);
      };
      this._noise.rafId = requestAnimationFrame(tick);
      return true;
    } catch {
      this.stopWebNoiseProbe();
      return false;
    }
  }

  stopWebNoiseProbe() {
    if (this._noise.rafId != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._noise.rafId);
    }
    try { this._noise.sourceNode?.disconnect(); } catch { /* ignore */ }
    try { this._noise.stream?.getTracks().forEach(t => t.stop()); } catch { /* ignore */ }
    try { this._noise.audioCtx?.close(); } catch { /* ignore */ }
    this._noise = {
      active: false,
      db: null,
      stream: null,
      audioCtx: null,
      analyser: null,
      sourceNode: null,
      rafId: null,
      samples: []
    };
  }

  // ── Unified Snapshots & Posture Window ────────────────────

  async readLiveSnapshot() {
    const isNative = checkIsNativeApp();
    const nativeEnv = isNative ? callNative('getNativeEnvironmentSnapshot') : null;
    const nativeDevice = isNative ? callNative('getNativeDeviceProfile') : null;
    const [webBattery, webStorage] = await Promise.all([readWebBattery(), readWebStorage()]);

    return {
      platform: isNative ? 'android_apk' : 'web',
      nativeEnv,
      nativeDevice,
      webMotion: this.getWebMotionSnapshot(),
      webBattery,
      webStorage,
      webNoiseDb: this._noise.active ? this._noise.db : null,
      online: typeof navigator !== 'undefined' ? Boolean(navigator.onLine) : null,
      connection: readConnectionInfo()
    };
  }

  async capturePostureWindow(durationMs = 4000, onProgress) {
    const targetMs = Math.max(200, Number(durationMs) || 4000);
    const wasMotionActive = this._motion.active;
    if (!wasMotionActive) this.startWebMotion();

    const startSamples = this._motion.samples;
    const startMs = performance.now();
    const nativeAccelSamples = [];
    const dbSamples = [];
    let lastNativeEnv = null;

    await new Promise((resolve) => {
      const stepMs = 100;
      const timer = setInterval(() => {
        const elapsedMs = performance.now() - startMs;
        if (checkIsNativeApp()) {
          const env = callNative('getNativeEnvironmentSnapshot');
          if (env) {
            lastNativeEnv = env;
            if (Number.isFinite(env.accelNormG)) nativeAccelSamples.push(env.accelNormG);
            if (Number.isFinite(env.ambientDbMean) && env.ambientDbMean > 0) dbSamples.push(env.ambientDbMean);
          }
        }
        if (this._noise.active && Number.isFinite(this._noise.db)) {
          dbSamples.push(this._noise.db);
        }

        if (typeof onProgress === 'function') {
          try {
            onProgress({
              elapsedMs: Math.min(targetMs, Math.round(elapsedMs)),
              durationMs: targetMs,
              progress: Math.min(1, elapsedMs / targetMs),
              samples: Math.max(this._motion.samples - startSamples, nativeAccelSamples.length)
            });
          } catch { /* ignore */ }
        }

        if (elapsedMs >= targetMs) {
          clearInterval(timer);
          resolve();
        }
      }, stepMs);
    });

    const webBat = await readWebBattery();
    const webSamplesDelta = Math.max(0, this._motion.samples - startSamples);

    let meanAccelG = this._motion.meanG;
    let stdAccelG = this._motion.stdG;
    let samples = webSamplesDelta || this._motion.samples;

    if (nativeAccelSamples.length > 0 && samples === 0) {
      samples = nativeAccelSamples.length;
      const m = nativeAccelSamples.reduce((s, v) => s + v, 0) / samples;
      const v = nativeAccelSamples.reduce((s, x) => s + (x - m) ** 2, 0) / samples;
      meanAccelG = round(m, 4);
      stdAccelG = round(Math.sqrt(v), 4);
    }

    if (!wasMotionActive) this.stopWebMotion();

    const env = lastNativeEnv || (checkIsNativeApp() ? callNative('getNativeEnvironmentSnapshot') : null);
    const hasBaro = env?.hasBarometer === true;
    const hasMag = env?.hasMagnetometer === true;
    const hasProx = env?.hasProximity === true;

    const ambientDbMean = dbSamples.length > 0
      ? round(dbSamples.reduce((s, v) => s + v, 0) / dbSamples.length, 1)
      : (Number.isFinite(env?.ambientDbMean) && env.ambientDbMean > 0 ? round(env.ambientDbMean, 1) : null);

    return {
      durationMs: targetMs,
      samples,
      posture: env?.posture && env.posture !== 'unknown' ? env.posture : this._motion.posture,
      stabilityScore: computeStabilityScore(stdAccelG),
      meanAccelG,
      stdAccelG,
      pitchDeg: Number.isFinite(env?.pitchDeg) ? round(env.pitchDeg, 2) : this._motion.pitchDeg,
      rollDeg: Number.isFinite(env?.rollDeg) ? round(env.rollDeg, 2) : this._motion.rollDeg,
      pressureHpa: hasBaro && Number.isFinite(env.pressureHpa) ? round(env.pressureHpa, 2) : null,
      baroAltitudeM: hasBaro && Number.isFinite(env.baroAltitudeM) && env.baroAltitudeM > -9000 ? round(env.baroAltitudeM, 2) : null,
      compassDeg: hasMag && Number.isFinite(env.compassDeg) && env.compassDeg >= 0 ? round(env.compassDeg, 2) : this._motion.compassDeg,
      proximityCm: hasProx && Number.isFinite(env.proximityCm) ? round(env.proximityCm, 2) : null,
      ambientLux: Number.isFinite(env?.ambientLux) ? round(env.ambientLux, 2) : null,
      ambientDbMean,
      batteryPct: Number.isFinite(env?.batteryPct) && env.batteryPct >= 0 ? env.batteryPct : (webBat?.levelPct ?? null),
      batteryTempC: Number.isFinite(env?.batteryTempC) && env.batteryTempC > -50 ? round(env.batteryTempC, 1) : null
    };
  }

  async buildDeviceSummary(deviceId, deviceLabel) {
    const isNative = checkIsNativeApp();
    const nativeProfile = isNative ? callNative('getNativeDeviceProfile') : null;
    const nativeEnv = isNative ? callNative('getNativeEnvironmentSnapshot') : null;
    const deviceInfo = await collectDeviceInfo().catch(() => null);
    const webBat = await readWebBattery();

    const nativeOs = nativeProfile?.androidRelease
      ? `Android ${nativeProfile.androidRelease}${nativeProfile.sdkInt ? ` (SDK ${nativeProfile.sdkInt})` : ''}`
      : (nativeProfile?.os ?? null);
    const batPct = Number.isFinite(nativeEnv?.batteryPct) && nativeEnv.batteryPct >= 0
      ? nativeEnv.batteryPct
      : (Number.isFinite(nativeProfile?.battery?.pct) && nativeProfile.battery.pct >= 0
        ? nativeProfile.battery.pct
        : (webBat?.levelPct ?? null));
    const batTempC = Number.isFinite(nativeEnv?.batteryTempC) && nativeEnv.batteryTempC > -50
      ? round(nativeEnv.batteryTempC, 1)
      : (Number.isFinite(nativeProfile?.battery?.tempC) && nativeProfile.battery.tempC > -50
        ? round(nativeProfile.battery.tempC, 1)
        : null);

    const device = {
      id: deviceId || null,
      deviceId: deviceId || null,
      label: deviceLabel || null,
      platform: isNative ? 'android_apk' : 'web',
      manufacturer: nativeProfile?.manufacturer ?? null,
      model: nativeProfile?.model ?? deviceInfo?.uaData?.model ?? null,
      os: nativeOs ?? deviceInfo?.uaData?.platform ?? (typeof navigator !== 'undefined' ? navigator.platform : null),
      osVersion: nativeProfile?.androidRelease ?? nativeProfile?.osVersion ?? deviceInfo?.uaData?.platformVersion ?? null,
      sdkInt: nativeProfile?.sdkInt ?? null,
      refreshHz: nativeEnv?.displayRefreshHz ?? nativeProfile?.displayRefreshHz ?? null,
      displayRefreshHz: nativeEnv?.displayRefreshHz ?? nativeProfile?.displayRefreshHz ?? null,
      batteryPct: batPct,
      batteryTempC: batTempC,
      thermalStatus: nativeProfile?.thermalStatus ?? null,
      networkType: nativeProfile?.networkType ?? deviceInfo?.connection?.effectiveType ?? (typeof navigator !== 'undefined' && navigator.onLine ? 'online' : 'none'),
      online: typeof navigator !== 'undefined' ? Boolean(navigator.onLine) : null,
      totalRamMb: nativeProfile?.totalRamMb ?? (deviceInfo?.hardware?.memoryGB ? deviceInfo.hardware.memoryGB * 1024 : null),
      availStorageMb: nativeProfile?.availStorageMb ?? null,
      screen: deviceInfo?.screen ?? null,
      viewport: deviceInfo?.viewport ?? null,
      cores: deviceInfo?.hardware?.cores ?? null,
      memoryGB: deviceInfo?.hardware?.memoryGB ?? null,
      maxTouchPoints: deviceInfo?.hardware?.maxTouchPoints ?? null,
      sensors: {
        hasBarometer: nativeEnv?.hasBarometer ?? false,
        hasMagnetometer: nativeEnv?.hasMagnetometer ?? false,
        hasProximity: nativeEnv?.hasProximity ?? false,
        hasDeviceMotion: typeof DeviceMotionEvent !== 'undefined',
        hasGeolocation: typeof navigator !== 'undefined' && Boolean(navigator.geolocation)
      }
    };

    return { device, deviceInfo, nativeEnv, nativeProfile };
  }
}
