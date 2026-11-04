'use strict';
// Gestão: serviços, horário semanal, bloqueios e definições.
const time = require('../lib/time');
const { HttpError, cleanText, toInt } = require('../lib/validate');
const { formatPrice } = require('./bookings');
const availability = require('./availability');

/* ---------- Serviços ---------- */

function presentService(s) {
  return {
    id: s.id, name: s.name, durationMin: s.duration_min, priceCents: s.price_cents,
    priceLabel: formatPrice(s.price_cents), active: !!s.active, sortOrder: s.sort_order,
  };
}

async function listServices(db, { includeInactive = false } = {}) {
  // Na gestão aparecem pela ordem escolhida pelo barbeiro (também os desativados); os apagados nunca
  const rows = await db.all(`SELECT * FROM services WHERE deleted = 0 ${includeInactive ? '' : 'AND active = 1'} ORDER BY sort_order, id`);
  return rows.map(presentService);
}

/** Aceita "12", "12,50", "12.5", 12.5 -> cêntimos */
function parsePriceToCents(v) {
  const s = String(v ?? '').trim().replace(/\s|€/g, '').replace(',', '.');
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}

function validateService(body = {}) {
  const errors = {};
  const name = cleanText(body.name, 60);
  if (name.length < 2) errors.name = 'Nome com pelo menos 2 caracteres.';
  const duration = toInt(body.durationMin);
  if (!duration || duration < 5 || duration > 480 || duration % 5 !== 0) errors.durationMin = 'Duração entre 5 e 480 minutos, em múltiplos de 5.';
  const price = parsePriceToCents(body.price ?? (body.priceCents != null ? body.priceCents / 100 : ''));
  if (price === null) errors.price = 'Preço inválido (ex.: 12,50).';
  if (Object.keys(errors).length) throw new HttpError(400, 'Verifique os campos do serviço.', { fields: errors });
  return { name, duration, price, active: body.active === undefined ? 1 : (body.active === true || body.active === 'true' ? 1 : 0) };
}

async function createService(db, body) {
  const s = validateService(body);
  const order = (await db.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM services')).n;
  const info = await db.run('INSERT INTO services (name, duration_min, price_cents, active, sort_order) VALUES (?, ?, ?, ?, ?)',
    s.name, s.duration, s.price, s.active, order);
  return presentService(await db.get('SELECT * FROM services WHERE id = ?', info.lastInsertRowid));
}

// Alterar um serviço não mexe nas marcações já feitas (guardam nome, duração e preço próprios).
async function updateService(db, id, body) {
  const s = validateService(body);
  const r = await db.run('UPDATE services SET name = ?, duration_min = ?, price_cents = ?, active = ? WHERE id = ? AND deleted = 0',
    s.name, s.duration, s.price, s.active, id);
  if (!r.changes) throw new HttpError(404, 'Serviço não encontrado.');
  return presentService(await db.get('SELECT * FROM services WHERE id = ?', id));
}

/**
 * Apagar um serviço. Se já houver marcações com ele (histórico), fica só escondido para sempre
 * (as marcações guardam o próprio nome, duração e preço); senão é apagado de vez.
 */
async function deleteService(db, id) {
  return db.tx(async (t) => {
    const s = await t.get('SELECT id FROM services WHERE id = ? AND deleted = 0', id);
    if (!s) throw new HttpError(404, 'Serviço não encontrado.');
    const used = await t.get('SELECT 1 AS x FROM bookings WHERE service_id = ? LIMIT 1', id);
    if (used) await t.run('UPDATE services SET deleted = 1, active = 0 WHERE id = ?', id);
    else await t.run('DELETE FROM services WHERE id = ?', id);
    return { ok: true };
  });
}

/** Nova ordem dos serviços (a mesma que os clientes veem): lista com todos os ids, pela ordem desejada. */
async function reorderServices(db, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw new HttpError(400, 'Ordem inválida.');
  const wanted = ids.map((x) => toInt(x));
  const current = (await db.all('SELECT id FROM services WHERE deleted = 0')).map((r) => r.id);
  const same = wanted.length === current.length && new Set(wanted).size === wanted.length && wanted.every((x) => current.includes(x));
  if (!same) throw new HttpError(400, 'A lista de serviços mudou entretanto. Recarregue a página e tente de novo.');
  await db.tx(async (t) => {
    for (let i = 0; i < wanted.length; i++) await t.run('UPDATE services SET sort_order = ? WHERE id = ?', i, wanted[i]);
  });
  return listServices(db, { includeInactive: true });
}

/* ---------- Horário semanal ---------- */

async function listWorkingHours(db) {
  const map = await availability.getWorkingHours(db);
  return [1, 2, 3, 4, 5, 6, 0].map((wd) => {
    const h = map[wd] || {};
    return {
      weekday: wd, label: time.WEEKDAYS_LONG[wd], closed: !h.open_time || !!h.closed,
      open: h.open_time || '', close: h.close_time || '', breakStart: h.break_start || '', breakEnd: h.break_end || '',
    };
  });
}

async function updateWorkingHours(db, days) {
  if (!Array.isArray(days) || days.length !== 7) throw new HttpError(400, 'É preciso enviar os 7 dias da semana.');
  const rows = days.map((d) => {
    const wd = toInt(d.weekday);
    const label = time.WEEKDAYS_LONG[wd] || 'dia';
    if (wd === null || wd < 0 || wd > 6) throw new HttpError(400, 'Dia da semana inválido.');
    if (d.closed === true || d.closed === 'true') return { weekday: wd, closed: 1, open_time: null, close_time: null, break_start: null, break_end: null };
    if (!time.isValidTime(d.open) || !time.isValidTime(d.close) || d.open >= d.close) {
      throw new HttpError(400, `${label}: a hora de abertura tem de ser anterior à de fecho.`);
    }
    let bs = null;
    let be = null;
    if (d.breakStart || d.breakEnd) {
      if (!time.isValidTime(d.breakStart) || !time.isValidTime(d.breakEnd) || d.breakStart >= d.breakEnd || d.breakStart <= d.open || d.breakEnd >= d.close) {
        throw new HttpError(400, `${label}: a pausa tem de ficar dentro do horário (início antes do fim).`);
      }
      bs = d.breakStart;
      be = d.breakEnd;
    }
    return { weekday: wd, closed: 0, open_time: d.open, close_time: d.close, break_start: bs, break_end: be };
  });
  if (new Set(rows.map((r) => r.weekday)).size !== 7) throw new HttpError(400, 'Dias da semana repetidos.');
  await db.tx(async (t) => {
    for (const r of rows) {
      await t.run(`INSERT INTO working_hours (weekday, closed, open_time, close_time, break_start, break_end)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(weekday) DO UPDATE SET closed = excluded.closed, open_time = excluded.open_time,
                     close_time = excluded.close_time, break_start = excluded.break_start, break_end = excluded.break_end`,
      r.weekday, r.closed, r.open_time, r.close_time, r.break_start, r.break_end);
    }
  });
  return listWorkingHours(db);
}

/* ---------- Bloqueios ---------- */

function presentBlock(b) {
  const s = time.toLocalParts(b.start_at);
  const e = time.toLocalParts(b.end_at);
  const allDay = s.time === '00:00' && e.time === '00:00';
  const lastDay = allDay ? time.addDays(e.date, -1) : e.date;
  let label;
  if (allDay) label = s.date === lastDay ? `${time.formatDate(s.date)} (dia inteiro)` : `${time.formatDate(s.date)} a ${time.formatDate(lastDay)} (dias inteiros)`;
  else if (s.date === e.date) label = `${time.formatDate(s.date)}, ${s.time}–${e.time}`;
  else label = `${time.formatDate(s.date)} ${s.time} a ${time.formatDate(e.date)} ${e.time}`;
  return { id: b.id, startAt: b.start_at, endAt: b.end_at, reason: b.reason, label, allDay,
    startDate: s.date, startTime: s.time, endDate: lastDay, endTime: e.time };
}

/**
 * body.kind = 'hours' -> { date, from, to }        (pausa, almoço, folga de umas horas)
 * body.kind = 'days'  -> { startDate, endDate }    (dia inteiro ou intervalo de datas, inclusive)
 */
async function createBlock(db, body = {}) {
  const reason = cleanText(body.reason, 120) || null;
  let start;
  let end;
  if (body.kind === 'hours') {
    if (!time.isValidDate(body.date) || !time.isValidTime(body.from) || !time.isValidTime(body.to) || body.from >= body.to) {
      throw new HttpError(400, 'Indique o dia e um intervalo de horas válido (início antes do fim).');
    }
    start = time.localToDate(body.date, body.from);
    end = time.localToDate(body.date, body.to);
  } else if (body.kind === 'days') {
    const endDate = body.endDate || body.startDate;
    if (!time.isValidDate(body.startDate) || !time.isValidDate(endDate) || endDate < body.startDate) {
      throw new HttpError(400, 'Indique datas válidas (a data final não pode ser anterior à inicial).');
    }
    if (time.diffDays(body.startDate, endDate) > 366) throw new HttpError(400, 'O intervalo máximo é de um ano.');
    start = time.startOfLocalDay(body.startDate);
    end = time.startOfLocalDay(time.addDays(endDate, 1));
  } else {
    throw new HttpError(400, 'Tipo de bloqueio inválido.');
  }
  const info = await db.run('INSERT INTO time_blocks (start_at, end_at, reason) VALUES (?, ?, ?)', start.toISOString(), end.toISOString(), reason);
  const block = await db.get('SELECT * FROM time_blocks WHERE id = ?', info.lastInsertRowid);
  const affected = (await db.get("SELECT COUNT(*) AS n FROM bookings WHERE status = 'confirmed' AND start_at < ? AND end_at > ?", block.end_at, block.start_at)).n;
  return { block: presentBlock(block), affectedBookings: affected };
}

async function listBlocks(db, { fromIso }) {
  return (await db.all('SELECT * FROM time_blocks WHERE end_at > ? ORDER BY start_at', fromIso)).map(presentBlock);
}

async function deleteBlock(db, id) {
  return (await db.run('DELETE FROM time_blocks WHERE id = ?', id)).changes > 0;
}

/* ---------- Definições ---------- */

async function updateSettings(db, body = {}) {
  const notice = toInt(body.minNoticeMinutes);
  const advance = toInt(body.maxAdvanceDays);
  if (notice === null || notice < 0 || notice > 10080) throw new HttpError(400, 'Antecedência mínima entre 0 e 10080 minutos.');
  if (advance === null || advance < 1 || advance > 365) throw new HttpError(400, 'Antecedência máxima entre 1 e 365 dias.');
  // Intervalo entre clientes: opcional no pedido (mantém o valor atual se não vier)
  let buffer = null;
  if (body.bufferMinutes !== undefined && body.bufferMinutes !== '') {
    buffer = toInt(body.bufferMinutes);
    if (buffer === null || buffer < 0 || buffer > 60) throw new HttpError(400, 'Intervalo entre clientes entre 0 e 60 minutos.');
  }
  // De quantos em quantos minutos são oferecidas as horas (ex.: 30 → 10:00, 10:30, 11:00…). Opcional.
  let step = null;
  if (body.slotStepMinutes !== undefined && body.slotStepMinutes !== '') {
    step = toInt(body.slotStepMinutes);
    if (![10, 15, 20, 30, 60].includes(step)) throw new HttpError(400, 'As horas podem ser oferecidas de 10, 15, 20, 30 ou 60 em 60 minutos.');
  }
  // Até quantas horas antes o cliente pode cancelar/remarcar pelo link do email. Opcional.
  let change = null;
  if (body.clientChangeHours !== undefined && body.clientChangeHours !== '') {
    change = toInt(body.clientChangeHours);
    if (change === null || change < 0 || change > 168) throw new HttpError(400, 'Cancelar/remarcar online: entre 0 e 168 horas antes.');
  }
  const up = 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';
  await db.tx(async (t) => {
    await t.run(up, 'min_notice_minutes', String(notice));
    if (change !== null) await t.run(up, 'client_change_hours', String(change));
    await t.run(up, 'max_advance_days', String(advance));
    if (buffer !== null) await t.run(up, 'buffer_minutes', String(buffer));
    if (step !== null) await t.run(up, 'slot_step_minutes', String(step));
  });
  return availability.getSettings(db);
}

/* ---------- Pedidos de avaliação por WhatsApp (ligar/desligar) ---------- */

/** Desligado por defeito: só aparece na Agenda quando o barbeiro o ativar nas Definições. */
async function getWhatsappReviews(db) {
  const row = await db.get("SELECT value FROM settings WHERE key = 'whatsapp_reviews'");
  return Boolean(row && row.value === '1');
}

async function setWhatsappReviews(db, enabled) {
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'Valor inválido.');
  await db.run("INSERT INTO settings (key, value) VALUES ('whatsapp_reviews', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", enabled ? '1' : '0');
  return enabled;
}

module.exports = {
  getWhatsappReviews, setWhatsappReviews,
  listServices, createService, updateService, deleteService, reorderServices, parsePriceToCents,
  listWorkingHours, updateWorkingHours,
  createBlock, listBlocks, deleteBlock,
  updateSettings,
};
