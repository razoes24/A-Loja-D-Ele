'use strict';
// API pública: nunca devolve dados de outros clientes, apenas serviços e horas livres.
const express = require('express');
const { config } = require('../config');
const clock = require('../lib/clock');
const time = require('../lib/time');
const { HttpError, toInt } = require('../lib/validate');
const availability = require('../services/availability');
const bookings = require('../services/bookings');
const admin = require('../services/admin');
const whatsapp = require('../notifiers/whatsapp');
const push = require('../notifiers/push');
const clientEmails = require('../notifiers/clientEmails');
const calendar = require('../services/calendar');

const router = express.Router();

async function getActiveService(db, id) {
  const sid = toInt(id);
  const s = sid && await db.get('SELECT * FROM services WHERE id = ? AND active = 1', sid);
  if (!s) throw new HttpError(404, 'Serviço não encontrado.');
  return s;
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
  });
});

router.get('/services', async (req, res) => {
  res.json({ services: await admin.listServices(req.app.locals.db) });
});

router.get('/availability/days', async (req, res) => {
  const db = req.app.locals.db;
  const service = await getActiveService(db, req.query.serviceId);
  const { from, to } = req.query;
  if (!time.isValidDate(from) || !time.isValidDate(to) || to < from || time.diffDays(from, to) > 62) {
    throw new HttpError(400, 'Intervalo de datas inválido.');
  }
  const days = await availability.getDaysAvailability(db, { from, to, durationMin: service.duration_min, now: clock.now() });
  res.json({ days });
});

router.get('/availability/slots', async (req, res) => {
  const db = req.app.locals.db;
  const service = await getActiveService(db, req.query.serviceId);
  if (!time.isValidDate(req.query.date)) throw new HttpError(400, 'Data inválida.');
  const slots = await availability.getSlotsForDay(db, { date: req.query.date, durationMin: service.duration_min, now: clock.now() });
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
  res.status(201).json({ booking: bookings.present(row), calendar: calendar.links(row) });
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
