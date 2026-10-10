'use strict';
// Verificação em dois passos (2FA) do barbeiro com códigos TOTP de 6 dígitos (RFC 6238), compatível
// com Google Authenticator, Microsoft Authenticator, Authy, 1Password e as Palavras-passe do iPhone.
//
// - A chave do autenticador fica cifrada na BD (AES-256-GCM, com chave derivada de SESSION_SECRET).
// - Cada código só pode ser usado uma vez (proteção contra repetição).
// - 10 códigos de recuperação de uso único, guardados só como hash.
// - "Lembrar este dispositivo" durante 30 dias: cookie assinado, invalidado ao mudar a palavra-passe,
//   ao terminar as outras sessões e ao ativar/desativar a 2FA.
const crypto = require('node:crypto');
const QRCode = require('qrcode');
const { config } = require('../config');
const clock = require('../lib/clock');
const { HttpError } = require('../lib/validate');

const STEP_MS = 30e3;
const DIGITS = 6;
const RECOVERY_COUNT = 10;
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // sem 0/o, 1/l/i
const TRUST_DAYS = 30;
const PENDING_MINUTES = 5;

/* ---------- Base32 (RFC 4648), usado pelas apps autenticadoras ---------- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('base32 inválido');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/* ---------- TOTP ---------- */
function hotp(secret, counter, digits = DIGITS) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const code = (h.readUInt32BE(o) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, '0');
}

function totp(secret, timeMs = clock.now().getTime(), digits = DIGITS) {
  return hotp(secret, Math.floor(timeMs / STEP_MS), digits);
}

/** Devolve o "passo" de tempo aceite (±30 s de tolerância) ou null. Rejeita passos já usados. */
function matchTotp(secret, code, { timeMs = clock.now().getTime(), lastStep = -1 } = {}) {
  if (!/^\d{6}$/.test(code)) return null;
  const step = Math.floor(timeMs / STEP_MS);
  for (const s of [step - 1, step, step + 1]) {
    if (s <= lastStep) continue;
    const expected = Buffer.from(hotp(secret, s));
    if (crypto.timingSafeEqual(expected, Buffer.from(code))) return s;
  }
  return null;
}

/* ---------- Cifra da chave em repouso ---------- */
function encKey() {
  return crypto.createHash('sha256').update(`totp-key|${config.sessionSecret}`).digest();
}

function encrypt(buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([c.update(buf), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

function decrypt(str) {
  const [iv, tag, data] = String(str).split('.').map((s) => Buffer.from(s, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]);
}

/* ---------- Definições na BD ---------- */
async function getSetting(db, key) {
  const r = await db.get('SELECT value FROM settings WHERE key = ?', key);
  return r ? r.value : null;
}
async function setSetting(db, key, value) {
  if (value === null) await db.run('DELETE FROM settings WHERE key = ?', key);
  else await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}

async function getSecret(db) {
  const enc = await getSetting(db, 'totp_secret');
  if (!enc) return null;
  try {
    return decrypt(enc);
  } catch {
    console.error('[2FA] Não foi possível ler a chave do autenticador (o SESSION_SECRET mudou?). Use "npm run reset-2fa" no servidor.');
    return undefined; // ativa mas ilegível: ninguém entra até ser reposta (nunca desliga sozinha)
  }
}

async function isEnabled(db) {
  return Boolean(await getSetting(db, 'totp_secret'));
}

async function status(db) {
  const codes = JSON.parse((await getSetting(db, 'totp_recovery')) || '[]');
  return { enabled: await isEnabled(db), recoveryLeft: codes.length, canEnable: config.sessionSecretFromEnv };
}

/** Incrementa a "época": invalida todos os dispositivos lembrados. */
async function bumpTrustEpoch(db) {
  await setSetting(db, 'trust_epoch', Number((await getSetting(db, 'trust_epoch')) || 0) + 1);
}

/* ---------- Códigos de recuperação ---------- */
const hashCode = (c) => crypto.createHash('sha256').update(`recovery|${c}`).digest('hex');

function normalizeRecovery(input) {
  return String(input || '').toLowerCase().replace(/[\s-]/g, '');
}

async function generateRecoveryCodes(db) {
  const codes = Array.from({ length: RECOVERY_COUNT }, () => {
    let s = '';
    for (const b of crypto.randomBytes(10)) s += RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length];
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
  await setSetting(db, 'totp_recovery', JSON.stringify(codes.map((c) => hashCode(normalizeRecovery(c)))));
  return codes;
}

/* ---------- Configuração (no painel) ---------- */
async function startSetup(db) {
  if (!config.sessionSecretFromEnv) {
    throw new HttpError(400, 'Defina primeiro um SESSION_SECRET fixo no .env (a chave do autenticador é cifrada com ele).');
  }
  if (await isEnabled(db)) throw new HttpError(409, 'A verificação em dois passos já está ativa.');
  const secret = crypto.randomBytes(20);
  await setSetting(db, 'totp_pending', encrypt(secret));
  const b32 = base32Encode(secret);
  const issuer = config.shopName;
  const url = `otpauth://totp/${encodeURIComponent(`${issuer}:barbeiro`)}?secret=${b32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=30`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#002102', light: '#ffffff' } });
  return {
    secret: b32.match(/.{1,4}/g).join(' '),
    otpauthUrl: url,
    qr: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
  };
}

/** Confirma a configuração com o primeiro código da app. Devolve os códigos de recuperação. */
async function confirmSetup(db, code) {
  const enc = await getSetting(db, 'totp_pending');
  if (!enc) throw new HttpError(400, 'Comece por carregar em "Ativar".');
  const secret = decrypt(enc);
  const step = matchTotp(secret, String(code || '').replace(/\s/g, ''));
  if (step === null) throw new HttpError(400, 'Código incorreto. Confirme que a hora do telemóvel está certa e tente o código atual.', { fields: { code: 'Incorreto.' } });
  return db.tx(async (t) => {
    await setSetting(t, 'totp_secret', enc);
    await setSetting(t, 'totp_pending', null);
    await setSetting(t, 'totp_last_step', step);
    const codes = await generateRecoveryCodes(t);
    await bumpTrustEpoch(t);
    return codes;
  });
}

/**
 * Verifica um código de 6 dígitos ou um código de recuperação (que fica gasto).
 * Corre numa transação: o mesmo código nunca é aceite duas vezes, nem em pedidos simultâneos.
 * @returns {'totp'|'recovery'|null}
 */
async function verifyCode(db, input) {
  const raw = String(input || '').trim();
  const digits = raw.replace(/\s/g, '');
  return db.tx(async (t) => {
    const secret = await getSecret(t);
    if (!secret) return null;
    if (/^\d{6}$/.test(digits)) {
      const step = matchTotp(secret, digits, { lastStep: Number((await getSetting(t, 'totp_last_step')) || -1) });
      if (step === null) return null;
      await setSetting(t, 'totp_last_step', step);
      return 'totp';
    }
    const rec = normalizeRecovery(raw);
    if (!/^[a-z2-9]{10}$/.test(rec)) return null;
    const list = JSON.parse((await getSetting(t, 'totp_recovery')) || '[]');
    const idx = list.indexOf(hashCode(rec));
    if (idx < 0) return null;
    list.splice(idx, 1);
    await setSetting(t, 'totp_recovery', JSON.stringify(list));
    console.warn(`[2FA] Código de recuperação usado (restam ${list.length}).`);
    return 'recovery';
  });
}

async function disable(db) {
  await db.tx(async (t) => {
    for (const k of ['totp_secret', 'totp_pending', 'totp_last_step', 'totp_recovery']) await setSetting(t, k, null);
    await bumpTrustEpoch(t);
  });
}

async function regenerateRecovery(db, code) {
  if (!(await verifyCode(db, code))) throw new HttpError(400, 'Código incorreto.', { fields: { code: 'Incorreto.' } });
  return generateRecoveryCodes(db);
}

/* ---------- Cookies assinados: login pendente e dispositivo lembrado ---------- */
const sign = (s) => crypto.createHmac('sha256', config.sessionSecret).update(s).digest('base64url');
const sigOk = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Depois da palavra-passe certa: prova de 5 minutos de que falta só o código. */
function makePendingToken() {
  const exp = clock.now().getTime() + PENDING_MINUTES * 60e3;
  const nonce = crypto.randomBytes(12).toString('base64url');
  return { value: `${exp}.${nonce}.${sign(`2fa-pending:${exp}:${nonce}`)}`, expires: new Date(exp) };
}

function checkPendingToken(value) {
  const [exp, nonce, sig] = String(value || '').split('.');
  if (!exp || !nonce || !sig || Number(exp) < clock.now().getTime()) return false;
  return sigOk(sig, sign(`2fa-pending:${exp}:${nonce}`));
}

async function makeTrustToken(db) {
  const exp = clock.now().getTime() + TRUST_DAYS * 24 * 3600e3;
  const epoch = (await getSetting(db, 'trust_epoch')) || '0';
  return { value: `${exp}.${sign(`2fa-trust:${exp}:${epoch}`)}`, expires: new Date(exp) };
}

async function isTrusted(db, value) {
  const [exp, sig] = String(value || '').split('.');
  if (!exp || !sig || Number(exp) < clock.now().getTime()) return false;
  return sigOk(sig, sign(`2fa-trust:${exp}:${(await getSetting(db, 'trust_epoch')) || '0'}`));
}

module.exports = {
  base32Encode, base32Decode, hotp, totp, matchTotp,
  isEnabled, status, startSetup, confirmSetup, verifyCode, disable, regenerateRecovery, bumpTrustEpoch,
  makePendingToken, checkPendingToken, makeTrustToken, isTrusted, TRUST_DAYS,
};
