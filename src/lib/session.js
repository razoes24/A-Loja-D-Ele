'use strict';
// Sessões do barbeiro guardadas em SQLite. O cookie leva um token aleatório; na BD só fica
// o HMAC-SHA256 desse token (com SESSION_SECRET), por isso uma fuga da BD não dá sessões válidas.
const crypto = require('node:crypto');
const { config } = require('../config');
const clock = require('./clock');

const SECURE = config.isProduction || config.baseUrl.startsWith('https://');
// Em HTTPS usa o prefixo __Host-: o browser só aceita o cookie se for Secure, Path=/ e sem Domain,
// o que impede que um subdomínio (ou uma ligação não cifrada) o defina ou substitua.
const cookieName = (base) => (SECURE ? `__Host-${base}` : base);
const COOKIE = cookieName('bb_sid');
const PENDING_2FA_COOKIE = cookieName('bb_2fa'); // palavra-passe certa, falta o código
const TRUST_COOKIE = cookieName('bb_trust'); // dispositivo lembrado (2FA)

function hashToken(token) {
  return crypto.createHmac('sha256', config.sessionSecret).update(token).digest('hex');
}

async function createSession(db) {
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(clock.now().getTime() + config.sessionHours * 3600e3);
  await db.run('INSERT INTO sessions (id_hash, csrf_token, expires_at) VALUES (?, ?, ?)', hashToken(token), csrf, expires.toISOString());
  return { token, csrf, expires };
}

async function getSession(db, token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const row = await db.get('SELECT * FROM sessions WHERE id_hash = ?', hashToken(token));
  if (!row) return null;
  if (row.expires_at <= clock.now().toISOString()) {
    await db.run('DELETE FROM sessions WHERE id_hash = ?', row.id_hash);
    return null;
  }
  return { csrf: row.csrf_token, expiresAt: row.expires_at };
}

async function destroySession(db, token) {
  if (typeof token === 'string') await db.run('DELETE FROM sessions WHERE id_hash = ?', hashToken(token));
}

async function purgeExpired(db) {
  return (await db.run('DELETE FROM sessions WHERE expires_at <= ?', clock.now().toISOString())).changes;
}

/**
 * Termina todas as sessões se a palavra-passe do barbeiro mudou desde o último arranque
 * (guarda uma impressão HMAC do hash, nunca o hash em si).
 */
function passwordFingerprint(hash) {
  return crypto.createHmac('sha256', config.sessionSecret).update(`pw:${hash || ''}`).digest('hex');
}

async function recordPasswordFingerprint(db, hash) {
  await db.run("INSERT INTO settings (key, value) VALUES ('admin_fp', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    passwordFingerprint(hash));
}

async function invalidateSessionsIfPasswordChanged(db, hash = config.adminPasswordHash) {
  const fp = passwordFingerprint(hash);
  const row = await db.get("SELECT value FROM settings WHERE key = 'admin_fp'");
  if (row && row.value === fp) return false;
  await db.tx(async (t) => {
    if (row) await t.run('DELETE FROM sessions');
    await recordPasswordFingerprint(t, hash);
  });
  if (row) console.log('[segurança] A palavra-passe mudou: todas as sessões abertas foram terminadas.');
  return Boolean(row);
}

/** Termina todas as sessões (opcionalmente mantém a do token indicado). Devolve quantas terminou. */
async function destroyAllSessions(db, { except = null } = {}) {
  if (typeof except === 'string' && except) {
    return (await db.run('DELETE FROM sessions WHERE id_hash <> ?', hashToken(except))).changes;
  }
  return (await db.run('DELETE FROM sessions')).changes;
}

function cookieOptions(expires) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: SECURE,
    path: '/',
    expires,
  };
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

module.exports = { COOKIE, PENDING_2FA_COOKIE, TRUST_COOKIE, createSession, getSession, destroySession, purgeExpired, cookieOptions, safeEqual,
  invalidateSessionsIfPasswordChanged, recordPasswordFingerprint, destroyAllSessions };
