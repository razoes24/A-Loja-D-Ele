'use strict';
// Gera o hash bcrypt da palavra-passe do barbeiro para pôr em ADMIN_PASSWORD_HASH no .env.
// Uso: npm run hash-password            (pede a palavra-passe)
//      npm run hash-password -- "segredo"
const readline = require('node:readline');
const bcrypt = require('bcryptjs');

async function ask() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question('Nova palavra-passe do barbeiro: ', (a) => { rl.close(); resolve(a); }));
}

(async () => {
  const pw = process.argv[2] || (await ask());
  if (!pw || pw.length < 10) {
    console.error('A palavra-passe deve ter pelo menos 10 caracteres (recomendado: uma frase com 3-4 palavras).');
    process.exit(1);
  }
  const hash = await bcrypt.hash(pw, 12);
  console.log('\nCopie esta linha para o ficheiro .env (as aspas simples são importantes por causa dos "$"):\n');
  console.log(`ADMIN_PASSWORD_HASH='${hash}'\n`);
})();
