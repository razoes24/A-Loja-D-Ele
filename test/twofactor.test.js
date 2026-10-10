'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { openDb } = require('../src/db');
const { tempDbFile } = require('./helpers');
const tf = require('../src/services/twofactor');
const clock = require('../src/lib/clock');

test('TOTP: vetores oficiais do RFC 6238 (SHA-1) — igual ao Google Authenticator', async () => {
  const secret = Buffer.from('12345678901234567890');
  // [tempo em segundos, código de 8 dígitos do RFC]
  for (const [t, code8] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037']]) {
    assert.equal(tf.totp(secret, t * 1000, 8), code8, `t=${t}`);
    assert.equal(tf.totp(secret, t * 1000), code8.slice(2), `t=${t} (6 dígitos)`);
  }
});

test('base32 ida e volta (formato das apps autenticadoras)', async () => {
  for (let i = 0; i < 20; i++) {
    const buf = crypto.randomBytes(20);
    assert.deepEqual(tf.base32Decode(tf.base32Encode(buf)), buf);
  }
  assert.equal(tf.base32Encode(Buffer.from('12345678901234567890')), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
});

test('aceita ±30 s de diferença de relógio, rejeita códigos antigos e repetidos', async () => {
  const s = crypto.randomBytes(20);
  const t = 1_800_000_000_000;
  assert.notEqual(tf.matchTotp(s, tf.totp(s, t), { timeMs: t }), null);
  assert.notEqual(tf.matchTotp(s, tf.totp(s, t - 30e3), { timeMs: t }), null, '30 s atrasado');
  assert.notEqual(tf.matchTotp(s, tf.totp(s, t + 30e3), { timeMs: t }), null, '30 s adiantado');
  assert.equal(tf.matchTotp(s, tf.totp(s, t - 90e3), { timeMs: t }), null, '90 s: expirado');
  const step = tf.matchTotp(s, tf.totp(s, t), { timeMs: t });
  assert.equal(tf.matchTotp(s, tf.totp(s, t), { timeMs: t, lastStep: step }), null, 'mesmo código não serve 2 vezes');
  assert.equal(tf.matchTotp(s, 'abcdef', { timeMs: t }), null);
});

async function enable(db, t) {
  clock.setClock(new Date(t));
  const setup = await tf.startSetup(db);
  const secret = tf.base32Decode(setup.secret);
  const codes = await tf.confirmSetup(db, tf.totp(secret, t));
  return { setup, secret, codes };
}

test('ativar: QR, chave cifrada na BD, códigos de recuperação de uso único', async () => {
  const db = await openDb(tempDbFile());
  const t = 1_800_000_000_000;
  try {
    const { setup, secret, codes } = await enable(db, t);
    assert.match(setup.qr, /^data:image\/svg\+xml;base64,/);
    assert.match(setup.otpauthUrl, /^otpauth:\/\/totp\/.+secret=[A-Z2-7]+&issuer=/);
    const stored = (await db.get("SELECT value FROM settings WHERE key = 'totp_secret'")).value;
    assert.ok(!stored.includes(tf.base32Encode(secret)) && !stored.includes(secret.toString('hex')), 'chave não fica em claro');
    assert.equal(codes.length, 10);
    assert.equal((await tf.status(db)).enabled, true);

    // código da app: uma vez só
    clock.setClock(new Date(t + 60e3));
    const c = tf.totp(secret, t + 60e3);
    assert.equal(await tf.verifyCode(db, c), 'totp');
    assert.equal(await tf.verifyCode(db, c), null, 'repetição bloqueada');
    // códigos de recuperação: maiúsculas/espaços tolerados, gastos depois de usados
    assert.equal(await tf.verifyCode(db, ` ${codes[0].toUpperCase()} `), 'recovery');
    assert.equal(await tf.verifyCode(db, codes[0]), null);
    assert.equal((await tf.status(db)).recoveryLeft, 9);
    assert.equal(await tf.verifyCode(db, 'aaaaa-bbbbb'), null);

    await tf.disable(db);
    assert.equal((await tf.status(db)).enabled, false);
  } finally { clock.resetClock(); }
});

test('confirmar a ativação com código errado não ativa', async () => {
  const db = await openDb(tempDbFile());
  await tf.startSetup(db);
  await assert.rejects(async () => await tf.confirmSetup(db, '000000'), (e) => e.status === 400);
  assert.equal(await tf.isEnabled(db), false);
});

test('"lembrar dispositivo": válido 30 dias, invalidado ao mudar a época (palavra-passe, sessões, 2FA)', async () => {
  const db = await openDb(tempDbFile());
  const t = 1_800_000_000_000;
  try {
    clock.setClock(new Date(t));
    const tok = await tf.makeTrustToken(db);
    assert.equal(await tf.isTrusted(db, tok.value), true);
    assert.equal(await tf.isTrusted(db, tok.value.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))), false, 'assinatura adulterada');
    assert.equal(await tf.isTrusted(db, `${t + 99e9}.${tok.value.split('.')[1]}`), false, 'prazo adulterado');
    await tf.bumpTrustEpoch(db);
    assert.equal(await tf.isTrusted(db, tok.value), false);
    const tok2 = await tf.makeTrustToken(db);
    clock.setClock(new Date(t + 31 * 24 * 3600e3));
    assert.equal(await tf.isTrusted(db, tok2.value), false, 'expirou ao fim de 30 dias');
  } finally { clock.resetClock(); }
});

test('login pendente: dura 5 minutos e não pode ser forjado', async () => {
  const t = 1_800_000_000_000;
  try {
    clock.setClock(new Date(t));
    const p = tf.makePendingToken();
    assert.equal(tf.checkPendingToken(p.value), true);
    assert.equal(tf.checkPendingToken('123.abc.def'), false);
    assert.equal(tf.checkPendingToken(undefined), false);
    clock.setClock(new Date(t + 6 * 60e3));
    assert.equal(tf.checkPendingToken(p.value), false);
  } finally { clock.resetClock(); }
});
