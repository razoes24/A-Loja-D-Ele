'use strict';
// Pedido de avaliação manual por WhatsApp (lista "Por pedir avaliação" na Agenda)
const test = require('node:test');
const assert = require('node:assert/strict');
const bookings = require('../src/services/bookings');
const { config } = require('../src/config');
const clock = require('../src/lib/clock');
const { runReviewJob } = require('../src/jobs/reviewEmail');
const { testDb, at, serviceId, onlineInput } = require('./helpers');

const REVIEW_URL = 'https://g.page/r/TESTE/review';
const BOOKED = at('2026-10-12', '10:00');
const online = async (db, o) => bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, o), consent: true }), { source: 'online', now: BOOKED });
const manual = async (db, o) => bookings.createBooking(db, bookings.validateManualInput({ serviceId: serviceId(db, 'Corte'), date: '2026-10-16', ...o }), { source: 'manual', now: BOOKED });

async function withReviewUrl(fn) {
  const original = config.googleReviewUrl;
  config.googleReviewUrl = REVIEW_URL;
  return Promise.resolve(fn()).finally(() => { config.googleReviewUrl = original; clock.resetClock(); });
}

test('lista "por pedir": só clientes já atendidos, com telemóvel, nos últimos 7 dias e ainda não pedidos', async () => withReviewUrl(async () => {
  const db = await testDb();
  const a = await online(db, { time: '10:00' });                                   // 10:00–10:30
  await online(db, { time: '15:00', email: 'b@example.com', phone: '931111111' }); // ainda não terminou às 12:00
  await manual(db, { time: '11:00', name: 'Sem Telefone' });                        // sem telemóvel
  const c = await online(db, { time: '09:30', email: 'c@example.com', phone: '932222222' });
  await bookings.cancelBooking(db, c.id, BOOKED);                                   // apagada

  const now = at('2026-10-16', '12:00');
  clock.setClock(now);
  const list = await bookings.listPendingReviewRequests(db, now);
  assert.deepEqual(list.map((b) => b.id), [a.id]);
  assert.equal(list[0].ended, true);
  // Mais de 7 dias depois já não aparece
  assert.equal((await bookings.listPendingReviewRequests(db, at('2026-10-24', '12:00'))).length, 0);
}));

test('link de WhatsApp com a mensagem e o link do Google; só aparece se o link estiver configurado', async () => withReviewUrl(async () => {
  const db = await testDb();
  const row = await online(db, { time: '10:00', name: 'Pedro Santos', phone: '+351 912 345 678' });
  const link = bookings.present(row, { admin: true }).whatsapp.review;
  assert.match(link, /^https:\/\/wa\.me\/351912345678\?text=/);
  const text = decodeURIComponent(link.split('text=')[1]);
  assert.match(text, /^Olá Pedro! Obrigado pela sua visita\./);
  assert.ok(text.includes(REVIEW_URL));
  config.googleReviewUrl = '';
  assert.equal(bookings.present(row, { admin: true }).whatsapp.review, undefined);
}));

test('pedir por WhatsApp ou dispensar tira da lista e cancela o email automático; desfazer repõe', async () => withReviewUrl(async () => {
  const db = await testDb();
  const a = await online(db, { time: '10:00' });
  const b = await online(db, { time: '11:00', email: 'b@example.com', phone: '931111111' });
  const now = at('2026-10-16', '12:00');

  const marked = await bookings.setReviewRequest(db, a.id, 'whatsapp', now);
  assert.equal(marked.reviewRequest, 'whatsapp');
  await bookings.setReviewRequest(db, b.id, 'dismissed', now);
  assert.equal((await bookings.listPendingReviewRequests(db, now)).length, 0);

  // O job de email já não envia para estes (não pedir duas vezes)
  const sent = [];
  await runReviewJob({ db, now: at('2026-10-16', '15:00'), sendEmail: async (m) => { sent.push(m.to); return { status: 'sent' }; }, cfg: { ...config, googleReviewUrl: REVIEW_URL, reviewDelayHours: 3, reviewMaxLateHours: 48 } });
  assert.deepEqual(sent, []);

  // Desfazer volta a pôr na lista (e o email volta a ficar pendente)
  await bookings.setReviewRequest(db, b.id, null, now);
  assert.deepEqual((await bookings.listPendingReviewRequests(db, now)).map((x) => x.id), [b.id]);
  assert.equal((await db.get('SELECT review_email_sent FROM bookings WHERE id = ?', b.id)).review_email_sent, 0);

  await assert.rejects(async () => await bookings.setReviewRequest(db, 99999, 'whatsapp', now), (e) => e.status === 404);
  await assert.rejects(async () => await bookings.setReviewRequest(db, a.id, 'qualquer', now), (e) => e.status === 400);
}));

test('clientes que já receberam o email automático não aparecem na lista', async () => withReviewUrl(async () => {
  const db = await testDb();
  await online(db, { time: '10:00' });
  await runReviewJob({ db, now: at('2026-10-16', '13:30'), sendEmail: async () => ({ status: 'sent' }), cfg: { ...config, googleReviewUrl: REVIEW_URL, reviewDelayHours: 3, reviewMaxLateHours: 48 } });
  assert.equal((await bookings.listPendingReviewRequests(db, at('2026-10-16', '14:00'))).length, 0);
}));

test('lista do WhatsApp: cliente a quem já se pediu não volta a aparecer; várias marcações do mesmo cliente aparecem uma vez', async () => withReviewUrl(async () => {
  const db = await testDb();
  const first = await online(db, { date: '2026-10-14', time: '15:00' });
  await bookings.setReviewRequest(db, first.id, 'whatsapp', at('2026-10-14', '17:00'));
  await online(db, { date: '2026-10-16', time: '10:00', email: 'outro@example.com' }); // mesmo telemóvel

  const other1 = await online(db, { date: '2026-10-15', time: '15:00', email: 'b@example.com', phone: '931111111' });
  const other2 = await online(db, { date: '2026-10-16', time: '11:00', email: 'b@example.com', phone: '931111111' });

  const list = await bookings.listPendingReviewRequests(db, at('2026-10-16', '12:00'));
  assert.deepEqual(list.map((b) => b.id), [other2.id], 'só a marcação mais recente do cliente B');
  assert.ok(other1);

  // Dispensar não conta como "já pedido": a próxima visita volta a aparecer
  await bookings.setReviewRequest(db, other2.id, 'dismissed', at('2026-10-16', '12:00'));
  assert.deepEqual((await bookings.listPendingReviewRequests(db, at('2026-10-16', '12:00'))).map((b) => b.id), [other1.id]);
}));
