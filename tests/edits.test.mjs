import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEdits, withEdits, buildChanges, searchResponses, findFolioItem, normalizeFolio, sameAnswer, editLogRows, lockReason } from '../js/edits.js';

const def = {
  settings: { consent: { enabled: true, itemId: 'consent' } },
  items: [
    { id: 'intro', type: 'info', prompt: 'x' },
    { id: 'consent', type: 'single_choice', options: [{ code: 1, label: 'Sí' }] },
    { id: 'num_folio', type: 'number', prompt: 'Folio' },
    { id: 'fuma', type: 'yes_no' },
    { id: 'cuantos', type: 'number', required: true, showIf: { item: 'fuma', in: ['yes'] } },
    { id: 'marca', type: 'text', showIf: { item: 'cuantos' } },
    { id: 'multi', type: 'multi_choice', options: [{ code: 1, label: 'a' }, { code: 9, label: 'Otro' }], followUp: { id: 'multi_otro', whenCode: 9 } },
    { id: 'rt', type: 'task_rt' }
  ]
};
const doc = (...list) => ({ n: list.length, edits: Object.fromEntries(list.map((e, i) => [`e${i + 1}`, { by: 'a@umag.cl', at: '2026-11-29T12:00:00Z', reason: 'error_clic', note: '', ...e }])) });

test('corrections override in order; the original object is untouched', () => {
  const original = { fuma: 'yes', cuantos: 5 };
  const r = applyEdits(original, doc({ changes: { cuantos: { from: 5, to: 6 } } }, { changes: { cuantos: { from: 6, to: 7 }, fuma: { from: 'yes', to: null } } }));
  assert.deepEqual(r.answers, { cuantos: 7 });
  assert.deepEqual(r.items.sort(), ['cuantos', 'fuma']);
  assert.deepEqual(original, { fuma: 'yes', cuantos: 5 });
  assert.equal(applyEdits({}, { edits: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`e${i + 1}`, { changes: { q: { from: null, to: i + 1 } } }])) }).answers.q, 11);  // numeric, not "e10" < "e2"
});

test('going back to the original leaves the history but no differing items', () => {
  const r = applyEdits({ q: 1 }, doc({ changes: { q: { from: 1, to: 2 } } }, { changes: { q: { from: 2, to: 1 } } }));
  assert.deepEqual(r.items, []);
  assert.equal(r.history.length, 2);
});

test('a submission cannot fake the edited mark', () => {
  const d = withEdits({ answers: { q: 1 }, editInfo: { count: 9 }, originalAnswers: { q: 2 } }, { q: 1 }, undefined);
  assert.equal(d.editInfo, null);
  assert.equal('originalAnswers' in d, false);
});

test('only what changed is recorded; equal values in another shape are not changes', () => {
  assert.deepEqual(buildChanges(def, { num_folio: 5, multi: [9, 1], multi_otro: 'x' }, { num_folio: '5', multi: [1, 9], multi_otro: 'x' }).changes, {});
  assert.equal(sameAnswer([1, 2], [2, 1], 'ranking'), false);
  assert.equal(sameAnswer(0, null), false);
  assert.equal(sameAnswer('', null), true);
});

test('answers that stop applying are emptied with the correction (and cascade)', () => {
  const cur = { fuma: 'yes', cuantos: 3, marca: 'm' };
  const r = buildChanges(def, cur, { ...cur, fuma: 'no' });
  assert.deepEqual(r.changes, { fuma: { from: 'yes', to: 'no' }, cuantos: { from: 3, to: null }, marca: { from: 'm', to: null } });
  assert.deepEqual(r.cleared, ['cuantos', 'marca']);
  const fu = buildChanges(def, { multi: [9], multi_otro: 'x' }, { multi: [1], multi_otro: 'x' });
  assert.deepEqual(fu.changes.multi_otro, { from: 'x', to: null });
  // typed into an item and then hidden it again: not saved
  assert.deepEqual(buildChanges(def, { fuma: 'no' }, { fuma: 'no', cuantos: 4 }).changes, {});
  // data that was already inconsistent is not touched by an unrelated correction
  assert.deepEqual(Object.keys(buildChanges(def, { fuma: 'no', cuantos: 3, num_folio: 1 }, { fuma: 'no', cuantos: 3, num_folio: 2 }).changes), ['num_folio']);
});

test('a required question that becomes applicable is reported', () => {
  assert.deepEqual(buildChanges(def, { fuma: 'no' }, { fuma: 'yes' }).missing.map(i => i.id), ['cuantos']);
});

test('consent and tasks are never corrected', () => {
  assert.ok(lockReason(def, def.items[1]) && lockReason(def, def.items.at(-1)));
  assert.deepEqual(buildChanges(def, { consent: 1, rt: { a: 1 } }, { consent: 2 }).changes, {});
});

test('folio: detection, normalisation and search', () => {
  assert.equal(findFolioItem(def).id, 'num_folio');
  assert.equal(findFolioItem({ settings: { folioItem: 'marca' }, items: def.items }).id, 'marca');
  assert.equal(findFolioItem({ items: [{ id: 'portafolio', type: 'text', prompt: 'Portafolio' }] }), null);
  assert.equal(findFolioItem({ items: [{ id: 'q1', type: 'text', prompt: '<b>N° de Folio</b>' }] }).id, 'q1');
  for (const v of ['0012', ' 12 ', 12, 'N° 12', 'Folio: 012', '#12']) assert.equal(normalizeFolio(v), '12');
  assert.equal(normalizeFolio('000'), '0');
  assert.equal(normalizeFolio('A-12'), normalizeFolio('a12'));
  const rs = [
    { id: 'abcdef123', data: { answers: { num_folio: 12 } } },
    { id: 'zzz', data: { answers: { num_folio: 99 }, originalAnswers: { num_folio: 12 } } },
    { id: 'yyy', data: { answers: {} } }
  ];
  const f = findFolioItem(def);
  assert.deepEqual(searchResponses(rs, f, '012').map(x => [x.response.id, x.via]), [['abcdef123', 'folio'], ['zzz', 'original']]);
  assert.deepEqual(searchResponses(rs, f, 'abcdef').map(x => x.via), ['id']);
  assert.deepEqual(searchResponses(rs, f, '1'), []);
  assert.deepEqual(searchResponses(rs, f, '  '), []);
});

test('audit log has one row per corrected value', () => {
  const e = doc({ changes: { fuma: { from: 'yes', to: 'no' }, num_folio: { from: 1, to: 2 } } });
  const rows = editLogRows([{ id: 'r', data: withEdits({ answers: { fuma: 'yes', num_folio: 1 } }, { fuma: 'yes', num_folio: 1 }, e) }], { folioItem: findFolioItem(def) });
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[1].folio, rows[1].from, rows[1].to, rows[1].original, rows[1].editedBy], [2, 1, 2, 1, 'a@umag.cl']);
});
