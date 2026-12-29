// ─────────────────────────────────────────────────────────────
// samplux/lab — Tamper-evident SHA-256 hash chain & verification
// ─────────────────────────────────────────────────────────────
// Zero-dependency ES module compatible with browsers (including
// non-secure LAN HTTP origins where crypto.subtle is unavailable)
// and Bun/Node test runners (no DOM required).
// ─────────────────────────────────────────────────────────────

const ENVELOPE_KEYS = new Set(['integrity', 'sync']);

// FIPS 180-4 SHA-256 round constants
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
]);

const encoder = new TextEncoder();

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

/**
 * Pure-JS FIPS 180-4 SHA-256 fallback for insecure HTTP LAN origins
 * where `crypto.subtle` is undefined.
 */
function sha256PureJs(bytes) {
  const len = bytes.length;
  // Pad with 0x80, zeros, and 64-bit big-endian bit length
  const totalLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes);
  padded[len] = 0x80;

  const bitLen = len * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  const H = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += H[i].toString(16).padStart(8, '0');
  }
  return hex;
}

/**
 * Computes lowercase hex SHA-256 of a UTF-8 string.
 * Uses WebCrypto (`crypto.subtle`) when available and falls back to pure-JS SHA-256.
 */
export async function sha256Hex(str) {
  const bytes = encoder.encode(str == null ? '' : String(str));
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const buf = await subtle.digest('SHA-256', bytes);
      return bytesToHex(new Uint8Array(buf));
    } catch {
      // Fall through to pure-JS implementation if subtle rejects in restricted contexts
    }
  }
  return sha256PureJs(bytes);
}

/**
 * Deterministic JSON serialization with recursively sorted object keys.
 * Handles arrays, primitives, null, Dates/toJSON, and omits `undefined` object properties.
 */
export function canonicalStringify(obj) {
  const seen = new WeakSet();

  function serialize(val) {
    if (val === null || val === undefined) return 'null';

    const t = typeof val;
    if (t === 'boolean') return val ? 'true' : 'false';
    if (t === 'number') return Number.isFinite(val) ? String(Object.is(val, -0) ? 0 : val) : 'null';
    if (t === 'bigint') return String(val);
    if (t === 'string') return JSON.stringify(val);
    if (t !== 'object') return 'null';

    if (typeof val.toJSON === 'function') {
      return serialize(val.toJSON());
    }

    if (seen.has(val)) {
      throw new TypeError('Circular reference in canonicalStringify');
    }
    seen.add(val);

    try {
      if (Array.isArray(val)) {
        const items = new Array(val.length);
        for (let i = 0; i < val.length; i++) {
          const el = val[i];
          items[i] = (el === undefined || typeof el === 'function' || typeof el === 'symbol')
            ? 'null'
            : serialize(el);
        }
        return `[${items.join(',')}]`;
      }

      const keys = Object.keys(val).sort();
      const parts = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = val[k];
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        parts.push(`${JSON.stringify(k)}:${serialize(v)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(val);
    }
  }

  return serialize(obj);
}

function stripEnvelopeKeys(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload ?? {};
  }
  const clean = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!ENVELOPE_KEYS.has(k)) clean[k] = v;
  }
  return clean;
}

function deepClone(value) {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * Builds the tamper-evident `integrity` block for a new chained record.
 */
export async function createChainedRecord({
  prevRecord,
  deviceId,
  runId,
  payload,
  wallStartMs,
  wallEndMs,
  monoDurationMs
} = {}) {
  const resolvedDeviceId = deviceId || payload?.device?.deviceId || 'unknown';
  const resolvedRunId = runId !== undefined ? runId : payload?.runId;
  const seq = prevRecord?.integrity?.seq ? prevRecord.integrity.seq + 1 : 1;
  const prevHash = prevRecord?.integrity?.recordHash || 'GENESIS';

  const cleanPayload = stripEnvelopeKeys(payload);
  const payloadHash = await sha256Hex(canonicalStringify(cleanPayload));

  const now = Date.now();
  const endMs = (wallEndMs != null && Number.isFinite(wallEndMs)) ? wallEndMs : now;
  const startMs = (wallStartMs != null && Number.isFinite(wallStartMs)) ? wallStartMs : now;
  const wallDurationMs = Math.max(0, Math.round(endMs - startMs));

  const monoRounded = (monoDurationMs != null && Number.isFinite(monoDurationMs))
    ? Math.round(monoDurationMs)
    : null;
  const clockDriftMs = monoRounded != null ? Math.round(wallDurationMs - monoRounded) : null;
  const clockAnomaly = clockDriftMs != null && Math.abs(clockDriftMs) > 5000;

  const createdAtIso = payload?.completedAt || payload?.createdAt || new Date(endMs).toISOString();

  const recordHash = await sha256Hex(canonicalStringify({
    v: 1,
    deviceId: resolvedDeviceId,
    runId: resolvedRunId,
    seq,
    prevHash,
    createdAtIso,
    payloadHash
  }));

  return {
    v: 1,
    algo: 'SHA-256',
    deviceId: resolvedDeviceId,
    seq,
    prevHash,
    payloadHash,
    recordHash,
    createdAtIso,
    wallDurationMs,
    monoDurationMs: monoRounded,
    clockDriftMs,
    clockAnomaly
  };
}

/**
 * Verifies hash chains grouped by deviceId.
 * Distinguishes hard corruption (`error`) from partial-export heads / clock anomalies (`warning`).
 */
export async function verifyChain(records) {
  const list = Array.isArray(records) ? records : [];
  const byDevice = new Map();

  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const devId = r?.integrity?.deviceId || r?.device?.deviceId || 'unknown';
    if (!byDevice.has(devId)) byDevice.set(devId, []);
    byDevice.get(devId).push({ record: r, origIdx: i });
  }

  const devices = {};
  let validCount = 0;
  let brokenCount = 0;
  let warningCount = 0;

  for (const [devId, items] of byDevice.entries()) {
    items.sort((a, b) => {
      const sa = a.record?.integrity?.seq;
      const sb = b.record?.integrity?.seq;
      const aHas = typeof sa === 'number' && Number.isFinite(sa);
      const bHas = typeof sb === 'number' && Number.isFinite(sb);
      if (aHas && bHas && sa !== sb) return sa - sb;
      if (aHas !== bHas) return aHas ? -1 : 1;
      return a.origIdx - b.origIdx;
    });

    const issues = [];
    let devValid = 0;
    let devBroken = 0;
    let prevChained = null;
    let headHash = null;
    let headSeq = null;

    for (const { record: r, origIdx } of items) {
      const integ = r?.integrity;
      let recordHasError = false;

      const addIssue = (type, severity, seq, message) => {
        issues.push({ type, severity, seq, index: origIdx, message });
        if (severity === 'error') recordHasError = true;
        else if (severity === 'warning') warningCount += 1;
      };

      // 1. Missing integrity block
      if (!integ || typeof integ !== 'object') {
        addIssue('missing_integrity', 'error', null, 'Record is missing integrity metadata');
        devBroken += 1;
        continue;
      }

      const seq = integ.seq ?? null;

      // 2. Recompute payloadHash
      const cleanPayload = stripEnvelopeKeys(r);
      const expectedPayloadHash = await sha256Hex(canonicalStringify(cleanPayload));
      if (integ.payloadHash !== expectedPayloadHash) {
        addIssue(
          'payload_hash_mismatch',
          'error',
          seq,
          `Payload hash mismatch at seq ${seq ?? '?'}`
        );
      }

      // 3. Recompute recordHash
      const resolvedRunId = r.runId !== undefined ? r.runId : integ.runId;
      const expectedRecordHash = await sha256Hex(canonicalStringify({
        v: 1,
        deviceId: integ.deviceId ?? devId,
        runId: resolvedRunId,
        seq: integ.seq,
        prevHash: integ.prevHash,
        createdAtIso: integ.createdAtIso,
        payloadHash: integ.payloadHash
      }));
      if (integ.recordHash !== expectedRecordHash) {
        addIssue(
          'record_hash_mismatch',
          'error',
          seq,
          `Record hash mismatch at seq ${seq ?? '?'}`
        );
      }

      // 4. Sequence continuity
      if (!prevChained) {
        if (!Number.isInteger(seq) || seq < 1) {
          addIssue('invalid_seq', 'error', seq, `Invalid starting sequence number: ${seq}`);
        } else if (seq === 1) {
          if (integ.prevHash !== 'GENESIS') {
            addIssue(
              'invalid_genesis_prev_hash',
              'error',
              seq,
              `Sequence 1 must reference GENESIS, got ${integ.prevHash}`
            );
          }
        } else {
          // Subset starting mid-chain is a warning, not corruption
          addIssue(
            'partial_chain_head',
            'warning',
            seq,
            `Chain starts at seq ${seq} (> 1); earlier records not present`
          );
        }
      } else {
        const expectedSeq = prevChained.integrity.seq + 1;
        if (seq !== expectedSeq) {
          addIssue(
            'seq_gap',
            'error',
            seq,
            `Expected seq ${expectedSeq} after ${prevChained.integrity.seq}, got ${seq}`
          );
        }
        if (integ.prevHash !== prevChained.integrity.recordHash) {
          addIssue(
            'prev_hash_mismatch',
            'error',
            seq,
            `prevHash at seq ${seq} does not match previous recordHash`
          );
        }

        // 5a. Monotonic timestamp check (> 5s backward jump)
        const curMs = Date.parse(integ.createdAtIso);
        const prevMs = Date.parse(prevChained.integrity.createdAtIso);
        if (Number.isFinite(curMs) && Number.isFinite(prevMs) && curMs < prevMs - 5000) {
          addIssue(
            'timestamp_backward',
            'warning',
            seq,
            `Timestamp jumped backward by ${Math.round((prevMs - curMs) / 1000)}s`
          );
        }
      }

      // 5b. Clock drift anomaly check
      if (integ.clockAnomaly === true) {
        addIssue(
          'clock_anomaly',
          'warning',
          seq,
          `Wall vs monotonic clock drift anomaly (${integ.clockDriftMs ?? '?'} ms)`
        );
      }

      prevChained = r;
      if (typeof integ.recordHash === 'string') headHash = integ.recordHash;
      if (Number.isInteger(seq)) headSeq = seq;

      if (recordHasError) devBroken += 1;
      else devValid += 1;
    }

    validCount += devValid;
    brokenCount += devBroken;
    devices[devId] = {
      ok: devBroken === 0,
      count: items.length,
      validCount: devValid,
      brokenCount: devBroken,
      headHash,
      headSeq,
      issues
    };
  }

  return {
    ok: brokenCount === 0,
    totalRecords: list.length,
    totalDevices: byDevice.size,
    validCount,
    brokenCount,
    warningCount,
    devices
  };
}

async function synthesizeSampleChain(count = 4) {
  const baseMs = Date.UTC(2026, 0, 15, 12, 0, 0);
  const out = [];
  let prevRecord = null;
  for (let i = 0; i < count; i++) {
    const wallStartMs = baseMs + i * 60_000;
    const wallEndMs = wallStartMs + 12_500;
    const payload = {
      runId: `synth-run-${i + 1}`,
      surveyId: 'lab-demo',
      completedAt: new Date(wallEndMs).toISOString(),
      device: { deviceId: 'synth-device-01', platform: 'test' },
      context: { site: 'field-station-A', notes: `Normal run observation #${i + 1}` },
      answers: { wb1: (i % 4) + 1, wb2: ((i + 1) % 4) + 1 }
    };
    const integrity = await createChainedRecord({
      prevRecord,
      deviceId: payload.device.deviceId,
      runId: payload.runId,
      payload,
      wallStartMs,
      wallEndMs,
      monoDurationMs: 12_490
    });
    const record = { ...payload, integrity };
    out.push(record);
    prevRecord = record;
  }
  return out;
}

function mutateSingleCharInRecord(rec) {
  const flipLastChar = (s) => {
    if (!s.length) return 'X';
    const last = s[s.length - 1];
    return s.slice(0, -1) + (last === 'X' ? 'Y' : 'X');
  };
  if (typeof rec.notes === 'string') {
    rec.notes = flipLastChar(rec.notes);
    return;
  }
  if (rec.context && typeof rec.context === 'object') {
    if (typeof rec.context.notes === 'string') {
      rec.context.notes = flipLastChar(rec.context.notes);
      return;
    }
    if (typeof rec.context.site === 'string') {
      rec.context.site = flipLastChar(rec.context.site);
      return;
    }
    rec.context.notes = 'tampered';
    return;
  }
  rec.notes = 'X';
}

/**
 * Runs 5 adversarial tamper simulations on deep-cloned copies without mutating input.
 * Synthesizes 4 valid chained records if fewer than 3 records are supplied.
 */
export async function runAdversarialTamperTest(records) {
  let baseline = Array.isArray(records) && records.length >= 3 ? records : null;
  if (baseline) {
    // Ensure a single device chain has >= 3 records and is valid before attacking it
    const check = await verifyChain(baseline);
    const largestDev = Object.entries(check.devices).sort((a, b) => b[1].count - a[1].count)[0];
    if (!check.ok || !largestDev || largestDev[1].count < 3) {
      baseline = null;
    } else {
      const targetDev = largestDev[0];
      baseline = baseline
        .filter(r => (r?.integrity?.deviceId || r?.device?.deviceId || 'unknown') === targetDev)
        .sort((a, b) => (a.integrity?.seq ?? 0) - (b.integrity?.seq ?? 0));
    }
  }
  if (!baseline) {
    baseline = await synthesizeSampleChain(4);
  }

  const attacks = [
    {
      attack: 'single_char_mutation',
      label: 'Single-character payload mutation',
      mutate(chain) {
        mutateSingleCharInRecord(chain[1]);
      }
    },
    {
      attack: 'timestamp_edit',
      label: 'Timestamp edit (+60s)',
      mutate(chain) {
        const curMs = Date.parse(chain[1].integrity.createdAtIso) || Date.now();
        chain[1].integrity.createdAtIso = new Date(curMs + 60_000).toISOString();
      }
    },
    {
      attack: 'reorder_records',
      label: 'Reorder records 1 and 2',
      mutate(chain) {
        const tmp = chain[1];
        chain[1] = chain[2];
        chain[2] = tmp;
        // Swap seq numbers to simulate rewriting event order in the chain
        const s1 = chain[1].integrity.seq;
        chain[1].integrity.seq = chain[2].integrity.seq;
        chain[2].integrity.seq = s1;
      }
    },
    {
      attack: 'delete_middle_record',
      label: 'Delete middle record',
      mutate(chain) {
        chain.splice(1, 1);
      }
    },
    {
      attack: 'inject_unchained',
      label: 'Inject forged unchained record',
      mutate(chain) {
        const template = deepClone(chain[1]);
        template.runId = 'forged-run-999';
        template.integrity.seq = chain.length + 1;
        template.integrity.prevHash = 'deadbeef'.repeat(8);
        template.integrity.recordHash = '01234567'.repeat(8);
        chain.push(template);
      }
    }
  ];

  const results = [];
  let detectedCount = 0;

  for (const spec of attacks) {
    const clone = deepClone(baseline);
    spec.mutate(clone);
    const report = await verifyChain(clone);
    const issues = Object.values(report.devices).flatMap(d => d.issues);
    const detected = !report.ok || report.brokenCount > 0;
    if (detected) detectedCount += 1;
    results.push({
      attack: spec.attack,
      label: spec.label,
      detected,
      issues
    });
  }

  return {
    totalAttacks: attacks.length,
    detectedCount,
    detectionRatePct: Math.round((detectedCount / attacks.length) * 100),
    results
  };
}
