'use strict';
// Popula os serviços e o horário da barbearia. Pode correr-se várias vezes:
// só insere serviços se a tabela estiver vazia e só cria o horário dos dias que ainda não existam.
const { config } = require('../config');
const { openDb } = require('./index');

// Serviços e preços da tabela da A Loja d'Ele, com as durações confirmadas pelo barbeiro
// Ajustáveis em Definições → Serviços.
const SERVICES = [
  { name: 'Corte Express', duration_min: 10, price_cents: 500 },
  { name: 'Barba', duration_min: 20, price_cents: 800 },
  { name: 'Clássico / Fade', duration_min: 40, price_cents: 1250 },
  { name: 'Cabelo e Barba', duration_min: 60, price_cents: 1800 },
  { name: 'Limpeza Profunda', duration_min: 30, price_cents: 2000 },
  { name: 'Depilação a cera (3 zonas)', duration_min: 15, price_cents: 1000 },
];

// Ter, Qui e Sex 14:00–19:00 · Qua 14:00–18:00 · Sáb 09:00–18:00 · Dom e Seg fechado (sem pausas)
const OPEN_HOURS = { 2: ['14:00', '19:00'], 3: ['14:00', '18:00'], 4: ['14:00', '19:00'], 5: ['14:00', '19:00'], 6: ['09:00', '18:00'] };
const HOURS = [0, 1, 2, 3, 4, 5, 6].map((weekday) => (OPEN_HOURS[weekday]
  ? { weekday, closed: 0, open_time: OPEN_HOURS[weekday][0], close_time: OPEN_HOURS[weekday][1], break_start: null, break_end: null }
  : { weekday, closed: 1, open_time: null, close_time: null, break_start: null, break_end: null })
);

async function seed(db, { services = SERVICES, hours = HOURS } = {}) {
  return db.tx(async (t) => {
    let addedServices = 0;
    if ((await t.get('SELECT COUNT(*) AS n FROM services')).n === 0) {
      for (const [i, s] of services.entries()) {
        await t.run('INSERT INTO services (name, duration_min, price_cents, sort_order) VALUES (?, ?, ?, ?)', s.name, s.duration_min, s.price_cents, i);
      }
      addedServices = services.length;
    }
    let addedHours = 0;
    for (const h of hours) {
      addedHours += (await t.run(`INSERT OR IGNORE INTO working_hours (weekday, closed, open_time, close_time, break_start, break_end)
                                  VALUES (?, ?, ?, ?, ?, ?)`, h.weekday, h.closed, h.open_time, h.close_time, h.break_start, h.break_end)).changes;
    }
    return { addedServices, addedHours };
  });
}

if (require.main === module) {
  (async () => {
    const db = await openDb(config.dbUrl, { authToken: config.dbAuthToken });
    const r = await seed(db);
    console.log(`Seed concluído (${config.dbLabel}): ${r.addedServices} serviços e ${r.addedHours} dias de horário inseridos.`);
    db.close();
  })();
}

module.exports = { seed, SERVICES, HOURS };
