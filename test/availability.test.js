'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeSlots, getSlotsForDay, getDaysAvailability } = require('../src/services/availability');
const time = require('../src/lib/time');
const { testDb, at } = require('./helpers');

const OPEN = { closed: 0, open_time: '09:30', close_time: '19:00', break_start: '13:00', break_end: '14:30' };
const FRIDAY = '2026-10-16';
const NOW = at('2026-10-12', '10:00'); // segunda antes

const times = (slots) => slots.map((s) => s.time);

test('slots de 15 em 15 minutos, respeitando pausa e fecho (serviço de 30 min)', async () => {
  const t = times(computeSlots({ date: FRIDAY, durationMin: 30, hours: OPEN, now: NOW }));
  assert.equal(t[0], '09:30');
  assert.equal(t[1], '09:45');
  assert.ok(t.includes('12:30'), '12:30 cabe antes da pausa (termina às 13:00)');
  assert.ok(!t.includes('12:45'), '12:45 já não cabe antes da pausa');
  assert.ok(!t.includes('13:00') && !t.includes('14:15'), 'nada durante a pausa');
  assert.ok(t.includes('14:30'));
  assert.equal(t.at(-1), '18:30', 'último slot termina exatamente no fecho');
  assert.equal(t.length, 13 + 17);
});

test('a duração do serviço determina o último slot possível', async () => {
  const t45 = times(computeSlots({ date: FRIDAY, durationMin: 45, hours: OPEN, now: NOW }));
  assert.ok(t45.includes('12:15') && !t45.includes('12:30'));
  assert.equal(t45.at(-1), '18:15');
  const t20 = times(computeSlots({ date: FRIDAY, durationMin: 20, hours: OPEN, now: NOW }));
  assert.ok(t20.includes('12:30') && !t20.includes('12:45'));
  assert.equal(t20.at(-1), '18:30');
});

test('dia fechado ou sem horário não tem slots', async () => {
  assert.deepEqual(computeSlots({ date: FRIDAY, durationMin: 30, hours: { closed: 1 }, now: NOW }), []);
  assert.deepEqual(computeSlots({ date: FRIDAY, durationMin: 30, hours: undefined, now: NOW }), []);
});

test('sobreposição com marcações: intervalo [início, fim) — encostar é permitido', async () => {
  const busy = [{ start: at(FRIDAY, '10:00').getTime(), end: at(FRIDAY, '10:30').getTime() }];
  const t = times(computeSlots({ date: FRIDAY, durationMin: 30, hours: OPEN, now: NOW, busy }));
  assert.ok(t.includes('09:30'), '09:30–10:00 encosta na marcação: livre');
  assert.ok(!t.includes('09:45'), '09:45–10:15 sobrepõe');
  assert.ok(!t.includes('10:00') && !t.includes('10:15'));
  assert.ok(t.includes('10:30'), '10:30 começa quando a outra acaba');
});

test('um serviço longo não cabe num buraco curto entre marcações', async () => {
  const busy = [
    { start: at(FRIDAY, '09:30').getTime(), end: at(FRIDAY, '10:00').getTime() },
    { start: at(FRIDAY, '10:30').getTime(), end: at(FRIDAY, '11:00').getTime() },
  ];
  assert.ok(times(computeSlots({ date: FRIDAY, durationMin: 30, hours: OPEN, now: NOW, busy })).includes('10:00'));
  assert.ok(!times(computeSlots({ date: FRIDAY, durationMin: 45, hours: OPEN, now: NOW, busy })).includes('10:00'));
});

test('antecedência mínima: só aparecem slots a partir de agora + 60 min', async () => {
  const now = at(FRIDAY, '10:05');
  const t = times(computeSlots({ date: FRIDAY, durationMin: 30, hours: OPEN, now, minNoticeMin: 60 }));
  assert.equal(t[0], '11:15');
  const t0 = times(computeSlots({ date: FRIDAY, durationMin: 30, hours: OPEN, now, minNoticeMin: 0 }));
  assert.equal(t0[0], '10:15');
});

test('dias passados e para lá da antecedência máxima não têm slots', async () => {
  assert.deepEqual(computeSlots({ date: '2026-10-09', durationMin: 30, hours: OPEN, now: NOW }), []);
  const now = at('2026-10-01', '10:00');
  assert.ok(computeSlots({ date: '2026-11-30', durationMin: 30, hours: OPEN, now, maxAdvanceDays: 60 }).length > 0);
  assert.deepEqual(computeSlots({ date: '2026-12-01', durationMin: 30, hours: OPEN, now, maxAdvanceDays: 60 }), []);
});

test('mudança de hora (fim do horário de verão, 25/10/2026): horas locais corretas em UTC', async () => {
  const now = at('2026-10-20', '10:00');
  const before = computeSlots({ date: '2026-10-24', durationMin: 30, hours: OPEN, now });
  const after = computeSlots({ date: '2026-10-25', durationMin: 30, hours: OPEN, now });
  assert.equal(before[0].start.toISOString(), '2026-10-24T08:30:00.000Z', 'WEST = UTC+1');
  assert.equal(after[0].start.toISOString(), '2026-10-25T09:30:00.000Z', 'WET = UTC+0');
  assert.equal(after[0].time, '09:30');
  assert.equal(after.length, before.length, 'mesmo número de slots nos dois dias');
});

test('mudança de hora (início do horário de verão, 28/03/2027)', async () => {
  const now = at('2027-03-20', '10:00');
  const slots = computeSlots({ date: '2027-03-28', durationMin: 30, hours: OPEN, now });
  assert.equal(slots[0].start.toISOString(), '2027-03-28T08:30:00.000Z');
  assert.equal(slots[0].time, '09:30');
  assert.equal(slots.length, 30);
  // 01:30 não existe nesse dia; o luxon avança-a, por isso a validação deteta-a como inexistente
  assert.notEqual(time.toLocalParts(time.localToDate('2027-03-28', '01:30')).time, '01:30');
});

test('com BD: horário por defeito, bloqueios e calendário', async () => {
  const db = await testDb();
  const corte = 30;
  assert.equal((await getSlotsForDay(db, { date: FRIDAY, durationMin: corte, now: NOW })).length, 30);
  assert.equal((await getSlotsForDay(db, { date: '2026-10-19', durationMin: corte, now: NOW })).length, 0, 'segunda fechado');
  assert.equal((await getSlotsForDay(db, { date: '2026-10-18', durationMin: corte, now: NOW })).length, 0, 'domingo fechado');

  await db.run('INSERT INTO time_blocks (start_at, end_at) VALUES (?, ?)', at(FRIDAY, '15:00').toISOString(), at(FRIDAY, '16:00').toISOString());
  const t = times(await getSlotsForDay(db, { date: FRIDAY, durationMin: corte, now: NOW }));
  assert.ok(t.includes('14:30') && !t.includes('14:45') && !t.includes('15:30') && t.includes('16:00'));

  await db.run('INSERT INTO time_blocks (start_at, end_at) VALUES (?, ?)', time.startOfLocalDay('2026-10-17').toISOString(), time.startOfLocalDay('2026-10-18').toISOString());
  const days = await getDaysAvailability(db, { from: '2026-10-12', to: '2026-10-18', durationMin: corte, now: NOW });
  const map = Object.fromEntries(days.map((d) => [d.date, d]));
  assert.equal(map['2026-10-12'].available, false); // segunda: fechado
  assert.equal(map['2026-10-12'].closed, true);
  assert.equal(map['2026-10-13'].available, true);
  assert.equal(map['2026-10-17'].available, false); // sábado bloqueado o dia inteiro
  assert.equal(map['2026-10-17'].closed, false);
});

test('intervalo entre clientes: corte de 40 min às 10:00 com 10 min -> próxima hora livre 11:00', async () => {
  const H = { closed: 0, open_time: '10:00', close_time: '19:00' };
  const day = '2026-10-13';
  const busy = [{ kind: 'booking', start: at(day, '10:00').getTime(), end: at(day, '10:40').getTime() }];
  const without = times(computeSlots({ date: day, durationMin: 30, hours: H, now: NOW, busy, bufferMin: 0 }));
  assert.equal(without[0], '10:45');
  const withBuffer = times(computeSlots({ date: day, durationMin: 30, hours: H, now: NOW, busy, bufferMin: 10 }));
  assert.equal(withBuffer[0], '11:00');
});

test('intervalo entre clientes também se aplica ANTES de uma marcação existente', async () => {
  const H = { closed: 0, open_time: '10:00', close_time: '19:00' };
  const day = '2026-10-13';
  const busy = [{ kind: 'booking', start: at(day, '11:00').getTime(), end: at(day, '11:30').getTime() }];
  const t = times(computeSlots({ date: day, durationMin: 30, hours: H, now: NOW, busy, bufferMin: 10 }));
  assert.ok(t.includes('10:15'), '10:15–10:45 deixa 15 min antes das 11:00');
  assert.ok(!t.includes('10:30'), '10:30–11:00 não deixa os 10 min');
  assert.ok(!t.includes('11:30'), '11:30 começa logo a seguir: sem intervalo');
  assert.ok(t.includes('11:45'));
});

test('o intervalo não se aplica a bloqueios, pausas nem ao fecho', async () => {
  const day = '2026-10-13';
  const busy = [{ kind: 'block', start: at(day, '15:00').getTime(), end: at(day, '16:00').getTime() }];
  const t = times(computeSlots({ date: day, durationMin: 30, hours: OPEN, now: NOW, busy, bufferMin: 10 }));
  assert.ok(t.includes('12:30'), 'termina às 13:00, início da pausa');
  assert.ok(t.includes('14:30') && t.includes('16:00'), 'encosta ao bloqueio');
  assert.equal(t.at(-1), '18:30', 'termina exatamente no fecho');
});

test('horas de 30 em 30 sem intervalo: fade de 40 min às 10:00 → próxima hora 11:00', async () => {
  const H = { closed: 0, open_time: '10:00', close_time: '19:00' };
  const day = '2026-10-13';
  const busy = [{ kind: 'booking', start: at(day, '10:00').getTime(), end: at(day, '10:40').getTime() }];
  const t = times(computeSlots({ date: day, durationMin: 10, hours: H, now: NOW, busy, stepMin: 30, bufferMin: 0 }));
  assert.equal(t[0], '11:00');
  assert.ok(t.every((x) => x.endsWith(':00') || x.endsWith(':30')), 'só horas certas e meias horas');
  assert.equal(t.at(-1), '18:30');
});
