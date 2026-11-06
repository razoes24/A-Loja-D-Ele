'use strict';
// Fotos da página de apresentação que o barbeiro pode trocar nas Definições (por agora só a do topo).
// Ficam na BD, como as dos produtos (as funções do Netlify não guardam ficheiros).
const { HttpError } = require('../lib/validate');
const { parsePhoto } = require('./products');

const SLOTS = ['hero'];

function assertSlot(slot) {
  if (!SLOTS.includes(slot)) throw new HttpError(404, 'Foto desconhecida.');
}

/** Endereço da foto trocada pelo barbeiro (com a versão, para poder ficar em cache), ou null se é a original. */
async function photoUrls(db) {
  const rows = await db.all('SELECT slot, version FROM site_photos');
  const out = {};
  for (const s of SLOTS) {
    const r = rows.find((x) => x.slot === s);
    out[s] = r ? `/api/site-photo/${s}?v=${r.version}` : null;
  }
  return out;
}

async function getPhoto(db, slot) {
  assertSlot(slot);
  const r = await db.get('SELECT type, data FROM site_photos WHERE slot = ?', slot);
  return r ? { type: r.type, body: Buffer.from(r.data, 'base64') } : null;
}

async function setPhoto(db, slot, dataUrl) {
  assertSlot(slot);
  const photo = parsePhoto(dataUrl);
  await db.run(
    `INSERT INTO site_photos (slot, type, data, version) VALUES (?, ?, ?, ?)
     ON CONFLICT(slot) DO UPDATE SET type = excluded.type, data = excluded.data, version = excluded.version`,
    slot, photo.type, photo.data, Date.now()
  );
  return photoUrls(db);
}

/** Volta à foto original do site. */
async function resetPhoto(db, slot) {
  assertSlot(slot);
  await db.run('DELETE FROM site_photos WHERE slot = ?', slot);
  return photoUrls(db);
}

module.exports = { photoUrls, getPhoto, setPhoto, resetPhoto, SLOTS };
