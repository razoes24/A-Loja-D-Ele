'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { config } = require('../src/config');
const { openDb } = require('../src/db');
const { tempDbFile } = require('./helpers');
const auth = require('../src/services/auth');
const session = require('../src/lib/session');

async function withEnvHash(hash, fn) {
  const original = config.adminPasswordHash;
  config.adminPasswordHash = hash;
  return Promise.resolve(fn()).finally(() => { config.adminPasswordHash = original; });
}

test('usa o hash do .env até a palavra-passe ser mudada; depois o da BD', async () => withEnvHash(bcrypt.hashSync('palavra-do-env', 4), async () => {
  const db = await openDb(tempDbFile());
  assert.equal(await auth.verifyPassword(db, 'palavra-do-env'), true);
  await auth.setPassword(db, 'frase nova bem longa');
  assert.equal(await auth.verifyPassword(db, 'palavra-do-env'), false, 'a antiga deixa de funcionar');
  assert.equal(await auth.verifyPassword(db, 'frase nova bem longa'), true);
  const stored = (await db.get("SELECT value FROM settings WHERE key = 'admin_password_hash'")).value;
  assert.match(stored, /^\$2[aby]\$12\$/, 'guardada como hash bcrypt, nunca em claro');
  assert.ok(!stored.includes('frase'));
}));

test('mudar a palavra-passe exige a atual e termina as outras sessões (mantém a atual)', async () => withEnvHash(bcrypt.hashSync('palavra-atual-123', 4), async () => {
  const db = await openDb(tempDbFile());
  const mine = await session.createSession(db);
  const other1 = await session.createSession(db);
  const other2 = await session.createSession(db);
  await assert.rejects(auth.changePassword(db, { current: 'errada', next: 'outra frase longa' }, { keepToken: mine.token }), (e) => e.status === 400 && /atual está incorreta/.test(e.message));
  assert.ok(await session.getSession(db, other1.token), 'falhou: nada muda');
  await auth.changePassword(db, { current: 'palavra-atual-123', next: 'outra frase longa' }, { keepToken: mine.token });
  assert.ok(await session.getSession(db, mine.token), 'a sessão de quem mudou continua');
  assert.equal(await session.getSession(db, other1.token), null);
  assert.equal(await session.getSession(db, other2.token), null);
  // Reiniciar o servidor não deve terminar a sessão mantida
  assert.equal(await session.invalidateSessionsIfPasswordChanged(db, await auth.getAdminHash(db)), false);
  assert.ok(await session.getSession(db, mine.token));
}));

test('regras da nova palavra-passe', async () => {
  const bad = ['curta', '', 'aaaaaaaaaaaa', '1234567890abc', 'x'.repeat(201), undefined, 12345678901];
  for (const p of bad) assert.throws(() => auth.validateNewPassword(p), (e) => e.status === 400, String(p));
  assert.throws(() => auth.validateNewPassword('igual igual igual', 'igual igual igual'), /diferente/);
  assert.doesNotThrow(() => auth.validateNewPassword('tesoura verde em lisboa'));
});

test('terminar sessões nos outros dispositivos', async () => {
  const db = await openDb(tempDbFile());
  const a = await session.createSession(db);
  const b = await session.createSession(db);
  assert.equal(await session.destroyAllSessions(db, { except: a.token }), 1);
  assert.ok(await session.getSession(db, a.token));
  assert.equal(await session.getSession(db, b.token), null);
});
