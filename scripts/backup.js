'use strict';
// Cópia de segurança da BD local (pode correr com o servidor ligado: usa VACUUM INTO).
// Uso: npm run backup                 -> backups/barbearia-AAAA-MM-DD_HHMM.db
//      npm run backup -- /outra/pasta
// No Turso (Netlify), use as cópias automáticas do Turso ou: turso db shell <nome> .dump > backup.sql
const fs = require('node:fs');
const path = require('node:path');
const { DateTime } = require('luxon');
const { config } = require('../src/config');
const { openDb } = require('../src/db');

(async () => {
  if (/^(libsql|https?):/.test(config.dbUrl)) {
    console.error('A base de dados está no Turso: use as cópias automáticas do Turso ou "turso db shell <nome> .dump > backup.sql".');
    process.exit(1);
  }
  if (!fs.existsSync(config.dbUrl.replace(/^file:/, ''))) {
    console.error(`Base de dados não encontrada: ${config.dbUrl}`);
    process.exit(1);
  }
  const dir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'backups'));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = DateTime.now().setZone(config.TZ).toFormat('yyyy-LL-dd_HHmm');
  const dest = path.join(dir, `barbearia-${stamp}.db`);
  const db = await openDb(config.dbUrl);
  await db.run('VACUUM INTO ?', dest);
  db.close();
  console.log(`Backup criado: ${dest}`);
})().catch((e) => {
  console.error('Falha no backup:', e.message);
  process.exit(1);
});
