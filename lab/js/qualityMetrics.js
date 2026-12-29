// ─────────────────────────────────────────────────────────────
// samplux/lab — GNSS kinematics, PERSEG quality index, ZIP & exports
// ─────────────────────────────────────────────────────────────
// Zero-dependency ES module compatible with browsers and Bun/Node.
// ─────────────────────────────────────────────────────────────

const EARTH_RADIUS_M = 6_371_000;
const FAST_IMPOSS_MS = 300;
const VERY_FAST_MS = 800;

const utf8Decoder = new TextDecoder('utf-8');

function roundN(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function stddev(values) {
  if (values.length < 2) return null;
  const m = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - m) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

// ── Spatial & GNSS kinematics ─────────────────────────────────

/**
 * Great-circle distance in meters between two WGS-84 coordinates.
 */
export function haversineM(lat1, lon1, lat2, lon2) {
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return NaN;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

function extractCoords(pt) {
  if (!pt || typeof pt !== 'object') return null;
  const lat = Number(pt.lat ?? pt.latitude);
  const lon = Number(pt.lon ?? pt.lng ?? pt.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const alt = pt.altitudeM ?? pt.altitude ?? pt.alt;
  return {
    lat,
    lon,
    alt: (alt != null && Number.isFinite(Number(alt))) ? Number(alt) : null
  };
}

function extractAccuracy(pt) {
  const raw = pt?.accuracyM ?? pt?.accuracy ?? pt?.acc;
  const n = Number(raw);
  return (raw != null && Number.isFinite(n) && n >= 0) ? n : null;
}

function extractFixTimeSec(pt) {
  if (!pt || typeof pt !== 'object') return null;
  if (Number.isFinite(pt.elapsedRealtimeNanos)) return pt.elapsedRealtimeNanos / 1e9;
  const ms = Number(pt.fixTimeMs ?? pt.timestamp ?? pt.timeMs ?? pt.time);
  if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  if (typeof pt.fixIso === 'string') {
    const parsed = Date.parse(pt.fixIso);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return null;
}

function isMockPoint(pt) {
  return Boolean(pt && (pt.isMock === true || pt.mock === true));
}

/**
 * Analyzes GNSS breadcrumbs and primary fix for accuracy, distance, mock flags, and teleport jumps.
 */
export function analyzeGnssTrack(breadcrumbs, primaryFix) {
  const rawCrumbs = Array.isArray(breadcrumbs) ? breadcrumbs : [];
  const validCrumbs = rawCrumbs.filter(pt => extractCoords(pt) !== null);
  const hasPrimary = extractCoords(primaryFix) !== null;
  const fixes = validCrumbs.length ? validCrumbs : (hasPrimary ? [primaryFix] : []);

  const accuracies = [];
  let anyMockFlag = isMockPoint(primaryFix);
  for (const pt of fixes) {
    const acc = extractAccuracy(pt);
    if (acc !== null) accuracies.push(acc);
    if (isMockPoint(pt)) anyMockFlag = true;
  }

  let totalDistanceM = 0;
  let maxImpliedSpeedMps = 0;
  let teleportFlags = 0;

  for (let i = 0; i < fixes.length; i++) {
    const cur = fixes[i];
    if (Number.isFinite(cur.impliedSpeedMps) && cur.impliedSpeedMps > maxImpliedSpeedMps) {
      maxImpliedSpeedMps = cur.impliedSpeedMps;
    }
    if (i === 0) {
      if (cur.teleportFlag === true) teleportFlags += 1;
      continue;
    }

    const prev = fixes[i - 1];
    const c1 = extractCoords(prev);
    const c2 = extractCoords(cur);
    const distM = haversineM(c1.lat, c1.lon, c2.lat, c2.lon);
    if (Number.isFinite(distM)) totalDistanceM += distM;

    const t1 = extractFixTimeSec(prev);
    const t2 = extractFixTimeSec(cur);
    let teleport = cur.teleportFlag === true;

    if (t1 !== null && t2 !== null) {
      const dtSec = t2 - t1;
      if (dtSec > 0.2 && Number.isFinite(distM)) {
        const speed = distM / dtSec;
        if (speed > maxImpliedSpeedMps) maxImpliedSpeedMps = speed;
        const a1 = extractAccuracy(prev) ?? 15;
        const a2 = extractAccuracy(cur) ?? 15;
        const combinedAcc = Math.max(15, a1 + a2);
        if (distM > combinedAcc * 2.5 && speed > 120) {
          teleport = true;
        }
      }
    }
    if (teleport) teleportFlags += 1;
  }

  return {
    fixCount: fixes.length,
    medianAccuracyM: roundN(median(accuracies), 2),
    p95AccuracyM: roundN(percentile(accuracies, 95), 2),
    totalDistanceM: roundN(totalDistanceM, 2) ?? 0,
    maxImpliedSpeedMps: roundN(maxImpliedSpeedMps, 2) ?? 0,
    anyMockFlag,
    teleportFlags,
    kinematicOk: !anyMockFlag && teleportFlags === 0
  };
}

// ── PERSEG-inspired paradata & quality scoring ────────────────

function extractItemRts(run) {
  const src = run?.paradata?.itemTimes || run?.scale?.itemTimes || run?.itemTimes;
  if (Array.isArray(src)) {
    return src.map(Number).filter(v => Number.isFinite(v) && v > 0);
  }
  if (src && typeof src === 'object') {
    return Object.values(src).map(Number).filter(v => Number.isFinite(v) && v > 0);
  }
  if (Array.isArray(run?.scale?.items)) {
    return run.scale.items
      .map(it => Number(it?.rtMs ?? it?.durationMs ?? it?.rt))
      .filter(v => Number.isFinite(v) && v > 0);
  }
  return [];
}

function extractScaleValues(run) {
  const ans = run?.scale?.answers ?? run?.answers;
  if (!ans) return { scalarStrings: [], numericValues: [] };

  const rawValues = Array.isArray(ans)
    ? ans.map(a => (a && typeof a === 'object' && 'value' in a ? a.value : a))
    : Object.values(ans);

  const scalarStrings = [];
  const numericValues = [];
  for (const v of rawValues) {
    if (v === null || v === undefined || typeof v === 'object') continue;
    if (typeof v === 'string' && v.length > 40) continue; // Skip long open-ended text
    scalarStrings.push(String(v));
    if (typeof v === 'number' && Number.isFinite(v)) {
      numericValues.push(v);
    } else if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
      numericValues.push(Number(v));
    }
  }
  return { scalarStrings, numericValues };
}

function computeMaxLongstring(vals) {
  if (!vals.length) return 0;
  let best = 1;
  let cur = 1;
  for (let i = 1; i < vals.length; i++) {
    if (vals[i] === vals[i - 1]) {
      cur += 1;
      if (cur > best) best = cur;
    } else {
      cur = 1;
    }
  }
  return best;
}

function lag1Autocorr(series) {
  if (series.length < 3) return null;
  const n = series.length;
  const mean = series.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const d = series[i] - mean;
    den += d * d;
    if (i > 0) num += (series[i - 1] - mean) * d;
  }
  if (den <= 1e-12) return null;
  return Math.max(-1, Math.min(1, num / den));
}

function extractSlikStats(run) {
  const slik = run?.slik;
  if (!slik || typeof slik !== 'object') {
    return { reversals: null, avgDurationMs: null };
  }
  const items = Array.isArray(slik) ? slik : (Array.isArray(slik.items) ? slik.items : null);
  let reversals = slik.reversals ?? slik.totalReversals ?? null;
  let avgDurationMs = slik.avgDurationMs ?? slik.meanDurationMs ?? null;

  if (items && items.length) {
    if (reversals == null) {
      reversals = items.reduce((s, it) => s + (Number(it?.reversals ?? it?.directionChanges) || 0), 0);
    }
    if (avgDurationMs == null) {
      const durs = items.map(it => Number(it?.durationMs ?? it?.rtMs)).filter(Number.isFinite);
      if (durs.length) avgDurationMs = durs.reduce((s, v) => s + v, 0) / durs.length;
    }
  }
  return {
    reversals: reversals != null && Number.isFinite(Number(reversals)) ? Number(reversals) : null,
    avgDurationMs: avgDurationMs != null && Number.isFinite(Number(avgDurationMs)) ? roundN(Number(avgDurationMs), 1) : null
  };
}

function getCognitiveSummaries(run) {
  const cog = run?.cognitive || run?.tasks || {};
  const ans = run?.answers || {};
  const rt = cog.rt || cog.task_rt || ans.task_rt || null;
  const stroop = cog.stroop || cog.task_stroop || ans.task_stroop || null;
  const gonogo = cog.gonogo || cog.task_gonogo || ans.task_gonogo || null;
  return {
    rt: rt?.summary || rt || null,
    rtTrials: Array.isArray(rt?.trials) ? rt.trials : [],
    stroop: stroop?.summary || stroop || null,
    stroopTrials: Array.isArray(stroop?.trials) ? stroop.trials : [],
    gonogo: gonogo?.summary || gonogo || null,
    gonogoTrials: Array.isArray(gonogo?.trials) ? gonogo.trials : []
  };
}

function evaluateCognitiveValidity(cog) {
  const hasRt = cog.rt && (cog.rt.mean_rt_ms != null || cog.rt.n_trials != null);
  const hasStroop = cog.stroop && (cog.stroop.n_trials != null || cog.stroop.accuracy_congruent != null);
  const hasGonogo = cog.gonogo && (cog.gonogo.n_trials != null || cog.gonogo.hit_rate != null);
  if (!hasRt && !hasStroop && !hasGonogo) return null;

  if (hasRt) {
    if (cog.rt.ended_early) return false;
    const meanRt = Number(cog.rt.mean_rt_ms);
    if (!Number.isFinite(meanRt) || meanRt < 120 || meanRt > 2000) return false;
  }
  if (hasStroop) {
    const accC = Number(cog.stroop.accuracy_congruent ?? 100);
    const accI = Number(cog.stroop.accuracy_incongruent ?? 100);
    if ((accC + accI) / 2 < 50) return false;
  }
  if (hasGonogo) {
    const hitRate = Number(cog.gonogo.hit_rate ?? 100);
    const faRate = Number(cog.gonogo.false_alarm_rate ?? 0);
    if (hitRate < 50 || faRate > 60) return false;
  }
  return true;
}

/**
 * Computes PERSEG-inspired paradata features and an interpretable 0..100 quality index.
 */
export function computeQualityIndex(run) {
  const r = run || {};
  const pd = r.paradata || {};
  const itemRts = extractItemRts(r);
  const logRts = itemRts.map(rt => Math.log(Math.max(1, rt)));

  const fastImpossPct = itemRts.length
    ? roundN((itemRts.filter(v => v < FAST_IMPOSS_MS).length / itemRts.length) * 100, 2)
    : 0;
  const veryFastPct = itemRts.length
    ? roundN((itemRts.filter(v => v < VERY_FAST_MS).length / itemRts.length) * 100, 2)
    : 0;
  const medianItemMs = roundN(median(itemRts), 1);

  let rtIqrLog = null;
  if (logRts.length >= 2) {
    rtIqrLog = roundN(percentile(logRts, 75) - percentile(logRts, 25), 4);
  }

  let rtDiffMad = null;
  if (logRts.length >= 3) {
    const diffs = [];
    for (let i = 1; i < logRts.length; i++) diffs.push(logRts[i] - logRts[i - 1]);
    const medDiff = median(diffs);
    const absDevs = diffs.map(d => Math.abs(d - medDiff));
    rtDiffMad = roundN(median(absDevs), 4);
  }

  const rtAutocorr1 = roundN(lag1Autocorr(logRts), 4);

  const answerChangeCount = Number(r.scale?.answerChangeCount ?? pd.answerChangeCount ?? r.answerChangeCount ?? 0) || 0;
  const navBackCount = Number(r.scale?.navBackCount ?? pd.navBackCount ?? r.navBackCount ?? 0) || 0;
  const missTapCount = Number(pd.missTapCount ?? r.missTapCount ?? 0) || 0;
  const tabHiddenCount = Number(pd.tabHiddenCount ?? r.tabHiddenCount ?? 0) || 0;
  const tabHiddenMs = Number(pd.tabHiddenMs ?? r.tabHiddenMs ?? 0) || 0;

  const { scalarStrings, numericValues } = extractScaleValues(r);
  const maxLongstring = computeMaxLongstring(scalarStrings);
  const irv = roundN(stddev(numericValues), 4);

  const slik = extractSlikStats(r);
  const cog = getCognitiveSummaries(r);
  const cognitiveValid = evaluateCognitiveValidity(cog);

  const gnss = analyzeGnssTrack(
    r.gnss?.breadcrumbs ?? r.breadcrumbs,
    r.gnss?.primaryFix ?? r.gnss?.fix ?? r.primaryFix ?? r.geo
  );
  const gnssKinematicOk = gnss.fixCount > 0 ? gnss.kinematicOk : null;

  const integ = r.integrity;
  const chainPresent = Boolean(integ && typeof integ.recordHash === 'string' && integ.recordHash.length === 64);
  const clockOk = integ
    ? (integ.clockAnomaly === true ? false : (integ.clockDriftMs != null ? Math.abs(integ.clockDriftMs) <= 5000 : true))
    : null;

  // Interpretable penalty model starting from 100
  let score = 100;
  const flags = [];

  if (fastImpossPct >= 30) {
    score -= 35;
    flags.push('fast_impossible_high');
  } else if (fastImpossPct >= 10) {
    score -= 20;
    flags.push('fast_impossible');
  } else if (fastImpossPct > 0) {
    score -= 10;
    flags.push('fast_impossible_minor');
  }

  if (veryFastPct >= 50 && fastImpossPct < 30) {
    score -= 15;
    flags.push('very_fast_responding');
  }

  if (maxLongstring >= 6 || (irv !== null && irv === 0 && numericValues.length >= 5)) {
    score -= 25;
    flags.push('straightlining');
  } else if (maxLongstring >= 4 && scalarStrings.length >= 5) {
    score -= 10;
    flags.push('mild_longstring');
  }

  if (gnss.anyMockFlag) {
    score -= 65;
    flags.push('mock_gps');
  }
  if (gnss.teleportFlags > 0) {
    score -= 45;
    flags.push('gnss_teleport');
  }

  if (clockOk === false) {
    score -= 20;
    flags.push('clock_anomaly');
  }

  if (!chainPresent) {
    score -= 5;
    flags.push('no_integrity_chain');
  }

  if (missTapCount >= 10) {
    score -= 15;
    flags.push('excessive_misstaps');
  } else if (missTapCount >= 5) {
    score -= 8;
    flags.push('elevated_misstaps');
  }

  if (tabHiddenMs >= 60_000 || tabHiddenCount >= 5) {
    score -= 10;
    flags.push('excessive_tab_hidden');
  }

  if (cognitiveValid === false) {
    score -= 25;
    flags.push('low_cognitive_accuracy');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const tier = score >= 80 ? 'high' : score >= 60 ? 'moderate' : score >= 40 ? 'low_effort' : 'flagged';

  return {
    score,
    tier,
    flags,
    features: {
      fastImpossPct,
      veryFastPct,
      medianItemMs,
      rtIqrLog,
      rtDiffMad,
      rtAutocorr1,
      answerChangeCount,
      navBackCount,
      missTapCount,
      tabHiddenCount,
      tabHiddenMs,
      maxLongstring,
      irv,
      slikReversals: slik.reversals,
      slikAvgDurationMs: slik.avgDurationMs,
      cognitiveValid,
      gnssKinematicOk,
      clockOk,
      chainPresent
    }
  };
}

// ── Pure-JS ZIP reader (Method 0 stored + Method 8 deflate) ───

function findEocdOffset(bytes) {
  const minOffset = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset + i, 22);
      const commentLen = view.getUint16(20, true);
      if (i + 22 + commentLen === bytes.length) return i;
    }
  }
  return -1;
}

async function decompressDeflateRaw(compressedBytes) {
  if (typeof globalThis.DecompressionStream === 'function') {
    const ds = new globalThis.DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(compressedBytes).then(() => writer.close());
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  // Runtime fallback for older Node/Bun without DecompressionStream
  try {
    const zlib = await import('node:zlib');
    return new Uint8Array(zlib.inflateRawSync(compressedBytes));
  } catch {
    throw new Error('Deflate decompression requires DecompressionStream("deflate-raw")');
  }
}

/**
 * Reads entries from a ZIP buffer. Supports method 0 (stored) and method 8 (deflate),
 * using the Central Directory so entries with bit-3 data descriptors (Java ZipOutputStream) parse cleanly.
 */
export async function readZipEntries(arrayBuffer) {
  const bytes = ArrayBuffer.isView(arrayBuffer)
    ? new Uint8Array(arrayBuffer.buffer, arrayBuffer.byteOffset, arrayBuffer.byteLength)
    : new Uint8Array(arrayBuffer);

  if (bytes.length < 22) {
    throw new Error('Invalid ZIP archive: too small');
  }

  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End-of-Central-Directory record not found');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const entries = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at offset ${cursor}`);
    }

    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);

    const name = utf8Decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for "${name}"`);
    }

    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) {
      throw new Error(`Truncated ZIP entry "${name}"`);
    }

    const compressed = bytes.subarray(dataStart, dataEnd);
    let outBytes;
    if (method === 0) {
      outBytes = compressed.slice();
    } else if (method === 8) {
      outBytes = await decompressDeflateRaw(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}"`);
    }

    entries.push({
      name,
      bytes: outBytes,
      text() {
        return utf8Decoder.decode(outBytes);
      }
    });
  }

  return entries;
}

// ── Tidy RFC-4180 CSV & GeoJSON exporters ─────────────────────

const CSV_HEADERS = [
  'run_id', 'survey_id', 'completed_at', 'platform',
  'device_id', 'device_model', 'device_os', 'site', 'interviewer_id', 'context_tags',
  'gnss_lat', 'gnss_lon', 'gnss_alt_m', 'gnss_acc_m', 'gnss_ttff_ms',
  'gnss_sats_used', 'gnss_sats_in_view', 'gnss_mock', 'gnss_teleport_flags',
  'gnss_distance_m', 'gnss_fix_count',
  'sensor_posture', 'sensor_pressure_hpa', 'sensor_baro_alt_m', 'sensor_compass_deg',
  'sensor_lux', 'sensor_dba_mean', 'sensor_dba_peak', 'sensor_battery_pct', 'sensor_battery_temp_c',
  'scale_item_count', 'scale_mean', 'scale_irv', 'scale_max_longstring',
  'slik_reversals', 'slik_avg_duration_ms',
  'rt_mean_ms', 'rt_mean_hw_us', 'rt_n_trials',
  'stroop_congruent_ms', 'stroop_incongruent_ms', 'stroop_effect_ms',
  'stroop_acc_congruent_pct', 'stroop_acc_incongruent_pct', 'stroop_mean_hw_us',
  'gonogo_hit_rate_pct', 'gonogo_false_alarm_rate_pct', 'gonogo_mean_rt_hits_ms',
  'gonogo_mean_hw_us', 'gonogo_microflinches',
  'total_time_ms', 'median_item_ms', 'fast_imposs_pct',
  'tab_hidden_count', 'tab_hidden_ms', 'miss_tap_count',
  'answer_change_count', 'nav_back_count', 'clock_drift_ms',
  'quality_score', 'quality_tier', 'quality_flags',
  'chain_seq', 'chain_record_hash', 'chain_prev_hash'
];

function csvCell(val) {
  if (val === null || val === undefined) return '';
  const s = String(val);
  if (s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function meanHwUsFromTrials(trials) {
  const vals = trials.map(t => Number(t?.rt_hw_us)).filter(v => Number.isFinite(v) && v > 0);
  if (!vals.length) return null;
  return Math.round(vals.reduce((s, v) => s + v, 0) / vals.length);
}

/**
 * Exports an array of lab/survey runs as a tidy RFC-4180 CSV (1 row per run).
 */
export function runsToCsv(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const lines = [CSV_HEADERS.join(',')];

  for (const r of list) {
    const q = computeQualityIndex(r);
    const f = q.features;
    const fix = r?.gnss?.primaryFix ?? r?.gnss?.fix ?? r?.primaryFix ?? r?.geo ?? null;
    const coords = extractCoords(fix);
    const gnss = analyzeGnssTrack(r?.gnss?.breadcrumbs ?? r?.breadcrumbs, fix);
    const sats = r?.gnss?.satellites || {};
    const sens = {
      ...(r?.deviceInfo?.nativeEnv || {}),
      ...(r?.sensors?.nativeEnv || {}),
      ...(r?.sensors?.postureSnapshot || {}),
      ...(r?.sensors || {})
    };
    const cog = getCognitiveSummaries(r);
    const { numericValues } = extractScaleValues(r);
    const scaleMean = numericValues.length
      ? roundN(numericValues.reduce((s, v) => s + v, 0) / numericValues.length, 3)
      : (r?.scale?.mean ?? null);

    const dev = r?.device || {};
    const ua = r?.deviceInfo?.uaData || {};
    const ctx = r?.context || {};
    const iv = r?.interviewer || {};
    const pd = r?.paradata || {};
    const integ = r?.integrity || {};

    const tags = Array.isArray(ctx.tags) ? ctx.tags.join('|') : (ctx.conditionTag ?? ctx.tags ?? '');
    const osStr = dev.os
      ? `${dev.os}${dev.osVersion ? ' ' + dev.osVersion : ''}`
      : (ua.platform ? `${ua.platform}${ua.platformVersion ? ' ' + ua.platformVersion : ''}` : '');

    const totalTimeMs = pd.totalTimeMs ?? pd.totalTime ?? r?.totalTimeMs ?? r?.totalTime ?? integ.wallDurationMs ?? null;
    const rtMeanUs = cog.rt?.mean_rt_hw_us ?? meanHwUsFromTrials(cog.rtTrials);
    const stroopMeanUs = cog.stroop?.mean_rt_hw_us ?? meanHwUsFromTrials(cog.stroopTrials);
    const gonogoMeanUs = cog.gonogo?.mean_rt_hw_us ?? meanHwUsFromTrials(cog.gonogoTrials);

    const row = [
      r?.runId ?? r?.responseId ?? r?.id ?? '',
      r?.surveyId ?? '',
      r?.completedAt ?? r?.createdAt ?? integ.createdAtIso ?? '',
      r?.platform ?? dev.platform ?? '',
      integ.deviceId ?? dev.deviceId ?? '',
      dev.model ?? ua.model ?? '',
      osStr,
      ctx.siteTag ?? ctx.site ?? iv.site ?? '',
      ctx.interviewerId ?? iv.interviewerId ?? '',
      tags,
      coords?.lat ?? '',
      coords?.lon ?? '',
      coords?.alt ?? '',
      extractAccuracy(fix) ?? gnss.medianAccuracyM ?? '',
      r?.gnss?.ttffMs ?? '',
      sats.usedInFix ?? '',
      sats.inView ?? '',
      gnss.anyMockFlag ? 1 : 0,
      gnss.teleportFlags,
      gnss.totalDistanceM,
      gnss.fixCount,
      sens.posture ?? ctx.posture ?? '',
      sens.pressureHpa ?? '',
      sens.baroAltitudeM ?? '',
      sens.compassDeg ?? '',
      sens.ambientLux ?? '',
      sens.ambientDbMean ?? '',
      sens.ambientDbPeak ?? '',
      sens.batteryPct ?? '',
      sens.batteryTempC ?? '',
      numericValues.length,
      scaleMean ?? '',
      f.irv ?? '',
      f.maxLongstring,
      f.slikReversals ?? '',
      f.slikAvgDurationMs ?? '',
      cog.rt?.mean_rt_ms ?? '',
      rtMeanUs ?? '',
      cog.rt?.n_trials ?? '',
      cog.stroop?.mean_rt_congruent ?? '',
      cog.stroop?.mean_rt_incongruent ?? '',
      cog.stroop?.stroop_effect_ms ?? '',
      cog.stroop?.accuracy_congruent ?? '',
      cog.stroop?.accuracy_incongruent ?? '',
      stroopMeanUs ?? '',
      cog.gonogo?.hit_rate ?? '',
      cog.gonogo?.false_alarm_rate ?? '',
      cog.gonogo?.mean_rt_hits ?? '',
      gonogoMeanUs ?? '',
      cog.gonogo?.nogo_microflinches ?? '',
      totalTimeMs ?? '',
      f.medianItemMs ?? '',
      f.fastImpossPct,
      f.tabHiddenCount,
      f.tabHiddenMs,
      f.missTapCount,
      f.answerChangeCount,
      f.navBackCount,
      integ.clockDriftMs ?? '',
      q.score,
      q.tier,
      q.flags.join('|'),
      integ.seq ?? '',
      integ.recordHash ?? '',
      integ.prevHash ?? ''
    ];

    lines.push(row.map(csvCell).join(','));
  }

  return lines.join('\r\n');
}

/**
 * Exports runs as a GeoJSON FeatureCollection with Point features for primary fixes
 * and LineString features for runs with >= 2 GNSS breadcrumbs.
 */
export function runsToGeoJson(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const features = [];

  for (const r of list) {
    const runId = r?.runId ?? r?.responseId ?? r?.id ?? null;
    const surveyId = r?.surveyId ?? null;
    const completedAt = r?.completedAt ?? r?.createdAt ?? r?.integrity?.createdAtIso ?? null;
    const q = computeQualityIndex(r);
    const fix = r?.gnss?.primaryFix ?? r?.gnss?.fix ?? r?.primaryFix ?? r?.geo ?? null;
    const crumbs = r?.gnss?.breadcrumbs ?? r?.breadcrumbs ?? [];
    const track = analyzeGnssTrack(crumbs, fix);

    const primaryCoords = extractCoords(fix);
    if (primaryCoords) {
      features.push({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: primaryCoords.alt !== null
            ? [primaryCoords.lon, primaryCoords.lat, primaryCoords.alt]
            : [primaryCoords.lon, primaryCoords.lat]
        },
        properties: {
          featureKind: 'primary_fix',
          runId,
          surveyId,
          completedAt,
          accuracyM: extractAccuracy(fix),
          isMock: isMockPoint(fix),
          qualityScore: q.score,
          qualityTier: q.tier,
          chainSeq: r?.integrity?.seq ?? null,
          recordHash: r?.integrity?.recordHash ?? null
        }
      });
    }

    const lineCoords = [];
    if (Array.isArray(crumbs)) {
      for (const pt of crumbs) {
        const c = extractCoords(pt);
        if (c) lineCoords.push(c.alt !== null ? [c.lon, c.lat, c.alt] : [c.lon, c.lat]);
      }
    }
    if (lineCoords.length >= 2) {
      features.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: lineCoords
        },
        properties: {
          featureKind: 'gnss_track',
          runId,
          surveyId,
          fixCount: track.fixCount,
          totalDistanceM: track.totalDistanceM,
          maxImpliedSpeedMps: track.maxImpliedSpeedMps,
          teleportFlags: track.teleportFlags,
          anyMockFlag: track.anyMockFlag,
          kinematicOk: track.kinematicOk
        }
      });
    }
  }

  return {
    type: 'FeatureCollection',
    features
  };
}
