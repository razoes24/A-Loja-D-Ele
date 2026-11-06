'use strict';
// Loja de produtos: o barbeiro gere os produtos (foto, preço e desconto) e os clientes reservam para pagar na loja.
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';
process.env.ADMIN_PATH = '/barbeiro';
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const products = require('../src/services/products');
const { testDb, expectHttp } = require('./helpers');

// PNG de 1×1 píxel
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let server, base, db;
test.before(async () => {
  db = await testDb();
  server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const req = (path, { method = 'GET', body } = {}) => fetch(base + path, {
  method, headers: { 'Content-Type': 'application/json', Origin: base }, body: body ? JSON.stringify(body) : undefined,
});

async function login() {
  const r = await req('/api/admin/login', { method: 'POST', body: { password: 'palavra-passe-teste' } });
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('bb_sid=')).split(';')[0];
  const { csrfToken } = await r.json();
  return (path, opts = {}) => fetch(base + path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrfToken },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}

test('produtos: criar com foto e desconto, editar, esconder, ordenar e apagar', async () => {
  const pomada = await products.createProduct(db, { name: 'Pomada mate', description: 'Fixação forte', price: '12,50', originalPrice: '15', photo: PNG });
  assert.equal(pomada.priceCents, 1250);
  assert.equal(pomada.originalPriceCents, 1500);
  assert.equal(pomada.discountPercent, 17);
  assert.match(pomada.photoUrl, /^\/api\/products\/\d+\/photos\/\d+\?v=\d+$/);
  assert.deepEqual(pomada.photos, [pomada.photoUrl]);

  await expectHttp(() => products.createProduct(db, { name: 'Óleo', price: '10', originalPrice: '8' }), 400);
  await expectHttp(() => products.createProduct(db, { name: 'Óleo', price: '0' }), 400);
  await expectHttp(() => products.createProduct(db, { name: 'Óleo', price: '10', photo: 'data:image/png;base64,QUJD' }), 400);

  const oleo = await products.createProduct(db, { name: 'Óleo de barba', price: '9,90' });
  assert.equal(oleo.photoUrl, null);
  assert.equal(oleo.originalPriceCents, null);

  // Editar sem foto mantém a foto; tirar o desconto
  const edited = await products.updateProduct(db, pomada.id, { name: 'Pomada mate', price: '12,50', originalPrice: '' });
  assert.equal(edited.photoUrl, pomada.photoUrl);
  assert.equal(edited.discountPercent, null);
  const noPhoto = await products.updateProduct(db, pomada.id, { name: 'Pomada mate', price: '12,50', removePhoto: true });
  assert.equal(noPhoto.photoUrl, null);
  await products.updateProduct(db, pomada.id, { name: 'Pomada mate', price: '12,50', photo: PNG });

  const hidden = await products.createProduct(db, { name: 'Escondido', price: '5', active: false });
  assert.ok(!(await products.listProducts(db)).some((p) => p.id === hidden.id), 'escondido não aparece aos clientes');
  assert.ok((await products.listProducts(db, { includeInactive: true })).some((p) => p.id === hidden.id));

  const order = await products.reorderProducts(db, [oleo.id, pomada.id, hidden.id]);
  assert.deepEqual(order.map((p) => p.id), [oleo.id, pomada.id, hidden.id]);
  await products.deleteProduct(db, hidden.id);
  await expectHttp(() => products.deleteProduct(db, hidden.id), 404);
});

test('foto servida pela API, com cache longa', async () => {
  const [p] = (await products.listProducts(db)).filter((x) => x.photoUrl);
  const r = await fetch(base + p.photoUrl);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.match(r.headers.get('cache-control'), /immutable/);
  assert.equal((await fetch(`${base}/api/products/9999/photo`)).status, 404);
});

test('reserva: preços da BD, quantidades limitadas, produto indisponível recusado', async () => {
  const list = (await (await req('/api/products')).json()).products;
  const pomada = list.find((p) => p.name === 'Pomada mate');
  const oleo = list.find((p) => p.name === 'Óleo de barba');
  const r = await req('/api/product-orders', { method: 'POST', body: {
    name: 'Rui Cliente', phone: '912 333 444', consent: true, website: '',
    items: [{ productId: pomada.id, qty: 2, priceCents: 1 }, { productId: oleo.id, qty: 50 }],
  } });
  assert.equal(r.status, 201);
  const { order } = await r.json();
  assert.deepEqual(order.items.map((i) => [i.name, i.qty, i.priceCents]), [['Pomada mate', 2, 1250], ['Óleo de barba', 10, 990]]);
  assert.equal(order.totalCents, 2 * 1250 + 10 * 990);

  const noConsent = await req('/api/product-orders', { method: 'POST', body: { name: 'Rui', phone: '912333444', items: [{ productId: oleo.id, qty: 1 }] } });
  assert.equal(noConsent.status, 400);
  const empty = await req('/api/product-orders', { method: 'POST', body: { name: 'Rui', phone: '912333444', consent: true, items: [] } });
  assert.equal(empty.status, 400);
  const gone = await req('/api/product-orders', { method: 'POST', body: { name: 'Rui', phone: '912333444', consent: true, items: [{ productId: 9999, qty: 1 }] } });
  assert.equal(gone.status, 409);
});

test('gestão: só o barbeiro gere produtos e reservas; entregue sai da lista', async () => {
  assert.equal((await req('/api/admin/products')).status, 401);
  assert.equal((await req('/api/admin/product-orders')).status, 401);
  const api = await login();

  // Foto grande (até ~1 MB) passa pelo limite próprio dos produtos
  const big = await api('/api/admin/products', { method: 'POST', body: { name: 'Champô', price: '8', photo: PNG, description: 'x'.repeat(400) } });
  assert.equal(big.status, 201);

  const { orders } = await (await api('/api/admin/product-orders')).json();
  assert.equal(orders.length, 1);
  assert.match(orders[0].whatsappReady, /^https:\/\/wa\.me\/351912333444\?text=/);
  const done = await api(`/api/admin/product-orders/${orders[0].id}`, { method: 'PUT', body: { status: 'done' } });
  assert.equal((await done.json()).order.status, 'done');
  assert.equal((await (await api('/api/admin/product-orders')).json()).orders.length, 0);
  assert.equal((await api(`/api/admin/product-orders/${orders[0].id}`, { method: 'PUT', body: { status: 'xpto' } })).status, 400);
});

test('limite de reservas por levantar no mesmo telemóvel', async () => {
  const [p] = await products.listProducts(db);
  const order = (phone) => products.createOrder(db, { name: 'Muitas Reservas', phone, consent: true, items: [{ productId: p.id, qty: 1 }] });
  for (let i = 0; i < 3; i++) await order('933111222');
  await expectHttp(() => order('933111222'), 429);
});

test('página /produtos', async () => {
  const html = await (await fetch(`${base}/produtos`)).text();
  assert.match(html, /<body class="light home shop-page">/);
  assert.match(html, /id="shop-form"/);
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /id="home-products"/);
});

test('email de confirmação da reserva: só com email, lista os produtos e o total, e pode ser desligado', async () => {
  const clientEmails = require('../src/notifiers/clientEmails');
  const messages = require('../src/services/messages');
  const [p] = await products.listProducts(db);
  const order = await products.createOrder(db, {
    name: 'Rita Email', phone: '966777888', email: 'rita@example.com', consent: true, items: [{ productId: p.id, qty: 2 }],
  });
  const sent = [];
  const sendEmail = async (m) => { sent.push(m); return { status: 'sent' }; };

  assert.deepEqual(await clientEmails.sendOrderConfirmation(db, order, { sendEmail }), { status: 'sent' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'rita@example.com');
  assert.equal(sent[0].subject, 'Reserva de produtos recebida');
  assert.match(sent[0].text, /Olá Rita,/);
  assert.match(sent[0].text, new RegExp(`2× ${p.name}`));
  assert.match(sent[0].text, /Total a pagar na loja: /);
  assert.match(sent[0].html, /<br>/, 'uma linha por produto no HTML');

  // Sem email: não envia
  const noEmail = await products.createOrder(db, { name: 'Sem Email', phone: '966777999', consent: true, items: [{ productId: p.id, qty: 1 }] });
  assert.equal((await clientEmails.sendOrderConfirmation(db, noEmail, { sendEmail })).status, 'skipped');

  // Desligado nas Definições: não envia
  const api = await login();
  const off = await api('/api/admin/messages/order', { method: 'PUT', body: { enabled: false } });
  assert.equal((await off.json()).item.enabled, false);
  assert.equal((await clientEmails.sendOrderConfirmation(db, order, { sendEmail })).status, 'skipped');
  assert.equal(sent.length, 1);
  await api('/api/admin/messages/order', { method: 'PUT', body: { enabled: true } });
  assert.ok(Object.keys(messages.KINDS).includes('order'));
});

test('"Está pronto": o barbeiro avisa o cliente por email; continua por levantar até ser entregue', async () => {
  const clientEmails = require('../src/notifiers/clientEmails');
  const [p] = await products.listProducts(db);
  const order = await products.createOrder(db, {
    name: 'Paulo Pronto', phone: '966111000', email: 'paulo@example.com', consent: true, items: [{ productId: p.id, qty: 1 }],
  });
  const sent = [];
  const sendEmail = async (m) => { sent.push(m); return { status: 'sent' }; };
  assert.equal(order.ready, false);

  const api = await login();
  const r = await api(`/api/admin/product-orders/${order.id}`, { method: 'PUT', body: { status: 'ready' } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.order.ready, true);
  assert.equal(j.order.status, 'pending', 'continua por levantar');
  assert.ok(['sent', 'skipped'].includes(j.email));
  const still = (await (await api('/api/admin/product-orders')).json()).orders.find((o) => o.id === order.id);
  assert.equal(still.ready, true, 'continua na lista, marcado como pronto');

  // O email do aviso
  const ready = await clientEmails.sendOrderReady(db, still, { sendEmail });
  assert.equal(ready.status, 'sent');
  assert.equal(sent[0].subject, 'Os seus produtos estão prontos a levantar');
  assert.match(sent[0].text, /Olá Paulo,/);
  assert.match(sent[0].text, /pronta a levantar/);

  // Sem email não envia; desligado nas Definições não envia
  const noMail = await products.createOrder(db, { name: 'Sem Mail', phone: '966111001', consent: true, items: [{ productId: p.id, qty: 1 }] });
  assert.equal((await clientEmails.sendOrderReady(db, noMail, { sendEmail })).status, 'skipped');
  await api('/api/admin/messages/order_ready', { method: 'PUT', body: { enabled: false } });
  assert.equal((await clientEmails.sendOrderReady(db, still, { sendEmail })).status, 'skipped');
  await api('/api/admin/messages/order_ready', { method: 'PUT', body: { enabled: true } });

  // Entregue: sai da lista; depois de entregue já não se pode avisar
  await api(`/api/admin/product-orders/${order.id}`, { method: 'PUT', body: { status: 'done' } });
  assert.ok(!(await (await api('/api/admin/product-orders')).json()).orders.some((o) => o.id === order.id));
  assert.equal((await api(`/api/admin/product-orders/${order.id}`, { method: 'PUT', body: { status: 'ready' } })).status, 404);
});

test('stock: desce com a reserva, esgota, não passa de zero e volta a subir se a reserva for cancelada', async () => {
  const sdb = await testDb();
  const mk = (extra) => products.createProduct(sdb, { name: 'Cera', price: '8', ...extra });
  const limited = await mk({ stock: '3' });
  const unlimited = await mk({ name: 'Sem limite', stock: '' });
  assert.equal(limited.stock, 3);
  assert.equal(unlimited.stock, null);
  await expectHttp(() => mk({ stock: '-1' }), 400);
  await expectHttp(() => mk({ stock: 'abc' }), 400);
  await expectHttp(() => mk({ stock: '1.5' }), 400);

  const order = (qty, phone = '966000111', id = limited.id) => products.createOrder(sdb, { name: 'Ana Stock', phone, consent: true, items: [{ productId: id, qty }] });
  const adminStock = async (id) => (await products.listProducts(sdb, { includeInactive: true })).find((p) => p.id === id);

  const o1 = await order(2);
  assert.equal((await adminStock(limited.id)).stock, 1);
  assert.equal((await products.listProducts(sdb)).find((p) => p.id === limited.id).lowStock, 1, 'o cliente vê "resta 1"');
  assert.equal((await products.listProducts(sdb)).find((p) => p.id === limited.id).maxQty, 1);

  // Mais do que o stock: recusa e o stock não muda
  const tooMany = await expectHttp(() => order(2, '966000222'), 409);
  assert.match(tooMany.message, /Só há 1 unidade/);
  assert.equal((await adminStock(limited.id)).stock, 1);

  // Esgota
  await order(1, '966000333');
  const sold = (await products.listProducts(sdb)).find((p) => p.id === limited.id);
  assert.equal(sold.soldOut, true);
  assert.equal(sold.maxQty, 0);
  const gone = await expectHttp(() => order(1, '966000444'), 409);
  assert.match(gone.message, /esgotou/);
  assert.equal((await adminStock(limited.id)).stock, 0);

  // Sem limite: nunca esgota
  await order(10, '966000555', unlimited.id);
  assert.equal((await adminStock(unlimited.id)).stock, null);
  assert.equal((await products.listProducts(sdb)).find((p) => p.id === unlimited.id).soldOut, false);

  // Cancelar a reserva devolve as unidades; entregar não devolve; cancelar duas vezes não devolve duas vezes
  await products.setOrderStatus(sdb, o1.id, 'cancelled');
  assert.equal((await adminStock(limited.id)).stock, 2);
  await products.setOrderStatus(sdb, o1.id, 'cancelled');
  assert.equal((await adminStock(limited.id)).stock, 2, 'não devolve duas vezes');
  const o2 = await order(1, '966000666');
  await products.setOrderStatus(sdb, o2.id, 'done');
  await products.setOrderStatus(sdb, o2.id, 'cancelled');
  assert.equal((await adminStock(limited.id)).stock, 1, 'o que já foi entregue não volta ao stock');

  // O barbeiro corrige o stock à mão
  const fixed = await products.updateProduct(sdb, limited.id, { name: 'Cera', price: '8', stock: '12' });
  assert.equal(fixed.stock, 12);
  assert.equal((await products.updateProduct(sdb, limited.id, { name: 'Cera', price: '8', stock: '' })).stock, null);
});

test('stock: duas reservas ao mesmo tempo da última unidade, só uma passa', async () => {
  const sdb = await testDb();
  const p = await products.createProduct(sdb, { name: 'Última', price: '5', stock: '1' });
  const go = (phone) => products.createOrder(sdb, { name: 'Corrida Stock', phone, consent: true, items: [{ productId: p.id, qty: 1 }] });
  const results = await Promise.allSettled([go('966100001'), go('966100002'), go('966100003')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await products.listProducts(sdb, { includeInactive: true }))[0].stock, 0);
});
