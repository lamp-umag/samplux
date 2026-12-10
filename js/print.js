// samplux — printable questionnaire (print.html). Lays a survey out as a paper form so it can be
// saved as PDF from the browser (Print → Save as PDF): no server, no PDF library.
// Read-only: it never writes to Firestore. The survey comes from, in this order:
//   1. ?draft=1 → the copy the builder just left in localStorage (prints unsaved edits too);
//   2. Firestore surveys/<id> (published ones for anyone; others need the same login as the builder);
//   3. surveys/<id>.json in the repo.
// With ?project=<key> (js/connections.js) it reads the survey from that connected project's site
// instead — those definitions are public files there, so no login is needed.
import { doc, getDoc } from "https://www.gstatic.com/firebasejs/12.1.0/firebase-firestore.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/12.1.0/firebase-auth.js";
import { app, db, connection } from './firebaseClient.js';
import { fetchSurveyDefinition, resolveItemOptions } from './statsCore.js';
import { fetchConnectionSurveys } from './connections.js';
import { sanitizeSurvey } from './sanitize.js';

export const DRAFT_KEY = id => `samplux:print:${id}`;

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const strip = html => { const d = document.createElement('div'); d.innerHTML = String(html ?? ''); return (d.textContent || '').trim(); };
const TASKS = {
  task_rt: ['Tarea de tiempo de reacción', 'Tarea computarizada: responder lo más rápido posible cuando aparece un estímulo.'],
  task_stroop: ['Tarea Stroop', 'Tarea computarizada: indicar el color de la tinta de palabras de color.'],
  task_gonogo: ['Tarea Go / No-Go', 'Tarea computarizada: responder ante un estímulo y abstenerse ante otro.']
};
const RANDOMIZE = {
  blocks: 'En la aplicación se aleatoriza el orden de bloques, instrumentos e ítems; aquí se muestra el orden base.',
  true: 'En la aplicación se aleatoriza el orden de los ítems; aquí se muestra el orden base.',
  all: 'En la aplicación se aleatoriza el orden de los ítems; aquí se muestra el orden base.'
};

const params = new URLSearchParams(location.search);
const surveyId = params.get('survey') || '';

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

async function authReady() {
  const auth = getAuth(app);
  return new Promise(resolve => { const off = onAuthStateChanged(auth, u => { off(); resolve(u); }); });
}

async function loadSurvey() {
  if (params.get('draft')) {
    try {
      const raw = localStorage.getItem(DRAFT_KEY(surveyId));
      if (raw) return JSON.parse(raw);
    } catch { /* fall through */ }
  }
  if (!surveyId) throw new Error('Falta el parámetro ?survey=<id> en la dirección.');
  if (connection) {
    const found = (await fetchConnectionSurveys(connection)).find(s => s.id === surveyId);
    if (found) return found;
    throw new Error(`No se encontró la encuesta «${surveyId}» en ${connection.label}.`);
  }
  try {
    await withTimeout(authReady(), 5000);
    const snap = await withTimeout(getDoc(doc(db, 'surveys', surveyId)), 10000);
    if (snap.exists()) return { id: snap.id, ...snap.data() };
  } catch { /* not readable with this login: try the repo copy */ }
  if (/^[a-zA-Z0-9._-]+$/.test(surveyId)) {
    const res = await fetch(`surveys/${surveyId}.json`).catch(() => null);
    if (res && res.ok) return res.json();
  }
  throw new Error('No se encontró la encuesta o no tienes acceso. Si no está publicada, inicia sesión en el constructor y vuelve a intentarlo.');
}

/* ── rendering ─────────────────────────────────────────── */

function render(survey) {
  const items = Array.isArray(survey.items) ? survey.items : [];
  const num = new Map(items.map((it, i) => [it.id, i + 1]));    // same numbers the builder shows
  const byId = new Map(items.map(it => [it.id, it]));
  const optsOf = it => resolveItemOptions(survey, it);
  const isScale = it => !!(survey.optionSets && survey.optionSets[it.type]);
  const answerable = items.filter(it => it.type !== 'info' && !/^task_/.test(it.type || ''));

  document.title = `${strip(survey.title) || surveyId} — cuestionario`;
  const out = [];

  // cover
  const meta = [`${answerable.length} preguntas`];
  if (survey.revision) meta.push(`versión ${esc(survey.revision)}`);
  meta.push(`generado el ${new Date().toLocaleDateString('es-CL', { day: 'numeric', month: 'long', year: 'numeric' })}`);
  out.push(`<header class="doc-head">
    <div class="doc-kicker">${esc(connection ? connection.label : 'samplux')} · cuestionario</div>
    <h1>${esc(strip(survey.title) || surveyId)}</h1>
    ${survey.description ? `<p class="doc-desc">${esc(survey.description)}</p>` : ''}
    <p class="doc-meta">${meta.join(' · ')} <span class="show-ids">· id: <code>${esc(survey.id || surveyId)}</code></span></p>
  </header>`);
  const notes = [];
  const rnd = survey.settings && survey.settings.randomizeItems;
  if (rnd && RANDOMIZE[String(rnd)]) notes.push(RANDOMIZE[String(rnd)]);
  if (items.some(it => it.showIf || it.followUp || it.exitOnAnswer)) notes.push('Las notas en cursiva indican cuándo se muestra una pregunta (las preguntas condicionales solo aparecen si se cumple la condición).');
  if (items.some(it => it.required)) notes.push('* respuesta obligatoria.');
  if (notes.length) out.push(`<div class="doc-notes logic">${notes.map(n => `<p>${esc(n)}</p>`).join('')}</div>`);

  const condition = it => {
    const parts = [];
    const clause = c => {
      if (!c || !c.item) return '';
      const src = byId.get(c.item);
      const codes = (Array.isArray(c.in) ? c.in : [c.in]).map(String);
      const labels = src ? optsOf(src).filter(o => codes.includes(String(o.code))).map(o => `«${esc(strip(o.label))}»`) : [];
      return `P${num.get(c.item) ?? '?'} = ${labels.length ? labels.join(' o ') : codes.map(esc).join(' o ')}`;
    };
    const s = it.showIf;
    if (s) {
      const txt = Array.isArray(s.anyOf) ? s.anyOf.map(clause).filter(Boolean).join(', o ') :
        Array.isArray(s.allOf) ? s.allOf.map(clause).filter(Boolean).join(', y ') : clause(s);
      if (txt) parts.push(`Se muestra solo si ${txt}.`);
    }
    if (Array.isArray(it.exitOnAnswer) && it.exitOnAnswer.length) {
      const codes = it.exitOnAnswer.map(String);
      const labels = optsOf(it).filter(o => codes.includes(String(o.code))).map(o => `«${esc(strip(o.label))}»`);
      parts.push(`Si responde ${labels.join(' o ') || codes.join(' o ')}, la encuesta termina.`);
    }
    return parts.length ? `<div class="logic">${parts.join(' ')}</div>` : '';
  };
  const label = (_it, n) => `<span class="qnum">${n}.</span>`;
  const idTag = it => `<code class="show-ids">${esc(it.id)}</code>`;
  const req = it => (it.required ? '<span class="req">*</span>' : '');
  const code = o => `<span class="show-codes code">${esc(o.code)}</span>`;
  const followUp = it => {
    const fu = it.followUp;
    if (!fu) return '';
    const codes = (Array.isArray(fu.whenCode) ? fu.whenCode : [fu.whenCode]).map(String);
    const labels = optsOf(it).filter(o => codes.includes(String(o.code))).map(o => `«${esc(strip(o.label))}»`);
    return `<div class="followup"><span class="logic">Si marca ${labels.join(' o ') || codes.join(' o ')}:</span> ${esc(fu.prompt || 'especifica')} ${idTag(fu)}<span class="line short"></span></div>`;
  };

  // Answer area for one item (everything but the prompt).
  const answer = it => {
    const t = it.type || 'text';
    const opts = optsOf(it);
    if (t === 'multi_choice' || t === 'single_choice' || t === 'yes_no' || (opts.length && t !== 'ranking')) {
      const multi = t === 'multi_choice';
      const longest = Math.max(0, ...opts.map(o => strip(o.label).length));
      const cols = it.grid ? Math.min(Number(it.grid) || 1, 6) : opts.length > 6 && longest < 32 ? 2 : 1;
      const hint = multi ? (it.maxSelect ? `Marque hasta ${esc(it.maxSelect)}.` : 'Puede marcar varias.') : '';
      return `${hint ? `<div class="hint">${hint}</div>` : ''}<ul class="opts" style="--cols:${cols}">${opts.map(o =>
        `<li><span class="box ${multi ? 'sq' : ''}"></span><span>${esc(strip(o.label))}</span>${code(o)}</li>`).join('')}</ul>${followUp(it)}`;
    }
    if (t === 'ranking') {
      const k = Number(it.maxRank) > 0 ? Number(it.maxRank) : 3;
      return `<div class="hint">Numere por orden de prioridad (1 = más importante), hasta ${k}.</div><ul class="opts" style="--cols:1">${opts.map(o =>
        `<li><span class="rank"></span><span>${esc(strip(o.label))}</span>${code(o)}</li>`).join('')}</ul>${followUp(it)}`;
    }
    if (t === 'number') {
      const range = typeof it.min === 'number' && typeof it.max === 'number' ? `entre ${it.min} y ${it.max}` :
        typeof it.min === 'number' ? `mínimo ${it.min}` : typeof it.max === 'number' ? `máximo ${it.max}` : '';
      const unit = it.unit || it.placeholder || '';
      return `<div class="numline"><span class="line num"></span>${unit ? `<span class="hint">${esc(unit)}</span>` : ''}${range ? `<span class="hint">(${range})</span>` : ''}</div>`;
    }
    if (t === 'slider') {
      const min = it.min ?? 0, max = it.max ?? 100;
      return `<div class="slider"><span>${esc(it.minLabel ?? min)}</span><span class="track"></span><span>${esc(it.maxLabel ?? max)}</span></div><div class="hint">Marque una posición en la línea (${esc(min)}–${esc(max)}).</div>`;
    }
    if (t === 'duration') return `<div class="numline"><span class="line num"></span><span class="hint">años</span><span class="line num"></span><span class="hint">meses</span><span class="line num"></span><span class="hint">días</span></div>`;
    if (t === 'email') return `<span class="line"></span>`;
    // text (default)
    const n = it.long ? 4 : 1;
    const audio = it.response === 'audio' ? '<div class="hint">En la aplicación se responde grabando un audio.</div>' :
      it.response === 'either' ? '<div class="hint">En la aplicación puede responderse por escrito o con audio.</div>' : '';
    return `${audio}${'<span class="line"></span>'.repeat(n)}`;
  };

  const promptHtml = it => `<div class="qtext">${it.prompt || esc(it.title || it.id)}</div>`;
  const qhead = it => `${it.instruction ? `<div class="instr">${esc(it.instruction)}</div>` : ''}`;

  let section = null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const n = i + 1;
    if (it.section && it.section !== section) {
      section = it.section;
      out.push(`<h2 class="section">${esc(section)}</h2>`);
    }
    if (it.type === 'info') {
      const p = String(it.prompt || '');
      const header = it.sectionHeader === true || /^SECCI[ÓO]N/i.test(strip(p));
      if (header) {
        const [first, ...rest] = p.split('\n');
        const title = strip(first);
        out.push(`<div class="info">${title && title !== section ? `<h3>${esc(title)}</h3>` : ''}<div class="pre">${rest.join('\n').trim()}</div>${condition(it)}</div>`);
      } else {
        out.push(`<div class="info"><div class="pre">${p}</div>${condition(it)}</div>`);
      }
      continue;
    }
    if (/^task_/.test(it.type || '')) {
      const [title, desc] = TASKS[it.type] || ['Tarea', ''];
      out.push(`<div class="task"><div class="task-title">${label(it, n)} ${esc(it.title || title)} ${idTag(it)}</div>
        <div class="hint">${esc(desc)}${it.desc ? ` ${esc(it.desc)}.` : ''} No tiene versión en papel.</div>
        ${it.prompt ? `<div class="pre small">${it.prompt}</div>` : ''}${condition(it)}</div>`);
      continue;
    }
    // Run of consecutive items on the same scale → one matrix table.
    if (isScale(it)) {
      const opts = optsOf(it);
      const run = [it];
      while (i + run.length < items.length) {
        const nx = items[i + run.length];
        if (nx.type !== it.type || (nx.section || null) !== (it.section || null) || nx.followUp) break;
        run.push(nx);
      }
      if (opts.length >= 2 && opts.length <= 11 && !it.followUp) {
        i += run.length - 1;
        const narrow = opts.length > 7 || opts.some(o => strip(o.label).length > 26);
        out.push(`${run.length === 1 ? qhead(it) : (it.instruction && run.every(r => r.instruction === it.instruction) ? `<div class="instr">${esc(it.instruction)}</div>` : '')}
        <table class="matrix ${narrow ? 'narrow' : ''}"><thead><tr><th></th>${opts.map(o => `<th>${esc(strip(o.label))}${code(o)}</th>`).join('')}</tr></thead><tbody>
        ${run.map((r, k) => {
          const own = run.length > 1 && r.instruction && !run.every(x => x.instruction === it.instruction) ? `<div class="instr">${esc(r.instruction)}</div>` : '';
          return `<tr><td class="stem">${own}<div class="stem-row">${label(r, n + k)}<div>${promptHtml(r)} ${req(r)} ${idTag(r)}${condition(r)}</div></div></td>${opts.map(() => '<td><span class="box"></span></td>').join('')}</tr>`;
        }).join('')}
        </tbody></table>`);
        continue;
      }
    }
    out.push(`<div class="q">${qhead(it)}<div class="stem-row">${label(it, n)}<div class="qbody">
      <div class="qline">${promptHtml(it)} ${req(it)} ${idTag(it)}</div>
      ${it.help ? `<div class="hint">${esc(it.help)}</div>` : ''}${condition(it)}
      ${answer(it)}</div></div></div>`);
  }

  const thanks = survey.settings && survey.settings.thankYou;
  out.push(`<div class="end">${thanks ? `<div class="pre">${thanks}</div>` : '¡Muchas gracias por participar!'}</div>`);
  $('doc').innerHTML = out.join('\n');
}

/* ── toolbar ───────────────────────────────────────────── */

function bindToolbar() {
  const opts = { codes: 'show-codes-on', ids: 'show-ids-on', logic: 'hide-logic' };
  for (const [k, cls] of Object.entries(opts)) {
    const box = $(`opt-${k}`);
    const apply = () => document.body.classList.toggle(cls, k === 'logic' ? !box.checked : box.checked);
    box.addEventListener('change', apply);
    apply();
  }
  $('printBtn').addEventListener('click', () => window.print());
}

bindToolbar();
loadSurvey()
  .then(raw => fetchSurveyDefinition(raw))
  .then(s => { render(sanitizeSurvey(structuredClone(s))); $('status').remove(); })
  .catch(e => { $('status').textContent = e.message || String(e); });
