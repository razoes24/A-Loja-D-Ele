'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const push = require('../src/notifiers/push');
const bookings = require('../src/services/bookings');
const { testDb, at, onlineInput, serviceId } = require('./helpers');

const CFG = { vapidPublicKey: 'pub', vapidPrivateKey: 'priv', vapidSubject: 'mailto:teste@example.com' };

const sub = (n) => ({
  subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: `BKey${n}_abc-def`, auth: `auth${n}` } },
  label: 'Android',
});

function mockWebpush(behaviour = () => {}) {
  const calls = [];
  return {
    calls,
    sendNotification: async (subscription, body, options) => {
      calls.push({ subscription, payload: JSON.parse(body), options });
      behaviour(subscription);
      return { statusCode: 201 };
    },
  };
}

async function makeBooking(db) {
  return await bookings.createBooking(db, bookings.validatePublicInput({
    ...onlineInput(db, { serviceId: serviceId(db, 'Corte + Barba'), time: '15:30' }), consent: true,
  }), { source: 'online', now: at('2026-10-12', '10:00') });
}

test('valida as subscrições recebidas do browser', async () => {
  assert.doesNotThrow(() => push.validateSubscription(sub(1)));
  const bad = [
    { subscription: { endpoint: 'http://inseguro.example.com', keys: { p256dh: 'a', auth: 'b' } } },
    { subscription: { endpoint: 'nao-e-url', keys: { p256dh: 'a', auth: 'b' } } },
    { subscription: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'com espaços', auth: 'b' } } },
    { subscription: { endpoint: 'https://fcm.googleapis.com/x', keys: {} } },
    // SSRF: endereços que não são serviços de push oficiais
    { subscription: { endpoint: 'https://169.254.169.254/latest/meta-data', keys: { p256dh: 'a', auth: 'b' } } },
    { subscription: { endpoint: 'https://localhost:3000/api/admin/bookings', keys: { p256dh: 'a', auth: 'b' } } },
    { subscription: { endpoint: 'https://fcm.googleapis.com.evil.com/x', keys: { p256dh: 'a', auth: 'b' } } },
    {},
  ];
  for (const b of bad) assert.throws(() => push.validateSubscription(b), (e) => e.status === 400);
});

test('guarda, atualiza (sem duplicar) e remove dispositivos', async () => {
  const db = await testDb();
  assert.equal(await push.saveSubscription(db, sub(1)), 1);
  assert.equal(await push.saveSubscription(db, sub(1)), 1, 'o mesmo endpoint não duplica');
  assert.equal(await push.saveSubscription(db, sub(2)), 2);
  assert.equal(await push.removeSubscription(db, sub(1).subscription.endpoint), true);
  assert.equal(await push.countSubscriptions(db), 1);
});

test('nova marcação: envia a todos os dispositivos com a mensagem e o link para a agenda', async () => {
  const db = await testDb();
  await push.saveSubscription(db, sub(1));
  await push.saveSubscription(db, sub(2));
  const row = await makeBooking(db);
  const wp = mockWebpush();
  const r = await push.notifyNewBooking(db, row, { webpush: wp, cfg: CFG });
  assert.equal(r.status, 'sent');
  assert.equal(r.sent, 2);
  assert.equal(wp.calls.length, 2);
  const p = wp.calls[0].payload;
  assert.equal(p.title, 'Nova marcação');
  assert.equal(p.body, 'João Silva (912345678) – Corte + Barba – sexta 16/10 às 15:30 (45 min)');
  assert.equal(p.url, '/barbeiro?dia=2026-10-16');
  assert.equal(wp.calls[0].options.vapidDetails.subject, 'mailto:teste@example.com');
  const log = await db.get("SELECT * FROM notification_log WHERE channel = 'push'");
  assert.equal(log.status, 'sent');
  assert.equal(log.booking_id, row.id);
});

test('dispositivos que desinstalaram a app (410/404) são removidos; outras falhas ficam no registo', async () => {
  const db = await testDb();
  for (const n of [1, 2, 3]) await push.saveSubscription(db, sub(n));
  const row = await makeBooking(db);
  const wp = mockWebpush((s) => {
    if (s.endpoint.endsWith('/1')) throw Object.assign(new Error('Gone'), { statusCode: 410 });
    if (s.endpoint.endsWith('/2')) throw Object.assign(new Error('Server error'), { statusCode: 500, body: 'erro temporário' });
  });
  const r = await push.notifyNewBooking(db, row, { webpush: wp, cfg: CFG });
  assert.deepEqual({ sent: r.sent, failed: r.failed, removed: r.removed }, { sent: 1, failed: 1, removed: 1 });
  assert.equal(await push.countSubscriptions(db), 2);
  assert.equal((await db.get('SELECT failures FROM push_subscriptions WHERE endpoint LIKE ?', '%/2')).failures, 1);
  assert.match((await db.get("SELECT error FROM notification_log WHERE channel = 'push'")).error, /erro temporário/);
});

test('sem chaves VAPID: só consola; sem dispositivos: não faz nada; nunca lança', async () => {
  const db = await testDb();
  const row = await makeBooking(db);
  const wp = mockWebpush();
  assert.equal((await push.notifyNewBooking(db, row, { webpush: wp, cfg: { vapidPublicKey: '', vapidPrivateKey: '' } })).status, 'console');
  assert.equal((await push.notifyNewBooking(db, row, { webpush: wp, cfg: CFG })).status, 'none');
  assert.equal(wp.calls.length, 0);
  await push.saveSubscription(db, sub(1));
  const boom = { sendNotification: async () => { throw new Error('rede em baixo'); } };
  assert.equal((await push.notifyNewBooking(db, row, { webpush: boom, cfg: CFG })).status, 'failed');
});

test('aceita só os serviços de push oficiais (Chrome, Safari, Firefox, Edge)', async () => {
  for (const h of ['fcm.googleapis.com', 'web.push.apple.com', 'api.push.apple.com', 'updates.push.services.mozilla.com', 'wns2-par02p.notify.windows.com']) {
    assert.equal(push.isAllowedPushHost(h), true, h);
  }
  for (const h of ['push.example.com', 'localhost', '127.0.0.1', 'fcm.googleapis.com.evil.com', 'evilpush.apple.com.attacker.net', 'notpush.apple.com']) {
    assert.equal(push.isAllowedPushHost(h), false, h);
  }
});
