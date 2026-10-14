'use strict';
// Percurso completo do barbeiro pela API, tal como na app: cria/edita/desativa serviços, muda o
// horário, as regras e os bloqueios, e confirma que a página dos clientes reflete cada mudança.
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';
process.env.CALLMEBOT_APIKEY = '';
process.env.RESEND_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const clock = require('../src/lib/clock');
const { testDb, at } = require('./helpers');

const FRIDAY = '2026-10-16';
const NEXT_FRIDAY = '2026-10-23'; // sem marcações (para os testes de horário) // horário de teste: 09:30–19:00 com pausa 13:00–14:30
let server, base, H;

test.before(async () => {
  const db = await testDb();
  clock.setClock(at('2026-10-12', '10:00'));
  server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await req('/api/admin/login', { method: 'POST', body: { password: 'palavra-passe-teste' } });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('bb_sid=')).split(';')[0];
  H = { Cookie: cookie, 'X-CSRF-Token': (await login.json()).csrfToken };
});
test.after(() => { server.close(); clock.resetClock(); });

function req(path, { method = 'GET', body, headers = {} } = {}) {
  return fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: body ? JSON.stringify(body) : undefined,
  });
}
const json = async (path, opts) => (await req(path, opts)).json();
const admin = (path, opts = {}) => req(path, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
const slots = async (serviceId, date = FRIDAY) => (await json(`/api/availability/slots?serviceId=${serviceId}&date=${date}`)).slots;
const book = (serviceId, time, n) => req('/api/bookings', {
  method: 'POST', body: { serviceId, date: FRIDAY, time, name: `Cliente ${n}`, email: `c${n}@example.com`, phone: `91200000${n}`, consent: true },
});

test('serviços: criar, aparecer aos clientes, marcar, editar sem mexer nas marcações, desativar e reativar', async () => {
  // Criar
  const created = await admin('/api/admin/services', { method: 'POST', body: { name: 'Corte Criança', durationMin: 25, price: '9,50' } });
  assert.equal(created.status, 201);
  const { service } = await created.json();
  assert.deepEqual([service.durationMin, service.priceCents, service.active], [25, 950, true]);
  assert.match(service.priceLabel, /^9,50\s€$/);

  // Aparece na página dos clientes, com horas que cabem os 25 minutos
  const pub = (await json('/api/services')).services.find((s) => s.id === service.id);
  assert.ok(pub, 'o serviço novo aparece aos clientes');
  const s1 = await slots(service.id);
  assert.ok(s1.includes('09:30') && s1.includes('18:30') && !s1.includes('18:45'), `últimas horas: ${s1.slice(-3)}`);

  // Um cliente marca
  const b = await book(service.id, '10:00', 1);
  assert.equal(b.status, 201);
  const booking = (await b.json()).booking;

  // Editar duração e preço: a marcação já feita mantém os 25 min e 9,50 €
  const edited = await admin(`/api/admin/services/${service.id}`, { method: 'PUT', body: { name: 'Corte Criança', durationMin: 30, price: '11', active: true } });
  assert.equal(edited.status, 200);
  assert.match((await json('/api/services')).services.find((s) => s.id === service.id).priceLabel, /^11,00\s€$/);
  const agenda = (await (await admin(`/api/admin/bookings?from=${FRIDAY}&to=${FRIDAY}`)).json()).bookings;
  const kept = agenda.find((x) => x.id === booking.id);
  assert.equal(kept.durationMin, 25);
  assert.equal(kept.priceCents, 950);

  // A hora ocupada já não aparece; a nova duração (30 min) é usada nas horas livres
  const s2 = await slots(service.id);
  assert.ok(!s2.includes('10:00'), '10:00 está ocupado');
  assert.ok(!s2.includes('18:45') && s2.includes('18:30'));

  // Desativar: desaparece dos clientes e não se pode marcar; o barbeiro continua a vê-lo
  await admin(`/api/admin/services/${service.id}`, { method: 'PUT', body: { name: 'Corte Criança', durationMin: 30, price: '11', active: false } });
  assert.equal((await json('/api/services')).services.some((s) => s.id === service.id), false);
  const inactive = await book(service.id, '11:00', 2);
  assert.ok([400, 404].includes(inactive.status), 'serviço desativado não aceita marcações');
  const all = (await (await admin('/api/admin/services')).json()).services;
  assert.equal(all.find((s) => s.id === service.id).active, false);

  // Reativar
  await admin(`/api/admin/services/${service.id}`, { method: 'PUT', body: { name: 'Corte Criança', durationMin: 30, price: '11', active: true } });
  assert.equal((await book(service.id, '11:00', 3)).status, 201);
});

test('serviços: dados inválidos são recusados e só o barbeiro pode mexer', async () => {
  for (const body of [{ name: 'X', durationMin: 30, price: '10' }, { name: 'Ok', durationMin: 7, price: '10' }, { name: 'Ok', durationMin: 30, price: 'abc' }]) {
    assert.equal((await admin('/api/admin/services', { method: 'POST', body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await admin('/api/admin/services/99999', { method: 'PUT', body: { name: 'Nada', durationMin: 30, price: '1' } })).status, 404);
  assert.equal((await req('/api/admin/services', { method: 'POST', body: { name: 'Hack', durationMin: 30, price: '1' } })).status, 401);
  assert.equal((await req('/api/admin/services', { method: 'POST', headers: { Cookie: H.Cookie }, body: { name: 'Hack', durationMin: 30, price: '1' } })).status, 403);
});

test('horário: fechar um dia, mudar horas e pausa refletem-se logo nas horas livres', async () => {
  const sid = (await json('/api/services')).services[0].id;
  const days = (await (await admin('/api/admin/working-hours')).json()).days;
  const withFriday = (fri) => days.map((d) => (d.weekday === 5 ? { ...d, ...fri } : d));

  // Fechar a sexta
  assert.equal((await admin('/api/admin/working-hours', { method: 'PUT', body: { days: withFriday({ closed: true }) } })).status, 200);
  assert.deepEqual(await slots(sid, NEXT_FRIDAY), []);
  const fri = (await json(`/api/availability/days?serviceId=${sid}&from=${NEXT_FRIDAY}&to=${NEXT_FRIDAY}`)).days[0];
  assert.equal(fri.closed, true);

  // Reabrir das 10:00 às 17:00 com pausa 12:00–13:00
  await admin('/api/admin/working-hours', { method: 'PUT', body: { days: withFriday({ closed: false, open: '10:00', close: '17:00', breakStart: '12:00', breakEnd: '13:00' }) } });
  const s = await slots(sid, NEXT_FRIDAY);
  assert.equal(s[0], '10:00');
  assert.ok(!s.some((t) => t >= '11:45' && t < '13:00'), 'nada que apanhe a pausa');
  assert.ok(!s.includes('16:45') && s.length > 0);

  // Horário inválido é recusado
  assert.equal((await admin('/api/admin/working-hours', { method: 'PUT', body: { days: withFriday({ closed: false, open: '18:00', close: '10:00' }) } })).status, 400);
});

test('regras e bloqueios: intervalo entre horas e dias bloqueados', async () => {
  const sid = (await json('/api/services')).services[0].id;
  // Horas de hora a hora
  const cur = (await (await admin('/api/admin/settings')).json()).settings;
  assert.equal((await admin('/api/admin/settings', { method: 'PUT', body: { ...cur, slotStepMinutes: 60 } })).status, 200);
  assert.ok((await slots(sid)).every((t) => t.endsWith(':00')));
  await admin('/api/admin/settings', { method: 'PUT', body: { ...cur, slotStepMinutes: 30 } });

  // Bloquear o dia inteiro e desbloquear
  const blk = await admin('/api/admin/blocks', { method: 'POST', body: { kind: 'days', startDate: FRIDAY, endDate: FRIDAY, reason: 'Férias' } });
  assert.equal(blk.status, 201);
  assert.deepEqual(await slots(sid), []);
  const { blocks } = await (await admin('/api/admin/blocks')).json();
  assert.equal((await admin(`/api/admin/blocks/${blocks[0].id}`, { method: 'DELETE' })).status, 200);
  assert.ok((await slots(sid)).length > 0);
});
