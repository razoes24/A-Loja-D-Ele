'use strict';
// Função agendada do Netlify (ver netlify.toml): pedidos de avaliação por email e limpezas.
// No servidor normal (server.js) isto é feito pelo node-cron.
process.env.NETLIFY = process.env.NETLIFY || 'true';
process.env.NODE_ENV = process.env.NODE_ENV || 'production';

const { bootstrap, maintenance } = require('../../src/bootstrap');
const { runReviewJob } = require('../../src/jobs/reviewEmail');

let dbPromise = null;

exports.handler = async () => {
  try {
    if (!dbPromise) dbPromise = bootstrap({ warn: false }).catch((e) => { dbPromise = null; throw e; });
    const db = await dbPromise;
    // Lotes pequenos: cada execução tem de terminar dentro do limite de tempo das funções (10 s)
    const result = await runReviewJob({ db, batchSize: 10 });
    await maintenance(db);
    console.log('[tarefas] Concluído:', JSON.stringify(result));
    return { statusCode: 200, body: 'ok' };
  } catch (e) {
    console.error('[tarefas] Erro:', e);
    return { statusCode: 500, body: 'erro' };
  }
};
