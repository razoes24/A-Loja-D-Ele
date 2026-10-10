'use strict';
// Corre o job de review uma vez, opcionalmente com um "agora" simulado.
// Uso: npm run review:run
//      npm run review:run -- --now=2026-10-16T20:00      (hora de Lisboa)
//      npm run review:run -- --plus-hours=5              (agora + 5 h)
const { config } = require('../src/config');
const { openDb } = require('../src/db');
const { runReviewJob } = require('../src/jobs/reviewEmail');
const { DateTime } = require('luxon');

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
let now = new Date();
if (args.now) {
  const dt = DateTime.fromISO(args.now, { zone: config.TZ });
  if (!dt.isValid) { console.error('Data inválida em --now'); process.exit(1); }
  now = dt.toJSDate();
}
if (args['plus-hours']) now = new Date(now.getTime() + Number(args['plus-hours']) * 3600e3);

(async () => {
  const db = await openDb(config.dbUrl, { authToken: config.dbAuthToken });
  console.log(`A correr o job de review com agora = ${DateTime.fromJSDate(now).setZone(config.TZ).toFormat('dd/LL/yyyy HH:mm')} (Lisboa)`);
  const r = await runReviewJob({ db, now });
  console.log('Resultado:', r);
  db.close();
})();
