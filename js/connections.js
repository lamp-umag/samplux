// ─────────────────────────────────────────────────────────────
// samplux — connected projects (super admin only)
// ─────────────────────────────────────────────────────────────
// Sibling apps built on samplux that keep their own URL and their own Firebase project
// (perseg, pausa, …). A super admin can open samplux's admin on one of them with
// admin.html?project=<key>: the page then talks to THAT project's Firestore and reads the
// survey definitions from THAT project's site. Nothing is copied or moved; the other
// project's own rules decide what can be read (the super admin must be one of its admins).
//
// Only admin.html and print.html honour ?project= — every participant-facing page stays
// on samplux's own database no matter what the URL says.
//
// To connect a new project: add an entry below (its web config is the public one from its
// own js/firebaseClient.js; `site` is where its surveys/index.json is served) and push.
// ─────────────────────────────────────────────────────────────

export const CONNECTIONS = {
  pausa: {
    label: 'PAUSA',
    site: 'https://lamp-umag.github.io/pausa/',
    firebase: {
      apiKey: 'AIzaSyA09PTOAdqFWqY86hJVYsx5kfPwlTJI0Bc',
      authDomain: 'pausa-39df2.firebaseapp.com',
      projectId: 'pausa-39df2',
      storageBucket: 'pausa-39df2.firebasestorage.app',
      messagingSenderId: '713583439467',
      appId: '1:713583439467:web:6f965fd003afb796d50b2e'
    }
  },
  perseg: {
    label: 'PERSEG',
    site: 'https://lamp-umag.github.io/perseg/',
    firebase: {
      apiKey: 'AIzaSyBLAPBnfI3rLgLRLvsMN4G-nieCEWO13n8',
      authDomain: 'perseg-8471a.firebaseapp.com',
      projectId: 'perseg-8471a',
      storageBucket: 'perseg-8471a.firebasestorage.app',
      messagingSenderId: '982715904525',
      appId: '1:982715904525:web:404236443f8f82bd229b44'
    }
  }
};

// Pages allowed to switch database. Keep this list to staff pages that only READ survey data
// (plus exclusion flags, which those projects' own admin pages write at the same path).
const SWITCHABLE_PAGES = /\/(admin|print)(\.html)?$/;

/** The connected project this page was opened on (?project=<key>), or null for samplux itself. */
export function activeConnection() {
  if (typeof location === 'undefined' || !SWITCHABLE_PAGES.test(location.pathname)) return null;
  const key = new URLSearchParams(location.search).get('project');
  return key && Object.hasOwn(CONNECTIONS, key) ? { key, ...CONNECTIONS[key] } : null;
}

/** URL of the current page on another project (null key → samplux). Keeps ?survey= only if asked. */
export function projectUrl(key, extra = {}) {
  const url = new URL(location.href);
  url.search = '';
  if (key) url.searchParams.set('project', key);
  for (const [k, v] of Object.entries(extra)) if (v != null && v !== '') url.searchParams.set(k, v);
  return url.toString();
}

const SAFE_FILE = /^[a-zA-Z0-9._-]+\.json$/;

/** Survey definitions of a connected project, read from its site (surveys/index.json + files). */
export async function fetchConnectionSurveys(conn) {
  const res = await fetch(`${conn.site}surveys/index.json?_=${Date.now()}`);
  if (!res.ok) throw new Error(`No se pudo leer el índice de encuestas de ${conn.label} (${res.status}).`);
  const index = await res.json();
  const list = Array.isArray(index) ? index : (index.surveys || []);
  const out = [];
  for (const meta of list) {
    if (!meta || !meta.id || !SAFE_FILE.test(meta.file || '')) continue;
    try {
      const r = await fetch(`${conn.site}surveys/${meta.file}?_=${Date.now()}`);
      if (!r.ok) continue;
      const def = await r.json();
      out.push({ ...def, id: meta.id, title: def.title || meta.title, description: def.description || meta.description, published: true, _connection: conn.key });
    } catch (e) {
      console.warn(`[connections] no se pudo leer ${meta.file} de ${conn.label}`, e);
    }
  }
  return out;
}

/** Base URL for `extends` files: the connected project's surveys/ folder, or samplux's own. */
export function surveysBase(conn) {
  return conn ? `${conn.site}surveys/` : 'surveys/';
}

// Links and images in a connected project's survey text are relative to ITS site
// (e.g. docs/consentimiento.pdf): point them there so they keep working from samplux.
const RELATIVE_ATTR = /\b(href|src)="(?![a-z][a-z0-9+.-]*:|#|\/\/)([^"]*)"/gi;
export function absolutizeSurvey(survey, conn) {
  if (!conn || !survey) return survey;
  const fix = s => (typeof s === 'string' ? s.replace(RELATIVE_ATTR, (_, a, p) => `${a}="${conn.site}${p.replace(/^\.?\//, '')}"`) : s);
  for (const it of survey.items || []) {
    if (it && typeof it.prompt === 'string') it.prompt = fix(it.prompt);
  }
  if (survey.settings && typeof survey.settings.thankYou === 'string') survey.settings.thankYou = fix(survey.settings.thankYou);
  return survey;
}
