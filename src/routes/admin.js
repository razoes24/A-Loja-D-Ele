'use strict';
const express = require('express');
const { config } = require('../config');
const clock = require('../lib/clock');
const time = require('../lib/time');
const session = require('../lib/session');
const { HttpError, toInt } = require('../lib/validate');
const availability = require('../services/availability');
const bookings = require('../services/bookings');
const admin = require('../services/admin');
const messages = require('../services/messages');
const billing = require('../services/billing');
const clients = require('../services/clients');
const products = require('../services/products');
const sitePhotos = require('../services/sitePhotos');
const reviews = require('../services/reviews');
const clientEmails = require('../notifiers/clientEmails');
const email = require('../notifiers/email');
const push = require('../notifiers/push');
const auth = require('../services/auth');
const twofactor = require('../services/twofactor');

const router = express.Router();

/* ---------- Autenticação ---------- */

router.post('/login', async (req, res) => {
  const db = req.app.locals.db;
  if (!(await auth.getAdminHash(db))) throw new HttpError(503, 'O login está desativado: falta configurar ADMIN_PASSWORD_HASH no .env.');
  const password = req.body && req.body.password;
  if (typeof password !== 'string' || !password || password.length > 200) throw new HttpError(400, 'Indique a palavra-passe.');
  const ok = await auth.verifyPassword(db, password);
  if (!ok) {
    console.warn(`[login] Palavra-passe errada a partir de ${req.ip}`);
    throw new HttpError(401, 'Palavra-passe incorreta.');
  }
  // 2FA ativa e dispositivo não lembrado: falta o código da app autenticadora
  if ((await twofactor.isEnabled(db)) && !(await twofactor.isTrusted(db, req.cookies[session.TRUST_COOKIE]))) {
    const p = twofactor.makePendingToken();
    res.cookie(session.PENDING_2FA_COOKIE, p.value, session.cookieOptions(p.expires));
    return res.json({ authenticated: false, twoFactorRequired: true });
  }
  res.json(await startSession(req, res));
});

/** Cria a sessão do barbeiro (depois da palavra-passe e, se ativa, da 2FA). */
async function startSession(req, res) {
  const db = req.app.locals.db;
  await session.destroySession(db, req.cookies[session.COOKIE]);
  const s = await session.createSession(db);
  res.cookie(session.COOKIE, s.token, session.cookieOptions(s.expires));
  console.log(`[login] Barbeiro autenticado a partir de ${req.ip}`);
  return { authenticated: true, csrfToken: s.csrf };
}

function clearCookie(res, name) {
  const { expires, ...opts } = session.cookieOptions(); // mesmos atributos, senão o browser não apaga cookies __Host-
  res.clearCookie(name, opts);
}

// Segundo passo do login: código de 6 dígitos ou código de recuperação
router.post('/login/2fa', async (req, res) => {
  const db = req.app.locals.db;
  if (!twofactor.checkPendingToken(req.cookies[session.PENDING_2FA_COOKIE])) {
    throw new HttpError(401, 'O tempo para introduzir o código acabou. Entre de novo com a palavra-passe.', { code: '2FA_EXPIRED' });
  }
  const kind = await twofactor.verifyCode(db, req.body && req.body.code);
  if (!kind) {
    console.warn(`[login] Código 2FA errado a partir de ${req.ip}`);
    throw new HttpError(401, 'Código incorreto.');
  }
  clearCookie(res, session.PENDING_2FA_COOKIE);
  if ((req.body || {}).remember === true) {
    const t = await twofactor.makeTrustToken(db);
    res.cookie(session.TRUST_COOKIE, t.value, session.cookieOptions(t.expires));
  }
  const s = await startSession(req, res);
  res.json({ ...s, usedRecovery: kind === 'recovery', recoveryLeft: (await twofactor.status(db)).recoveryLeft });
});

router.post('/logout', async (req, res) => {
  await session.destroySession(req.app.locals.db, req.cookies[session.COOKIE]);
  clearCookie(res, session.COOKIE);
  res.json({ authenticated: false });
});

router.get('/me', async (req, res) => {
  const s = await session.getSession(req.app.locals.db, req.cookies[session.COOKIE]);
  res.set('Cache-Control', 'no-store');
  res.json(s ? { authenticated: true, csrfToken: s.csrf } : { authenticated: false });
});

/* ---------- Middleware: sessão + token CSRF ---------- */

router.use(async (req, res, next) => {
  const s = await session.getSession(req.app.locals.db, req.cookies[session.COOKIE]);
  if (!s) throw new HttpError(401, 'A sua sessão expirou. Entre novamente.', { code: 'AUTH' });
  if (!['GET', 'HEAD'].includes(req.method) && !session.safeEqual(req.get('x-csrf-token'), s.csrf)) {
    throw new HttpError(403, 'Pedido recusado (token de segurança inválido). Recarregue a página.');
  }
  res.set('Cache-Control', 'no-store');
  next();
});

function idParam(req) {
  const id = toInt(req.params.id);
  if (!id || id < 1) throw new HttpError(400, 'Identificador inválido.');
  return id;
}

/* ---------- Agenda / marcações ---------- */

/** Confirmação por email ao cliente; um erro no email nunca faz falhar a marcação. */
async function sendConfirmationSafe(db, row) {
  try { await clientEmails.sendConfirmation(db, row, { now: clock.now() }); } catch { /* fica no registo de notificações */ }
}

router.get('/bookings', async (req, res) => {
  const { from, to } = req.query;
  if (!time.isValidDate(from) || !time.isValidDate(to) || to < from || time.diffDays(from, to) > 62) {
    throw new HttpError(400, 'Intervalo de datas inválido.');
  }
  res.json({ bookings: await bookings.listBookings(req.app.locals.db, from, to) });
});

router.post('/bookings', async (req, res) => {
  const db = req.app.locals.db;
  const input = bookings.validateManualInput(req.body);
  const row = await bookings.createBooking(db, input, { source: 'manual', now: clock.now(), ip: req.ip });
  await sendConfirmationSafe(db, row);
  console.log(`[marcação] #${row.id} manual: ${row.service_name} em ${row.start_at}${row.forced_overlap ? ' (forçada)' : ''}`);
  res.status(201).json({ booking: bookings.present(row, { admin: true }) });
});

router.put('/bookings/:id', async (req, res) => {
  const db = req.app.locals.db;
  const input = bookings.validateManualInput(req.body);
  const { row, changedWhen, emailAdded } = await bookings.updateBooking(db, idParam(req), input, { now: clock.now() });
  console.log(`[marcação] #${row.id} alterada pelo barbeiro${row.forced_overlap ? ' (forçada)' : ''}`);
  // Se mudou o dia/hora/serviço (ou passou a ter email), o cliente recebe a confirmação atualizada
  if (changedWhen || emailAdded) await sendConfirmationSafe(db, row);
  res.json({ booking: bookings.present(row, { admin: true }) });
});
router.delete('/bookings/:id', async (req, res) => {
  const id = idParam(req);
  if (!(await bookings.cancelBooking(req.app.locals.db, id, clock.now()))) throw new HttpError(404, 'Marcação não encontrada ou já cancelada.');
  console.log(`[marcação] #${id} cancelada pelo barbeiro`);
  res.json({ ok: true });
});

/* ---------- Faltas ---------- */

router.post('/bookings/:id/no-show', async (req, res) => {
  res.json({ booking: await bookings.setNoShow(req.app.locals.db, idParam(req), true, clock.now()) });
});
router.delete('/bookings/:id/no-show', async (req, res) => {
  res.json({ booking: await bookings.setNoShow(req.app.locals.db, idParam(req), false, clock.now()) });
});

/* ---------- Clientes ---------- */

router.get('/clients', async (req, res) => {
  res.json(await clients.listClients(req.app.locals.db, { q: String(req.query.q || '').slice(0, 80), now: clock.now() }));
});
router.get('/clients/:id', async (req, res) => {
  res.json(await clients.clientHistory(req.app.locals.db, req.params.id, { now: clock.now() }));
});

/* ---------- Produtos e reservas ---------- */

router.get('/products', async (req, res) => {
  res.json({ products: await products.listProducts(req.app.locals.db, { includeInactive: true }) });
});
router.post('/products', async (req, res) => {
  res.status(201).json({ product: await products.createProduct(req.app.locals.db, req.body) });
});
router.put('/products/order', async (req, res) => {
  res.json({ products: await products.reorderProducts(req.app.locals.db, (req.body || {}).ids) });
});
router.put('/products/:id', async (req, res) => {
  res.json({ product: await products.updateProduct(req.app.locals.db, idParam(req), req.body) });
});
router.delete('/products/:id', async (req, res) => {
  res.json(await products.deleteProduct(req.app.locals.db, idParam(req)));
});
router.get('/product-orders', async (req, res) => {
  const status = ['pending', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  res.json({ orders: await products.listOrders(req.app.locals.db, { status }) });
});
router.put('/product-orders/:id', async (req, res) => {
  const db = req.app.locals.db;
  const status = String((req.body || {}).status || '');
  const order = await products.setOrderStatus(db, idParam(req), status, clock.now());
  // "Está pronto": o cliente que deixou email recebe o aviso (um erro no email não desfaz o estado)
  let emailStatus = null;
  if (status === 'ready') {
    try { emailStatus = (await clientEmails.sendOrderReady(db, order)).status; } catch { emailStatus = 'failed'; }
  }
  res.json({ order, email: emailStatus });
});

/* ---------- Página inicial: foto do topo e avaliações ---------- */

router.put('/site-photo/:slot', async (req, res) => {
  res.json({ photos: await sitePhotos.setPhoto(req.app.locals.db, req.params.slot, (req.body || {}).photo) });
});
router.delete('/site-photo/:slot', async (req, res) => {
  res.json({ photos: await sitePhotos.resetPhoto(req.app.locals.db, req.params.slot) });
});
router.get('/reviews', async (req, res) => {
  res.json({ reviews: await reviews.listReviews(req.app.locals.db), googleReviewUrl: config.googleReviewUrl || null });
});
router.post('/reviews', async (req, res) => {
  res.status(201).json({ review: await reviews.createReview(req.app.locals.db, req.body) });
});
router.put('/reviews/order', async (req, res) => {
  res.json({ reviews: await reviews.reorderReviews(req.app.locals.db, (req.body || {}).ids) });
});
router.put('/reviews/:id', async (req, res) => {
  res.json({ review: await reviews.updateReview(req.app.locals.db, idParam(req), req.body) });
});
router.delete('/reviews/:id', async (req, res) => {
  res.json(await reviews.deleteReview(req.app.locals.db, idParam(req)));
});

/* ---------- Pedidos de avaliação por WhatsApp ---------- */

router.get('/review-requests', async (req, res) => {
  const db = req.app.locals.db;
  const enabled = await admin.getWhatsappReviews(db);
  res.json({
    enabled,
    configured: Boolean(config.googleReviewUrl),
    pending: enabled ? await bookings.listPendingReviewRequests(db, clock.now()) : [],
  });
});
router.put('/settings/whatsapp-reviews', async (req, res) => {
  res.json({ enabled: await admin.setWhatsappReviews(req.app.locals.db, (req.body || {}).enabled) });
});
router.post('/bookings/:id/review-request', async (req, res) => {
  const kind = (req.body || {}).kind;
  res.json({ booking: await bookings.setReviewRequest(req.app.locals.db, idParam(req), kind === 'dismissed' ? 'dismissed' : 'whatsapp', clock.now()) });
});
router.delete('/bookings/:id/review-request', async (req, res) => {
  res.json({ booking: await bookings.setReviewRequest(req.app.locals.db, idParam(req), null, clock.now()) });
});

/* ---------- Emails aos clientes (confirmação, lembrete, avaliação) ---------- */

router.get('/messages', async (req, res) => {
  res.json({
    items: await messages.getAll(req.app.locals.db),
    variables: messages.VARIABLES.map(([name, desc]) => ({ name, desc })),
    reminderHours: messages.REMINDER_HOURS,
    emailConfigured: email.isConfigured(),
    reviewUrlConfigured: Boolean(config.googleReviewUrl),
  });
});
// Só ligar/desligar e, no lembrete, quantas horas antes (os textos são fixos)
router.put('/messages/:kind', async (req, res) => {
  const { enabled, hours } = req.body || {};
  res.json({ item: await messages.update(req.app.locals.db, req.params.kind, { enabled, hours }) });
});

/* ---------- Faturação (resumo dos serviços realizados + CSV para o contabilista) ---------- */

router.get('/billing', async (req, res) => {
  res.json(await billing.report(req.app.locals.db, { range: String(req.query.range || 'month'), date: req.query.date, now: clock.now() }));
});
router.get('/billing/chart', async (req, res) => {
  res.json(await billing.chart(req.app.locals.db, { view: String(req.query.view || 'month'), now: clock.now() }));
});
router.get('/billing.csv', async (req, res) => {
  const { fileName, body } = await billing.csv(req.app.locals.db, { range: String(req.query.range || 'month'), date: req.query.date, now: clock.now() });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fileName}"`, 'X-Content-Type-Options': 'nosniff' });
  res.send(body);
});

/* ---------- Serviços ---------- */

router.get('/services', async (req, res) => {
  res.json({ services: await admin.listServices(req.app.locals.db, { includeInactive: true }) });
});
router.post('/services', async (req, res) => {
  res.status(201).json({ service: await admin.createService(req.app.locals.db, req.body) });
});
// Tem de vir antes de /services/:id
router.put('/services/order', async (req, res) => {
  res.json({ services: await admin.reorderServices(req.app.locals.db, (req.body || {}).ids) });
});
router.delete('/services/:id', async (req, res) => {
  res.json(await admin.deleteService(req.app.locals.db, idParam(req)));
});
router.put('/services/:id', async (req, res) => {
  res.json({ service: await admin.updateService(req.app.locals.db, idParam(req), req.body) });
});

/* ---------- Horário semanal ---------- */

router.get('/working-hours', async (req, res) => {
  res.json({ days: await admin.listWorkingHours(req.app.locals.db) });
});
router.put('/working-hours', async (req, res) => {
  res.json({ days: await admin.updateWorkingHours(req.app.locals.db, req.body && req.body.days) });
});

/* ---------- Bloqueios ---------- */

router.get('/blocks', async (req, res) => {
  const fromIso = time.startOfLocalDay(time.todayLocal(clock.now())).toISOString();
  res.json({ blocks: await admin.listBlocks(req.app.locals.db, { fromIso }) });
});
router.post('/blocks', async (req, res) => {
  res.status(201).json(await admin.createBlock(req.app.locals.db, req.body));
});
router.delete('/blocks/:id', async (req, res) => {
  if (!(await admin.deleteBlock(req.app.locals.db, idParam(req)))) throw new HttpError(404, 'Bloqueio não encontrado.');
  res.json({ ok: true });
});

/* ---------- Conta: palavra-passe e sessões ---------- */

router.put('/password', async (req, res) => {
  const body = req.body || {};
  await auth.changePassword(req.app.locals.db, { current: body.current, next: body.next }, { keepToken: req.cookies[session.COOKIE] });
  console.log(`[segurança] Palavra-passe do barbeiro alterada a partir de ${req.ip}; outras sessões terminadas.`);
  res.json({ ok: true });
});

router.post('/sessions/logout-others', async (req, res) => {
  const n = await session.destroyAllSessions(req.app.locals.db, { except: req.cookies[session.COOKIE] });
  await twofactor.bumpTrustEpoch(req.app.locals.db); // dispositivos lembrados voltam a pedir o código
  console.log(`[segurança] ${n} outra(s) sessão(ões) terminada(s) pelo barbeiro`);
  res.json({ ok: true, ended: n });
});

/* ---------- Verificação em dois passos ---------- */

router.get('/2fa', async (req, res) => {
  res.json(await twofactor.status(req.app.locals.db));
});
router.post('/2fa/setup', async (req, res) => {
  res.json(await twofactor.startSetup(req.app.locals.db));
});
router.post('/2fa/enable', async (req, res) => {
  const codes = await twofactor.confirmSetup(req.app.locals.db, req.body && req.body.code);
  console.log(`[segurança] Verificação em dois passos ATIVADA a partir de ${req.ip}`);
  res.json({ ok: true, recoveryCodes: codes });
});
router.post('/2fa/disable', async (req, res) => {
  const db = req.app.locals.db;
  const body = req.body || {};
  if (!(await auth.verifyPassword(db, body.password))) throw new HttpError(400, 'Palavra-passe incorreta.', { fields: { password: 'Incorreta.' } });
  if (!(await twofactor.verifyCode(db, body.code))) throw new HttpError(400, 'Código incorreto.', { fields: { code: 'Incorreto.' } });
  await twofactor.disable(db);
  console.log(`[segurança] Verificação em dois passos DESATIVADA a partir de ${req.ip}`);
  res.json({ ok: true });
});
router.post('/2fa/recovery', async (req, res) => {
  res.json({ recoveryCodes: await twofactor.regenerateRecovery(req.app.locals.db, req.body && req.body.code) });
});

/* ---------- Notificações da app (Web Push) ---------- */

router.get('/push', async (req, res) => {
  res.json({
    enabled: push.isConfigured(),
    publicKey: config.vapidPublicKey || null,
    devices: await push.countSubscriptions(req.app.locals.db),
  });
});
router.post('/push/subscribe', async (req, res) => {
  if (!push.isConfigured()) throw new HttpError(503, 'As notificações da app ainda não estão configuradas no servidor (faltam as chaves VAPID).');
  const devices = await push.saveSubscription(req.app.locals.db, req.body);
  console.log(`[Push] Dispositivo registado (${devices} no total)`);
  res.status(201).json({ ok: true, devices });
});
router.post('/push/unsubscribe', async (req, res) => {
  await push.removeSubscription(req.app.locals.db, req.body && req.body.endpoint);
  res.json({ ok: true, devices: await push.countSubscriptions(req.app.locals.db) });
});
router.post('/push/test', async (req, res) => {
  const r = await push.sendToAll(req.app.locals.db, {
    title: config.shopName, body: 'As notificações estão a funcionar. Vai receber um aviso a cada marcação online.',
    url: config.adminPath, tag: 'teste',
  }, { kind: 'test' });
  if (r.status === 'none') throw new HttpError(400, 'Nenhum dispositivo registado. Ative primeiro as notificações.');
  res.json(r);
});

/* ---------- Definições e registo de notificações ---------- */

router.get('/settings', async (req, res) => {
  res.json({ settings: await availability.getSettings(req.app.locals.db) });
});
router.put('/settings', async (req, res) => {
  res.json({ settings: await admin.updateSettings(req.app.locals.db, req.body) });
});

// Registo de notificações, por páginas (?page=1, 10 por página, mais recentes primeiro)
const NOTIF_PAGE_SIZE = 10;
router.get('/notifications', async (req, res) => {
  const db = req.app.locals.db;
  const total = (await db.get('SELECT COUNT(*) AS n FROM notification_log')).n;
  const pages = Math.max(1, Math.ceil(total / NOTIF_PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, toInt(req.query.page) || 1));
  const rows = await db.all('SELECT * FROM notification_log ORDER BY id DESC LIMIT ? OFFSET ?', NOTIF_PAGE_SIZE, (page - 1) * NOTIF_PAGE_SIZE);
  res.json({
    page, pages, total,
    notifications: rows.map((r) => ({ ...r, createdLabel: `${time.formatDate(time.toLocalParts(r.created_at).date)} ${time.toLocalParts(r.created_at).time}` })),
  });
});

module.exports = router;
