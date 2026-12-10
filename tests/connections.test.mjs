import test from 'node:test';
import assert from 'node:assert/strict';
import { activeConnection, absolutizeSurvey, CONNECTIONS } from '../js/connections.js';

const on = (pathname, search) => { globalThis.location = { pathname, search }; return activeConnection()?.key ?? null; };

test('only admin and print pages switch to a connected project', () => {
  assert.equal(on('/samplux/admin.html', '?project=pausa'), 'pausa');
  assert.equal(on('/samplux/admin', '?project=perseg'), 'perseg');
  assert.equal(on('/samplux/print.html', '?project=pausa&survey=x'), 'pausa');
  for (const page of ['/samplux/', '/samplux/encuesta.html', '/samplux/encuestador.html', '/samplux/stats.html', '/samplux/builder.html', '/samplux/editor.html', '/samplux/super.html']) {
    assert.equal(on(page, '?project=pausa'), null, page);
  }
});

test('unknown project keys are ignored', () => {
  assert.equal(on('/samplux/admin.html', '?project=nope'), null);
  assert.equal(on('/samplux/admin.html', '?project=__proto__'), null);
  assert.equal(on('/samplux/admin.html', ''), null);
});

test('relative links in a connected survey point to its own site', () => {
  const conn = { key: 'pausa', ...CONNECTIONS.pausa };
  const s = absolutizeSurvey({ items: [{ prompt: '<a href="docs/a.pdf">x</a><img src="./imgs/b.png"><a href="https://x.cl/">y</a><a href="#z">z</a>' }] }, conn);
  assert.equal(s.items[0].prompt,
    '<a href="https://lamp-umag.github.io/pausa/docs/a.pdf">x</a><img src="https://lamp-umag.github.io/pausa/imgs/b.png"><a href="https://x.cl/">y</a><a href="#z">z</a>');
});
