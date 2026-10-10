'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sendBarberWhatsApp, notifyNewBooking, newBookingMessage } = require('../src/notifiers/whatsapp');
const bookings = require('../src/services/bookings');
const { testDb, at, onlineInput, serviceId } = require('./helpers');

const CFG = { callmebotApiKey: '123456', barberWhatsapp: '+351912000000' };
const noSleep = async () => {};
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test('formato da mensagem ao barbeiro', async () => {
  const db = await testDb();
  const row = await bookings.createBooking(db, bookings.validatePublicInput({
    ...onlineInput(db, { serviceId: serviceId(db, 'Corte + Barba'), time: '15:30' }), consent: true,
  }), { source: 'online', now: at('2026-10-12', '10:00') });
  assert.equal(newBookingMessage(row), 'Nova marcação: João Silva (912345678) - Corte + Barba - sexta 16/10 às 15:30 (45 min).');
});

test('envia via CallMeBot com o URL correto', async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return res(200, 'Message queued. You will receive it in a few seconds.'); };
  const r = await sendBarberWhatsApp('Olá & adeus', { fetchImpl, sleep: noSleep, cfg: CFG });
  assert.deepEqual(r, { status: 'sent', attempts: 1 });
  const u = new URL(calls[0]);
  assert.equal(u.origin + u.pathname, 'https://api.callmebot.com/whatsapp.php');
  assert.equal(u.searchParams.get('phone'), '+351912000000');
  assert.equal(u.searchParams.get('text'), 'Olá & adeus');
  assert.equal(u.searchParams.get('apikey'), '123456');
});

test('repete uma vez se falhar e depois desiste sem lançar erro', async () => {
  let n = 0;
  const flaky = async () => { n++; if (n === 1) throw new Error('ECONNRESET'); return res(200, 'Message queued'); };
  assert.deepEqual(await sendBarberWhatsApp('x', { fetchImpl: flaky, sleep: noSleep, cfg: CFG }), { status: 'sent', attempts: 2 });

  let m = 0;
  const down = async () => { m++; return res(500, 'Internal error'); };
  const r = await sendBarberWhatsApp('x', { fetchImpl: down, sleep: noSleep, cfg: CFG });
  assert.equal(r.status, 'failed');
  assert.equal(m, 2, 'no máximo 2 tentativas');

  const invalidKey = async () => res(200, 'APIKey is invalid');
  assert.equal((await sendBarberWhatsApp('x', { fetchImpl: invalidKey, sleep: noSleep, cfg: CFG })).status, 'failed');
});

test('sem chaves configuradas: só escreve na consola', async () => {
  let called = false;
  const r = await sendBarberWhatsApp('x', { fetchImpl: async () => { called = true; }, cfg: { callmebotApiKey: '', barberWhatsapp: '' } });
  assert.equal(r.status, 'console');
  assert.equal(called, false);
});

test('falha na notificação fica no notification_log e a marcação existe na mesma', async () => {
  const db = await testDb();
  const row = await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db), consent: true }), { source: 'online', now: at('2026-10-12', '10:00') });
  const r = await notifyNewBooking(db, row, { fetchImpl: async () => { throw new Error('rede em baixo'); }, sleep: noSleep, cfg: CFG });
  assert.equal(r.status, 'failed');
  const log = await db.get('SELECT * FROM notification_log');
  assert.equal(log.channel, 'whatsapp');
  assert.equal(log.status, 'failed');
  assert.equal(log.attempts, 2);
  assert.match(log.error, /rede em baixo/);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM bookings')).n, 1);
});
