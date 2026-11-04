'use strict';
const time = require('../lib/time');

const MIN = 60e3;

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Segmentos de trabalho de um dia (em ms UTC), já descontada a pausa.
 * hours: { closed, open_time, close_time, break_start, break_end } em hora de Lisboa.
 */
function workSegments(date, hours) {
  if (!hours || hours.closed || !hours.open_time || !hours.close_time) return [];
  const open = time.localToDate(date, hours.open_time).getTime();
  const close = time.localToDate(date, hours.close_time).getTime();
  if (close <= open) return [];
  if (hours.break_start && hours.break_end) {
    const bs = Math.max(open, time.localToDate(date, hours.break_start).getTime());
    const be = Math.min(close, time.localToDate(date, hours.break_end).getTime());
    if (be > bs) return [[open, bs], [be, close]].filter(([a, b]) => b > a);
  }
  return [[open, close]];
}

/**
 * Cálculo puro dos slots livres de um dia.
 * - Slots de `stepMin` em `stepMin` minutos a partir do início de cada segmento de trabalho.
 * - Um slot só existe se [início, início + duração) couber inteiro no segmento e não sobrepuser
 *   nenhum intervalo ocupado (marcações ativas e bloqueios).
 * - Entre duas marcações fica sempre um intervalo de pelo menos `bufferMin` minutos (limpeza e
 *   preparação), antes e depois. O intervalo não se aplica a bloqueios, pausas nem ao fecho.
 * - Respeita a antecedência mínima (minutos) e máxima (dias de calendário).
 * @returns {{time: string, start: Date, end: Date}[]}
 */
function computeSlots({ date, durationMin, hours, busy = [], now, minNoticeMin = 60, maxAdvanceDays = 60, stepMin = 15, bufferMin = 0 }) {
  if (!time.isValidDate(date) || !(durationMin > 0)) return [];
  const today = time.todayLocal(now);
  if (date < today) return [];
  if (time.diffDays(today, date) > maxAdvanceDays) return [];

  const earliest = now.getTime() + minNoticeMin * MIN;
  const dur = durationMin * MIN;
  const step = Math.max(5, stepMin) * MIN;
  const buffer = Math.max(0, bufferMin) * MIN;
  const slots = [];

  for (const [segStart, segEnd] of workSegments(date, hours)) {
    for (let t = segStart; t + dur <= segEnd; t += step) {
      if (t < earliest) continue;
      const end = t + dur;
      if (busy.some((b) => (b.kind === 'booking'
        ? overlaps(t - buffer, end + buffer, b.start, b.end)
        : overlaps(t, end, b.start, b.end)))) continue;
      slots.push({ time: time.toLocalParts(t).time, start: new Date(t), end: new Date(end) });
    }
  }
  return slots;
}

/* ---------- Acesso à BD ---------- */

async function getSettings(db) {
  const rows = await db.all('SELECT key, value FROM settings');
  const s = Object.fromEntries(rows.map((r) => [r.key, Number(r.value)]));
  return {
    minNoticeMinutes: Number.isFinite(s.min_notice_minutes) ? s.min_notice_minutes : 60,
    maxAdvanceDays: Number.isFinite(s.max_advance_days) ? s.max_advance_days : 60,
    slotStepMinutes: Number.isFinite(s.slot_step_minutes) ? s.slot_step_minutes : 15,
    bufferMinutes: Number.isFinite(s.buffer_minutes) ? s.buffer_minutes : 0,
    clientChangeHours: Number.isFinite(s.client_change_hours) ? s.client_change_hours : 2,
  };
}

async function getWorkingHours(db) {
  const map = {};
  for (const r of await db.all('SELECT * FROM working_hours')) map[r.weekday] = r;
  return map;
}

/** Intervalos ocupados (marcações confirmadas + bloqueios) que tocam [fromIso, toIso). */
async function getBusyIntervals(db, fromIso, toIso, { excludeBookingId = null } = {}) {
  const bookings = await db.all(
    `SELECT id, start_at, end_at FROM bookings
     WHERE status = 'confirmed' AND start_at < ? AND end_at > ? AND (? IS NULL OR id <> ?)`,
    toIso, fromIso, excludeBookingId, excludeBookingId
  );
  const blocks = await db.all('SELECT id, start_at, end_at FROM time_blocks WHERE start_at < ? AND end_at > ?', toIso, fromIso);
  return [
    ...bookings.map((b) => ({ kind: 'booking', id: b.id, start: Date.parse(b.start_at), end: Date.parse(b.end_at) })),
    ...blocks.map((b) => ({ kind: 'block', id: b.id, start: Date.parse(b.start_at), end: Date.parse(b.end_at) })),
  ];
}

function dayBounds(date) {
  return [time.startOfLocalDay(date).toISOString(), time.startOfLocalDay(time.addDays(date, 1)).toISOString()];
}

/** excludeBookingId: ao remarcar, a própria marcação não conta como ocupada. */
async function getSlotsForDay(db, { date, durationMin, now, excludeBookingId = null }) {
  const [from, to] = dayBounds(date);
  const [settings, hoursMap, busy] = await Promise.all([getSettings(db), getWorkingHours(db), getBusyIntervals(db, from, to, { excludeBookingId })]);
  return computeSlots({
    date, durationMin, now, busy,
    hours: hoursMap[time.weekdayOf(date)],
    minNoticeMin: settings.minNoticeMinutes,
    maxAdvanceDays: settings.maxAdvanceDays,
    stepMin: settings.slotStepMinutes,
    bufferMin: settings.bufferMinutes,
  });
}

/** Para o calendário: que dias entre `from` e `to` (inclusive) têm pelo menos um slot livre. */
async function getDaysAvailability(db, { from, to, durationMin, now, excludeBookingId = null }) {
  const [settings, hoursMap, busy] = await Promise.all([
    getSettings(db), getWorkingHours(db), getBusyIntervals(db, dayBounds(from)[0], dayBounds(to)[1], { excludeBookingId }),
  ]);
  const days = [];
  for (let d = from, i = 0; d <= to && i < 62; d = time.addDays(d, 1), i++) {
    const slots = computeSlots({
      date: d, durationMin, now, busy,
      hours: hoursMap[time.weekdayOf(d)],
      minNoticeMin: settings.minNoticeMinutes,
      maxAdvanceDays: settings.maxAdvanceDays,
      stepMin: settings.slotStepMinutes,
      bufferMin: settings.bufferMinutes,
    });
    const h = hoursMap[time.weekdayOf(d)];
    days.push({ date: d, available: slots.length > 0, closed: !h || !!h.closed });
  }
  return days;
}

/** Verifica se [start, end) está inteiramente dentro do horário de trabalho do dia (sem pausa). */
async function isWithinWorkingHours(db, start, end) {
  const { date } = time.toLocalParts(start);
  const hours = (await getWorkingHours(db))[time.weekdayOf(date)];
  return workSegments(date, hours).some(([a, b]) => start.getTime() >= a && end.getTime() <= b);
}

module.exports = {
  overlaps, workSegments, computeSlots,
  getSettings, getWorkingHours, getBusyIntervals, getSlotsForDay, getDaysAvailability, isWithinWorkingHours, dayBounds,
};
