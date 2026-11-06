'use strict';
// Avaliações mostradas na página inicial: o barbeiro escolhe e copia as do Google que quer mostrar.
const { HttpError, cleanText, toInt } = require('../lib/validate');

function present(r) {
  return { id: r.id, author: r.author, rating: r.rating, text: r.text };
}

function validate(body = {}) {
  const errors = {};
  const author = cleanText(body.author, 60);
  if (author.length < 2) errors.author = 'Indique o nome de quem escreveu (pelo menos 2 letras).';
  const rating = toInt(body.rating);
  if (!rating || rating < 1 || rating > 5) errors.rating = 'Escolha de 1 a 5 estrelas.';
  const text = cleanText(body.text, 600);
  if (text.length < 5) errors.text = 'Escreva o texto da avaliação.';
  if (Object.keys(errors).length) throw new HttpError(400, Object.values(errors)[0], { fields: errors });
  return { author, rating, text };
}

async function listReviews(db) {
  return (await db.all('SELECT * FROM reviews ORDER BY sort_order, id')).map(present);
}

async function createReview(db, body) {
  const r = validate(body);
  const order = (await db.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM reviews')).n;
  const info = await db.run('INSERT INTO reviews (author, rating, text, sort_order, created_at) VALUES (?, ?, ?, ?, ?)',
    r.author, r.rating, r.text, order, new Date().toISOString());
  return present(await db.get('SELECT * FROM reviews WHERE id = ?', info.lastInsertRowid));
}

async function updateReview(db, id, body) {
  const r = validate(body);
  const res = await db.run('UPDATE reviews SET author = ?, rating = ?, text = ? WHERE id = ?', r.author, r.rating, r.text, id);
  if (!res.changes) throw new HttpError(404, 'Avaliação não encontrada.');
  return present(await db.get('SELECT * FROM reviews WHERE id = ?', id));
}

async function deleteReview(db, id) {
  const res = await db.run('DELETE FROM reviews WHERE id = ?', id);
  if (!res.changes) throw new HttpError(404, 'Avaliação não encontrada.');
  return { ok: true };
}

async function reorderReviews(db, ids) {
  if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'Ordem inválida.');
  await db.tx(async (t) => {
    for (const [i, id] of ids.entries()) await t.run('UPDATE reviews SET sort_order = ? WHERE id = ?', i, toInt(id));
  });
  return listReviews(db);
}

module.exports = { listReviews, createReview, updateReview, deleteReview, reorderReviews };
