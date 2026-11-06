'use strict';
// Loja de produtos: o barbeiro gere os produtos (foto, descrição, preço e preço antes do desconto)
// e os clientes reservam para levantar e pagar na loja.
const { HttpError, cleanText, toInt, normalizeName, normalizePhone, normalizeEmail } = require('../lib/validate');
const { formatPrice } = require('./bookings');
const { parsePriceToCents } = require('./admin');
const time = require('../lib/time');

const PHOTO_MAX_BYTES = 900 * 1024; // a gestão reduz a foto antes de a enviar (máx. ~1000 px)
const PHOTO_TYPES = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' };
const MAX_QTY = 10;
const MAX_PHOTOS = 6;
const LOW_STOCK = 3; // "Restam N" aparece ao cliente a partir daqui
const MAX_STOCK = 9999;
const MAX_LINES = 20;
const MAX_OPEN_PER_PHONE = 3;

/** photos: [{ id, version }] pela ordem; a primeira é a principal. */
function presentProduct(p, { admin = false, photos = [] } = {}) {
  const discounted = p.original_price_cents != null && p.original_price_cents > p.price_cents;
  // A versão no endereço muda quando a foto muda: o browser pode guardar a foto em cache para sempre
  const urls = photos.map((ph) => `/api/products/${p.id}/photos/${ph.id}?v=${ph.version}`);
  const out = {
    id: p.id, name: p.name, description: p.description || '',
    priceCents: p.price_cents, priceLabel: formatPrice(p.price_cents),
    originalPriceCents: discounted ? p.original_price_cents : null,
    originalPriceLabel: discounted ? formatPrice(p.original_price_cents) : null,
    discountPercent: discounted ? Math.round((1 - p.price_cents / p.original_price_cents) * 100) : null,
    photoUrl: urls[0] || null,
    photos: urls,
    // Stock: null = sem limite. O cliente só vê "esgotado" e "restam N" (quando são poucas); o barbeiro vê o número.
    soldOut: p.stock != null && p.stock <= 0,
    lowStock: p.stock != null && p.stock > 0 && p.stock <= LOW_STOCK ? p.stock : null,
    maxQty: p.stock == null ? MAX_QTY : Math.max(0, Math.min(MAX_QTY, p.stock)),
  };
  if (admin) {
    Object.assign(out, {
      active: !!p.active, sortOrder: p.sort_order, stock: p.stock == null ? null : p.stock,
      photoItems: photos.map((ph, i) => ({ id: ph.id, url: urls[i] })),
    });
  }
  return out;
}

/** Fotos de vários produtos de uma vez: Map(productId -> [{ id, version }]) */
async function photosByProduct(db, ids = null) {
  const rows = await db.all(
    `SELECT id, product_id, version FROM product_photos ${ids ? `WHERE product_id IN (${ids.map(() => '?').join(',')})` : ''}
     ORDER BY product_id, sort_order, id`, ...(ids || [])
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.product_id)) map.set(r.product_id, []);
    map.get(r.product_id).push({ id: r.id, version: r.version });
  }
  return map;
}

async function listProducts(db, { includeInactive = false } = {}) {
  const rows = await db.all(
    `SELECT id, name, description, price_cents, original_price_cents, active, sort_order, stock FROM products
     ${includeInactive ? '' : 'WHERE active = 1'} ORDER BY sort_order, id`
  );
  const photos = await photosByProduct(db);
  return rows.map((p) => presentProduct(p, { admin: includeInactive, photos: photos.get(p.id) || [] }));
}


function validateProduct(body = {}) {
  const errors = {};
  const name = cleanText(body.name, 80);
  if (name.length < 2) errors.name = 'Nome com pelo menos 2 caracteres.';
  const description = cleanText(body.description, 500);
  const price = parsePriceToCents(body.price);
  if (price === null || price <= 0) errors.price = 'Preço inválido (ex.: 12,50).';
  let original = null;
  if (body.originalPrice !== undefined && body.originalPrice !== null && String(body.originalPrice).trim() !== '') {
    original = parsePriceToCents(body.originalPrice);
    if (original === null) errors.originalPrice = 'Preço antes do desconto inválido (ex.: 15,00).';
    else if (price !== null && original <= price) errors.originalPrice = 'O preço antes do desconto tem de ser maior do que o preço atual.';
  }
  // Stock: em branco = sem limite; senão um número inteiro de unidades (0 = esgotado)
  let stock = null;
  if (body.stock !== undefined && body.stock !== null && String(body.stock).trim() !== '') {
    stock = /^\d{1,4}$/.test(String(body.stock).trim()) ? Number(String(body.stock).trim()) : NaN;
    if (!Number.isInteger(stock) || stock < 0 || stock > MAX_STOCK) errors.stock = `Stock: um número entre 0 e ${MAX_STOCK} (ou deixe em branco para não limitar).`;
  }
  if (Object.keys(errors).length) throw new HttpError(400, Object.values(errors)[0], { fields: errors });
  const active = body.active === undefined ? 1 : (body.active === true || body.active === 'true' ? 1 : 0);
  return { name, description: description || null, price, original, active, stock };
}

/** "data:image/webp;base64,…" -> { type, data } (data em base64, já verificado). */
function parsePhoto(dataUrl) {
  const m = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/]+=*)$/.exec(String(dataUrl || ''));
  if (!m) throw new HttpError(400, 'Foto inválida. Use uma imagem JPG, PNG ou WebP.', { fields: { photo: 'Foto inválida.' } });
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length > PHOTO_MAX_BYTES) throw new HttpError(413, 'A foto é demasiado grande.', { fields: { photo: 'Foto demasiado grande.' } });
  // Confirma que o conteúdo é mesmo uma imagem do tipo indicado
  const sig = { 'image/webp': bytes.slice(8, 12).toString('latin1') === 'WEBP', 'image/jpeg': bytes[0] === 0xff && bytes[1] === 0xd8, 'image/png': bytes.slice(1, 4).toString('latin1') === 'PNG' };
  if (!sig[m[1]]) throw new HttpError(400, 'Foto inválida.', { fields: { photo: 'Foto inválida.' } });
  return { type: m[1], data: m[2] };
}

async function getAdminProduct(db, id) {
  const p = await db.get('SELECT * FROM products WHERE id = ?', id);
  if (!p) throw new HttpError(404, 'Produto não encontrado.');
  return presentProduct(p, { admin: true, photos: (await photosByProduct(db, [id])).get(id) || [] });
}

/**
 * Fotos do produto pelo pedido (até 6, a primeira é a principal):
 * - photos: [{ id }] (manter uma foto que já existe) ou [{ data: "data:image/…" }] (foto nova), pela ordem desejada;
 * - photo: "data:image/…" (uma só foto, substitui as que houver); removePhoto: true tira todas;
 * - nada disto: as fotos ficam como estavam.
 */
function photoPlan(body) {
  if (Array.isArray(body.photos)) {
    if (body.photos.length > MAX_PHOTOS) throw new HttpError(400, `Pode ter no máximo ${MAX_PHOTOS} fotos por produto.`, { fields: { photos: 'Demasiadas fotos.' } });
    return body.photos.map((x) => (x && x.data ? { photo: parsePhoto(x.data) } : { id: toInt(x && x.id) }));
  }
  if (body.photo) return [{ photo: parsePhoto(body.photo) }];
  if (body.removePhoto === true) return [];
  return null;
}

async function applyPhotos(t, productId, plan) {
  if (!plan) return;
  const existing = new Set((await t.all('SELECT id FROM product_photos WHERE product_id = ?', productId)).map((r) => r.id));
  const keep = new Set(plan.filter((x) => x.id).map((x) => x.id));
  for (const id of keep) if (!existing.has(id)) throw new HttpError(400, 'Foto inválida.', { fields: { photos: 'Foto inválida.' } });
  for (const id of existing) if (!keep.has(id)) await t.run('DELETE FROM product_photos WHERE id = ?', id);
  const now = Date.now();
  for (const [i, x] of plan.entries()) {
    if (x.id) await t.run('UPDATE product_photos SET sort_order = ? WHERE id = ?', i, x.id);
    else await t.run('INSERT INTO product_photos (product_id, sort_order, type, data, version) VALUES (?, ?, ?, ?, ?)', productId, i, x.photo.type, x.photo.data, now + i);
  }
}

/** body: { name, description, price, originalPrice, stock, active, photos? | photo? } */
async function createProduct(db, body = {}) {
  const p = validateProduct(body);
  const plan = photoPlan(body);
  const id = await db.tx(async (t) => {
    const order = (await t.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM products')).n;
    const info = await t.run(
      `INSERT INTO products (name, description, price_cents, original_price_cents, active, sort_order, created_at, stock)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      p.name, p.description, p.price, p.original, p.active, order, new Date().toISOString(), p.stock
    );
    await applyPhotos(t, info.lastInsertRowid, plan && plan.filter((x) => x.photo));
    return info.lastInsertRowid;
  });
  return getAdminProduct(db, id);
}

/** Igual a criar; sem fotos no pedido, as fotos ficam como estavam. */
async function updateProduct(db, id, body = {}) {
  const p = validateProduct(body);
  const plan = photoPlan(body);
  await db.tx(async (t) => {
    const r = await t.run(
      'UPDATE products SET name = ?, description = ?, price_cents = ?, original_price_cents = ?, active = ?, stock = ?, updated_at = ? WHERE id = ?',
      p.name, p.description, p.price, p.original, p.active, p.stock, new Date().toISOString(), id
    );
    if (!r.changes) throw new HttpError(404, 'Produto não encontrado.');
    await applyPhotos(t, id, plan);
  });
  return getAdminProduct(db, id);
}

/** As reservas guardam nome e preço de cada produto, por isso apagar não mexe nelas. */
async function deleteProduct(db, id) {
  return db.tx(async (t) => {
    const r = await t.run('DELETE FROM products WHERE id = ?', id);
    if (!r.changes) throw new HttpError(404, 'Produto não encontrado.');
    await t.run('DELETE FROM product_photos WHERE product_id = ?', id);
    return { ok: true };
  });
}

/** Nova ordem (lista com todos os ids, pela ordem desejada). */
async function reorderProducts(db, ids) {
  if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'Ordem inválida.');
  await db.tx(async (t) => {
    for (const [i, id] of ids.entries()) await t.run('UPDATE products SET sort_order = ? WHERE id = ?', i, toInt(id));
  });
  return listProducts(db, { includeInactive: true });
}

/** Uma foto do produto (photoId) ou, sem photoId, a principal. */
async function getPhoto(db, productId, photoId = null) {
  const r = photoId
    ? await db.get('SELECT type, data FROM product_photos WHERE id = ? AND product_id = ?', photoId, productId)
    : await db.get('SELECT type, data FROM product_photos WHERE product_id = ? ORDER BY sort_order, id LIMIT 1', productId);
  return r ? { type: r.type, body: Buffer.from(r.data, 'base64') } : null;
}

/* ---------- Reservas (levantar e pagar na loja) ---------- */

// "ready" não é um estado à parte: a reserva continua por levantar (pending), com a data do aviso (ready_at)
const ORDER_STATUS = ['pending', 'ready', 'done', 'cancelled'];

function presentOrder(o) {
  const l = time.toLocalParts(o.created_at);
  let items = [];
  try { items = JSON.parse(o.items_json); } catch { items = []; }
  const firstName = String(o.customer_name).split(/\s+/)[0];
  const list = items.map((i) => `${i.qty}× ${i.name}`).join(', ');
  return {
    id: o.id, customerName: o.customer_name, customerPhone: o.customer_phone, customerEmail: o.customer_email,
    items: items.map((i) => ({ ...i, priceLabel: formatPrice(i.priceCents), totalLabel: formatPrice(i.priceCents * i.qty) })),
    totalCents: o.total_cents, totalLabel: formatPrice(o.total_cents), status: o.status,
    ready: !!o.ready_at,
    createdAt: o.created_at, createdLabel: `${time.formatDate(l.date)} às ${l.time}`,
    whatsappReady: o.customer_phone ? `https://wa.me/351${o.customer_phone}?text=${encodeURIComponent(
      `Olá ${firstName}! Os seus produtos (${list}) estão prontos para levantar na loja. Até já!`)}` : null,
  };
}

function validateOrder(body = {}) {
  const errors = {};
  const name = normalizeName(body.name);
  if (!name) errors.name = 'Indique o seu nome (pelo menos 2 caracteres).';
  const phone = normalizePhone(body.phone);
  if (!phone) errors.phone = 'Indique um telemóvel português válido (9 dígitos, começa por 9).';
  let email = null;
  if (body.email && String(body.email).trim()) {
    email = normalizeEmail(body.email);
    if (!email) errors.email = 'Email inválido.';
  }
  if (body.consent !== true) errors.consent = 'É necessário aceitar para reservar.';
  const lines = Array.isArray(body.items) ? body.items : [];
  const items = new Map();
  for (const l of lines.slice(0, MAX_LINES)) {
    const id = toInt(l && l.productId);
    const qty = toInt(l && l.qty);
    if (id && qty && qty > 0) items.set(id, Math.min(MAX_QTY, (items.get(id) || 0) + qty));
  }
  if (!items.size) errors.items = 'Escolha pelo menos um produto.';
  if (Object.keys(errors).length) throw new HttpError(400, Object.values(errors)[0], { fields: errors });
  return { name, phone, email, items };
}

/** O cliente reserva: preços e nomes vêm sempre da BD (nunca do pedido). */
async function createOrder(db, body, { now = new Date(), ip = null } = {}) {
  const input = validateOrder(body);
  return db.tx(async (t) => {
    const open = (await t.get("SELECT COUNT(*) AS n FROM product_orders WHERE customer_phone = ? AND status = 'pending'", input.phone)).n;
    if (open >= MAX_OPEN_PER_PHONE) throw new HttpError(429, 'Já tem reservas por levantar. Levante-as ou contacte a loja para reservar mais.');
    const items = [];
    for (const [id, qty] of input.items) {
      const p = await t.get('SELECT id, name, price_cents, stock FROM products WHERE id = ? AND active = 1', id);
      if (!p) throw new HttpError(409, 'Um dos produtos já não está disponível. Atualize a página, por favor.', { code: 'PRODUCT_GONE' });
      if (p.stock != null) {
        if (p.stock < qty) {
          throw new HttpError(409, p.stock <= 0 ? `"${p.name}" esgotou. Atualize a página, por favor.`
            : `Só há ${p.stock} unidade${p.stock === 1 ? '' : 's'} de "${p.name}". Atualize a página, por favor.`, { code: 'STOCK' });
        }
        // Nunca fica abaixo de zero, mesmo com duas reservas ao mesmo tempo
        const r = await t.run('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?', qty, p.id, qty);
        if (!r.changes) throw new HttpError(409, `"${p.name}" acabou de esgotar. Atualize a página, por favor.`, { code: 'STOCK' });
      }
      items.push({ productId: p.id, name: p.name, priceCents: p.price_cents, qty });
    }
    const total = items.reduce((s, i) => s + i.priceCents * i.qty, 0);
    const info = await t.run(
      `INSERT INTO product_orders (customer_name, customer_phone, customer_email, items_json, total_cents, status, created_at, created_ip)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      input.name, input.phone, input.email, JSON.stringify(items), total, now.toISOString(), ip
    );
    return presentOrder(await t.get('SELECT * FROM product_orders WHERE id = ?', info.lastInsertRowid));
  });
}

/** Reservas por levantar (e as últimas fechadas, se pedido). */
async function listOrders(db, { status = 'pending', limit = 50 } = {}) {
  const rows = status === 'all'
    ? await db.all('SELECT * FROM product_orders ORDER BY created_at DESC LIMIT ?', limit)
    : await db.all('SELECT * FROM product_orders WHERE status = ? ORDER BY created_at ASC LIMIT ?', status, limit);
  return rows.map(presentOrder);
}

async function setOrderStatus(db, id, status, now = new Date()) {
  if (!ORDER_STATUS.includes(status)) throw new HttpError(400, 'Estado inválido.');
  return db.tx(async (t) => {
    const old = await t.get('SELECT * FROM product_orders WHERE id = ?', id);
    if (!old) throw new HttpError(404, 'Reserva não encontrada.');
    // "Está pronto" só se pode dizer de uma reserva ainda por levantar
    const r = status === 'ready'
      ? await t.run("UPDATE product_orders SET ready_at = COALESCE(ready_at, ?), updated_at = ? WHERE id = ? AND status = 'pending'", now.toISOString(), now.toISOString(), id)
      : await t.run('UPDATE product_orders SET status = ?, updated_at = ? WHERE id = ?', status, now.toISOString(), id);
    if (!r.changes) throw new HttpError(404, 'Reserva não encontrada ou já fechada.');
    // Cancelar uma reserva por levantar devolve as unidades ao stock (só dos produtos com stock controlado)
    if (status === 'cancelled' && old.status === 'pending') {
      let items = [];
      try { items = JSON.parse(old.items_json); } catch { items = []; }
      for (const i of items) await t.run('UPDATE products SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL', i.qty, i.productId);
    }
    return presentOrder(await t.get('SELECT * FROM product_orders WHERE id = ?', id));
  });
}

module.exports = {
  listProducts, createProduct, updateProduct, deleteProduct, reorderProducts, getPhoto, getAdminProduct,
  createOrder, listOrders, setOrderStatus, presentOrder, parsePhoto, PHOTO_MAX_BYTES, MAX_PHOTOS,
};
