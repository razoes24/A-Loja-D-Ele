'use strict';
// Palavra-passe do barbeiro. O hash bcrypt fica na BD (settings.admin_password_hash) a partir do
// momento em que é mudada no painel ou com "npm run reset-password"; até lá usa-se o do .env
// (ADMIN_PASSWORD_HASH). A palavra-passe em claro nunca é guardada.
const bcrypt = require('bcryptjs');
const { config } = require('../config');
const { HttpError } = require('../lib/validate');
const session = require('../lib/session');
const twofactor = require('./twofactor');

const MIN_LENGTH = 10;
const MAX_LENGTH = 200;
const BCRYPT_COST = 12;

async function getAdminHash(db) {
  const row = await db.get("SELECT value FROM settings WHERE key = 'admin_password_hash'");
  return (row && row.value) || config.adminPasswordHash || '';
}

async function verifyPassword(db, password) {
  const hash = await getAdminHash(db);
  if (!hash || typeof password !== 'string' || !password || password.length > MAX_LENGTH) return false;
  return bcrypt.compare(password, hash);
}

/** Regras mínimas para uma palavra-passe nova. Lança HttpError 400 com a explicação. */
function validateNewPassword(next, current = null) {
  if (typeof next !== 'string' || next.length < MIN_LENGTH) {
    throw new HttpError(400, `A nova palavra-passe tem de ter pelo menos ${MIN_LENGTH} caracteres.`, { fields: { next: 'Demasiado curta.' } });
  }
  if (next.length > MAX_LENGTH) throw new HttpError(400, 'A nova palavra-passe é demasiado longa.', { fields: { next: 'Demasiado longa.' } });
  if (/^(.)\1+$/.test(next) || /^(0123456789|1234567890|qwertyuiop|palavrapasse|password12)/i.test(next)) {
    throw new HttpError(400, 'Essa palavra-passe é demasiado fácil de adivinhar.', { fields: { next: 'Demasiado fácil.' } });
  }
  if (current !== null && next === current) {
    throw new HttpError(400, 'A nova palavra-passe tem de ser diferente da atual.', { fields: { next: 'Igual à atual.' } });
  }
}

/** Guarda um hash novo e termina todas as sessões exceto `keepToken` (a de quem fez a mudança). */
async function setPassword(db, next, { keepToken = null } = {}) {
  const hash = await bcrypt.hash(next, BCRYPT_COST);
  await db.tx(async (t) => {
    await t.run("INSERT INTO settings (key, value) VALUES ('admin_password_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", hash);
    await session.destroyAllSessions(t, { except: keepToken });
    // Atualiza a impressão usada no arranque, para não terminar de novo a sessão mantida
    await session.recordPasswordFingerprint(t, hash);
    await twofactor.bumpTrustEpoch(t); // dispositivos lembrados voltam a pedir o código
  });
  return hash;
}

/** Mudança feita pelo barbeiro no painel: exige a palavra-passe atual. */
async function changePassword(db, { current, next }, { keepToken }) {
  if (!(await verifyPassword(db, current))) {
    throw new HttpError(400, 'A palavra-passe atual está incorreta.', { fields: { current: 'Incorreta.' } });
  }
  validateNewPassword(next, current);
  await setPassword(db, next, { keepToken });
}

module.exports = { getAdminHash, verifyPassword, validateNewPassword, setPassword, changePassword, MIN_LENGTH };
