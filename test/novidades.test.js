'use strict';
// Dois serviços numa marcação, faltas, o cliente muda/cancela pelo link do email, lista de clientes
// e a página de apresentação.
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';
process.env.ADMIN_PATH = '/barbeiro';
process.env.CALLMEBOT_APIKEY = '';
process.env.RESEND_API_KEY = '';
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const clock = require('../src/lib/clock');
const bookings = require('../src/services/bookings');
const billing = require('../src/services/billing');
const clients = require('../src/services/clients');
const messages = require('../src/services/messages');
const { testDb, at, serviceId, expectHttp } = require('./helpers');

// "Agora": segunda 12/10/2026 10:00 (terça a sábado aberto 09:30–19:00, pausa 13:00–14:30)
const NOW = at('2026-10-12', '10:00');
let server, base, db;

test.before(async () => {
  db = await testDb();
  clock.setClock(NOW);
  server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); clock.resetClock(); });

const req = (path, { method = 'GET', body, cookie } = {}) => fetch(base + path, {
  method,
  headers: { 'Content-Type': 'application/json', Origin: base, ...(cookie ? { Cookie: cookie } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

const online = (extra = {}) => ({
  serviceIds: [serviceId(db, 'Corte'), serviceId(db, 'Barba')], date: '2026-10-16', time: '10:00',
  name: 'Rui Duplo', email: 'rui@example.com', phone: '912000111', consent: true, website: '', ...extra,
});

const manual = (date, hhmm, name, services, extra = {}) => bookings.createBooking(db, bookings.validateManualInput({
  serviceIds: services.map((s) => serviceId(db, s)), date, time: hhmm, name, force: true, ...extra,
}), { source: 'manual', now: at('2026-09-01', '10:00') });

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

/* ---------- Dois serviços ---------- */

test('dois serviços numa marcação: tempo e preço somados, horas livres para o total, máximo 2', async () => {
  // Corte (30) + Barba (20) = 50 min: às 12:30 já não cabe antes da pausa das 13:00
  const slots = await (await req(`/api/availability/slots?serviceIds=${serviceId(db, 'Corte')},${serviceId(db, 'Barba')}&date=2026-10-16`)).json();
  assert.ok(slots.slots.includes('12:00'));
  assert.ok(!slots.slots.includes('12:30'));
  assert.equal((await req('/api/availability/slots?serviceIds=999&date=2026-10-16')).status, 404);

  const r = await req('/api/bookings', { method: 'POST', body: online() });
  assert.equal(r.status, 201);
  const { booking: b, manageToken } = await r.json();
  assert.equal(b.serviceName, 'Corte + Barba');
  assert.equal(b.durationMin, 50);
  assert.equal(b.priceCents, 2000);
  assert.equal(b.endTime, '10:50');
  assert.deepEqual(b.items.map((x) => x.name), ['Corte', 'Barba']);
  assert.match(manageToken, /^[A-Za-z0-9_-]{30,}$/);

  const three = await req('/api/bookings', { method: 'POST', body: online({ serviceIds: [1, 2, 3], time: '15:00' }) });
  assert.equal(three.status, 400);
  assert.match((await three.json()).fields.serviceId, /no máximo 2/);
});

test('editar: os mesmos serviços mantêm a combinação; mudar para um só serviço recalcula', async () => {
  const row = await manual('2026-10-17', '10:00', 'Edu Combo', ['Corte', 'Barba']);
  const same = await bookings.updateBooking(db, row.id, bookings.validateManualInput({
    serviceIds: [serviceId(db, 'Corte'), serviceId(db, 'Barba')], date: '2026-10-17', time: '11:00', name: 'Edu Combo', force: true,
  }), { now: NOW });
  assert.equal(same.row.service_name, 'Corte + Barba');
  assert.equal(same.row.duration_min, 50);
  const single = await bookings.updateBooking(db, row.id, bookings.validateManualInput({
    serviceIds: [serviceId(db, 'Barba')], date: '2026-10-17', time: '11:00', name: 'Edu Combo', force: true,
  }), { now: NOW });
  assert.equal(single.row.service_name, 'Barba');
  assert.equal(single.row.services_json, null);
  assert.equal(single.row.price_cents, 800);
});

test('faturação: a combinação conta em cada serviço; faltas não contam', async () => {
  const fdb = await testDb();
  const m = (date, name, svcs) => bookings.createBooking(fdb, bookings.validateManualInput({
    serviceIds: svcs.map((s) => serviceId(fdb, s)), date, time: '10:00', name, force: true,
  }), { source: 'manual', now: at('2026-09-01', '10:00') });
  await m('2026-09-08', 'Ana', ['Corte', 'Barba']);
  await m('2026-09-09', 'Bruno', ['Corte']);
  const absent = await m('2026-09-10', 'Carlos', ['Corte']);
  const later = at('2026-10-01', '10:00');
  await bookings.setNoShow(fdb, absent.id, true, later);
  const r = await billing.report(fdb, { range: 'month', date: '2026-09-15', now: later });
  assert.equal(r.totals.count, 2);
  assert.equal(r.totals.totalCents, 2000 + 1200);
  assert.deepEqual(r.byService.map((s) => [s.name, s.count, s.totalCents]), [['Corte', 2, 2400], ['Barba', 1, 800]]);
});

/* ---------- Faltas ---------- */

test('faltas: só depois da hora; aviso nas outras marcações do cliente; sem pedido de avaliação; desfazer', async () => {
  const past = await manual('2026-10-10', '10:00', 'Faltoso Silva', ['Corte'], { phone: '933000111', email: 'faltoso@example.com' });
  const next = await manual('2026-10-20', '10:00', 'Faltoso Silva', ['Corte'], { phone: '933000111' });
  await expectHttp(() => bookings.setNoShow(db, next.id, true, NOW), 400);

  const marked = await bookings.setNoShow(db, past.id, true, NOW);
  assert.equal(marked.noShow, true);
  assert.equal(marked.clientNoShows, 1);
  const row = await db.get('SELECT review_email_sent, review_email_status FROM bookings WHERE id = ?', past.id);
  assert.deepEqual([row.review_email_sent, row.review_email_status], [-1, 'no_show']);

  const list = await bookings.listBookings(db, '2026-10-20', '2026-10-20');
  assert.equal(list.find((b) => b.id === next.id).clientNoShows, 1, 'a próxima marcação mostra o aviso');

  // Cliente sem contactos (marcação manual): reconhecido pelo nome, como na lista de clientes
  const walkIn = await manual('2026-10-09', '15:00', 'Sem Contactos', ['Barba']);
  const walkInNext = await manual('2026-10-23', '15:00', 'sem contactos', ['Barba']);
  await bookings.setNoShow(db, walkIn.id, true, NOW);
  const wl = await bookings.listBookings(db, '2026-10-23', '2026-10-23');
  assert.equal(wl.find((b) => b.id === walkInNext.id).clientNoShows, 1);

  const api = await login();
  const undo = await api(`/api/admin/bookings/${past.id}/no-show`, { method: 'DELETE' });
  assert.equal(undo.status, 200);
  assert.equal((await undo.json()).booking.noShow, false);
  const again = await db.get('SELECT review_email_sent FROM bookings WHERE id = ?', past.id);
  assert.equal(again.review_email_sent, 0, 'volta a poder receber o pedido de avaliação');
  const redo = await api(`/api/admin/bookings/${past.id}/no-show`, { method: 'POST' });
  assert.equal((await redo.json()).booking.noShow, true);
  assert.equal((await req(`/api/admin/bookings/${past.id}/no-show`, { method: 'POST' })).status, 401);
});

/* ---------- O cliente muda ou cancela pelo link ---------- */

test('link do cliente: ver, mudar a hora (só para horas livres) e cancelar; o email leva o link', async () => {
  const r = await req('/api/bookings', { method: 'POST', body: online({ time: '15:00', date: '2026-10-21', phone: '912000222', email: 'link@example.com' }) });
  const { manageToken } = await r.json();
  const row = await bookings.findByManageToken(db, manageToken);

  // Email de confirmação com o link
  const vars = messages.variablesFor(row, { now: NOW });
  assert.equal(vars.link_gerir, `http://localhost:3000/marcar?gerir=${manageToken}`);
  const mail = messages.render(await messages.get(db, 'confirm'), vars);
  assert.match(mail.html, /<a href="http:\/\/localhost:3000\/marcar\?gerir=[^"]+">Alterar ou cancelar a marcação<\/a>/);

  const view = await (await req(`/api/manage/${manageToken}`)).json();
  assert.equal(view.booking.firstName, 'Rui');
  assert.equal(view.booking.canChange, true);
  assert.equal(view.booking.customerEmail, undefined, 'não mostra os contactos');
  assert.equal((await req('/api/manage/nao-existe-este-codigo-123')).status, 404);

  // A própria hora conta como livre ao remarcar
  const slots = await (await req(`/api/manage/${manageToken}/slots?date=2026-10-21`)).json();
  assert.ok(slots.slots.includes('15:00'));

  // Hora ocupada por outra pessoa: 409
  await manual('2026-10-22', '11:00', 'Outro Cliente', ['Corte']);
  const taken = await req(`/api/manage/${manageToken}/reschedule`, { method: 'POST', body: { date: '2026-10-22', time: '11:00' } });
  assert.equal(taken.status, 409);

  const moved = await req(`/api/manage/${manageToken}/reschedule`, { method: 'POST', body: { date: '2026-10-22', time: '16:00' } });
  assert.equal(moved.status, 200);
  const mb = (await moved.json()).booking;
  assert.deepEqual([mb.date, mb.time, mb.endTime], ['2026-10-22', '16:00', '16:50']);
  const after = await db.get('SELECT reminder_sent, start_at FROM bookings WHERE id = ?', row.id);
  assert.equal(after.reminder_sent, 0);

  const cancel = await req(`/api/manage/${manageToken}/cancel`, { method: 'POST' });
  assert.equal(cancel.status, 200);
  const cb = (await cancel.json()).booking;
  assert.equal(cb.status, 'cancelled');
  assert.equal(cb.canChange, false);
  assert.equal((await req(`/api/manage/${manageToken}/cancel`, { method: 'POST' })).status, 404);
});

test('link do cliente: só até X horas antes (regra do barbeiro)', async () => {
  // Marcação para hoje às 11:00; agora são 10:00 e o limite são 2 horas
  const row = await manual('2026-10-13', '11:00', 'Tarde Demais', ['Corte'], { email: 'tarde@example.com' });
  clock.setClock(at('2026-10-13', '09:30'));
  try {
    const view = await (await req(`/api/manage/${row.manage_token}`)).json();
    assert.equal(view.booking.canChange, false);
    const r = await req(`/api/manage/${row.manage_token}/cancel`, { method: 'POST' });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'TOO_LATE');
    // Com limite 0 horas já dá
    await db.run("UPDATE settings SET value = '0' WHERE key = 'client_change_hours'");
    assert.equal((await req(`/api/manage/${row.manage_token}/cancel`, { method: 'POST' })).status, 200);
  } finally {
    await db.run("UPDATE settings SET value = '2' WHERE key = 'client_change_hours'");
    clock.setClock(NOW);
  }
});

/* ---------- Clientes ---------- */

test('clientes: agrupados por telemóvel, com visitas, faltas, serviço habitual e histórico', async () => {
  const cdb = await testDb();
  const m = (date, name, svcs, extra = {}) => bookings.createBooking(cdb, bookings.validateManualInput({
    serviceIds: svcs.map((s) => serviceId(cdb, s)), date, time: '10:00', name, force: true, ...extra,
  }), { source: 'manual', now: at('2026-09-01', '10:00') });
  await m('2026-09-01', 'Zé Habitual', ['Corte'], { phone: '961111111' });
  await m('2026-09-15', 'José Habitual', ['Corte', 'Barba'], { phone: '961111111', email: 'ze@example.com' });
  const absent = await m('2026-10-01', 'José Habitual', ['Corte'], { phone: '961111111' });
  await m('2026-10-20', 'José Habitual', ['Barba'], { phone: '961111111' });
  await m('2026-09-20', 'Ana Só Nome', ['Barba']);
  await bookings.setNoShow(cdb, absent.id, true, NOW);

  const all = await clients.listClients(cdb, { now: NOW });
  assert.equal(all.total, 2);
  const ze = all.clients.find((c) => c.phone === '961111111');
  assert.equal(ze.name, 'José Habitual', 'o nome mais recente');
  assert.equal(ze.email, 'ze@example.com');
  assert.deepEqual([ze.visits, ze.noShows, ze.upcoming], [2, 1, 1]);
  assert.equal(ze.spentCents, 1200 + 2000);
  assert.equal(ze.usualService, 'Corte');
  assert.equal(ze.lastVisit, '2026-09-15');

  assert.equal((await clients.listClients(cdb, { q: 'jose', now: NOW })).count, 1, 'sem acentos');
  assert.equal((await clients.listClients(cdb, { q: '961 111', now: NOW })).count, 1, 'pelo telemóvel');
  assert.equal((await clients.listClients(cdb, { q: 'ninguém', now: NOW })).count, 0);

  const h = await clients.clientHistory(cdb, ze.id, { now: NOW });
  assert.deepEqual(h.bookings.map((b) => b.status), ['upcoming', 'no_show', 'done', 'done']);
  await expectHttp(() => clients.clientHistory(cdb, 'x'.repeat(16), { now: NOW }), 404);

  // O id da agenda é o mesmo da lista (botão "Ficha")
  const agenda = await bookings.listBookings(cdb, '2026-10-20', '2026-10-20');
  assert.equal(agenda[0].clientId, ze.id);
});

test('rotas de clientes só para o barbeiro', async () => {
  assert.equal((await req('/api/admin/clients')).status, 401);
  const api = await login();
  const r = await (await api('/api/admin/clients?q=Rui')).json();
  assert.ok(r.clients.some((c) => c.name === 'Rui Duplo'));
  const one = await api(`/api/admin/clients/${r.clients[0].id}`);
  assert.equal(one.status, 200);
  assert.equal((await api('/api/admin/clients/invalido')).status, 400);
});

/* ---------- Páginas ---------- */

test('páginas: apresentação em "/", marcações em "/marcar", informação pública', async () => {
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /<body class="light home">/);
  assert.match(home, /href="\/marcar"/);
  const book = await (await fetch(`${base}/marcar`)).text();
  assert.match(book, /id="view-manage"/);
  assert.match(book, /<body class="light">/);
  const admin = await (await fetch(`${base}/barbeiro`)).text();
  assert.match(admin, /<body class="marble">/);
  assert.match(admin, /name="theme-color" content="#002102"/);

  const info = await (await req('/api/info')).json();
  assert.equal(info.hours.length, 7);
  assert.deepEqual(info.hours.find((d) => d.weekday === 1), { weekday: 1, label: 'segunda-feira', closed: true, open: '', close: '', breakStart: '', breakEnd: '' });
  const cfg = await (await req('/api/config')).json();
  assert.equal(cfg.maxServices, 2);
  assert.equal(cfg.clientChangeHours, 2);
});
