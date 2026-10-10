'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const session = require('../src/lib/session');
const { config, productionProblems } = require('../src/config');
const { openDb } = require('../src/db');
const { tempDbFile } = require('./helpers');

test('mudar a palavra-passe termina todas as sessões abertas', async () => {
  const db = await openDb(tempDbFile());
  const original = config.adminPasswordHash;
  try {
    config.adminPasswordHash = '$2b$12$hashantigo';
    assert.equal(await session.invalidateSessionsIfPasswordChanged(db), false, 'primeiro arranque: só regista');
    const s = await session.createSession(db);
    assert.ok(await session.getSession(db, s.token));
    assert.equal(await session.invalidateSessionsIfPasswordChanged(db), false, 'mesma palavra-passe: mantém sessões');
    assert.ok(await session.getSession(db, s.token));
    config.adminPasswordHash = '$2b$12$hashnovo';
    assert.equal(await session.invalidateSessionsIfPasswordChanged(db), true);
    assert.equal(await session.getSession(db, s.token), null, 'sessão antiga deixou de valer');
  } finally {
    config.adminPasswordHash = original;
  }
});

test('em produção, configurações inseguras impedem o arranque', async () => {
  const base = { isProduction: true, baseUrl: 'https://alojadele.pt', adminPasswordHash: '$2b$12$abc' };
  assert.deepEqual(productionProblems(base, 'x'.repeat(64)), []);
  assert.equal(productionProblems({ ...base, baseUrl: 'http://alojadele.pt' }, 'x'.repeat(64)).length, 1);
  assert.equal(productionProblems(base, 'curto').length, 1);
  assert.equal(productionProblems({ ...base, adminPasswordHash: '' }, 'x'.repeat(64)).length, 1);
  assert.deepEqual(productionProblems({ ...base, isProduction: false, baseUrl: 'http://localhost' }, ''), [], 'em desenvolvimento não bloqueia');
});

test('sessões: tokens inválidos, comparação em tempo constante', async () => {
  const db = await openDb(tempDbFile());
  for (const t of [undefined, null, '', 'curto', 'x'.repeat(500), { a: 1 }]) assert.equal(await session.getSession(db, t), null);
  assert.equal(session.safeEqual('abc', 'abc'), true);
  assert.equal(session.safeEqual('abc', 'abd'), false);
  assert.equal(session.safeEqual('abc', undefined), false);
});
