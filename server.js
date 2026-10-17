'use strict';
// Servidor local (npm start): Express + tarefas agendadas com node-cron.
// No Netlify, o mesmo código corre em netlify/functions/ (api.js e tarefas agendadas).
const cron = require('node-cron');
const { config } = require('./src/config');
const { createApp } = require('./src/app');
const { runReviewJob } = require('./src/jobs/reviewEmail');
const { runReminderJob } = require('./src/jobs/reminderEmail');
const { bootstrap, maintenance } = require('./src/bootstrap');

(async () => {
  let db;
  try {
    db = await bootstrap();
  } catch (e) {
    console.error(`[arranque] ${e.message}`);
    console.error('[segurança] O servidor não arrancou.');
    process.exit(1);
  }

  const app = createApp({ db });
  const server = app.listen(config.port, () => {
    console.log(`${config.shopName}: servidor a correr em ${config.baseUrl} (porta ${config.port}, fuso ${config.TZ}, ${config.env}, BD ${config.dbLabel})`);
  });

  // Envia os pedidos de review pendentes (também os que ficaram para trás enquanto o servidor esteve em baixo).
  // E os lembretes por email antes das marcações.
  const tick = () => Promise.all([
    runReviewJob({ db }).catch((e) => console.error('[review] Erro no job:', e)),
    runReminderJob({ db }).catch((e) => console.error('[lembrete] Erro no job:', e)),
  ]);
  tick();
  const reviewTask = cron.schedule('* * * * *', tick, { timezone: config.TZ, noOverlap: true });
  const clean = () => maintenance(db).catch((e) => console.error('[limpeza] Erro:', e));
  clean();
  const cleanupTask = cron.schedule('17 * * * *', clean, { timezone: config.TZ });

  function shutdown(signal) {
    console.log(`${signal} recebido: a encerrar…`);
    reviewTask.stop();
    cleanupTask.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
})();
