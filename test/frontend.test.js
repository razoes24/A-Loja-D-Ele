'use strict';
// Verificações estáticas do frontend (sem browser): apanham erros que impediriam a página de
// arrancar, como usar $() (um elemento) onde é preciso $$() (lista) ou referir ids inexistentes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'marcar.html'), 'utf8');

test('app.js: $() devolve um só elemento, nunca é usado como lista', async () => {
  const bad = js.split('\n')
    .map((line, i) => [i + 1, line])
    .filter(([, line]) => /(^|[^$])\$\([^)]*\)\.(forEach|map|filter|some|find)\(/.test(line));
  assert.deepEqual(bad, [], `Use $$() nestas linhas: ${bad.map(([n]) => n).join(', ')}`);
});

test('app.js: todos os ids usados com $("#…") existem no marcar.html', async () => {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const used = new Set([...js.matchAll(/\$\$?\(\s*['"`]#([A-Za-z0-9_-]+)(?![\w$-])/g)].map((m) => m[1]));
  const missing = [...used].filter((id) => !ids.has(id));
  assert.deepEqual(missing, [], `ids em falta no HTML: ${missing.join(', ')}`);
});

test('formulários da gestão têm handler de submit (senão recarregam a página sem gravar)', async () => {
  const forms = [...html.matchAll(/<form id="([^"]+)"/g)].map((m) => m[1]);
  for (const id of forms) {
    assert.match(js, new RegExp(`\\$\\('#${id}'\\)\\.addEventListener\\('submit'`), `#${id} sem addEventListener('submit')`);
  }
});

test('app.js e sw.js têm sintaxe válida', async () => {
  for (const f of ['app.js', 'sw.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
    assert.doesNotThrow(() => new Function(src), f);
  }
});

test('confirmações usam a janela da app, não window.confirm (bloqueado em algumas apps/browsers)', async () => {
  assert.doesNotMatch(js, /window\.confirm\(/);
  assert.match(html, /id="confirm-dialog"/);
});

test('marcar.html: etiquetas de bloco equilibradas (cada <div>/<section>/<form> tem o seu fecho)', async () => {
  for (const tag of ['div', 'section', 'form', 'dialog', 'ul', 'ol', 'nav', 'main', 'header', 'footer']) {
    const open = (html.match(new RegExp(`<${tag}[\\s>]`, 'g')) || []).length;
    const close = (html.match(new RegExp(`</${tag}>`, 'g')) || []).length;
    assert.equal(open, close, `<${tag}>: ${open} aberturas e ${close} fechos`);
  }
});

test('página do barbeiro: a parte dos clientes começa escondida e o logótipo fica na área do barbeiro', () => {
  const { buildAdminHtml } = require('../src/lib/pages');
  const admin = buildAdminHtml({ adminPath: '/barbeiro' });
  assert.match(admin, /<section id="view-book"[^>]*\shidden>/);
  assert.match(admin, /<a class="brand" href="\/barbeiro">/);
  assert.match(admin, /<body class="marble">/, 'fundo de mármore na área do barbeiro');
  assert.match(admin, /name="barber-page"/);
  assert.doesNotMatch(admin, /Os seus dados servem apenas/, 'sem a frase dos dados na área do barbeiro');
  assert.match(admin, /Desenvolvido por <a href="mailto:pedro@razoes\.dev">pedro@razoes\.dev<\/a>/);
  assert.ok(!/pedro\.razoes\.business/.test(admin) && !/pedro\.razoes\.business/.test(html), 'o email antigo já não aparece');
  assert.match(html, /Os seus dados servem apenas/, 'a página dos clientes mantém a frase');
  // A página pública não muda
  assert.doesNotMatch(html, /<section id="view-book"[^>]*\shidden>/);
});
