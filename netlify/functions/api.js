'use strict';
// Função do Netlify que corre a API (o mesmo servidor Express de server.js).
// As páginas, imagens e tipos de letra são servidos diretamente pela rede do Netlify (pasta dist/);
// só os pedidos dinâmicos chegam aqui, através das regras em dist/_redirects.
process.env.NETLIFY = process.env.NETLIFY || 'true';
process.env.NODE_ENV = process.env.NODE_ENV || 'production';

const serverless = require('serverless-http');
const { bootstrap } = require('../../src/bootstrap');
const { createApp } = require('../../src/app');

const PREFIX = '/.netlify/functions/api';

// A ligação à BD e a app ficam guardadas entre pedidos enquanto a função estiver "quente".
let ready = null;
function getHandler() {
  if (!ready) {
    ready = bootstrap({ warn: false })
      .then((db) => serverless(createApp({ db }), { binary: ['application/octet-stream'] }))
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}

exports.handler = async (event, context) => {
  // As regras de _redirects apontam para /.netlify/functions/api/<caminho original>
  for (const key of ['path', 'rawUrl']) {
    if (typeof event[key] === 'string' && event[key].includes(PREFIX)) event[key] = event[key].replace(PREFIX, '') || '/';
  }
  context.callbackWaitsForEmptyEventLoop = false;
  try {
    const handler = await getHandler();
    return await handler(event, context);
  } catch (e) {
    console.error('[netlify] Falha ao arrancar a função:', e);
    return {
      statusCode: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      body: JSON.stringify({ error: 'Serviço temporariamente indisponível. Tente de novo dentro de momentos.' }),
    };
  }
};
