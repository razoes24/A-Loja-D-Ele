'use strict';
// Verifica a ligação ao Turso antes de publicar: cria as tabelas (se faltarem), os serviços e o
// horário, testa marcações em simultâneo e os limites de pedidos, e no fim apaga os dados de teste.
// Uso: node scripts/check-turso.js   (lê DATABASE_URL e DATABASE_AUTH_TOKEN de .env.turso)
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env.turso'), override: true, quiet: true });
process.env.NODE_ENV = 'test';

const { config } = require('../src/config');
const { openDb } = require('../src/db');
const { seed } = require('../src/db/seed');
const bookings = require('../src/services/bookings');
const availability = require('../src/services/availability');
const { DbRateLimitStore } = require('../src/lib/rateLimitStore');
const { localToDate, todayLocal } = require('../src/lib/time');

const t0 = Date.now();
const ms = () => `${Date.now() - t0} ms`;

(async () => {
  if (!/^libsql:/.test(config.dbUrl)) throw new Error('DATABASE_URL do Turso não definido em .env.turso');
  const db = await openDb(config.dbUrl, { authToken: config.dbAuthToken });
  console.log(`1. Ligação e tabelas OK (${ms()})`);
  await seed(db);
  const services = await db.all('SELECT id, name, duration_min FROM services WHERE active = 1 ORDER BY sort_order');
  const hours = await db.all('SELECT weekday, closed, open_time, close_time FROM working_hours ORDER BY weekday');
  console.log(`2. Serviços: ${services.map((s) => `${s.name} (${s.duration_min} min)`).join(', ')}`);
  console.log(`   Horário: ${hours.map((h) => (h.closed ? `${h.weekday}: fechado` : `${h.weekday}: ${h.open_time}-${h.close_time}`)).join(' | ')}`);
  const step = (await db.get("SELECT value FROM settings WHERE key = 'slot_step_minutes'")).value;
  console.log(`   Intervalo entre horas: ${step} min`);

  // Próxima sexta-feira daqui a pelo menos 7 dias, às 15:00
  let d = new Date(`${todayLocal(new Date())}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 7);
  while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
  const date = d.toISOString().slice(0, 10);
  const slots = await availability.getSlotsForDay(db, { date, durationMin: services[0].duration_min, now: new Date() });
  console.log(`3. Horas livres em ${date}: ${slots.length} (${(slots.map((s) => s.time || s)).slice(0, 4).join(', ')}…) (${ms()})`);

  // 6 marcações em simultâneo para a mesma hora: só 1 pode passar
  const sid = services.find((s) => s.duration_min >= 30).id;
  const input = (i) => bookings.validatePublicInput({
    serviceId: sid, date, time: '15:00', name: `Teste Turso ${i}`, email: `teste${i}@example.com`, phone: `91000000${i}`, consent: true,
  });
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => bookings.createBooking(db, input(i), { source: 'online', now: new Date() })));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  const conflicts = results.filter((r) => r.status === 'rejected' && r.reason.status === 409).length;
  console.log(`4. Concorrência: ${ok} marcação aceite, ${conflicts} recusadas com 409 (${ms()})`);
  if (ok !== 1 || conflicts !== 5) throw new Error(`Concorrência falhou: ${JSON.stringify(results.map((r) => r.status === 'rejected' ? r.reason.message : 'ok'))}`);

  const store = new DbRateLimitStore(db, 'teste-turso');
  store.init({ windowMs: 60e3 });
  const hits = [];
  for (let i = 0; i < 3; i++) hits.push((await store.increment('1.2.3.4')).totalHits);
  console.log(`5. Limites de pedidos: ${hits.join(' → ')} (${ms()})`);
  if (hits.join() !== '1,2,3') throw new Error('Limites de pedidos falharam');

  // Limpeza dos dados de teste
  await db.run("DELETE FROM notification_log WHERE booking_id IN (SELECT id FROM bookings WHERE customer_name LIKE 'Teste Turso %')");
  const del = await db.run("DELETE FROM bookings WHERE customer_name LIKE 'Teste Turso %'");
  await db.run("DELETE FROM rate_limits WHERE key LIKE 'teste-turso:%'");
  console.log(`6. Dados de teste apagados (${del.changes} marcação) (${ms()})`);

  const q0 = Date.now();
  await db.get('SELECT 1');
  console.log(`   Tempo de uma consulta a partir de Portugal: ${Date.now() - q0} ms (no Netlify, na mesma região, é muito menos)`);
  db.close();
  console.log('Turso: tudo OK.');
})().catch((e) => { console.error('ERRO:', e.message); process.exit(1); });
