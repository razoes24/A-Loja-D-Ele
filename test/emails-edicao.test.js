'use strict';
// Editar marcações, confirmação e lembrete por email, e mensagens editáveis (com "repor").
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';
process.env.RESEND_API_KEY = '';
process.env.CALLMEBOT_APIKEY = '';
process.env.GOOGLE_REVIEW_URL = 'https://g.page/r/TESTE/review';
process.env.BARBERSHOP_ADDRESS = 'Rua de Teste 1';
process.env.BARBERSHOP_CONTACT = '916 000 000';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const clock = require('../src/lib/clock');
const bookings = require('../src/services/bookings');
const messages = require('../src/services/messages');
const clientEmails = require('../src/notifiers/clientEmails');
const { runReminderJob } = require('../src/jobs/reminderEmail');
const { testDb, at, onlineInput, serviceId } = require('./helpers');

const NOW = at('2026-10-12', '10:00'); // segunda
let server, base, db, H;

test.before(async () => {
  db = await testDb();
  clock.setClock(NOW);
  server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await req('/api/admin/login', { method: 'POST', body: { password: 'palavra-passe-teste' } });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('bb_sid=')).split(';')[0];
  H = { Cookie: cookie, 'X-CSRF-Token': (await login.json()).csrfToken };
});
test.after(() => { server.close(); clock.resetClock(); });

function req(path, { method = 'GET', body, headers = {} } = {}) {
  return fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: body ? JSON.stringify(body) : undefined });
}
const admin = (path, opts = {}) => req(path, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
const mailer = () => { const sent = []; const fn = async (m) => { sent.push(m); return { status: 'sent' }; }; fn.sent = sent; return fn; };
const make = (o) => bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, o), consent: true }), { source: 'online', now: NOW });

/* ---------- Editar marcação ---------- */

test('editar: mudar hora, serviço e contactos; conflitos pedem confirmação; a hora antiga fica livre', async () => {
  const b = await make({ date: '2026-10-14', time: '10:00', email: 'edit@example.com', phone: '931000001' });
  await make({ date: '2026-10-14', time: '11:00', email: 'outro@example.com', phone: '931000002' });
  const put = (o) => admin(`/api/admin/bookings/${b.id}`, { method: 'PUT', body: { serviceId: b.service_id, date: '2026-10-14', time: '10:00', name: 'João Silva', phone: '931000001', email: 'edit@example.com', ...o } });

  // Mudar só o nome e as notas (mesma hora): passa, sem conflito consigo própria
  let r = await put({ name: 'João Pedro Silva', notes: 'Prefere tesoura' });
  assert.equal(r.status, 200);
  let j = (await r.json()).booking;
  assert.equal(j.customerName, 'João Pedro Silva');
  assert.equal(j.notes, 'Prefere tesoura');

  // Para cima de outra marcação: 409 com opção de forçar
  r = await put({ time: '11:00' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).canForce, true);

  // Nova hora livre e outro serviço: preço e duração do novo serviço
  r = await put({ time: '15:00', serviceId: serviceId(db, 'Corte + Barba') });
  assert.equal(r.status, 200);
  j = (await r.json()).booking;
  assert.equal(j.time, '15:00');
  assert.equal(j.serviceName, 'Corte + Barba');
  assert.equal(j.durationMin, 45);
  const slots = (await (await req(`/api/availability/slots?serviceId=${serviceId(db, 'Corte')}&date=2026-10-14`)).json()).slots;
  assert.ok(slots.includes('10:00'), 'a hora antiga voltou a ficar livre');
  assert.ok(!slots.includes('15:00'), 'a hora nova ficou ocupada');

  // Validações e acessos
  assert.equal((await put({ name: '' })).status, 400);
  assert.equal((await admin('/api/admin/bookings/99999', { method: 'PUT', body: { serviceId: b.service_id, date: '2026-10-14', time: '16:00', name: 'X Y' } })).status, 404);
  assert.equal((await req(`/api/admin/bookings/${b.id}`, { method: 'PUT', body: { serviceId: b.service_id, date: '2026-10-14', time: '16:00', name: 'X Y' } })).status, 401);
});

test('editar a hora volta a pôr o lembrete por enviar', async () => {
  const b = await make({ date: '2026-10-15', time: '10:00', email: 'lemb@example.com', phone: '931000003' });
  await db.run('UPDATE bookings SET reminder_sent = 1 WHERE id = ?', b.id);
  const r = await admin(`/api/admin/bookings/${b.id}`, { method: 'PUT', body: { serviceId: b.service_id, date: '2026-10-15', time: '16:00', name: b.customer_name, email: 'lemb@example.com', phone: '931000003' } });
  assert.equal(r.status, 200);
  assert.equal((await db.get('SELECT reminder_sent FROM bookings WHERE id = ?', b.id)).reminder_sent, 0);
});

/* ---------- Mensagens editáveis ---------- */

test('emails: só ligar/desligar e escolher as horas do lembrete; os textos não se mudam pela API', async () => {
  let r = await (await admin('/api/admin/messages')).json();
  assert.equal(r.items.confirm.enabled, true);
  assert.equal(r.items.reminder.hours, 24);

  assert.equal((await (await admin('/api/admin/messages/confirm', { method: 'PUT', body: { enabled: false } })).json()).item.enabled, false);
  assert.equal((await (await admin('/api/admin/messages/confirm', { method: 'PUT', body: { enabled: true } })).json()).item.enabled, true);
  assert.equal((await admin('/api/admin/messages/reminder', { method: 'PUT', body: { hours: 5 } })).status, 400);
  assert.equal((await (await admin('/api/admin/messages/reminder', { method: 'PUT', body: { hours: 12 } })).json()).item.hours, 12);

  // Tentar mudar o texto é ignorado
  const u = await (await admin('/api/admin/messages/confirm', { method: 'PUT', body: { subject: 'Outro', body: 'Outro texto' } })).json();
  assert.equal(u.item.subject, messages.KINDS.confirm.subject);
  assert.equal(u.item.isDefault, true);

  assert.equal((await admin('/api/admin/messages/qualquer', { method: 'PUT', body: {} })).status, 404);
  assert.equal((await req('/api/admin/messages')).status, 401);
  assert.equal((await req('/api/admin/messages/confirm', { method: 'PUT', body: { enabled: false } })).status, 401);
  await admin('/api/admin/messages/reminder', { method: 'PUT', body: { hours: 24 } });
});

test('gerar o email: variáveis trocadas, linhas vazias removidas, HTML escapado, link de avaliação', () => {
  const row = { customer_name: '<b>Ana</b> Costa', service_name: 'Barba', duration_min: 20, price_cents: 800, start_at: at('2026-10-13', '15:00').toISOString() };
  const vars = messages.variablesFor(row, { now: NOW, cfg: { shopName: "A Loja d'Ele", shopAddress: '', shopContact: '916 000 000', barberName: 'Pedro' } });
  const m = messages.render({ subject: 'Olá {nome}', body: 'Linha {servico} {quando}\n{morada}\nFim {desconhecida}' }, vars);
  assert.equal(m.subject, 'Olá <b>Ana</b>');
  assert.equal(m.text, 'Linha Barba amanhã às 15:00\nFim {desconhecida}', 'linha da morada vazia desaparece');
  assert.ok(!m.html.includes('<b>Ana'), 'nome escapado no HTML');
  const r = messages.render({ subject: 'x', body: 'Avalie:\n{link_avaliacao}' }, { link_avaliacao: 'https://g.page/r/x' });
  assert.match(r.html, /<a href="https:\/\/g\.page\/r\/x">Deixar avaliação no Google<\/a>/);
  assert.match(r.text, /https:\/\/g\.page\/r\/x/);
});

/* ---------- Confirmação ---------- */

test('confirmação: usa o texto atual, leva morada e link do calendário; desligada não envia', async () => {
  const row = await make({ date: '2026-10-16', time: '10:00', email: 'conf@example.com', phone: '931000004' });
  const mail = mailer();
  await clientEmails.sendConfirmation(db, row, { now: NOW, sendEmail: mail });
  assert.equal(mail.sent.length, 1);
  const m = mail.sent[0];
  assert.equal(m.to, 'conf@example.com');
  assert.match(m.subject, /^Marcação confirmada: 16\/10\/2026 às 10:00$/);
  assert.match(m.text, /Rua de Teste 1/);
  assert.match(m.text, /916 000 000/);
  assert.match(m.text, /Guardar no calendário: http:\/\/localhost:3000\/api\/calendar\/.+\.ics/);

  await messages.update(db, 'confirm', { enabled: false });
  await clientEmails.sendConfirmation(db, row, { now: NOW, sendEmail: mail });
  assert.equal(mail.sent.length, 1, 'desligada: não envia');
  await messages.update(db, 'confirm', { enabled: true });

  // Sem email: nada
  const noMail = await bookings.createBooking(db, bookings.validateManualInput({ serviceId: serviceId(db, 'Corte'), date: '2026-10-16', time: '16:00', name: 'Rui' }), { source: 'manual', now: NOW });
  assert.equal((await clientEmails.sendConfirmation(db, noMail, { now: NOW, sendEmail: mail })).status, 'skipped');
});

/* ---------- Lembrete ---------- */

test('lembrete: X horas antes, uma só vez, não a quem marcou dentro da janela, nem desligado', async () => {
  await messages.update(db, 'reminder', { hours: 24, enabled: true });
  const b = await make({ date: '2026-10-17', time: '10:00', email: 'rem@example.com', phone: '931000005' }); // sábado 10:00
  const mail = mailer();
  const run = (t) => runReminderJob({ db, now: t, sendEmail: mail });

  await run(at('2026-10-16', '09:00'));
  assert.equal(mail.sent.filter((m) => m.to === 'rem@example.com').length, 0, '25 h antes: ainda não');
  await run(at('2026-10-16', '10:05'));
  assert.equal(mail.sent.filter((m) => m.to === 'rem@example.com').length, 1, '24 h antes: envia');
  await run(at('2026-10-16', '12:00'));
  assert.equal(mail.sent.filter((m) => m.to === 'rem@example.com').length, 1, 'não repete');
  const m = mail.sent.find((x) => x.to === 'rem@example.com');
  assert.match(m.subject, /^Lembrete: a sua marcação é amanhã às 10:00$/);
  assert.equal((await db.get('SELECT reminder_sent FROM bookings WHERE id = ?', b.id)).reminder_sent, 1);

  // Marcou já dentro das 24 h: não recebe lembrete (acabou de receber a confirmação)
  const late = await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, { date: '2026-10-17', time: '15:00', email: 'tarde@example.com', phone: '931000006' }), consent: true }), { source: 'online', now: at('2026-10-16', '20:00') });
  await run(at('2026-10-16', '21:00'));
  assert.ok(!mail.sent.some((x) => x.to === 'tarde@example.com'));
  assert.ok(late);

  // Desligado: não envia nada
  await make({ date: '2026-10-21', time: '10:00', email: 'off@example.com', phone: '931000007' });
  await messages.update(db, 'reminder', { enabled: false });
  assert.equal((await run(at('2026-10-20', '10:05'))).disabled, true);
  assert.ok(!mail.sent.some((x) => x.to === 'off@example.com'));
  await messages.update(db, 'reminder', { enabled: true });
});

test('avaliação desligada nas definições: não envia e fica pendente', async () => {
  const { runReviewJob } = require('../src/jobs/reviewEmail');
  const b = await make({ date: '2026-10-13', time: '10:00', email: 'av@example.com', phone: '931000008' });
  await messages.update(db, 'review', { enabled: false });
  const mail = mailer();
  const r = await runReviewJob({ db, now: at('2026-10-13', '14:00'), sendEmail: mail, cfg: { reviewDelayHours: 3, reviewMaxLateHours: 48, googleReviewUrl: 'https://g.page/r/TESTE/review', shopName: 'X', baseUrl: 'http://x' } });
  assert.equal(r.disabled, true);
  assert.equal(mail.sent.length, 0);
  assert.equal((await db.get('SELECT review_email_sent FROM bookings WHERE id = ?', b.id)).review_email_sent, 0);
  await messages.update(db, 'review', { enabled: true });
});
