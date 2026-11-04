'use strict';
// Faturação: resumo dos serviços já realizados (marcações confirmadas cujo fim já passou) por dia, semana,
// mês, ano ou desde sempre, e exportação em CSV (abre no Excel) para entregar ao contabilista.
// Não é um documento fiscal: reflete o que foi marcado, não o que foi cobrado.
const { DateTime } = require('luxon');
const time = require('../lib/time');
const { HttpError } = require('../lib/validate');
const { serviceItems } = require('./bookings');

const RANGES = ['day', 'week', 'month', 'year', 'all'];
const ROW_LIMIT = 500; // linhas mostradas no ecrã; o CSV leva todas
const CSV_LIMIT = 20000;

const money = (cents) => (cents / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' });
const euros = (cents) => (cents / 100).toFixed(2).replace('.', ',');
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** Limites do período (datas locais, inclusive) e navegação para o anterior/seguinte. */
function period(range, anchor) {
  if (!RANGES.includes(range)) throw new HttpError(400, 'Período inválido.');
  const d = DateTime.fromISO(anchor, { zone: time.TZ });
  const iso = (x) => x.toFormat('yyyy-LL-dd');
  if (range === 'day') {
    return { from: anchor, to: anchor, prev: time.addDays(anchor, -1), next: time.addDays(anchor, 1),
      label: `${time.WEEKDAYS_LONG[time.weekdayOf(anchor)]}, ${d.day} de ${time.MONTHS[d.month - 1]} de ${d.year}`, file: anchor };
  }
  if (range === 'week') {
    const mon = time.startOfWeek(anchor);
    const sun = time.addDays(mon, 6);
    return { from: mon, to: sun, prev: time.addDays(mon, -7), next: time.addDays(mon, 7),
      label: `Semana de ${time.formatDate(mon)} a ${time.formatDate(sun)}`, file: `semana-${mon}` };
  }
  if (range === 'month') {
    const first = d.startOf('month');
    return { from: iso(first), to: iso(first.endOf('month')), prev: iso(first.minus({ months: 1 })), next: iso(first.plus({ months: 1 })),
      label: `${cap(time.MONTHS[first.month - 1])} de ${first.year}`, file: first.toFormat('yyyy-LL') };
  }
  if (range === 'year') {
    const first = d.startOf('year');
    return { from: iso(first), to: iso(first.endOf('year')), prev: iso(first.minus({ years: 1 })), next: iso(first.plus({ years: 1 })),
      label: String(first.year), file: String(first.year) };
  }
  return { from: null, to: null, prev: null, next: null, label: 'Desde sempre', file: 'total' };
}

/** Serviços realizados no período; no ecrã os mais recentes primeiro (order 'desc'), no ficheiro por ordem cronológica. */
async function report(db, { range = 'month', date, now = new Date(), limit = ROW_LIMIT, order = 'desc' } = {}) {
  const today = time.todayLocal(now);
  const anchor = date && time.isValidDate(date) ? date : today;
  const p = period(range, anchor);

  // Faltas não contam: o serviço não foi feito
  const where = ["status = 'confirmed'", 'no_show = 0', 'end_at <= ?'];
  const args = [now.toISOString()];
  if (p.from) {
    where.push('start_at >= ?', 'start_at < ?');
    args.push(time.startOfLocalDay(p.from).toISOString(), time.startOfLocalDay(time.addDays(p.to, 1)).toISOString());
  }
  const sql = `FROM bookings WHERE ${where.join(' AND ')}`;

  const total = await db.get(`SELECT COUNT(*) AS n, COALESCE(SUM(price_cents), 0) AS cents ${sql}`, ...args);
  // Por serviço: uma marcação com vários serviços (ex.: Corte + Barba) conta em cada um deles
  const tally = new Map();
  for (const r of await db.all(`SELECT service_id, service_name, duration_min, price_cents, services_json ${sql}`, ...args)) {
    for (const s of serviceItems(r)) {
      const x = tally.get(s.name) || { name: s.name, count: 0, totalCents: 0 };
      x.count += 1;
      x.totalCents += s.priceCents;
      tally.set(s.name, x);
    }
  }
  const byService = [...tally.values()].sort((a, b) => b.totalCents - a.totalCents || b.count - a.count)
    .map((x) => ({ ...x, totalLabel: money(x.totalCents) }));
  const rows = (await db.all(
    `SELECT id, start_at, customer_name, service_name, duration_min, price_cents ${sql} ORDER BY start_at ${order === 'asc' ? 'ASC, id ASC' : 'DESC, id DESC'} LIMIT ?`, ...args, limit
  )).map((r) => {
    const l = time.toLocalParts(r.start_at);
    return { id: r.id, date: l.date, dateLabel: time.formatDate(l.date), time: l.time, customerName: r.customer_name,
      serviceName: r.service_name, durationMin: r.duration_min, priceCents: r.price_cents, priceLabel: money(r.price_cents) };
  });

  return {
    range, anchor, label: p.label, from: p.from, to: p.to, prev: p.prev, next: p.next,
    isCurrent: range === 'all' ? true : (today >= p.from && today <= p.to),
    totals: { count: total.n, totalCents: total.cents, totalLabel: money(total.cents) },
    byService, rows, truncated: total.n > rows.length, rowLimit: limit,
    fileName: `faturacao-${p.file}.csv`,
  };
}

/** Evita que o Excel execute fórmulas escondidas em nomes de clientes (=, +, -, @). */
function cell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV em português para o Excel: ";" como separador, vírgula decimal, UTF-8 com BOM. */
async function csv(db, opts = {}) {
  const r = await report(db, { ...opts, limit: CSV_LIMIT, order: 'asc' });
  const line = (...cols) => cols.map(cell).join(';');
  const out = [
    line('Data', 'Hora', 'Cliente', 'Serviço', 'Duração (min)', 'Preço (€)'),
    ...r.rows.map((x) => line(x.dateLabel, x.time, x.customerName, x.serviceName, x.durationMin, euros(x.priceCents))),
    '',
    line('Período', r.label),
    line('Total de serviços', r.totals.count),
    line('Valor total (€)', euros(r.totals.totalCents)),
    '',
    line('Serviço', 'Quantidade', 'Total (€)'),
    ...r.byService.map((x) => line(x.name, x.count, euros(x.totalCents))),
  ];
  if (r.truncated) out.push('', line('Aviso', `Só as primeiras ${CSV_LIMIT} linhas estão listadas; escolha um período mais curto.`));
  return { fileName: r.fileName, body: `﻿${out.join('\r\n')}\r\n` };
}

/**
 * Gráficos: faturação das últimas `count` semanas ou dos últimos `count` meses (o último é o período em curso).
 * Mesmas regras do resumo: só serviços realizados.
 */
async function chart(db, { view = 'month', now = new Date(), count = 12 } = {}) {
  if (!['week', 'month'].includes(view)) throw new HttpError(400, 'Gráfico inválido.');
  const today = time.todayLocal(now);
  const items = [];
  if (view === 'week') {
    const monday = time.startOfWeek(today);
    for (let i = count - 1; i >= 0; i--) {
      const from = time.addDays(monday, -7 * i);
      const to = time.addDays(from, 6);
      items.push({ key: from, from, to, label: time.formatDayMonth(from), longLabel: `Semana de ${time.formatDate(from)} a ${time.formatDate(to)}` });
    }
  } else {
    const first = DateTime.fromISO(today, { zone: time.TZ }).startOf('month');
    for (let i = count - 1; i >= 0; i--) {
      const m = first.minus({ months: i });
      items.push({ key: m.toFormat('yyyy-LL'), from: m.toFormat('yyyy-LL-dd'), to: m.endOf('month').toFormat('yyyy-LL-dd'),
        label: time.MONTHS[m.month - 1].slice(0, 3), longLabel: `${cap(time.MONTHS[m.month - 1])} de ${m.year}` });
    }
  }
  const byKey = new Map(items.map((x) => [x.key, Object.assign(x, { count: 0, totalCents: 0 })]));
  const rows = await db.all(
    "SELECT start_at, price_cents FROM bookings WHERE status = 'confirmed' AND no_show = 0 AND end_at <= ? AND start_at >= ? AND start_at < ?",
    now.toISOString(), time.startOfLocalDay(items[0].from).toISOString(), time.startOfLocalDay(time.addDays(items[items.length - 1].to, 1)).toISOString()
  );
  for (const r of rows) {
    const d = time.toLocalParts(r.start_at).date;
    const b = byKey.get(view === 'week' ? time.startOfWeek(d) : d.slice(0, 7));
    if (b) { b.count += 1; b.totalCents += r.price_cents; }
  }
  items.forEach((x, i) => { x.isCurrent = i === items.length - 1; x.totalLabel = money(x.totalCents); });
  const max = Math.max(...items.map((x) => x.totalCents));
  const bestIndex = max > 0 ? items.findIndex((x) => x.totalCents === max) : -1;
  // Média: só períodos completos desde o 1.º serviço. Os períodos antes dele não são "sem faturação", não existiam.
  const oldest = await db.get("SELECT MIN(start_at) AS s FROM bookings WHERE status = 'confirmed' AND no_show = 0 AND end_at <= ?", now.toISOString());
  const oldestDay = oldest && oldest.s ? time.toLocalParts(oldest.s).date : null;
  const oldestKey = !oldestDay ? null : view === 'week' ? time.startOfWeek(oldestDay) : oldestDay.slice(0, 7);
  const done = items.slice(0, -1).filter((x) => oldestKey !== null && x.key >= oldestKey); // o período atual ainda não acabou
  const avgCents = done.length ? Math.round(done.reduce((t, x) => t + x.totalCents, 0) / done.length) : 0;
  const top = items.map((x, i) => ({ i, x })).filter(({ x }) => x.totalCents > 0)
    .sort((a, b) => b.x.totalCents - a.x.totalCents || b.i - a.i).slice(0, 3).map(({ i }) => i);
  return {
    view, items, bestIndex, top, avgCents, avgLabel: money(avgCents),
    totalCents: items.reduce((t, x) => t + x.totalCents, 0), totalLabel: money(items.reduce((t, x) => t + x.totalCents, 0)),
  };
}

module.exports = { report, csv, chart, period, RANGES };
