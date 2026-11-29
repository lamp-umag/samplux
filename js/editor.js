// ─────────────────────────────────────────────────────────────
// samplux — response editor (editor.html). See docs/EDITOR.md.
// ─────────────────────────────────────────────────────────────
// Surveys of the account → folio (or list) → correct the answers of one response.
// Saving appends a correction to responses/<survey>/edits/<responseId>; the response
// itself is never written. Logic in js/edits.js; the real gate is firestore.rules.
// Everything from surveys and answers is drawn with textContent: never as HTML.
// ─────────────────────────────────────────────────────────────
import { app, db } from './firebaseClient.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/12.1.0/firebase-auth.js';
import { doc, getDoc, runTransaction, serverTimestamp } from 'https://www.gstatic.com/firebasejs/12.1.0/firebase-firestore.js';
import { resolveAccess, fetchMySurveys, fetchCollabRoles, surveyRole } from './access.js';
import { fetchSurveyIndex, fetchSurveyDefinition, fetchResponses, resolveItemOptions, getCreatedAtMs, fmtDateTime } from './statsCore.js';
import { withRetiredItems } from './revisions.js';
import { DURATION_PARTS, parseDuration, formatDuration, describeDuration } from './duration.js';
import {
  EDIT_REASONS, MAX_EDITS, NOTE_MAX, answerItems, buildChanges, editMs, findFolioItem, followUpActive,
  isEmptyAnswer, isVisible, lockReason, sameAnswer, searchResponses, withEdits
} from './edits.js';

const auth = getAuth(app);
const $ = id => document.getElementById(id);
const view = $('view');
const PAGE = 50;
const ROLE_LABEL = { super: 'administración', owner: 'responsable', editor: 'edita', viewer: 'solo lectura' };

let access = null;
let surveys = [];
let roles = new Map();
let current = null;    // { meta, def, folioItem, responses, role, canEdit, editsAvailable }
let editing = null;    // { response, draft, invalid: Map, cards: [] }
let loadToken = 0;     // ignores results of a screen the person already left

function h(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c);
  return n;
}
const plain = html => {
  const s = String(html ?? '');
  if (!s.includes('<')) return s.trim();
  return new DOMParser().parseFromString(s.replace(/<br\s*\/?>/gi, '\n'), 'text/html').body.textContent.trim();
};
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function show(...nodes) { view.replaceChildren(...nodes.filter(Boolean)); window.scrollTo(0, 0); }
const errorText = e => (e && e.code === 'permission-denied' ? 'tu cuenta no tiene permiso.' : (e && e.message) || String(e));

/* ── Session ──────────────────────────────────────────── */
$('loginBtn').onclick = async () => {
  $('authMsg').textContent = '';
  try {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    await signInWithPopup(auth, provider);
  } catch (e) { $('authMsg').textContent = 'No se pudo iniciar sesión: ' + errorText(e); }
};
$('userChip').onclick = () => { if (leaveOk()) signOut(auth); };

onAuthStateChanged(auth, async user => {
  loadToken += 1;
  current = editing = null;
  refreshBar();
  view.hidden = true;
  $('auth').hidden = !!user;
  $('userChip').hidden = !user;
  if (!user) return;
  $('userChip').textContent = user.email || '';
  view.hidden = false;
  show(h('p', { class: 'lead' }, 'Cargando tus encuestas…'));
  try {
    access = await resolveAccess(db, user);
    if (access.role === 'super') surveys = await fetchSurveyIndex();
    else if (user.emailVerified) [surveys, roles] = await Promise.all([fetchMySurveys(db, access.email), fetchCollabRoles(db, access.email)]);
    else surveys = [];
  } catch (e) {
    console.error(e);
    show(h('p', { class: 'msg', role: 'alert' }, 'No se pudieron cargar las encuestas: ' + errorText(e)));
    return;
  }
  surveys.sort((a, b) => String(a.title || a.id).localeCompare(String(b.title || b.id)));
  route();
});

/* ── Navigation (?survey=&response=) ──────────────────── */
function go(params, { replace = false } = {}) {
  const url = new URL(location.href);
  for (const k of ['survey', 'response']) { if (params[k]) url.searchParams.set(k, params[k]); else url.searchParams.delete(k); }
  history[replace ? 'replaceState' : 'pushState']({}, '', url);
  route();
}
async function route() {
  const token = ++loadToken;
  const params = new URL(location.href).searchParams;
  editing = null;
  refreshBar();
  const meta = surveys.find(s => s.id === params.get('survey'));
  if (!meta) { current = null; showSurveys(params.get('survey')); return; }
  if (!current || current.meta.id !== meta.id) {
    show(h('p', { class: 'lead' }, 'Cargando respuestas…'));
    try {
      const loaded = await loadSurvey(meta);
      if (token !== loadToken) return;
      current = loaded;
    } catch (e) {
      console.error(e);
      if (token === loadToken) show(backButton('← encuestas', {}), h('p', { class: 'msg', role: 'alert' }, 'No se pudieron leer las respuestas: ' + errorText(e)));
      return;
    }
  }
  const wanted = params.get('response');
  const response = wanted && current.responses.find(r => r.id === wanted);
  if (response) showResponse(response);
  else showSearch(wanted ? 'Esa respuesta ya no existe (o su consentimiento fue retirado).' : '');
}
window.addEventListener('popstate', () => {
  if (leaveOk()) { route(); return; }
  // Stay: put back the address of the response being edited.
  const url = new URL(location.href);
  url.searchParams.set('survey', current.meta.id);
  url.searchParams.set('response', editing.response.id);
  history.pushState({}, '', url);
});
window.addEventListener('beforeunload', e => { if (isDirty()) e.preventDefault(); });

const pending = () => (editing ? buildChanges(current.def, editing.response.data.answers || {}, editing.draft) : null);
const isDirty = () => !!editing && (editing.invalid.size > 0 || Object.keys(pending().changes).length > 0);
const leaveOk = () => !isDirty() || confirm('Hay cambios sin guardar en esta respuesta. ¿Salir y perderlos?');
const backButton = (label, params) => h('button', { class: 'ed-back', onclick: () => { if (leaveOk()) go(params); } }, label);

/* ── 1 · Surveys ──────────────────────────────────────── */
function showSurveys(missing) {
  show(
    h('h1', {}, 'Editor de respuestas'),
    h('p', { class: 'lead' }, 'Elige la encuesta. La respuesta original nunca se borra: la corrección se guarda aparte, con tu cuenta, la fecha y el motivo.'),
    missing && h('div', { class: 'ed-notice' }, `No tienes acceso a la encuesta «${missing}», o no existe.`),
    ...surveys.map(s => {
      const role = surveyRole(access, s, roles);
      return h('button', { class: 'ed-row', onclick: () => go({ survey: s.id }) },
        h('span', { class: 'main' }, h('strong', {}, s.title || s.id), h('span', { class: 'sub' }, s.id)),
        h('span', { class: 'ed-tags' }, !s.published && h('span', { class: 'ed-tag' }, 'no publicada'), h('span', { class: 'ed-tag' }, ROLE_LABEL[role])));
    }),
    !surveys.length && h('div', { class: 'ed-notice' }, 'Esta cuenta no tiene encuestas, ni propias ni compartidas. Pide a la persona responsable que te agregue como colega con el rol «edita la encuesta».')
  );
}

async function loadSurvey(meta) {
  const [def0, responses] = await Promise.all([fetchSurveyDefinition(meta), fetchResponses(meta.id)]);
  const def = withRetiredItems({ ...def0, id: meta.id }, responses);
  const role = surveyRole(access, meta, roles);
  return { meta, def, responses: responses.sort((a, b) => getCreatedAtMs(b.data) - getCreatedAtMs(a.data)),
    folioItem: findFolioItem(def), role, editsAvailable: responses.editsAvailable, canEdit: role !== 'viewer' && responses.editsAvailable };
}

/* ── 2 · Folio, or the list ───────────────────────────── */
function optionLabel(item, value) {
  if (isEmptyAnswer(value)) return '(vacía)';
  if (item.type === 'duration') return describeDuration(value);
  if (/^task_/.test(item.type || '') || (typeof value === 'object' && !Array.isArray(value))) return 'tarea completada';
  const options = resolveItemOptions(current.def, item);
  const label = v => options.find(o => String(o.code) === String(v))?.label ?? String(v);
  if (Array.isArray(value)) return item.type === 'ranking' ? value.map((v, i) => `${i + 1}. ${label(v)}`).join(' · ') : value.map(label).join(', ');
  return options.length ? label(value) : String(value);
}
const folioOf = r => (current.folioItem && !isEmptyAnswer(r.data.answers?.[current.folioItem.id]) ? String(r.data.answers[current.folioItem.id]) : '');
const answeredCount = r => answerItems(current.def).filter(i => !isEmptyAnswer(r.data.answers?.[i.id]) || r.data.audio?.[i.id]).length;

function notices() {
  return [
    !current.editsAvailable && h('div', { class: 'ed-notice', role: 'alert' }, 'No se pudieron leer las correcciones de esta encuesta (¿faltan desplegar las reglas de Firestore?). Para no pisar nada, por ahora solo se puede mirar, y lo que ves son las respuestas originales.'),
    current.role === 'viewer' && h('div', { class: 'ed-notice' }, 'Tu acceso a esta encuesta es de lectura: puedes ver las respuestas, pero no corregirlas.')
  ];
}

function responseRow(r, extra) {
  const folio = folioOf(r);
  return h('button', { class: 'ed-row', onclick: () => go({ survey: current.meta.id, response: r.id }) },
    h('span', { class: 'main' },
      h('strong', {}, folio ? `Folio ${clip(folio, 40)}` : `Sin folio · ${r.id.slice(0, 8)}`),
      h('span', { class: 'sub' }, `${fmtDateTime(getCreatedAtMs(r.data))} · ${plural(answeredCount(r), 'respondida', 'respondidas')}${extra ? ` · ${extra}` : ''}`)),
    r.data.editInfo && h('span', { class: 'ed-mark' }, `✎ editada (${r.data.editInfo.items.length})`));
}

function showSearch(message = '') {
  const { meta, folioItem, responses } = current;
  const msg = h('p', { class: 'msg', role: 'status' }, message);
  const hitsBox = h('div', { style: 'margin-top:12px' });
  const input = h('input', { id: 'folio', type: 'text', inputmode: 'text', autocomplete: 'off', placeholder: 'N.º de folio', maxlength: 60 });
  const list = listSection();

  const search = h('form', { class: 'ed-folio', onsubmit: e => {
    e.preventDefault();
    hitsBox.replaceChildren();
    if (!input.value.trim()) { msg.textContent = 'Escribe un folio.'; input.focus(); return; }
    const hits = searchResponses(responses, folioItem, input.value);
    if (hits.length === 1 && hits[0].via !== 'original') { go({ survey: meta.id, response: hits[0].response.id }); return; }
    if (!hits.length) {
      msg.textContent = `No hay ninguna respuesta con el folio «${input.value.trim()}». Búscala en la lista. Si se registró sin conexión, primero tiene que subirse desde ese dispositivo.`;
      list.open = true;
      input.select();
      return;
    }
    msg.textContent = hits.length > 1 ? `Hay ${hits.length} respuestas con ese folio. Elige cuál, fijándote en la fecha:` : 'Ese folio fue corregido después; la respuesta es esta:';
    hitsBox.replaceChildren(...hits.map(x => responseRow(x.response, x.via === 'original' ? 'ese era su folio original' : '')));
  } }, input, h('button', { class: 'btn primary' }, 'Buscar'));

  show(
    backButton('← encuestas', {}),
    h('h1', {}, meta.title || meta.id),
    h('p', { class: 'lead' }, `${plural(responses.length, 'respuesta', 'respuestas')} · ${plural(responses.filter(r => r.data.editInfo).length, 'editada', 'editadas')}`),
    ...notices(),
    folioItem
      ? h('div', { class: 'ed-card' }, h('label', { class: 'ed-field', for: 'folio' }, '¿Qué folio quieres corregir?'), search,
        h('p', { class: 'sub' }, `Se busca en la pregunta «${clip(plain(folioItem.prompt) || folioItem.id, 80)}».`), msg, hitsBox)
      : h('div', { class: 'ed-card' },
        h('p', { class: 'sub', style: 'margin:0 0 10px' }, 'Esta encuesta no tiene una pregunta de folio (se puede indicar en el constructor → Detalles → Folio). Elige la respuesta en la lista, o búscala por su ID:'),
        search, msg, hitsBox),
    list
  );
  if (folioItem) input.focus(); else { input.placeholder = 'ID de respuesta'; list.open = true; }
}

function listSection() {
  const box = h('div');
  const filter = h('input', { type: 'search', placeholder: 'Filtrar por folio, ID, fecha o texto de las respuestas…', 'aria-label': 'Filtrar la lista' });
  const which = h('select', { 'aria-label': 'Mostrar' }, h('option', { value: 'all' }, 'Todas'), h('option', { value: 'edited' }, '✎ Editadas'), h('option', { value: 'nofolio' }, 'Sin folio'));
  if (!current.folioItem) which.querySelector('[value="nofolio"]').remove();
  let limit = PAGE;
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    // Private items are left out: searching them would reveal them without opening the response.
    const open = answerItems(current.def).filter(i => i.handoff !== true && !/^task_/.test(i.type || ''));
    const hits = current.responses.filter(r => {
      if (which.value === 'edited' && !r.data.editInfo) return false;
      if (which.value === 'nofolio' && folioOf(r)) return false;
      if (!q) return true;
      const text = [r.id, fmtDateTime(getCreatedAtMs(r.data)), ...open.map(i => (isEmptyAnswer(r.data.answers?.[i.id]) ? '' : optionLabel(i, r.data.answers[i.id])))].join(' ').toLowerCase();
      return text.includes(q);
    });
    box.replaceChildren(...hits.slice(0, limit).map(r => responseRow(r)),
      ...(hits.length > limit ? [h('button', { class: 'btn secondary', onclick: () => { limit += PAGE; draw(); } }, `Ver más (${hits.length - limit})`)] : []),
      ...(!hits.length ? [h('p', { class: 'sub' }, 'No hay respuestas para este filtro.')] : []));
  };
  filter.addEventListener('input', () => { limit = PAGE; draw(); });
  which.addEventListener('change', () => { limit = PAGE; draw(); });
  const d = h('details', { class: 'ed-list' }, h('summary', { style: 'cursor:pointer;font-weight:600;font-size:14px;margin:18px 0 12px' }, '¿No tienes el folio? Ver la lista de respuestas'), h('div', { class: 'ed-tools' }, filter, which), box);
  d.addEventListener('toggle', () => { if (d.open) draw(); });
  return d;
}

/* ── 3 · One response ─────────────────────────────────── */
function showResponse(response, flash = '') {
  const { meta, def, canEdit } = current;
  const { data } = response;
  editing = { response, draft: { ...(data.answers || {}) }, invalid: new Map(), cards: [] };
  const folio = folioOf(response);

  const facts = h('dl', { class: 'ed-facts' },
    h('dt', {}, 'Registrada'), h('dd', {}, fmtDateTime(getCreatedAtMs(data))),
    h('dt', {}, 'ID'), h('dd', {}, h('code', {}, response.id)));
  if (access.paradata) addInterviewer(response, facts);

  const filter = h('input', { type: 'search', placeholder: 'Buscar una pregunta (número, texto o ID)…', 'aria-label': 'Buscar una pregunta' });
  filter.addEventListener('input', () => { editing.filter = filter.value.trim().toLowerCase(); refresh(); });

  const items = [];
  let section = null;
  (def.items || []).forEach((item, i) => {
    if (!item || !item.id || item.type === 'info') return;
    if (item.section && item.section !== section) { section = item.section; items.push(h('h2', {}, section)); }
    const card = itemCard(item, i + 1);
    editing.cards.push(card);
    items.push(card.node);
  });

  const olderVersion = data.surveyRevision != null && def.revision != null && data.surveyRevision !== def.revision;
  show(
    backButton('← buscar otro folio', { survey: meta.id }),
    h('h1', {}, folio ? `Folio ${folio}` : 'Respuesta sin folio'),
    h('p', { class: 'lead' }, meta.title || meta.id, ' ', data.editInfo ? h('span', { class: 'ed-mark' }, `✎ editada ${data.editInfo.count === 1 ? 'una vez' : `${data.editInfo.count} veces`}`) : null),
    flash && h('div', { class: 'ed-notice', role: 'status' }, flash),
    ...notices(),
    olderVersion && h('div', { class: 'ed-notice' }, `Esta persona respondió la versión ${data.surveyRevision} de la encuesta; aquí ves las preguntas de la versión ${def.revision}. Revisa que la pregunta siga siendo la misma antes de corregir.`),
    h('div', { class: 'ed-card' }, facts),
    data.editInfo && historyBox(response),
    canEdit && h('p', { class: 'sub', style: 'margin:0 0 12px' }, 'Cambia solo lo que se registró mal. Nada se guarda hasta que lo revises y confirmes.'),
    h('div', { class: 'ed-tools' }, filter),
    ...items
  );
  refresh();
}

async function addInterviewer(response, facts) {
  let iv = response.data.interviewer;
  try { if (!iv) iv = (await getDoc(doc(db, `responses/${current.meta.id}/paradata`, response.id))).data()?.interviewer; } catch { return; }
  if (!iv || editing?.response !== response) return;
  facts.append(h('dt', {}, 'Encuestador'), h('dd', {}, [iv.interviewerId, iv.site, iv.caseNumber ? `caso ${iv.caseNumber}` : ''].filter(Boolean).join(' · ')));
}

const itemOf = id => answerItems(current.def).find(i => i.id === id);
/** Label and private flag for an item id or the id of its follow-up box. */
function fieldInfo(id) {
  const item = itemOf(id);
  if (item) return { item, text: plain(item.prompt) || id, isPrivate: item.handoff === true };
  const owner = answerItems(current.def).find(i => i.followUp && i.followUp.id === id);
  return { item: { id, type: 'text' }, text: owner ? `${plain(owner.prompt)} — ${owner.followUp.prompt || 'especifica'}` : id, isPrivate: owner?.handoff === true };
}

function historyBox(response) {
  const info = response.data.editInfo;
  return h('details', { class: 'ed-card' },
    h('summary', { style: 'cursor:pointer;font-weight:600;font-size:14px' }, `Historial de ediciones (${info.count})`),
    h('p', { class: 'sub' }, info.items.length ? `Difieren del original: ${info.items.join(', ')}.` : 'Todo volvió a su valor original.'),
    ...[...info.history].reverse().map(e => h('div', { class: 'ed-diff' },
      h('p', { class: 'q' }, `n.º ${e.n} · ${fmtDateTime(editMs(e))} · ${e.by} · ${EDIT_REASONS[e.reason] || e.reason}${e.note ? ` · «${e.note}»` : ''}`),
      ...Object.entries(e.changes).map(([id, c]) => {
        const f = fieldInfo(id);
        return h('div', {}, `${id}: `, f.isPrivate ? 'respuesta privada modificada' : [h('del', {}, optionLabel(f.item, c.from)), ' → ', h('ins', {}, optionLabel(f.item, c.to))]);
      }))));
}

/** A card: { item, node, refresh() }. Controls write to editing.draft and call refresh(). */
function itemCard(item, number) {
  const { def, canEdit } = current;
  const { data } = editing.response;
  const base = data.answers || {};
  const original = data.originalAnswers || base;
  const fu = item.followUp && item.followUp.id ? item.followUp : null;
  const lock = lockReason(def, item);
  const ids = [item.id, ...(fu ? [fu.id] : [])];
  let revealed = item.handoff !== true;

  const body = h('div');
  const fuBox = h('div', { class: 'ed-fu' });
  const was = h('div', { class: 'ed-was' });
  const err = h('div', { class: 'ed-err', role: 'alert' });
  const undo = h('button', { class: 'ed-link', onclick: () => setBoth(base) }, 'Deshacer');
  const restore = h('button', { class: 'ed-link', onclick: () => setBoth(original) }, 'Volver al original');
  const clear = h('button', { class: 'ed-link', onclick: () => setBoth({}) }, 'Dejar vacía');
  const marks = h('span');
  const node = h('div', { class: 'ed-item', 'data-item': item.id },
    h('div', { class: 'ed-head' }, h('span', {}, `${number}${item.required ? ' *' : ''}`), h('code', {}, item.id), item.handoff === true && h('span', { class: 'ed-tag' }, 'privada'), marks),
    h('div', { class: 'ed-q' }, plain(item.prompt || item.title || item.id)), body, fu && fuBox, was, err,
    h('div', { class: 'ed-actions' }, undo, restore, clear));

  const set = (id, v) => { if (isEmptyAnswer(v)) delete editing.draft[id]; else editing.draft[id] = v; refresh(); };
  const setError = text => { err.textContent = text || ''; if (text) editing.invalid.set(item.id, text); else editing.invalid.delete(item.id); };
  function setBoth(source) {
    for (const id of ids) { if (isEmptyAnswer(source[id])) delete editing.draft[id]; else editing.draft[id] = source[id]; }
    setError('');
    draw();
    refresh();
  }
  function draw() {
    fuBox.replaceChildren();
    if (lock) {
      const audio = data.audio?.[item.id] ? '🎙 audio grabado' : '';
      body.replaceChildren(h('div', {}, revealed ? (isEmptyAnswer(base[item.id]) && audio ? audio : optionLabel(item, base[item.id])) : '● ● ●'), h('p', { class: 'sub' }, lock));
      return;
    }
    if (!revealed) {
      body.replaceChildren(h('p', { class: 'sub', style: 'margin:0 0 8px' }, 'La persona respondió esto por sí misma, en privado. Ábrela solo si te pidió corregirla.'),
        h('button', { class: 'btn secondary', onclick: () => { revealed = true; draw(); refresh(); } }, 'Mostrar respuesta'));
      return;
    }
    body.replaceChildren(control(item, { value: editing.draft[item.id], set: v => set(item.id, v), setError, disabled: !canEdit }));
    if (data.audio?.[item.id]) body.append(h('p', { class: 'sub' }, '🎙 También hay un audio grabado; el audio no se edita.'));
    if (fu) {
      fuBox.append(h('label', { class: 'ed-field' }, fu.prompt || 'Por favor, especifica:'),
        textInput({ long: fu.long, maxLength: fu.maxLength || (fu.long ? 1000 : 200), value: editing.draft[fu.id], label: fu.prompt || 'Especifica', set: v => set(fu.id, v), disabled: !canEdit }));
    }
  }
  draw();

  return {
    item, node,
    refresh(changes) {
      const open = revealed && !lock;
      const changed = ids.some(id => changes[id]) || editing.invalid.has(item.id);
      const corrected = ids.some(id => data.editInfo?.items.includes(id));
      node.classList.toggle('changed', changed);
      node.classList.toggle('corrected', corrected);
      node.classList.toggle('locked', !!lock);
      marks.replaceChildren(...(changed ? [h('span', { class: 'ed-mark' }, 'sin guardar')] : corrected ? [h('span', { class: 'ed-mark' }, '✎ editada')] : []));
      fuBox.hidden = !open || !fu || !followUpActive(item, editing.draft);
      const lines = [];
      for (const id of ids) {
        const f = id === item.id ? item : { id, type: 'text' };
        if (open && changes[id]) lines.push(`Antes: ${optionLabel(f, base[id])}`);
        if (open && data.editInfo?.items.includes(id)) lines.push(`Original: ${optionLabel(f, original[id])}`);
      }
      was.textContent = lines.join(' · ');
      undo.hidden = !canEdit || !open || !changed;
      restore.hidden = !canEdit || !open || !ids.some(id => !sameAnswer(original[id], editing.draft[id], id === item.id ? item.type : 'text') && data.editInfo?.items.includes(id));
      clear.hidden = !canEdit || !open || isEmptyAnswer(editing.draft[item.id]);
      // An unsaved change stays on screen even if it stopped applying; orphans already recorded too.
      const applies = isVisible(def, item, editing.draft) || (!isVisible(def, item, base) && !isEmptyAnswer(base[item.id]));
      if (!applies && editing.invalid.has(item.id)) { setError(''); }
      const q = editing.filter;
      node.hidden = !applies || (!!q && !`${number} ${item.id} ${plain(item.prompt)} ${item.section || ''}`.toLowerCase().includes(q));
    }
  };
}

/* ── Controls ─────────────────────────────────────────── */
function textInput({ long, type = 'text', value, set, disabled, maxLength = 500, allowedChars, label }) {
  const n = h(long ? 'textarea' : 'input', { ...(long ? {} : { type }), disabled, 'aria-label': label });
  // The stored value may be longer than today's limit: never cut it by just opening it.
  n.maxLength = Math.max(maxLength, String(value ?? '').length);
  n.value = value ?? '';
  n.addEventListener('input', () => {
    if (allowedChars) { const ok = [...n.value].filter(c => allowedChars.includes(c)).join(''); if (ok !== n.value) n.value = ok; }
    set(n.value);
  });
  return n;
}

function control(item, { value, set, setError, disabled }) {
  const { def } = current;
  const options = resolveItemOptions(def, item);
  const label = clip(plain(item.prompt) || item.id, 120);

  if (item.type === 'multi_choice' || item.type === 'ranking' || options.length) return choiceControl(item, { options, value, set, disabled, label });

  if (item.type === 'number' || item.type === 'slider') {
    const free = item.decimal === true;
    const n = h('input', { type: free ? 'text' : 'number', inputmode: free ? 'decimal' : 'numeric', disabled, 'aria-label': label, step: item.step || (item.integer ? 1 : 'any') });
    n.value = value ?? '';
    n.addEventListener('input', () => {
      const raw = n.value.trim();
      if (n.validity.badInput) { setError('Escribe un número.'); refresh(); return; }
      const num = Number(raw.replace(',', '.'));
      let problem = '';
      if (raw !== '' && !free) {
        if (!Number.isFinite(num)) problem = 'Escribe un número.';
        else if (typeof item.min === 'number' && num < item.min) problem = item.rangeHelp || `El valor mínimo permitido es ${item.min}.`;
        else if (typeof item.max === 'number' && num > item.max) problem = item.rangeHelp || `El valor máximo permitido es ${item.max}.`;
        else if (item.integer === true && !Number.isInteger(num)) problem = item.rangeHelp || 'Ingresa un número entero.';
      }
      setError(problem);
      if (problem) { refresh(); return; }
      set(raw === '' ? null : Number.isFinite(num) ? num : raw);
    });
    return n;
  }

  if (item.type === 'duration') {
    const values = parseDuration(value);
    return h('div', { class: 'ed-dur' }, DURATION_PARTS.map(p => {
      const n = h('input', { type: 'number', min: 0, step: 1, inputmode: 'numeric', disabled });
      if (values[p.key] != null) n.value = values[p.key];
      n.addEventListener('input', () => { values[p.key] = n.value === '' ? null : Math.max(0, Math.trunc(Number(n.value))); set(formatDuration(values)); });
      return h('label', { class: 'ed-field' }, p.label, n);
    }));
  }

  const types = { email: 'email', url: 'url', date: 'date', time: 'time', phone: 'tel' };
  const defaults = { email: 100, url: 200, phone: 20 };
  return textInput({ long: item.type === 'text' && item.long, type: types[item.type] || 'text', value, set, disabled, label, maxLength: item.maxLength || defaults[item.type] || 500, allowedChars: item.allowedChars });
}

function choiceControl(item, { options, value, set, disabled, label }) {
  const multi = item.type === 'multi_choice', ranking = item.type === 'ranking';
  const exclusive = new Set((item.options || []).filter(o => o && o.exclusive === true).map(o => String(o.code ?? o.value)));
  const byKey = new Map(options.map(o => [String(o.code), o]));
  const stored = Array.isArray(value) ? value : isEmptyAnswer(value) ? [] : [value];
  // Codes no longer offered are kept (and shown) until the person changes the answer.
  const unknown = stored.filter(v => !byKey.has(String(v)));
  let picked = stored.map(String).filter(k => byKey.has(k));
  const max = ranking ? Math.min(Number(item.maxRank) > 0 ? Number(item.maxRank) : 3, options.length) : multi && Number(item.maxSelect) > 0 ? Number(item.maxSelect) : Infinity;
  const note = h('p', { class: 'sub' });
  const buttons = new Map();
  const paint = () => buttons.forEach((b, k) => {
    const pos = picked.indexOf(k);
    b.setAttribute('aria-pressed', pos >= 0 ? 'true' : 'false');
    if (ranking) b.firstChild.textContent = pos >= 0 ? `${pos + 1}` : '';
  });
  const commit = () => {
    if (!multi && !ranking) set(picked.length ? byKey.get(picked[0]).code : null);
    else set(ranking ? picked.map(k => byKey.get(k).code) : options.filter(o => picked.includes(String(o.code))).map(o => o.code));
    note.textContent = '';
    paint();
  };
  for (const o of options) {
    const k = String(o.code);
    const b = h('button', { class: 'ed-opt', type: 'button', disabled }, ranking && h('b', {}), o.label);
    b.onclick = () => {
      if (!multi && !ranking) { picked = [k]; commit(); return; }
      if (picked.includes(k)) picked = picked.filter(x => x !== k);
      else if (multi && exclusive.has(k)) picked = [k];
      else {
        const regular = picked.filter(x => !exclusive.has(x));
        if (regular.length >= max) { note.textContent = `Máximo ${max}: quita una para cambiarla.`; return; }
        picked = [...regular, k];
      }
      commit();
    };
    buttons.set(k, b);
  }
  paint();
  if (unknown.length) note.textContent = `Valor registrado que ya no está entre las opciones: ${unknown.join(', ')}.`;
  return h('div', {}, h('div', { class: 'ed-opts', role: 'group', 'aria-label': label }, ...buttons.values()), note);
}

/* ── Save ─────────────────────────────────────────────── */
function refresh() {
  if (!editing) return;
  const { changes } = pending();
  editing.cards.forEach(c => c.refresh(changes));
  refreshBar();
}
function refreshBar() {
  const n = editing ? Object.keys(pending().changes).length : 0;
  const bad = editing ? editing.invalid.size : 0;
  $('saveBar').hidden = !n && !bad;
  $('saveCount').textContent = bad ? `${plural(bad, 'valor no válido', 'valores no válidos')}` : `${plural(n, 'cambio', 'cambios')} sin guardar`;
  $('reviewBtn').disabled = bad > 0 || !n;
}
$('discardBtn').onclick = () => { if (editing && confirm('¿Descartar los cambios sin guardar?')) showResponse(editing.response); };
$('reviewBtn').onclick = openReview;

function openReview() {
  const { changes, cleared, missing } = pending();
  const dialog = $('review');
  const reason = h('select', { id: 'edReason' }, h('option', { value: '' }, '— elige un motivo —'), ...Object.entries(EDIT_REASONS).map(([v, t]) => h('option', { value: v }, t)));
  const note = h('textarea', { id: 'edNote', maxlength: NOTE_MAX });
  const msg = h('p', { class: 'msg', role: 'alert' });
  const save = h('button', { class: 'btn primary' }, 'Guardar corrección');
  const cancel = h('button', { class: 'btn secondary', onclick: () => dialog.close() }, 'Seguir editando');
  let saving = false;
  save.onclick = async () => {
    if (saving) return;
    const noteText = note.value.trim();
    if (!reason.value) { msg.textContent = 'Elige el motivo de la corrección.'; reason.focus(); return; }
    if (reason.value === 'otro' && !noteText) { msg.textContent = 'Explica el motivo en la nota.'; note.focus(); return; }
    saving = true;
    save.disabled = cancel.disabled = true;
    msg.textContent = 'Guardando…';
    try {
      const { response } = editing;
      const updated = await saveEdit(response, changes, reason.value, noteText);
      const i = current.responses.indexOf(response);
      const fresh = { id: response.id, data: withEdits(response.data, response.data.originalAnswers || response.data.answers, updated) };
      current.responses[i] = fresh;
      dialog.close();
      showResponse(fresh, `Corrección guardada (${plural(Object.keys(changes).length, 'cambio', 'cambios')}). La respuesta original se conserva.`);
    } catch (e) {
      console.error(e);
      saving = false;
      save.disabled = cancel.disabled = false;
      msg.textContent = e.conflict ? 'Otra persona corrigió esta respuesta mientras la editabas. Recarga la página para ver esa versión antes de corregir; aquí no se guardó nada.'
        : e.full ? `Esta respuesta ya tiene ${MAX_EDITS} ediciones, el máximo.`
        : e.code === 'permission-denied' ? 'El servidor no aceptó la corrección: tu cuenta no puede corregir esta encuesta, o la persona retiró su consentimiento.'
        : 'No se pudo guardar (¿sin conexión?). Tus cambios siguen aquí; intenta de nuevo. ' + errorText(e);
    }
  };
  dialog.oncancel = e => { if (saving) e.preventDefault(); };
  dialog.replaceChildren(...[
    h('h1', { id: 'reviewTitle' }, 'Revisa la corrección'),
    ...Object.entries(changes).map(([id, c]) => {
      const f = fieldInfo(id);
      return h('div', { class: 'ed-diff' }, h('p', { class: 'q' }, `${clip(f.text, 160)} (${id})`),
        h('del', {}, optionLabel(f.item, c.from)), ' → ', h('ins', {}, optionLabel(f.item, c.to)),
        cleared.includes(id) && h('p', { class: 'sub' }, 'Se vacía porque, con esta corrección, la pregunta ya no corresponde.'));
    }),
    missing.length > 0 && h('div', { class: 'ed-notice', style: 'margin-top:12px' }, `Queda${missing.length === 1 ? '' : 'n'} vacía${missing.length === 1 ? '' : 's'} ${plural(missing.length, 'pregunta obligatoria', 'preguntas obligatorias')}: ${missing.map(i => i.id).join(', ')}. Puedes guardar igual, o volver a completarla${missing.length === 1 ? '' : 's'} si sabes la respuesta.`),
    h('label', { class: 'ed-field', for: 'edReason', style: 'margin-top:16px' }, 'Motivo'), reason,
    h('label', { class: 'ed-field', for: 'edNote', style: 'margin-top:12px' }, 'Nota (cómo sabes cuál es el valor correcto)'), note, msg,
    h('p', { class: 'sub' }, `Quedará registrado con tu cuenta (${access.email}) y la fecha. El valor original se conserva.`),
    h('div', { class: 'end' }, cancel, save)].filter(Boolean));
  dialog.showModal();
}

/** Appends one correction. Fails with { conflict } if someone else saved since we loaded. */
function saveEdit(response, changes, reason, note) {
  const { meta, def } = current;
  const ref = doc(db, `responses/${meta.id}/edits`, response.id);
  const known = response.data.editInfo ? response.data.editInfo.count : 0;
  const entry = { by: access.email, at: serverTimestamp(), reason, note, changes: structuredClone(changes), ...(def.revision != null && { surveyRevision: def.revision }) };
  return runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    const n = snap.exists() ? snap.data().n : 0;
    if (n !== known) throw Object.assign(new Error('conflict'), { conflict: true });
    if (n >= MAX_EDITS) throw Object.assign(new Error('full'), { full: true });
    if (n) tx.update(ref, { n: n + 1, updatedAt: serverTimestamp(), [`edits.e${n + 1}`]: entry });
    else tx.set(ref, { surveyId: meta.id, responseId: response.id, n: 1, updatedAt: serverTimestamp(), edits: { e1: entry } });
  }).then(async () => {
    // The write landed. If the re-read fails, show it from what we sent.
    try { return (await getDoc(ref)).data(); }
    catch { return { edits: { ...Object.fromEntries((response.data.editInfo?.history || []).map(e => [`e${e.n}`, e])), [`e${known + 1}`]: { ...entry, at: new Date().toISOString() } } }; }
  });
}
