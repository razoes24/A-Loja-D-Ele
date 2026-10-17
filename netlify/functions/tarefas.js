'use strict';
// Função agendada do Netlify (ver netlify.toml): lembretes e pedidos de avaliação por email, e limpezas.
// No servidor normal (server.js) isto é feito pelo node-cron.
process.env.NETLIFY = process.env.NETLIFY || 'true';
process.env.NODE_ENV = process.env.NODE_ENV || 'production';

const { bootstrap, maintenance } = require('../../src/bootstrap');
const { runReviewJob } = require('../../src/jobs/reviewEmail');
const { runReminderJob } = require('../../src/jobs/reminderEmail');

let dbPromise = null;

exports.handler = async () => {
  try {
    if (!dbPromise) dbPromise = bootstrap({ warn: false }).catch((e) => { dbPromise = null; throw e; });
    const db = await dbPromise;
    // Lotes pequenos: cada execução tem de terminar dentro do limite de tempo das funções (10 s)
    const reminders = await runReminderJob({ db, batchSize: 10 });
    const result = await runReviewJob({ db, batchSize: 10 });
    await maintenance(db);
    console.log('[tarefas] Concluído:', JSON.stringify({ lembretes: reminders, avaliacoes: result }));
    return { statusCode: 200, body: 'ok' };
  } catch (e) {
    console.error('[tarefas] Erro:', e);
    return { statusCode: 500, body: 'erro' };
  }
};
