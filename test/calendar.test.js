'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const calendar = require('../src/services/calendar');
const bookings = require('../src/services/bookings');
const { config } = require('../src/config');
const { testDb, at, onlineInput, serviceId } = require('./helpers');

async function makeRow() {
  const db = await testDb();
  return await bookings.createBooking(db, bookings.validatePublicInput({
    ...onlineInput(db, { serviceId: serviceId(db, 'Corte + Barba'), time: '15:30' }), consent: true,
  }), { source: 'online', now: at('2026-10-12', '10:00') });
}

test('cada marcação recebe um código aleatório próprio para o calendário', async () => {
  const row = await makeRow();
  assert.match(row.public_token, /^[A-Za-z0-9_-]{24}$/);
  const l = calendar.links(row);
  assert.equal(l.ics, `/api/calendar/${row.public_token}.ics`);
});

test('link do Google Calendar com hora em UTC (15:30 em Lisboa no verão = 14:30 UTC)', async () => {
  const row = await makeRow();
  const u = new URL(calendar.googleCalendarUrl(row));
  assert.equal(u.origin + u.pathname, 'https://calendar.google.com/calendar/render');
  assert.equal(u.searchParams.get('action'), 'TEMPLATE');
  assert.equal(u.searchParams.get('dates'), '20261016T143000Z/20261016T151500Z');
  assert.match(u.searchParams.get('text'), /^Corte \+ Barba – /);
  assert.equal(u.searchParams.get('ctz'), 'Europe/Lisbon');
});

test('ficheiro .ics válido: datas, lembrete 1 h antes, texto escapado e linhas dobradas', async () => {
  const original = { name: config.shopName, addr: config.shopAddress };
  try {
    config.shopName = "A Loja d'Ele";
    config.shopAddress = 'Rua das Chãs 32, 2350-537 Torres Novas; Portugal';
    const row = await makeRow();
    const ics = calendar.icsFile(row, new Date('2026-10-12T09:00:00Z'));
    assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
    assert.match(ics, /\r\nDTSTART:20261016T143000Z\r\n/);
    assert.match(ics, /\r\nDTEND:20261016T151500Z\r\n/);
    assert.match(ics, /\r\nTRIGGER:-PT1H\r\n/);
    assert.match(ics, /LOCATION:Rua das Chãs 32\\, 2350-537 Torres Novas\\; Portugal/);
    assert.match(ics, /END:VCALENDAR\r\n$/);
    for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `linha longa: ${line}`);
  } finally {
    config.shopName = original.name;
    config.shopAddress = original.addr;
  }
});
