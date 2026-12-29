import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalStringify,
  sha256Hex,
  createChainedRecord,
  verifyChain,
  runAdversarialTamperTest
} from '../lab/js/cryptoChain.js';
import {
  haversineM,
  analyzeGnssTrack,
  computeQualityIndex,
  readZipEntries,
  runsToCsv,
  runsToGeoJson
} from '../lab/js/qualityMetrics.js';
import { makeZip } from '../js/zip.js';

test('canonicalStringify produces deterministic key-sorted JSON', () => {
  const a = canonicalStringify({ b: 2, a: { d: 4, c: 3, undef: undefined } });
  const b = canonicalStringify({ a: { c: 3, d: 4 }, b: 2 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"c":3,"d":4},"b":2}');
});

test('sha256Hex matches standard NIST vector', async () => {
  const h = await sha256Hex('abc');
  assert.equal(h, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('append-only SHA-256 chain verifies intact multi-run chains and detects all 5 adversarial attacks', async () => {
  const runs = [];
  let prev = null;
  for (let i = 0; i < 4; i++) {
    const base = {
      runId: `lab_test_${i + 1}`,
      createdAt: new Date(1735500000000 + i * 60000).toISOString(),
      completedAt: new Date(1735500030000 + i * 60000).toISOString(),
      device: { deviceId: 'dev_alpha', label: 'Pixel-Test' },
      context: { siteTag: 'Punto A', conditionTag: 'Atento', notes: `Run ${i + 1}` }
    };
    const integrity = await createChainedRecord({
      prevRecord: prev,
      deviceId: 'dev_alpha',
      runId: base.runId,
      payload: base,
      wallStartMs: 1735500000000 + i * 60000,
      wallEndMs: 1735500030000 + i * 60000,
      monoDurationMs: 29980
    });
    const full = { ...base, integrity, sync: { status: 'local' } };
    runs.push(full);
    prev = full;
  }

  // Sync status mutation must NOT break payloadHash
  runs[0].sync = { status: 'synced', syncedAt: new Date().toISOString() };

  const audit = await verifyChain(runs);
  assert.equal(audit.ok, true);
  assert.equal(audit.validCount, 4);
  assert.equal(audit.brokenCount, 0);

  const adv = await runAdversarialTamperTest(runs);
  assert.equal(adv.totalAttacks, 5);
  assert.equal(adv.detectedCount, 5);
  assert.equal(adv.detectionRatePct, 100);
});

test('haversineM and analyzeGnssTrack detect real walks vs teleportation/mock GPS', () => {
  // Punta Arenas Plaza de Armas (~111m per 0.001 deg lat)
  const d = haversineM(-53.1625, -70.9078, -53.1635, -70.9078);
  assert.ok(d > 105 && d < 118, `expected ~111m, got ${d}`);

  const walk = [
    { lat: -53.1625, lon: -70.9078, accuracyM: 5, isMock: false, fixTimeMs: 1000 },
    { lat: -53.1626, lon: -70.9078, accuracyM: 6, isMock: false, fixTimeMs: 6000 },
    { lat: -53.1627, lon: -70.9078, accuracyM: 8, isMock: false, fixTimeMs: 11000 }
  ];
  const walkAnalysis = analyzeGnssTrack(walk, walk[2]);
  assert.equal(walkAnalysis.kinematicOk, true);
  assert.equal(walkAnalysis.anyMockFlag, false);
  assert.equal(walkAnalysis.teleportFlags, 0);
  assert.ok(walkAnalysis.totalDistanceM > 15 && walkAnalysis.totalDistanceM < 30);

  const teleport = [
    { lat: -53.1625, lon: -70.9078, accuracyM: 5, isMock: false, fixTimeMs: 1000 },
    { lat: -51.7299, lon: -72.5062, accuracyM: 5, isMock: true, fixTimeMs: 4000 }
  ];
  const badAnalysis = analyzeGnssTrack(teleport, teleport[1]);
  assert.equal(badAnalysis.kinematicOk, false);
  assert.equal(badAnalysis.anyMockFlag, true);
  assert.ok(badAnalysis.teleportFlags >= 1);
});

test('computeQualityIndex distinguishes attentive runs from fast/mock runs', () => {
  const goodRun = {
    gnss: { primaryFix: { lat: -53.16, lon: -70.91, accuracyM: 5, isMock: false }, breadcrumbs: [], trackAnalysis: { kinematicOk: true, anyMockFlag: false, teleportFlags: 0 } },
    scale: {
      answers: { l1: 4, l2: 2, l3: 5, slik1: 35, slik2: 78 },
      presentationOrder: ['l1', 'l2', 'l3', 'slik1', 'slik2'],
      itemTimes: { l1: 2400, l2: 3100, l3: 2700, slik1: 4200, slik2: 3800 },
      answerChangeCount: 1,
      navBackCount: 0,
      slikKinetics: { slik1: { reversals: 1, dragDurationMs: 1800 } }
    },
    paradata: { totalTimeMs: 25000, tabHiddenCount: 0, tabHiddenMs: 0, missTapCount: 0, clockDriftMs: 5 },
    integrity: { recordHash: 'abc', clockAnomaly: false }
  };
  const badRun = {
    gnss: { primaryFix: { lat: -53.16, lon: -70.91, accuracyM: 5, isMock: true }, breadcrumbs: [], trackAnalysis: { kinematicOk: false, anyMockFlag: true, teleportFlags: 1 } },
    scale: {
      answers: { l1: 3, l2: 3, l3: 3 },
      presentationOrder: ['l1', 'l2', 'l3'],
      itemTimes: { l1: 180, l2: 190, l3: 200 },
      answerChangeCount: 0,
      navBackCount: 0
    },
    paradata: { totalTimeMs: 1200, tabHiddenCount: 4, tabHiddenMs: 8000, missTapCount: 12, clockDriftMs: 45000 },
    integrity: { recordHash: 'abc', clockAnomaly: true }
  };

  const qGood = computeQualityIndex(goodRun);
  const qBad = computeQualityIndex(badRun);
  assert.ok(qGood.score >= 85, `expected high score, got ${qGood.score}`);
  assert.ok(qBad.score < 50, `expected low score, got ${qBad.score}`);
  assert.ok(qBad.flags.length >= 2);
});

test('readZipEntries round-trips makeZip archives and CSV/GeoJSON exporters produce valid outputs', async () => {
  const sampleRuns = [{
    runId: 'lab_zip_1',
    createdAt: '2026-12-29T18:00:00.000Z',
    platform: 'android_apk',
    device: { deviceId: 'dev_1', label: 'Pixel-7', model: 'Pixel 7', os: 'Android 15' },
    context: { siteTag: 'Sin señal', conditionTag: 'Atento', notes: 'OK, "quoted"' },
    gnss: {
      source: 'android_native',
      status: 'locked',
      ttffMs: 2100,
      primaryFix: { lat: -53.1638, lon: -70.9171, accuracyM: 4.5, altitudeM: 25, provider: 'gps', isMock: false },
      satellites: { inView: 20, usedInFix: 12, avgCn0DbHz: 34.1 },
      breadcrumbs: [
        { lat: -53.1638, lon: -70.9171, accuracyM: 4.5, fixTimeMs: 1000 },
        { lat: -53.1640, lon: -70.9173, accuracyM: 5.1, fixTimeMs: 5000 }
      ]
    },
    quality: { score: 95, tier: 'high', flags: [] },
    integrity: { seq: 1, recordHash: 'deadbeef' }
  }];

  const csv = runsToCsv(sampleRuns);
  assert.ok(csv.includes('lab_zip_1'));
  assert.ok(csv.includes('-53.1638'));

  const geo = runsToGeoJson(sampleRuns);
  assert.equal(geo.type, 'FeatureCollection');
  assert.equal(geo.features.length, 2); // 1 Point + 1 LineString track

  const zipBlob = makeZip([
    { name: 'lab_runs.json', data: JSON.stringify({ runs: sampleRuns }) },
    { name: 'runs.csv', data: csv }
  ]);
  const entries = await readZipEntries(await zipBlob.arrayBuffer());
  assert.equal(entries.length, 2);
  const parsed = JSON.parse(entries.find(e => e.name === 'lab_runs.json').text());
  assert.equal(parsed.runs[0].runId, 'lab_zip_1');
});
