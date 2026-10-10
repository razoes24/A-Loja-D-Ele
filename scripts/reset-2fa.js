'use strict';
// Recuperação: desliga a verificação em dois passos (ex.: telemóvel perdido e sem códigos de
// recuperação). Só quem tem acesso ao servidor/BD o pode fazer. Depois, entre só com a palavra-passe
// e volte a ativar a 2FA em Definições → Conta e segurança.
const { config } = require('../src/config');
const { openDb } = require('../src/db');
const twofactor = require('../src/services/twofactor');

(async () => {
  const db = await openDb(config.dbUrl, { authToken: config.dbAuthToken });
  if (!(await twofactor.isEnabled(db))) {
    console.log('A verificação em dois passos não está ativa.');
  } else {
    await twofactor.disable(db);
    console.log('Verificação em dois passos desativada. Entre só com a palavra-passe e volte a ativá-la em Definições → Conta e segurança.');
  }
  db.close();
})();
