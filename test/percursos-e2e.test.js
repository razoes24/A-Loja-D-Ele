'use strict';
// Percursos completos pela API (servidor real, BD temporária): tudo o que um cliente e o barbeiro
// podem fazer, do princípio ao fim, e o efeito de cada ação no que o outro vê.
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';
process.env.CALLMEBOT_APIKEY = '';
process.env.RESEND_API_KEY = '';
process.env.GOOGLE_REVIEW_URL = 'https://g.page/r/TESTE/review';
process.env.BARBERSHOP_CONTACT = '916 000 000';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const clock = require('../src/lib/clock');
const { runReviewJob } = require('../src/jobs/reviewEmail');
const { testDb, at } = require('./helpers');

// Agora: segunda 12/10/2026 10:00 (fechado). Terça a sábado 09:30–19:00, pausa 13:00–14:30.
const NOW = at('2026-10-12', '10:00');
let server, base, db, SID;

test.before(async () => {
  db = await testDb();
  clock.setClock(NOW);
  server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  SID = db.serviceIds.Corte; // 30 min
});
test.after(() => { server.close(); clock.resetClock(); });
test.afterEach(() => clock.setClock(NOW));

function req(path, { method = 'GET', body, headers = {}, form } = {}) {
  return fetch(base + path, {
    method,
    headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', Origin: base, ...headers },
    body: form ? new URLSearchParams(form).toString() : body ? JSON.stringify(body) : undefined,
  });
}
const json = async (path, opts) => (await req(path, opts)).json();
const slots = async (date, serviceId = SID) => (await json(`/api/availability/slots?serviceId=${serviceId}&date=${date}`)).slots;
let n = 0;
const client = (o = {}) => { n++; return { serviceId: SID, date: '2026-10-14', time: '10:00', name: `Cliente ${n}`, email: `c${n}@example.com`, phone: `9120000${String(n).padStart(2, '0')}`, consent: true, ...o }; };
// Cada marcação de teste começa sem o contador anti-spam por ligação (há um teste próprio para ele)
const book = async (o) => { await db.run('DELETE FROM rate_limits'); return req('/api/bookings', { method: 'POST', body: client(o) }); };

async function login(password = 'palavra-passe-teste') {
  const r = await req('/api/admin/login', { method: 'POST', body: { password } });
  if (r.status !== 200) return { status: r.status };
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('bb_sid=')).split(';')[0];
  const H = { Cookie: cookie, 'X-CSRF-Token': (await r.json()).csrfToken };
  return { status: 200, H, admin: (path, opts = {}) => req(path, { ...opts, headers: { ...H, ...(opts.headers || {}) } }) };
}

/* ======================= CLIENTE ======================= */

test('cliente: serviços → dias → horas → marcar → calendário; hora fica ocupada para os outros', async () => {
  const { services } = await json('/api/services');
  assert.ok(services.length >= 4 && services.every((s) => s.durationMin && s.priceLabel));
  const { days } = await json(`/api/availability/days?serviceId=${SID}&from=2026-10-12&to=2026-10-18`);
  const byDate = Object.fromEntries(days.map((d) => [d.date, d]));
  assert.equal(byDate['2026-10-12'].available, false, 'segunda fechada');
  assert.equal(byDate['2026-10-14'].available, true);
  assert.equal(byDate['2026-10-18'].available, false, 'domingo fechado');
  assert.ok((await slots('2026-10-14')).includes('10:00'));

  const r = await book({ time: '10:00' });
  assert.equal(r.status, 201);
  const { booking, calendar } = await r.json();
  assert.equal(booking.time, '10:00');
  assert.match(calendar.google, /^https:\/\/calendar\.google\.com\//);

  // Ficheiro de calendário (Apple / Outlook)
  const ics = await req(calendar.ics);
  assert.equal(ics.status, 200);
  assert.match(ics.headers.get('content-type'), /text\/calendar/);
  const body = await ics.text();
  assert.match(body, /BEGIN:VEVENT/);
  assert.match(body, /Corte/);

  // A mesma hora já não aparece e não pode ser marcada por outra pessoa
  assert.ok(!(await slots('2026-10-14')).includes('10:00'));
  assert.equal((await book({ time: '10:00' })).status, 409);
  // A meia hora seguinte continua livre (serviço de 30 min)
  assert.ok((await slots('2026-10-14')).includes('10:30'));
});

test('cliente: dados errados, dias fechados, passado, antecedência e anti-spam são recusados', async () => {
  const cases = [
    [{ consent: false }, 'sem aceitar os termos'],
    [{ phone: '123' }, 'telemóvel inválido'],
    [{ email: 'nao-e-email' }, 'email inválido'],
    [{ name: '' }, 'sem nome'],
    [{ serviceId: 99999 }, 'serviço inexistente'],
    [{ date: '2026-10-18' }, 'domingo (fechado)'],
    [{ date: '2026-10-14', time: '13:30' }, 'na pausa de almoço'],
    [{ date: '2026-10-14', time: '18:45' }, 'não cabe antes do fecho'],
    [{ date: '2026-10-01' }, 'no passado'],
    [{ date: '2026-12-31' }, 'para lá dos 60 dias'],
    [{ website: 'http://spam' }, 'honeypot (bot)'],
  ];
  for (const [o, why] of cases) {
    const r = await book({ time: '15:00', ...o });
    assert.ok(r.status >= 400 && r.status < 500, `${why}: ${r.status}`);
  }
  // Antecedência mínima de 60 min: terça às 10:00, marcar para as 10:30 não dá
  clock.setClock(at('2026-10-13', '10:00'));
  assert.equal((await book({ date: '2026-10-13', time: '10:30' })).status, 400);
  assert.equal((await book({ date: '2026-10-13', time: '11:00' })).status, 201);
});

test('cliente: no máximo 3 marcações futuras com o mesmo telemóvel ou email', async () => {
  const phone = '939999999';
  for (const t of ['15:00', '15:30', '16:00']) assert.equal((await book({ date: '2026-10-15', time: t, phone, email: `limite-${t.replace(':', 'h')}@example.com` })).status, 201);
  assert.equal((await book({ date: '2026-10-15', time: '16:30', phone, email: 'outro@example.com' })).status, 429);
});

test('cliente: deixar de receber emails pelo link do email', async () => {
  const r = await book({ date: '2026-10-16', time: '10:00', email: 'optout@example.com', phone: '938888888' });
  const { optout_token: token } = await db.get('SELECT optout_token FROM bookings WHERE id = ?', (await r.json()).booking.id);
  assert.equal((await req('/optout?token=invalido-invalido-invalido')).status, 404);
  const page = await req(`/optout?token=${token}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<form method="post" action="\/optout">/);
  // O cliente de email (Gmail) pode submeter sem cabeçalho Origin
  const post = await fetch(`${base}/optout`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${token}` });
  assert.equal(post.status, 200);
  assert.ok(await db.get('SELECT 1 AS x FROM email_optouts WHERE email = ?', 'optout@example.com'));
  // O pedido de avaliação já não é enviado
  const sent = [];
  await runReviewJob({ db, now: at('2026-10-16', '14:00'), sendEmail: async (m) => { sent.push(m.to); return { status: 'sent' }; } });
  assert.ok(!sent.includes('optout@example.com'));
});

test('cliente: no máximo 10 marcações por hora a partir da mesma ligação (anti-spam)', async () => {
  await db.run('DELETE FROM rate_limits');
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    const r = await req('/api/bookings', { method: 'POST', body: client({ date: '2026-10-27', time: `${String(9 + Math.floor(i / 2) + 1).padStart(2, '0')}:${i % 2 ? '30' : '00'}` }) });
    statuses.push(r.status);
  }
  assert.equal(statuses.at(-1), 429, statuses.join(','));
  await db.run('DELETE FROM rate_limits');
});

test('cliente: política de privacidade e páginas de erro', async () => {
  const p = await req('/privacidade');
  assert.equal(p.status, 200);
  assert.match(await p.text(), /916 000 000/);
  assert.equal((await req('/api/calendar/naoexiste-naoexiste-naoexiste.ics')).status, 404);
  assert.equal((await req('/api/nada')).status, 404);
});

/* ======================= BARBEIRO ======================= */

test('barbeiro: entrar, ver a agenda com os contactos e WhatsApp, sair', async () => {
  assert.equal((await login('errada-errada')).status, 401);
  const b = await login();
  assert.equal(b.status, 200);
  assert.equal((await (await b.admin('/api/admin/me')).json()).authenticated, true);

  const r = await book({ date: '2026-10-17', time: '10:00', name: 'Ana Costa', phone: '912345678' });
  const id = (await r.json()).booking.id;
  const { bookings } = await (await b.admin('/api/admin/bookings?from=2026-10-17&to=2026-10-17')).json();
  const mine = bookings.find((x) => x.id === id);
  assert.equal(mine.customerName, 'Ana Costa');
  assert.equal(mine.customerPhone, '912345678');
  assert.match(mine.whatsapp.confirm, /^https:\/\/wa\.me\/351912345678\?text=/);
  // A página pública nunca devolve dados de outros clientes
  assert.ok(!JSON.stringify(await json('/api/availability/slots?serviceId=' + SID + '&date=2026-10-17')).includes('Ana'));

  assert.equal((await b.admin('/api/admin/logout', { method: 'POST' })).status, 200);
  assert.equal((await b.admin('/api/admin/bookings?from=2026-10-17&to=2026-10-17')).status, 401);
});

test('barbeiro: marcação manual (sem contactos, sobreposta ou fora de horas, só com confirmação)', async () => {
  const { admin } = await login();
  const manual = (o) => admin('/api/admin/bookings', { method: 'POST', body: { serviceId: SID, date: '2026-10-20', time: '11:00', name: 'Rui', ...o } });
  assert.equal((await manual()).status, 201, 'sem email nem telemóvel');
  assert.ok(!(await slots('2026-10-20')).includes('11:00'), 'clientes deixam de ver essa hora');

  const overlap = await manual({ time: '11:15', name: 'Tiago' });
  assert.equal(overlap.status, 409);
  assert.equal((await overlap.json()).canForce, true);
  assert.equal((await manual({ time: '11:15', name: 'Tiago', force: true })).status, 201);

  const late = await manual({ time: '19:30', name: 'Fora de horas' });
  assert.equal(late.status, 409);
  assert.equal((await manual({ time: '19:30', name: 'Fora de horas', force: true })).status, 201);
  assert.equal((await manual({ name: '' })).status, 400);
});

test('barbeiro: apagar uma marcação liberta a hora e anula o calendário e o pedido de avaliação', async () => {
  const { admin } = await login();
  const r = await book({ date: '2026-10-21', time: '16:00' });
  const { booking, calendar } = await r.json();
  assert.ok(!(await slots('2026-10-21')).includes('16:00'));

  assert.equal((await admin(`/api/admin/bookings/${booking.id}`, { method: 'DELETE' })).status, 200);
  assert.ok((await slots('2026-10-21')).includes('16:00'), 'a hora volta a estar livre');
  assert.equal((await req(calendar.ics)).status, 404, 'o evento de calendário deixa de existir');
  assert.equal((await admin(`/api/admin/bookings/${booking.id}`, { method: 'DELETE' })).status, 404, 'apagar duas vezes');
  const sent = [];
  await runReviewJob({ db, now: at('2026-10-21', '20:00'), sendEmail: async (m) => { sent.push(m.to); return { status: 'sent' }; } });
  assert.ok(!sent.includes(booking.customerEmail));
});

test('barbeiro: bloquear horas de um dia e desbloquear', async () => {
  const { admin } = await login();
  const blk = await admin('/api/admin/blocks', { method: 'POST', body: { kind: 'hours', date: '2026-10-22', from: '15:00', to: '16:00', reason: 'Consulta' } });
  assert.equal(blk.status, 201);
  const s = await slots('2026-10-22');
  assert.ok(!s.some((t) => t > '14:30' && t < '16:00'), `nada entre 14:31 e 15:59: ${s}`);
  assert.ok(s.includes('16:00') && s.includes('14:30'));
  assert.equal((await book({ date: '2026-10-22', time: '15:00' })).status, 409);
  const { blocks } = await (await admin('/api/admin/blocks')).json();
  await admin(`/api/admin/blocks/${blocks.find((b) => b.reason === 'Consulta').id}`, { method: 'DELETE' });
  assert.ok((await slots('2026-10-22')).includes('15:00'));
  assert.equal((await admin('/api/admin/blocks', { method: 'POST', body: { kind: 'hours', date: '2026-10-22', from: '16:00', to: '15:00' } })).status, 400);
});

test('barbeiro: regras (antecedência máxima e intervalo entre clientes) mudam o que os clientes veem', async () => {
  const { admin } = await login();
  const cur = (await (await admin('/api/admin/settings')).json()).settings;
  // Só deixa marcar com 7 dias de antecedência
  await admin('/api/admin/settings', { method: 'PUT', body: { ...cur, maxAdvanceDays: 7 } });
  assert.equal((await book({ date: '2026-10-24', time: '10:00' })).status, 400);
  // 15 min de intervalo depois de cada cliente
  await admin('/api/admin/settings', { method: 'PUT', body: { ...cur, bufferMinutes: 15 } });
  await book({ date: '2026-10-23', time: '10:00' });
  const s = await slots('2026-10-23');
  assert.ok(!s.includes('10:30') && s.includes('10:45'), `depois do corte das 10:00: ${s.slice(0, 4)}`);
  // Valores inválidos são recusados
  assert.equal((await admin('/api/admin/settings', { method: 'PUT', body: { ...cur, minNoticeMinutes: -5 } })).status, 400);
  await admin('/api/admin/settings', { method: 'PUT', body: cur });
});

test('barbeiro: mudar a palavra-passe termina as outras sessões; a antiga deixa de funcionar', async () => {
  const phone = await login();
  const pc = await login();
  assert.equal((await pc.admin('/api/admin/password', { method: 'PUT', body: { current: 'errada-errada', next: 'frase nova muito segura 1' } })).status >= 400, true);
  assert.equal((await pc.admin('/api/admin/password', { method: 'PUT', body: { current: 'palavra-passe-teste', next: 'curta' } })).status, 400);
  assert.equal((await pc.admin('/api/admin/password', { method: 'PUT', body: { current: 'palavra-passe-teste', next: 'frase nova muito segura 1' } })).status, 200);
  assert.equal((await pc.admin('/api/admin/me').then((r) => r.json())).authenticated, true, 'esta sessão continua');
  assert.equal((await phone.admin('/api/admin/me').then((r) => r.json())).authenticated, false, 'a outra foi terminada');
  assert.equal((await login()).status, 401, 'a antiga já não entra');
  assert.equal((await login('frase nova muito segura 1')).status, 200);
});

test('barbeiro: terminar as sessões noutros dispositivos e ver o registo de notificações', async () => {
  const a = await login('frase nova muito segura 1');
  const b = await login('frase nova muito segura 1');
  const r = await (await a.admin('/api/admin/sessions/logout-others', { method: 'POST' })).json();
  assert.ok(r.ended >= 1);
  assert.equal((await b.admin('/api/admin/me').then((x) => x.json())).authenticated, false);
  const log = await a.admin('/api/admin/notifications?page=1');
  assert.equal(log.status, 200);
  const page = await log.json();
  assert.ok(Array.isArray(page.notifications) && page.page === 1 && page.pages >= 1);
  // Há registos das marcações feitas pelos clientes nos testes anteriores
  assert.ok(page.total > 0 && page.notifications.length <= 10);
});
