'use strict';
// Interruptor "Pedir avaliações por WhatsApp" nas Definições (desligado por defeito).
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';
process.env.GOOGLE_REVIEW_URL = 'https://g.page/r/TESTE/review';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const clock = require('../src/lib/clock');
const bookings = require('../src/services/bookings');
const { testDb, at, onlineInput } = require('./helpers');

let server, base, db;
test.before(async () => {
  db = await testDb();
  server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); clock.resetClock(); });

const req = (path, { method = 'GET', body, headers = {} } = {}) => fetch(base + path, {
  method, headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: body ? JSON.stringify(body) : undefined,
});

test('desligado por defeito: lista vazia; ligar mostra os clientes; desligar volta a esconder', async () => {
  await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, { time: '10:00' }), consent: true }), { source: 'online', now: at('2026-10-12', '10:00') });
  clock.setClock(at('2026-10-16', '12:00'));
  const login = await req('/api/admin/login', { method: 'POST', body: { password: 'palavra-passe-teste' } });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('bb_sid=')).split(';')[0];
  const H = { Cookie: cookie, 'X-CSRF-Token': (await login.json()).csrfToken };

  let r = await (await req('/api/admin/review-requests', { headers: H })).json();
  assert.equal(r.enabled, false);
  assert.deepEqual(r.pending, []);

  assert.equal((await req('/api/admin/settings/whatsapp-reviews', { method: 'PUT', headers: H, body: { enabled: true } })).status, 200);
  r = await (await req('/api/admin/review-requests', { headers: H })).json();
  assert.equal(r.enabled, true);
  assert.equal(r.pending.length, 1);

  assert.equal((await req('/api/admin/settings/whatsapp-reviews', { method: 'PUT', headers: H, body: { enabled: 'sim' } })).status, 400);
  await req('/api/admin/settings/whatsapp-reviews', { method: 'PUT', headers: H, body: { enabled: false } });
  r = await (await req('/api/admin/review-requests', { headers: H })).json();
  assert.equal(r.enabled, false);
  assert.deepEqual(r.pending, []);

  // Sem sessão ou sem token CSRF não se pode mudar
  assert.equal((await req('/api/admin/settings/whatsapp-reviews', { method: 'PUT', body: { enabled: true } })).status, 401);
  assert.equal((await req('/api/admin/settings/whatsapp-reviews', { method: 'PUT', headers: { Cookie: cookie }, body: { enabled: true } })).status, 403);
});
