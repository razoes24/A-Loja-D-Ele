'use strict';
// Página inicial gerida pelo barbeiro: foto do topo, avaliações; e galeria de até 6 fotos por produto.
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';
process.env.ADMIN_PATH = '/barbeiro';
process.env.GOOGLE_REVIEW_URL = 'https://g.page/r/exemplo/review';
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');
const products = require('../src/services/products');
const { testDb, expectHttp } = require('./helpers');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let server, base, db;
test.before(async () => {
  db = await testDb();
  server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

async function login() {
  const r = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ password: 'palavra-passe-teste' }) });
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('bb_sid=')).split(';')[0];
  const { csrfToken } = await r.json();
  return (p, opts = {}) => fetch(base + p, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrfToken },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}

test('foto do topo: o barbeiro troca e repõe; a página inicial recebe o endereço novo', async () => {
  const info0 = await (await fetch(`${base}/api/info`)).json();
  assert.equal(info0.heroPhotoUrl, null, 'sem foto trocada usa a original');
  assert.equal((await fetch(`${base}/api/admin/site-photo/hero`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}' })).status, 401);

  const api = await login();
  const put = await api('/api/admin/site-photo/hero', { method: 'PUT', body: { photo: PNG } });
  assert.equal(put.status, 200);
  const url = (await put.json()).photos.hero;
  assert.match(url, /^\/api\/site-photo\/hero\?v=\d+$/);
  assert.equal((await (await fetch(`${base}/api/info`)).json()).heroPhotoUrl, url);
  const img = await fetch(base + url);
  assert.equal(img.headers.get('content-type'), 'image/png');

  assert.equal((await api('/api/admin/site-photo/outra', { method: 'PUT', body: { photo: PNG } })).status, 404);
  assert.equal((await api('/api/admin/site-photo/hero', { method: 'PUT', body: { photo: 'data:image/png;base64,AAAA' } })).status, 400);

  const del = await api('/api/admin/site-photo/hero', { method: 'DELETE' });
  assert.equal((await del.json()).photos.hero, null);
  assert.equal((await fetch(base + url)).status, 404);
});

test('avaliações: o barbeiro adiciona, edita, ordena e apaga; aparecem na página inicial com o link do Google', async () => {
  const api = await login();
  const a = await (await api('/api/admin/reviews', { method: 'POST', body: { author: 'João M.', rating: 5, text: 'Excelente corte, recomendo!' } })).json();
  const b = await (await api('/api/admin/reviews', { method: 'POST', body: { author: 'Rui', rating: 4, text: 'Muito bom ambiente.' } })).json();
  assert.equal((await api('/api/admin/reviews', { method: 'POST', body: { author: 'X', rating: 9, text: '' } })).status, 400);

  await api(`/api/admin/reviews/${b.review.id}`, { method: 'PUT', body: { author: 'Rui S.', rating: 5, text: 'Muito bom ambiente e atendimento.' } });
  await api('/api/admin/reviews/order', { method: 'PUT', body: { ids: [b.review.id, a.review.id] } });
  const info = await (await fetch(`${base}/api/info`)).json();
  assert.deepEqual(info.reviews.map((r) => r.author), ['Rui S.', 'João M.']);
  assert.equal(info.googleReviewUrl, 'https://g.page/r/exemplo/review');

  await api(`/api/admin/reviews/${a.review.id}`, { method: 'DELETE' });
  assert.equal((await (await fetch(`${base}/api/info`)).json()).reviews.length, 1);
  assert.equal((await api(`/api/admin/reviews/${a.review.id}`, { method: 'DELETE' })).status, 404);
});

test('produtos: até 6 fotos, manter, reordenar (a primeira é a principal) e tirar', async () => {
  const p = await products.createProduct(db, { name: 'Galeria', price: '5', photos: [{ data: PNG }, { data: PNG }, { data: PNG }] });
  assert.equal(p.photos.length, 3);
  assert.equal(p.photoUrl, p.photos[0]);
  const [f1, f2, f3] = p.photoItems.map((x) => x.id);

  // Passa a terceira para principal, tira a segunda e junta uma nova
  const u = await products.updateProduct(db, p.id, { name: 'Galeria', price: '5', photos: [{ id: f3 }, { id: f1 }, { data: PNG }] });
  assert.equal(u.photoItems.length, 3);
  assert.deepEqual(u.photoItems.slice(0, 2).map((x) => x.id), [f3, f1]);
  assert.ok(!u.photoItems.some((x) => x.id === f2));

  // Sem fotos no pedido: ficam como estavam
  const same = await products.updateProduct(db, p.id, { name: 'Galeria', price: '6' });
  assert.deepEqual(same.photoItems.map((x) => x.id), u.photoItems.map((x) => x.id));

  await expectHttp(() => products.updateProduct(db, p.id, { name: 'Galeria', price: '5', photos: Array(7).fill({ data: PNG }) }), 400);
  // Não se pode "manter" uma foto de outro produto
  const other = await products.createProduct(db, { name: 'Outro', price: '5', photos: [{ data: PNG }] });
  await expectHttp(() => products.updateProduct(db, p.id, { name: 'Galeria', price: '5', photos: [{ id: other.photoItems[0].id }] }), 400);

  const r = await fetch(`${base}${same.photos[1]}`);
  assert.equal(r.status, 200);
  assert.equal((await fetch(`${base}/api/products/${other.id}/photos/${f3}`)).status, 404, 'a foto tem de ser do produto');

  // Apagar o produto apaga as fotos
  await products.deleteProduct(db, p.id);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM product_photos WHERE product_id = ?', p.id)).n, 0);
});

test('/marcar mostra sempre a parte do cliente; a gestão só em /barbeiro', async () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(js, /if \(!IS_BARBER_PAGE\) \{ \$\('#main-tabs'\)\.hidden = true; return; \}/);
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /Inspired by Nature, Desired for Men/);
  assert.match(home, /href="\/produtos">Produtos</);
  assert.match(home, />Faça a sua marcação</);
  assert.doesNotMatch(home, /Marcar agora/);
  assert.match(home, /cabelo e barba/);
  assert.match(home, /id="limpeza"/);
  // O campo anti-spam não tem um nome que o preenchimento automático reconheça
  for (const f of ['marcar.html', 'produtos.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
    assert.doesNotMatch(html, /name="website"/, f);
  }
});
