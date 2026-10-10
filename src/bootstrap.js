'use strict';
// Arranque comum ao servidor local (server.js) e à função do Netlify.
const { config, startupWarnings, productionProblems } = require('./config');
const { openDb } = require('./db');
const { seed } = require('./db/seed');
const session = require('./lib/session');
const auth = require('./services/auth');

/** Abre a BD, recusa configurações inseguras em produção e prepara os dados mínimos. */
async function bootstrap({ warn = true } = {}) {
  const db = await openDb(config.dbUrl, { authToken: config.dbAuthToken });
  const adminHash = await auth.getAdminHash(db);
  const problems = productionProblems(config, process.env.SESSION_SECRET || '', adminHash);
  if (problems.length) {
    for (const p of problems) console.error(`[segurança] ${p}`);
    db.close();
    throw new Error('Configuração insegura: corrija as variáveis de ambiente e tente de novo.');
  }
  // Garante horário e serviços mínimos se a BD estiver vazia (não altera dados existentes).
  await seed(db);
  // Se a palavra-passe do barbeiro mudou, termina todas as sessões abertas.
  await session.invalidateSessionsIfPasswordChanged(db, adminHash);
  if (warn) startupWarnings(console, adminHash);
  return db;
}

/** Limpeza periódica: sessões expiradas, limites de pedidos antigos e IPs com mais de 30 dias (RGPD). */
async function maintenance(db) {
  await session.purgeExpired(db);
  await db.run('DELETE FROM rate_limits WHERE reset_at < ?', Date.now());
  const cutoff = new Date(Date.now() - 30 * 24 * 3600e3).toISOString();
  await db.run('UPDATE bookings SET created_ip = NULL WHERE created_ip IS NOT NULL AND created_at < ?', cutoff);
}

module.exports = { bootstrap, maintenance };
