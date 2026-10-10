'use strict';
// A função do Netlify (netlify/functions/api.js) com pedidos no formato que o Netlify envia.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

// Variáveis definidas ANTES de carregar qualquer módulo da app (a configuração é lida uma vez)
process.env.NETLIFY = 'true';
process.env.NODE_ENV = 'test';
process.env.BASE_URL = 'https://exemplo.pt';
process.env.DATABASE_URL = '';
process.env.DB_FILE = path.join(os.tmpdir(), `barbearia-netlify-${process.pid}-${Date.now()}.db`);
const { handler } = require('../netlify/functions/api');

const ORIGIN = 'https://exemplo.pt';
function event(method, path, { headers = {}, body, query = {} } = {}) {
  return {
    httpMethod: method, path, headers: { host: 'exemplo.pt', 'x-forwarded-proto': 'https', ...headers },
    queryStringParameters: query, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  };
}
const call = async (...a) => {
  const r = await handler(event(...a), {});
  return { ...r, json: () => JSON.parse(r.body) };
};

test('netlify: caminho reescrito pela regra (/.netlify/functions/api/api/…) e caminho original', async () => {
  for (const p of ['/.netlify/functions/api/api/services', '/api/services']) {
    const r = await call('GET', p);
    assert.equal(r.statusCode, 200, p);
    assert.ok(r.json().services.length >= 6, p);
    assert.match(r.headers['content-security-policy'] || r.multiValueHeaders?.['content-security-policy']?.[0] || '', /default-src 'self'/);
  }
  const priv = await call('GET', '/.netlify/functions/api/privacidade');
  assert.equal(priv.statusCode, 200);
  assert.match(priv.body, /Privacidade/i);
  assert.equal((await call('GET', '/.netlify/functions/api/api/nada')).statusCode, 404);
});

test('netlify: limites de login usam o IP real (x-nf-client-connection-ip), não o X-Forwarded-For falsificável', async () => {
  let last;
  for (let i = 0; i < 11; i++) {
    last = await call('POST', '/.netlify/functions/api/api/admin/login', {
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-nf-client-connection-ip': '203.0.113.7', 'x-forwarded-for': `198.51.100.${i}` },
      body: { password: 'errada-errada' },
    });
  }
  assert.equal(last.statusCode, 429);
  // Outro IP real continua a poder tentar
  const other = await call('POST', '/api/admin/login', {
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-nf-client-connection-ip': '203.0.113.8' },
    body: { password: 'errada-errada' },
  });
  assert.equal(other.statusCode, 401);
});

test('netlify: pedidos de outra origem continuam a ser recusados', async () => {
  const r = await call('POST', '/api/bookings', {
    headers: { origin: 'https://atacante.example', 'content-type': 'application/json', 'x-nf-client-connection-ip': '203.0.113.9' },
    body: {},
  });
  assert.equal(r.statusCode, 403);
});

test('netlify: em produção recusa arrancar com uma BD local (tem de ser Turso)', () => {
  const { productionProblems, config } = require('../src/config');
  const probs = productionProblems({ ...config, isProduction: true, serverless: true, dbUrl: '/tmp/x.db', baseUrl: 'https://x.pt' }, 'x'.repeat(40), '$2b$hash');
  assert.ok(probs.some((p) => /DATABASE_URL/.test(p)));
  assert.equal(productionProblems({ ...config, isProduction: true, serverless: true, dbUrl: 'libsql://x.turso.io', baseUrl: 'https://x.pt' }, 'x'.repeat(40), '$2b$hash').length, 0);
});
