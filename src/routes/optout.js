'use strict';
// Opt-out dos emails de pedido de review. O GET só mostra uma página com botão (os clientes de
// email por vezes abrem os links automaticamente); a exclusão acontece no POST.
const express = require('express');
const { esc, page } = require('../lib/simplePage');

const router = express.Router();

async function findByToken(db, token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 64) return null;
  return await db.get('SELECT id, customer_email FROM bookings WHERE optout_token = ?', token);
}

router.get('/optout', async (req, res) => {
  const row = await findByToken(req.app.locals.db, req.query.token);
  res.set('Cache-Control', 'no-store');
  if (!row || !row.customer_email) {
    return res.status(404).send(page('Link inválido', '<p>Este link já não é válido. Se precisar de ajuda, contacte a barbearia.</p>'));
  }
  res.send(page('Deixar de receber pedidos de avaliação', `
    <p>Ao confirmar, deixamos de enviar pedidos de avaliação para o seu email. As suas marcações não são afetadas.</p>
    <form method="post" action="/optout"><input type="hidden" name="token" value="${esc(req.query.token)}">
    <button class="btn btn-primary" type="submit">Confirmar</button></form>`));
});

router.post('/optout', async (req, res) => {
  const db = req.app.locals.db;
  const token = (req.body && req.body.token) || req.query.token;
  const row = await findByToken(db, token);
  if (!row || !row.customer_email) {
    return res.status(404).send(page('Link inválido', '<p>Este link já não é válido.</p>'));
  }
  await db.tx(async (t) => {
    await t.run('INSERT OR IGNORE INTO email_optouts (email) VALUES (?)', row.customer_email);
    await t.run(`UPDATE bookings SET review_email_sent = -1, review_email_status = 'optout'
                WHERE customer_email = ? AND review_email_sent = 0`, row.customer_email);
  });
  console.log(`[opt-out] Email excluído dos pedidos de review (marcação #${row.id})`);
  res.send(page('Pedido registado', '<p>Pronto: não voltará a receber pedidos de avaliação da nossa parte. Obrigado!</p>'));
});

module.exports = router;
