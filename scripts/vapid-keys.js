'use strict';
// Gera o par de chaves VAPID para as notificações da app (Web Push). Faça isto UMA vez:
// se trocar as chaves, os telemóveis já registados deixam de receber e têm de voltar a ativar.
const webpush = require('web-push');

const { publicKey, privateKey } = webpush.generateVAPIDKeys();
console.log('\nCopie estas linhas para o ficheiro .env:\n');
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log('VAPID_SUBJECT=mailto:o-seu-email@exemplo.pt\n');
console.log('Guarde a chave privada em segredo (nunca a publique).\n');
