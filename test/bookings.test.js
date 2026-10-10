'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const bookings = require('../src/services/bookings');
const admin = require('../src/services/admin');
const { normalizePhone, normalizeEmail } = require('../src/lib/validate');
const { testDb, at, serviceId, onlineInput, expectHttp } = require('./helpers');

const NOW = at('2026-10-12', '10:00');
const online = async (db, input, now = NOW) => bookings.createBooking(db, bookings.validatePublicInput({ consent: true, ...input }), { source: 'online', now });
const manual = async (db, input, now = NOW) => bookings.createBooking(db, bookings.validateManualInput(input), { source: 'manual', now });


test('normalização do telemóvel português', async () => {
  for (const v of ['912345678', '912 345 678', '+351 912 345 678', '00351912345678', '+351-912-345-678', '351912345678', '(+351) 912345678']) {
    assert.equal(normalizePhone(v), '912345678', v);
  }
  for (const v of ['212345678', '91234567', '9123456789', '+34912345678', 'abc', '', null]) {
    assert.equal(normalizePhone(v), null, String(v));
  }
});

test('validação de email e campos obrigatórios', async () => {
  assert.equal(normalizeEmail(' Joao@Example.COM '), 'joao@example.com');
  assert.equal(normalizeEmail('joao@example'), null);
  assert.equal(normalizeEmail('joao example.com'), null);
  const e = await expectHttp(() => bookings.validatePublicInput({ serviceId: 1, date: '2026-10-16', time: '10:00', name: 'J', email: 'x', phone: '1', consent: false }), 400);
  assert.deepEqual(Object.keys(e.extra.fields).sort(), ['consent', 'email', 'name', 'phone']);
  await expectHttp(() => bookings.validatePublicInput({ serviceId: 1, date: '2026-02-30', time: '25:00', name: 'Ana', email: 'a@b.pt', phone: '912345678', consent: true }), 400);
});

test('cria marcação online com a duração e o preço do serviço', async () => {
  const db = await testDb();
  const row = await online(db, onlineInput(db, { serviceId: serviceId(db, 'Corte + Barba'), phone: '+351 912 345 678' }));
  assert.equal(row.start_at, '2026-10-16T09:00:00.000Z'); // 10:00 em Lisboa (UTC+1)
  assert.equal(row.end_at, '2026-10-16T09:45:00.000Z');   // + 45 min
  assert.equal(row.duration_min, 45);
  assert.equal(row.price_cents, 1800);
  assert.equal(row.customer_phone, '912345678');
  assert.equal(row.source, 'online');
  assert.ok(row.optout_token && row.optout_token.length >= 20);
  const p = bookings.present(row);
  assert.equal(p.dateLabel, '16/10/2026');
  assert.equal(p.time, '10:00');
  assert.equal(p.endTime, '10:45');
  assert.equal(p.customerEmail, undefined, 'a vista pública não inclui dados pessoais');
});

test('mesmo slot duas vezes -> 409; sobreposição parcial -> 409', async () => {
  const db = await testDb();
  await online(db, onlineInput(db, { serviceId: serviceId(db, 'Corte + Barba') })); // 10:00–10:45
  const e = await expectHttp(async () => await online(db, onlineInput(db, { email: 'outro@example.com' })), 409);
  assert.equal(e.extra.code, 'SLOT_TAKEN');
  await expectHttp(async () => await online(db, onlineInput(db, { time: '10:30', email: 'b@example.com' })), 409);
  await expectHttp(async () => await online(db, onlineInput(db, { time: '09:30', email: 'c@example.com', serviceId: serviceId(db, 'Corte + Barba') })), 409); // 09:30–10:15
  assert.ok(await online(db, onlineInput(db, { time: '09:30', email: 'd@example.com' }))); // 09:30–10:00 encosta: ok
  assert.ok(await online(db, onlineInput(db, { time: '10:45', email: 'e@example.com' })));
});

test('não marca fora do horário, na pausa, em dia fechado ou bloqueado', async () => {
  const db = await testDb();
  await expectHttp(async () => await online(db, onlineInput(db, { time: '08:00' })), 409);
  await expectHttp(async () => await online(db, onlineInput(db, { time: '12:45' })), 409); // 12:45–13:15 entra na pausa
  await expectHttp(async () => await online(db, onlineInput(db, { time: '18:45' })), 409); // passa do fecho
  await expectHttp(async () => await online(db, onlineInput(db, { date: '2026-10-19' })), 409); // segunda
  await expectHttp(async () => await online(db, onlineInput(db, { time: '10:05' })), 409); // fora da grelha de 15 min
  await admin.createBlock(db, { kind: 'days', startDate: '2026-10-16', endDate: '2026-10-16' });
  await expectHttp(async () => await online(db, onlineInput(db)), 409);
});

test('regras de antecedência: passado, mínima e máxima', async () => {
  const db = await testDb();
  const now = at('2026-10-16', '09:30');
  await expectHttp(async () => await online(db, onlineInput(db, { time: '09:30' }), now), 400);          // agora/passado
  const e = await expectHttp(async () => await online(db, onlineInput(db, { time: '10:15' }), now), 400); // < 60 min
  assert.match(e.message, /60 minutos/);
  assert.ok(await online(db, onlineInput(db, { time: '10:30' }), now));                        // = 60 min: ok
  await expectHttp(async () => await online(db, onlineInput(db, { date: '2026-12-12', email: 'z@example.com' })), 400); // > 60 dias
  await admin.updateSettings(db, { minNoticeMinutes: 0, maxAdvanceDays: 90 });
  assert.ok(await online(db, onlineInput(db, { date: '2026-12-12', email: 'z@example.com' })));
});

test('marcação cancelada liberta o slot e não pode ser cancelada duas vezes', async () => {
  const db = await testDb();
  const row = await online(db, onlineInput(db));
  assert.equal(await bookings.cancelBooking(db, row.id, NOW), true);
  assert.equal(await bookings.cancelBooking(db, row.id, NOW), false);
  const after = await db.get('SELECT status, review_email_sent, review_email_status FROM bookings WHERE id = ?', row.id);
  assert.deepEqual(after, { status: 'cancelled', review_email_sent: -1, review_email_status: 'cancelled' });
  assert.ok(await online(db, onlineInput(db, { email: 'novo@example.com' })));
});

test('limite por email: no máximo 3 marcações futuras ativas', async () => {
  const db = await testDb();
  for (const t of ['10:00', '11:00', '12:00']) await online(db, onlineInput(db, { time: t }));
  await expectHttp(async () => await online(db, onlineInput(db, { time: '15:00' })), 429);
});

test('marcação manual: email/telefone opcionais, conflito pede confirmação e pode ser forçada', async () => {
  const db = await testDb();
  await online(db, onlineInput(db));
  const m = await manual(db, { serviceId: serviceId(db, 'Barba'), date: '2026-10-16', time: '11:00', name: 'Rui' });
  assert.equal(m.customer_email, null);
  assert.equal(m.source, 'manual');
  assert.equal(m.optout_token, null);

  const e = await expectHttp(async () => await manual(db, { serviceId: serviceId(db, 'Corte'), date: '2026-10-16', time: '10:15', name: 'Pedro' }), 409);
  assert.equal(e.extra.canForce, true);
  assert.ok(e.extra.warnings.some((w) => /outra marcação/.test(w)));
  const forced = await manual(db, { serviceId: serviceId(db, 'Corte'), date: '2026-10-16', time: '10:15', name: 'Pedro', force: true });
  assert.equal(forced.forced_overlap, 1);

  const out = await expectHttp(async () => await manual(db, { serviceId: serviceId(db, 'Corte'), date: '2026-10-16', time: '13:15', name: 'Ana' }), 409);
  assert.ok(out.extra.warnings.some((w) => /fora do horário/.test(w)));
  await expectHttp(async () => await manual(db, { serviceId: serviceId(db, 'Corte'), date: '2026-10-16', time: '16:00', name: 'Ana', phone: '123' }), 400);
});

test('gestão: serviços, horário e bloqueios validam os dados', async () => {
  const db = await testDb();
  const s = await admin.createService(db, { name: 'Sobrancelhas', durationMin: 15, price: '5,50' });
  assert.equal(s.priceCents, 550);
  await assert.rejects(async () => await admin.createService(db, { name: 'X', durationMin: 7, price: 'abc' }), (e) => e.status === 400);
  const upd = await admin.updateService(db, s.id, { name: 'Sobrancelhas', durationMin: 15, price: '6', active: false });
  assert.equal(upd.active, false);
  assert.ok(!(await admin.listServices(db)).some((x) => x.id === s.id), 'serviço desativado não aparece ao público');
  await expectHttp(async () => await online(db, onlineInput(db, { serviceId: s.id })), 400);

  const hours = (await admin.listWorkingHours(db)).map((d) => ({ ...d }));
  const monday = hours.find((d) => d.weekday === 1);
  Object.assign(monday, { closed: false, open: '10:00', close: '14:00', breakStart: '', breakEnd: '' });
  await admin.updateWorkingHours(db, hours);
  assert.ok(await online(db, onlineInput(db, { date: '2026-10-19', time: '13:30' })));
  Object.assign(monday, { breakStart: '15:00', breakEnd: '16:00' });
  await expectHttp(async () => await admin.updateWorkingHours(db, hours), 400);

  const b = await admin.createBlock(db, { kind: 'hours', date: '2026-10-16', from: '09:00', to: '12:00', reason: 'Dentista' });
  assert.equal(b.block.label, '16/10/2026, 09:00–12:00');
  const d = await admin.createBlock(db, { kind: 'days', startDate: '2026-12-24', endDate: '2026-12-26' });
  assert.equal(d.block.label, '24/12/2026 a 26/12/2026 (dias inteiros)');
  await expectHttp(async () => await admin.createBlock(db, { kind: 'hours', date: '2026-10-16', from: '12:00', to: '11:00' }), 400);
});

test('intervalo entre clientes (10 min): marcação online e aviso na marcação manual', async () => {
  const db = await testDb();
  await admin.updateSettings(db, { minNoticeMinutes: 60, maxAdvanceDays: 60, bufferMinutes: 10 });
  await online(db, onlineInput(db)); // 10:00–10:30
  await expectHttp(async () => await online(db, onlineInput(db, { time: '10:30', email: 'b@example.com' })), 409);
  assert.ok(await online(db, onlineInput(db, { time: '10:45', email: 'c@example.com' })));
  const e = await expectHttp(async () => await manual(db, { serviceId: serviceId(db, 'Barba'), date: '2026-10-16', time: '11:15', name: 'Rui' }), 409);
  assert.ok(e.extra.warnings.some((w) => /10 min de intervalo/.test(w)), JSON.stringify(e.extra.warnings));
  assert.ok(await manual(db, { serviceId: serviceId(db, 'Barba'), date: '2026-10-16', time: '11:15', name: 'Rui', force: true }));
  await expectHttp(async () => await admin.updateSettings(db, { minNoticeMinutes: 60, maxAdvanceDays: 60, bufferMinutes: 90 }), 400);
});

test('limite por telemóvel: no máximo 3 marcações futuras ativas, mesmo com emails diferentes', async () => {
  const db = await testDb();
  for (const [i, t] of ['10:00', '11:00', '12:00'].entries()) await online(db, onlineInput(db, { time: t, email: `e${i}@example.com` }));
  const e = await expectHttp(async () => await online(db, onlineInput(db, { time: '15:00', email: 'outro@example.com' })), 429);
  assert.match(e.message, /telemóvel/);
});

test('nomes: caracteres invisíveis e de mudança de direção são removidos', async () => {
  const db = await testDb();
  const row = await online(db, onlineInput(db, { name: 'Jo‮ão​ Silva⁦' }));
  assert.equal(row.customer_name, 'João Silva');
  await expectHttp(() => bookings.validatePublicInput({ ...onlineInput(db), name: '​​​', consent: true }), 400);
});

test('regras: intervalo das horas oferecidas só aceita 10, 15, 20, 30 ou 60 minutos', async () => {
  const db = await testDb();
  assert.equal((await admin.updateSettings(db, { minNoticeMinutes: 60, maxAdvanceDays: 60, slotStepMinutes: 30 })).slotStepMinutes, 30);
  for (const v of [7, 0, 45, 120, 'x']) {
    await expectHttp(async () => await admin.updateSettings(db, { minNoticeMinutes: 60, maxAdvanceDays: 60, slotStepMinutes: v }), 400);
  }
});
