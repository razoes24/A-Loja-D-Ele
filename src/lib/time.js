'use strict';
// Conversões entre hora local de Lisboa e UTC. A base de dados guarda sempre UTC (ISO);
// toda a apresentação e todas as regras de horário são em Europe/Lisbon.
// As conversões passam pelo luxon, que trata corretamente as mudanças de hora (WET/WEST).
const { DateTime } = require('luxon');

const TZ = 'Europe/Lisbon';
const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const WEEKDAYS_LONG = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isValidDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  return DateTime.fromISO(s, { zone: TZ }).isValid;
}

function isValidTime(s) {
  return typeof s === 'string' && TIME_RE.test(s);
}

/** "2026-10-16" + "15:30" (hora de Lisboa) -> Date (instante absoluto). */
function localToDate(date, time) {
  const dt = DateTime.fromISO(`${date}T${time}`, { zone: TZ });
  if (!dt.isValid) throw new Error(`Data/hora inválida: ${date} ${time}`);
  return dt.toJSDate();
}

/** Início do dia local (00:00 em Lisboa) como Date. */
function startOfLocalDay(date) {
  return DateTime.fromISO(date, { zone: TZ }).startOf('day').toJSDate();
}

/** Date | ISO string | ms -> partes em hora de Lisboa. */
function toLocalParts(value) {
  const dt = DateTime.fromJSDate(value instanceof Date ? value : new Date(value)).setZone(TZ);
  return {
    date: dt.toFormat('yyyy-LL-dd'),
    time: dt.toFormat('HH:mm'),
    weekday: dt.weekday % 7, // luxon: 1=segunda ... 7=domingo  ->  0=domingo
  };
}

function todayLocal(now) {
  return toLocalParts(now).date;
}

function weekdayOf(date) {
  return DateTime.fromISO(date, { zone: TZ }).weekday % 7;
}

function addDays(date, n) {
  return DateTime.fromISO(date, { zone: TZ }).plus({ days: n }).toFormat('yyyy-LL-dd');
}

/** Diferença em dias de calendário (b - a). */
function diffDays(a, b) {
  return Math.round(DateTime.fromISO(b, { zone: 'UTC' }).diff(DateTime.fromISO(a, { zone: 'UTC' }), 'days').days);
}

/** Segunda-feira da semana que contém `date`. */
function startOfWeek(date) {
  return addDays(date, -((weekdayOf(date) + 6) % 7));
}

/** "2026-10-16" -> "16/10/2026" */
function formatDate(date) {
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y}`;
}

/** "2026-10-16" -> "16/10" */
function formatDayMonth(date) {
  const [, m, d] = date.split('-');
  return `${d}/${m}`;
}

/** "sexta-feira, 16 de outubro" */
function formatLongDate(date) {
  const [, m, d] = date.split('-').map(Number);
  return `${WEEKDAYS_LONG[weekdayOf(date)]}, ${d} de ${MONTHS[m - 1]}`;
}

function timeToMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

module.exports = {
  TZ, WEEKDAYS, WEEKDAYS_LONG, MONTHS,
  isValidDate, isValidTime, localToDate, startOfLocalDay, toLocalParts, todayLocal,
  weekdayOf, addDays, diffDays, startOfWeek, formatDate, formatDayMonth, formatLongDate, timeToMinutes,
};
