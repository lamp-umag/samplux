// ─────────────────────────────────────────────────────────────
// samplux — corrections to recorded responses (editor.html, docs/EDITOR.md)
// ─────────────────────────────────────────────────────────────
// A response is never rewritten. A correction is a separate record:
//
//   responses/<survey>/edits/<responseId> = { surveyId, responseId, n, updatedAt,
//     edits: { e1: { by, at, reason, note, surveyRevision, changes: { <itemId>: { from, to } } }, e2: … } }
//
// One document per corrected response, append-only (firestore.rules): each save adds e<n+1>.
// What most pages show is the EFFECTIVE answers = original + every correction in order;
// the original always stays in responses/<survey>/entries/<responseId>.
// One document (not one per edit) so that withdrawing a consent can erase it knowing only
// the response id.  Pure functions, no Firebase: tested under node.
// ─────────────────────────────────────────────────────────────

// KEEP IN SYNC with the reason list in firestore.rules.
export const EDIT_REASONS = {
  error_clic: 'Se marcó una opción equivocada',
  error_digitacion: 'Error al escribir o digitar',
  dato_faltante: 'Faltó registrar un dato que la persona sí dio',
  folio: 'Folio o identificador equivocado',
  aclaracion: 'La persona aclaró su respuesta',
  otro: 'Otro (explicar en la nota)'
};
export const MAX_EDITS = 200;        // per response — same cap in firestore.rules
export const NOTE_MAX = 500;

export const CHOICE_YES_NO = [{ code: 'yes', label: 'Sí' }, { code: 'no', label: 'No' }];

export function isEmptyAnswer(v) {
  if (v === undefined || v === null) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'string') return v.trim() === '';
  return false;
}

/** Same answer? Empty values are all alike, 5 equals "5"; multi_choice ignores order. */
export function sameAnswer(a, b, type) {
  if (isEmptyAnswer(a) || isEmptyAnswer(b)) return isEmptyAnswer(a) && isEmptyAnswer(b);
  if (Array.isArray(a) && Array.isArray(b)) {
    const x = a.map(String), y = b.map(String);
    if (type === 'multi_choice') { x.sort(); y.sort(); }
    return x.length === y.length && x.every((v, i) => v === y[i]);
  }
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b);
}

/** The edits of a document in order: [{ n, by, at, reason, note, changes }]. */
export function editHistory(editDoc) {
  return Object.entries((editDoc && editDoc.edits) || {})
    .map(([k, e]) => ({ n: Number(String(k).replace(/^e/, '')), ...e }))
    .filter(e => Number.isFinite(e.n) && e.changes && typeof e.changes === 'object')
    .sort((a, b) => a.n - b.n);
}

/** Original answers + corrections. `items`: ids whose value now differs from the original. */
export function applyEdits(original, editDoc) {
  const answers = { ...(original || {}) };
  const history = editHistory(editDoc);
  const touched = new Set();
  for (const e of history) {
    for (const [id, c] of Object.entries(e.changes)) {
      touched.add(id);
      if (isEmptyAnswer(c && c.to)) delete answers[id]; else answers[id] = c.to;
    }
  }
  const items = [...touched].filter(id => !sameAnswer((original || {})[id], answers[id]));
  return { answers, items, history };
}

const toMs = v => (v && typeof v.toMillis === 'function' ? v.toMillis() : v ? Date.parse(v) || 0 : 0);
export const editMs = e => toMs(e && e.at);

/**
 * What the rest of the app sees on a response: `answers` (effective) and, when there are
 * corrections, `originalAnswers` + `editInfo`. Both fields are always set here, so a
 * public submission that carries fields with those names cannot fake a mark.
 */
export function withEdits(data, originalAnswers, editDoc) {
  const out = { ...data };
  delete out.originalAnswers;
  out.editInfo = null;
  if (!editDoc) return out;
  const { answers, items, history } = applyEdits(originalAnswers, editDoc);
  if (!history.length) return out;
  const last = history[history.length - 1];
  out.answers = answers;
  out.originalAnswers = originalAnswers || {};
  out.editInfo = { count: history.length, items, lastAt: editMs(last), lastBy: last.by || '', history };
  return out;
}

/* ── Survey logic (same semantics as surveyRunner.js: KEEP IN SYNC) ───────────── */

const asList = v => (Array.isArray(v) ? v : isEmptyAnswer(v) ? [] : [v]);

function clauseMatches(def, clause, answers, seen) {
  if (!clause || !clause.item) return true;
  const source = (def.items || []).find(it => it.id === clause.item);
  if (source && source.showIf && !seen.has(source.id) && !isVisible(def, source, answers, new Set(seen).add(source.id))) return false;
  const list = asList(answers[clause.item]);
  if (Array.isArray(clause.in)) return list.some(v => clause.in.map(String).includes(String(v)));
  return list.length > 0;
}

export function isVisible(def, item, answers, seen = new Set()) {
  const cond = item && item.showIf;
  if (!cond) return true;
  if (Array.isArray(cond.anyOf)) return cond.anyOf.some(c => clauseMatches(def, c, answers, seen));
  return clauseMatches(def, cond, answers, seen);
}

export function followUpActive(item, answers) {
  const fu = item && item.followUp;
  if (!fu || !fu.id) return false;
  const codes = (Array.isArray(fu.whenCode) ? fu.whenCode : [fu.whenCode]).map(String);
  return asList(answers[item.id]).some(v => codes.includes(String(v)));
}

/** Why an item cannot be corrected, or '' when it can. Consent is an act, tasks and audio are measurements. */
export function lockReason(def, item) {
  const t = item.type || '';
  if (/^task_/.test(t)) return 'Tarea cognitiva: es una medición, no se edita.';
  if (t === 'file') return 'Archivo: no se edita.';
  const consentId = def.settings && def.settings.consent && def.settings.consent.itemId;
  if (item.id === consentId || Array.isArray(item.exitOnAnswer)) return 'Consentimiento: solo lo cambia la propia persona.';
  if (t === 'text' && item.response === 'audio') return 'Respuesta de voz: el audio no se edita.';
  return '';
}

/** Items a correction form shows: everything that holds an answer. */
export const answerItems = def => ((def && def.items) || []).filter(it => it && it.id && it.type !== 'info');

/**
 * From the current answers and the draft, what a save would record. Answers that stop
 * applying because of the correction (showIf / "Otro, ¿cuál?") are emptied too, as the
 * runner would do; whatever did not depend on the correction is left alone.
 * → { changes: { id: { from, to } }, cleared: [ids], missing: [items that became applicable, required and empty] }
 */
export function buildChanges(def, current, draft) {
  const next = { ...draft };
  const cleared = [];
  const drop = id => { if (!isEmptyAnswer(next[id])) { delete next[id]; if (!isEmptyAnswer(current[id])) cleared.push(id); } };
  const items = answerItems(def);
  for (const it of items) {
    if (lockReason(def, it)) continue;
    const hiddenNow = isVisible(def, it, current) && !isVisible(def, it, draft);
    // Drafted into an item that a later change hid: the typed value does not apply either.
    const draftedHidden = !isVisible(def, it, draft) && !sameAnswer(current[it.id], draft[it.id], it.type);
    if (hiddenNow || draftedHidden) { drop(it.id); if (it.followUp && it.followUp.id) drop(it.followUp.id); }
    else if (it.followUp && it.followUp.id && !followUpActive(it, draft) &&
      (followUpActive(it, current) || !sameAnswer(current[it.followUp.id], draft[it.followUp.id]))) drop(it.followUp.id);
  }
  const changes = {};
  for (const it of items) {
    if (lockReason(def, it)) continue;
    for (const [id, type] of [[it.id, it.type], ...(it.followUp && it.followUp.id ? [[it.followUp.id, 'text']] : [])]) {
      if (sameAnswer(current[id], next[id], type)) continue;
      changes[id] = { from: isEmptyAnswer(current[id]) ? null : current[id], to: isEmptyAnswer(next[id]) ? null : next[id] };
    }
  }
  const missing = items.filter(it => it.required && !lockReason(def, it) && isVisible(def, it, next) && isEmptyAnswer(next[it.id]) &&
    (!isEmptyAnswer(current[it.id]) || !isVisible(def, it, current)));
  return { changes, cleared: cleared.filter(id => changes[id]), missing };
}

/* ── Folio ────────────────────────────────────────────── */

const unaccent = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** "N° 0012", " 12 " and 12 are the same folio; "A-12" and "a12" too. */
export function normalizeFolio(v) {
  const s = unaccent(v).trim().replace(/^(folio|nro|num|n[°º.]|#)[\s.:°º#]*/, '').replace(/[\s\-_.]/g, '');
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, '') : s;
}

/** The question that holds the folio: settings.folioItem, or the one that looks like it. */
export function findFolioItem(def) {
  const items = answerItems(def).filter(it => !/^task_/.test(it.type || '') && it.type !== 'file');
  const set = def && def.settings && def.settings.folioItem;
  if (set) { const hit = items.find(it => it.id === set); if (hit) return hit; }
  const open = items.filter(it => ['text', 'number', 'phone'].includes(it.type));
  return open.find(it => unaccent(it.id) === 'folio') ||
    open.find(it => /(^|[_-])folio([_-]|$)/.test(unaccent(it.id))) ||
    open.find(it => /\bfolio\b/.test(unaccent(String(it.prompt || '').replace(/<[^>]+>/g, ' ')))) || null;
}

/**
 * Responses whose folio (current or originally recorded) is `input`; failing that, the ones
 * whose response id starts with it (6+ characters). [{ response, via: 'folio'|'original'|'id' }]
 */
export function searchResponses(responses, folioItem, input) {
  const wanted = normalizeFolio(input);
  if (!wanted) return [];
  const hits = [];
  if (folioItem) {
    for (const r of responses) {
      const now = r.data.answers?.[folioItem.id], before = r.data.originalAnswers?.[folioItem.id];
      if (!isEmptyAnswer(now) && normalizeFolio(now) === wanted) hits.push({ response: r, via: 'folio' });
      else if (!isEmptyAnswer(before) && normalizeFolio(before) === wanted) hits.push({ response: r, via: 'original' });
    }
  }
  if (hits.length) return hits;
  const raw = String(input).trim();
  return raw.length >= 6 ? responses.filter(r => r.id.startsWith(raw)).map(response => ({ response, via: 'id' })) : [];
}

/* ── Audit log (CSV) ──────────────────────────────────── */

/** One row per corrected value, oldest first. */
export function editLogRows(responses, { labelOf = (id, v) => v, folioItem = null } = {}) {
  const rows = [];
  for (const r of responses) {
    const info = r.data && r.data.editInfo;
    if (!info) continue;
    for (const e of info.history) {
      for (const [id, c] of Object.entries(e.changes)) {
        const original = (r.data.originalAnswers || {})[id];
        rows.push({
          responseId: r.id, folio: folioItem ? (r.data.answers || {})[folioItem.id] ?? '' : '', editNumber: e.n,
          editedAt: editMs(e) ? new Date(editMs(e)).toISOString() : '', editedBy: e.by || '',
          reason: e.reason || '', note: e.note || '', itemId: id,
          from: c.from, to: c.to, fromLabel: labelOf(id, c.from), toLabel: labelOf(id, c.to),
          original, stillDiffers: info.items.includes(id) ? 1 : 0, surveyRevision: e.surveyRevision ?? ''
        });
      }
    }
  }
  return rows.sort((a, b) => a.editedAt.localeCompare(b.editedAt));
}
