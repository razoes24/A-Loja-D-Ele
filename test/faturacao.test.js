'use strict';
// Faturação: resumo dos serviços realizados por dia/semana/mês/ano/sempre e exportação CSV.
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const clock = require('../src/lib/clock');
const bookings = require('../src/services/bookings');
const billing = require('../src/services/billing');
const { testDb, at, serviceId } = require('./helpers');

const PLACED = at('2026-09-01', '10:00');
// "Agora": quinta 15/10/2026 20:00
const NOW = at('2026-10-15', '20:00');
let db;

const manual = (date, time, name, service) => bookings.createBooking(
  db, bookings.validateManualInput({ serviceId: serviceId(db, service), date, time, name, force: true }), { source: 'manual', now: PLACED });

test.before(async () => {
  db = await testDb();
  // 2025: 1 · set/2026: 1 · outubro: segunda 12 (Corte 12 €), quarta 14 (Barba 8 €), quinta 15 (Corte 12 €, às 15:00; Corte+Barba às 19:30 ainda não terminou)
  await manual('2025-12-20', '10:00', 'Ana Antiga', 'Corte');
  await manual('2026-09-30', '10:00', 'Rui Setembro', 'Corte + Barba');
  await manual('2026-10-12', '10:00', 'João Silva', 'Corte');
  await manual('2026-10-14', '11:00', 'Miguel Santos', 'Barba');
  await manual('2026-10-15', '15:00', 'Tiago Ferreira', 'Corte');
  await manual('2026-10-15', '19:30', 'Futuro Cliente', 'Corte + Barba'); // ainda não terminou às 20:00
  const cancelled = await manual('2026-10-13', '10:00', 'Cancelado', 'Corte');
  await bookings.cancelBooking(db, cancelled.id, PLACED);
  await manual('2026-10-31', '10:00', 'Mês Seguinte', 'Corte');
});

const rep = (range, date) => billing.report(db, { range, date, now: NOW });

test('só conta serviços realizados: confirmados e já terminados', async () => {
  const r = await rep('month', '2026-10-15');
  assert.deepEqual(r.rows.map((x) => x.customerName), ['Tiago Ferreira', 'Miguel Santos', 'João Silva'], 'mais recentes primeiro no ecrã');
  assert.equal(r.totals.count, 3);
  assert.equal(r.totals.totalCents, 1200 + 800 + 1200);
});

test('períodos: dia, semana (segunda a domingo), mês, ano e sempre', async () => {
  assert.equal((await rep('day', '2026-10-15')).totals.count, 1);
  assert.equal((await rep('day', '2026-10-13')).totals.count, 0);
  const w = await rep('week', '2026-10-15');
  assert.deepEqual([w.from, w.to, w.totals.count], ['2026-10-12', '2026-10-18', 3]);
  const m = await rep('month', '2026-10-01');
  assert.deepEqual([m.from, m.to, m.label], ['2026-10-01', '2026-10-31', 'Outubro de 2026']);
  assert.equal((await rep('month', '2026-09-10')).totals.count, 1);
  const y = await rep('year', '2026-06-01');
  assert.deepEqual([y.from, y.to, y.label, y.totals.count], ['2026-01-01', '2026-12-31', '2026', 4]);
  const all = await rep('all');
  assert.equal(all.totals.count, 5);
  assert.equal(all.label, 'Desde sempre');
  assert.equal(all.prev, null);
});

test('resumo por serviço e navegação para o período anterior/seguinte', async () => {
  const m = await rep('month', '2026-10-15');
  assert.deepEqual(m.byService.map((s) => [s.name, s.count, s.totalCents]), [['Corte', 2, 2400], ['Barba', 1, 800]]);
  assert.deepEqual([m.prev, m.next], ['2026-09-01', '2026-11-01']);
  assert.equal(m.isCurrent, true);
  assert.equal((await rep('month', '2026-09-15')).isCurrent, false);
  const w = await rep('week', '2026-10-15');
  assert.deepEqual([w.prev, w.next], ['2026-10-05', '2026-10-19']);
  assert.equal((await rep('year', '2026-03-01')).prev, '2025-01-01');
});

test('limite de linhas no ecrã: avisa que há mais, mas os totais são de tudo', async () => {
  const r = await billing.report(db, { range: 'all', now: NOW, limit: 2 });
  assert.equal(r.rows.length, 2);
  assert.equal(r.truncated, true);
  assert.equal(r.totals.count, 5);
});

test('datas inválidas usam hoje; período inválido é recusado', async () => {
  const r = await rep('day', 'lixo');
  assert.equal(r.anchor, '2026-10-15');
  await assert.rejects(() => rep('século', '2026-10-15'), (e) => e.status === 400);
});

test('CSV: formato português para o Excel, totais e proteção contra fórmulas', async () => {
  await manual('2026-10-10', '09:00', '=SOMA(A1)', 'Barba');
  await manual('2026-10-10', '09:30', 'Maria; "Zé" Costa', 'Corte');
  const { fileName, body } = await billing.csv(db, { range: 'month', date: '2026-10-01', now: NOW });
  assert.equal(fileName, 'faturacao-2026-10.csv');
  assert.ok(body.startsWith('﻿'), 'BOM UTF-8 para o Excel abrir os acentos');
  const lines = body.slice(1).split('\r\n');
  assert.equal(lines[0], 'Data;Hora;Cliente;Serviço;Duração (min);Preço (€)');
  assert.equal(lines[1], "10/10/2026;09:00;'=SOMA(A1);Barba;20;8,00");
  assert.equal(lines[2], '10/10/2026;09:30;"Maria; ""Zé"" Costa";Corte;30;12,00');
  assert.ok(lines.includes('Total de serviços;5'));
  assert.ok(lines.includes('Valor total (€);52,00'), lines.join('|'));
  assert.ok(lines.includes('Corte;3;36,00'));
  assert.ok(lines.includes('Barba;2;16,00'));
});

/* ---------- Rotas ---------- */

test('rotas: só o barbeiro vê a faturação; o CSV vem como ficheiro', async () => {
  clock.setClock(NOW);
  const server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/admin/billing?range=month`)).status, 401);
    assert.equal((await fetch(`${base}/api/admin/billing.csv?range=month`)).status, 401);
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ password: 'palavra-passe-teste' }) });
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith('bb_sid=')).split(';')[0];
    const get = (p) => fetch(base + p, { headers: { Cookie: cookie } });

    const j = await (await get('/api/admin/billing?range=month&date=2026-10-15')).json();
    assert.equal(j.totals.count, 5);
    assert.equal(j.label, 'Outubro de 2026');
    assert.equal((await get('/api/admin/billing?range=xpto')).status, 400);

    const f = await get('/api/admin/billing.csv?range=year&date=2026-01-01');
    assert.equal(f.status, 200);
    assert.match(f.headers.get('content-type'), /text\/csv/);
    assert.match(f.headers.get('content-disposition'), /attachment; filename="faturacao-2026\.csv"/);
    assert.match(await f.text(), /Total de serviços;/);
  } finally {
    server.close();
    clock.resetClock();
  }
});

/* ---------- Gráficos ---------- */

test('gráfico mensal: 12 meses, o último é o em curso; melhor mês e média dos completos', async () => {
  const c = await billing.chart(db, { view: 'month', now: NOW });
  assert.equal(c.items.length, 12);
  assert.deepEqual([c.items[0].key, c.items[11].key], ['2025-11', '2026-10']);
  assert.equal(c.items[11].isCurrent, true);
  assert.equal(c.items[11].longLabel, 'Outubro de 2026');
  assert.equal(c.items[11].label, 'out');
  const byKey = Object.fromEntries(c.items.map((x) => [x.key, x]));
  assert.equal(byKey['2026-10'].totalCents, 5200, 'outubro: os 5 serviços do teste anterior');
  assert.equal(byKey['2026-09'].totalCents, 1800 + 0, 'setembro: Corte + Barba');
  assert.equal(byKey['2025-12'].count, 1);
  assert.equal(byKey['2026-08'].count, 0);
  assert.equal(c.bestIndex, 11);
  assert.deepEqual(c.top, [11, 10, 1]);
  // Dezembro a setembro = 10 meses desde o 1.º serviço (jan-ago sem serviços contam como zero; novembro, antes do 1.º serviço, não)
  assert.equal(c.avgCents, Math.round((1200 + 1800) / 10), 'média dos 10 meses desde o 1.º serviço');
});

test('gráfico semanal: 12 semanas de segunda a domingo, a atual no fim', async () => {
  const c = await billing.chart(db, { view: 'week', now: NOW });
  assert.equal(c.items.length, 12);
  assert.equal(c.items[11].from, '2026-10-12');
  assert.equal(c.items[11].to, '2026-10-18');
  assert.equal(c.items[11].label, '12/10');
  assert.deepEqual([c.items[11].count, c.items[11].totalCents], [3, 3200], 'semana atual: João, Miguel e Tiago');
  assert.equal(c.items[10].from, '2026-10-05');
  assert.deepEqual([c.items[10].count, c.items[10].totalCents], [2, 2000], 'semana anterior: os 2 serviços de 10/10');
  assert.deepEqual([c.items[9].from, c.items[9].count], ['2026-09-28', 1], 'semana de 28/9: o serviço de 30/09');
  assert.equal(c.items[8].count, 0);
  const total = c.items.reduce((t, x) => t + x.totalCents, 0);
  assert.equal(c.totalCents, total);
  assert.equal(c.bestIndex, 11);
  await assert.rejects(() => billing.chart(db, { view: 'ano', now: NOW }), (e) => e.status === 400);
});

test('gráfico sem serviços: sem melhor período', async () => {
  const empty = await testDb();
  const c = await billing.chart(empty, { view: 'month', now: NOW });
  assert.equal(c.bestIndex, -1);
  assert.deepEqual(c.top, []);
  assert.equal(c.totalCents, 0);
});
