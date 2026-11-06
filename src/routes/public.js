'use strict';
// API pública: nunca devolve dados de outros clientes, apenas serviços e horas livres.
const express = require('express');
const { config } = require('../config');
const clock = require('../lib/clock');
const time = require('../lib/time');
const { HttpError } = require('../lib/validate');
const availability = require('../services/availability');
const bookings = require('../services/bookings');
const admin = require('../services/admin');
const whatsapp = require('../notifiers/whatsapp');
const push = require('../notifiers/push');
const clientEmails = require('../notifiers/clientEmails');
const calendar = require('../services/calendar');
const products = require('../services/products');
const sitePhotos = require('../services/sitePhotos');
const reviews = require('../services/reviews');

const router = express.Router();

/** Duração total dos serviços pedidos (?serviceIds=1,2 ou o antigo ?serviceId=1). */
async function requestedDuration(db, query) {
  return bookings.totalDuration(db, bookings.parseServiceIds(query));
}

/** Página de apresentação: horário semanal (só o que os clientes precisam de saber). */
async function publicHours(db) {
  return (await admin.listWorkingHours(db)).map((d) => ({
    weekday: d.weekday, label: d.label, closed: d.closed, open: d.open, close: d.close, breakStart: d.breakStart, breakEnd: d.breakEnd,
  }));
}

router.get('/config', async (req, res) => {
  const settings = await availability.getSettings(req.app.locals.db);
  const now = clock.now();
  res.json({
    shopName: config.shopName,
    today: time.todayLocal(now),
    maxDate: time.addDays(time.todayLocal(now), settings.maxAdvanceDays),
    minNoticeMinutes: settings.minNoticeMinutes,
    maxAdvanceDays: settings.maxAdvanceDays,
    maxServices: bookings.MAX_SERVICES,
    clientChangeHours: settings.clientChangeHours,
  });
});

// Página de apresentação: contactos, morada e horário
router.get('/info', async (req, res) => {
  res.json({
    shopName: config.shopName,
    barberName: config.barberName,
    address: config.shopAddress,
    contact: config.shopContact,
    hours: await publicHours(req.app.locals.db),
    // Foto do topo trocada pelo barbeiro (null = a original do site)
    heroPhotoUrl: (await sitePhotos.photoUrls(req.app.locals.db)).hero,
    // Avaliações escolhidas pelo barbeiro e o link para deixar uma no Google
    reviews: await reviews.listReviews(req.app.locals.db),
    googleReviewUrl: config.googleReviewUrl || null,
  });
});

router.get('/services', async (req, res) => {
  res.json({ services: await admin.listServices(req.app.locals.db) });
});

router.get('/availability/days', async (req, res) => {
  const db = req.app.locals.db;
  const durationMin = await requestedDuration(db, req.query);
  const { from, to } = req.query;
  if (!time.isValidDate(from) || !time.isValidDate(to) || to < from || time.diffDays(from, to) > 62) {
    throw new HttpError(400, 'Intervalo de datas inválido.');
  }
  const days = await availability.getDaysAvailability(db, { from, to, durationMin, now: clock.now() });
  res.json({ days });
});

router.get('/availability/slots', async (req, res) => {
  const db = req.app.locals.db;
  const durationMin = await requestedDuration(db, req.query);
  if (!time.isValidDate(req.query.date)) throw new HttpError(400, 'Data inválida.');
  const slots = await availability.getSlotsForDay(db, { date: req.query.date, durationMin, now: clock.now() });
  res.json({ date: req.query.date, slots: slots.map((s) => s.time) });
});

router.post('/bookings', async (req, res) => {
  const db = req.app.locals.db;
  const body = req.body || {};
  // Honeypot: campo invisível que só os bots preenchem.
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    console.warn(`[anti-spam] Honeypot preenchido a partir de ${req.ip}`);
    throw new HttpError(400, 'Não foi possível concluir a marcação.');
  }
  const input = bookings.validatePublicInput(body);
  const row = await bookings.createBooking(db, input, { source: 'online', now: clock.now(), ip: req.ip });
  console.log(`[marcação] #${row.id} online: ${row.service_name} em ${row.start_at}`);
  // Notificações ao barbeiro: nunca fazem falhar a marcação. Num servidor normal correm em segundo plano;
  // em funções (Netlify) o processo é congelado depois da resposta, por isso espera-se por elas (máx. 4 s).
  const notify = Promise.allSettled([whatsapp.notifyNewBooking(db, row), push.notifyNewBooking(db, row), clientEmails.sendConfirmation(db, row, { now: clock.now() })]);
  if (config.serverless) await Promise.race([notify, new Promise((r) => setTimeout(r, 4000))]);
  res.status(201).json({ booking: bookings.present(row), calendar: calendar.links(row), manageToken: row.manage_token });
});

/* ---------- Produtos (reservar e pagar na loja) ---------- */

router.get('/products', async (req, res) => {
  res.json({ products: await products.listProducts(req.app.locals.db) });
});

/** Fotos guardadas na BD. O endereço leva a versão (?v=…): quando a foto muda, muda o endereço, por isso pode ficar em cache. */
function sendPhoto(res, photo) {
  if (!photo) throw new HttpError(404, 'Foto não encontrada.');
  res.set({ 'Content-Type': photo.type, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
  res.send(photo.body);
}
const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

router.get('/products/:id/photo', async (req, res) => {
  const id = posInt(req.params.id);
  sendPhoto(res, id && await products.getPhoto(req.app.locals.db, id));
});
router.get('/products/:id/photos/:photoId', async (req, res) => {
  const id = posInt(req.params.id);
  const photoId = posInt(req.params.photoId);
  sendPhoto(res, id && photoId && await products.getPhoto(req.app.locals.db, id, photoId));
});
router.get('/site-photo/:slot', async (req, res) => {
  if (!sitePhotos.SLOTS.includes(req.params.slot)) throw new HttpError(404, 'Foto não encontrada.');
  sendPhoto(res, await sitePhotos.getPhoto(req.app.locals.db, req.params.slot));
});

router.post('/product-orders', async (req, res) => {
  const db = req.app.locals.db;
  const body = req.body || {};
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    console.warn(`[anti-spam] Honeypot preenchido numa reserva de produtos a partir de ${req.ip}`);
    throw new HttpError(400, 'Não foi possível concluir a reserva.');
  }
  const order = await products.createOrder(db, body, { now: clock.now(), ip: req.ip });
  console.log(`[produtos] Reserva #${order.id}: ${order.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}`);
  const notify = Promise.allSettled([push.notifyProductOrder(db, order), clientEmails.sendOrderConfirmation(db, order)]);
  if (config.serverless) await Promise.race([notify, new Promise((r) => setTimeout(r, 4000))]);
  res.status(201).json({ order: { id: order.id, items: order.items, totalCents: order.totalCents, totalLabel: order.totalLabel } });
});

/* ---------- O cliente gere a sua marcação (link nos emails: /marcar?gerir=…) ---------- */

async function manageRow(req) {
  const row = await bookings.findByManageToken(req.app.locals.db, req.params.token);
  if (!row) throw new HttpError(404, 'Marcação não encontrada. O link pode estar incompleto.');
  return row;
}

router.get('/manage/:token', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
  const row = await manageRow(req);
  res.json({ booking: await bookings.presentForClient(req.app.locals.db, row, clock.now()) });
});

// Para remarcar: dias e horas livres, sem contar a própria marcação como ocupada
router.get('/manage/:token/days', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const row = await manageRow(req);
  const { from, to } = req.query;
  if (!time.isValidDate(from) || !time.isValidDate(to) || to < from || time.diffDays(from, to) > 62) {
    throw new HttpError(400, 'Intervalo de datas inválido.');
  }
  res.json({ days: await availability.getDaysAvailability(req.app.locals.db, { from, to, durationMin: row.duration_min, now: clock.now(), excludeBookingId: row.id }) });
});
router.get('/manage/:token/slots', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const row = await manageRow(req);
  if (!time.isValidDate(req.query.date)) throw new HttpError(400, 'Data inválida.');
  const slots = await availability.getSlotsForDay(req.app.locals.db, { date: req.query.date, durationMin: row.duration_min, now: clock.now(), excludeBookingId: row.id });
  res.json({ date: req.query.date, slots: slots.map((s) => s.time) });
});

/** Avisos depois de uma mudança feita pelo cliente; nunca fazem falhar o pedido. */
async function afterClientChange(db, row, kind, old) {
  const tasks = [push.notifyClientChange(db, row, kind, old)];
  if (kind === 'reschedule') tasks.push(clientEmails.sendConfirmation(db, row, { now: clock.now() }));
  const all = Promise.allSettled(tasks);
  if (config.serverless) await Promise.race([all, new Promise((r) => setTimeout(r, 4000))]);
}

router.post('/manage/:token/cancel', async (req, res) => {
  const db = req.app.locals.db;
  const row = await bookings.cancelByClient(db, req.params.token, clock.now());
  console.log(`[marcação] #${row.id} cancelada pelo cliente`);
  await afterClientChange(db, row, 'cancel');
  res.json({ booking: await bookings.presentForClient(db, row, clock.now()) });
});

router.post('/manage/:token/reschedule', async (req, res) => {
  const db = req.app.locals.db;
  const { date, time: hhmm } = req.body || {};
  const { row, old } = await bookings.rescheduleByClient(db, req.params.token, { date, time: hhmm }, clock.now());
  console.log(`[marcação] #${row.id} mudada pelo cliente: ${old.start_at} -> ${row.start_at}`);
  await afterClientChange(db, row, 'reschedule', old);
  res.json({ booking: await bookings.presentForClient(db, row, clock.now()), calendar: calendar.links(row) });
});

// Evento de calendário (.ics) da marcação. Só com o código aleatório da própria marcação.
router.get('/calendar/:token.ics', async (req, res) => {
  const token = req.params.token;
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) throw new HttpError(404, 'Marcação não encontrada.');
  const row = await req.app.locals.db.get("SELECT * FROM bookings WHERE public_token = ? AND status = 'confirmed'", token);
  if (!row) throw new HttpError(404, 'Marcação não encontrada ou cancelada.');
  res.set({
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': 'inline; filename="marcacao.ics"',
    // Sem no-store: o iPhone pode voltar a ler o ficheiro ao carregar em "Adicionar"
    'Cache-Control': 'private, max-age=600',
    'X-Robots-Tag': 'noindex',
  });
  res.send(calendar.icsFile(row, clock.now()));
});

module.exports = router;
