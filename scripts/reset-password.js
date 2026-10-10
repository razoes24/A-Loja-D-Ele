'use strict';
// Recuperação: define uma palavra-passe nova para o barbeiro diretamente na base de dados e
// termina todas as sessões. Use-o no servidor se a palavra-passe for esquecida.
// Uso: npm run reset-password            (pede a palavra-passe)
//      npm run reset-password -- "nova frase secreta"
const readline = require('node:readline');
const { config } = require('../src/config');
const { openDb } = require('../src/db');
const auth = require('../src/services/auth');

async function ask() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question('Nova palavra-passe do barbeiro: ', (a) => { rl.close(); resolve(a); }));
}

(async () => {
  const pw = process.argv[2] || (await ask());
  try {
    auth.validateNewPassword(pw);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const db = await openDb(config.dbUrl, { authToken: config.dbAuthToken });
  await auth.setPassword(db, pw);
  db.close();
  console.log('Palavra-passe alterada. Todas as sessões foram terminadas: entre de novo com a nova palavra-passe.');
  console.log('(Se o servidor estiver a correr, não é preciso reiniciá-lo.)');
})();
