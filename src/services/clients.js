'use strict';
// Clientes: lista (a partir das marcações) com visitas, faltas e serviço habitual, e o histórico de cada um.
// Um cliente é o mesmo telemóvel; sem telemóvel, o mesmo email; sem nenhum, o mesmo nome.
const time = require('../lib/time');
const { HttpError } = require('../lib/validate');
const { serviceItems, formatPrice, clientKey, clientIdOf } = require('./bookings');

const LIST_LIMIT = 500;

/** Para pesquisar sem acentos nem maiúsculas: "joão" encontra "Joao". */
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function statusOf(r, nowIso) {
  if (r.status === 'cancelled') return 'cancelled';
  if (r.no_show) return 'no_show';
  return r.end_at <= nowIso ? 'done' : 'upcoming';
}

const SELECT = `SELECT id, service_id, service_name, duration_min, price_cents, services_json, customer_name, customer_email, customer_phone,
  start_at, end_at, status, no_show, notes, source FROM bookings`;

/** Agrupa as marcações por cliente. As linhas vêm da mais recente para a mais antiga. */
function group(rows, nowIso) {
  const map = new Map();
  for (const r of rows) {
    const key = clientKey(r);
    let c = map.get(key);
    if (!c) {
      // Nome e contactos da marcação mais recente
      c = { key, id: clientIdOf(r), name: r.customer_name, phone: r.customer_phone || null, email: r.customer_email || null,
        visits: 0, noShows: 0, cancelled: 0, upcoming: 0, spentCents: 0, lastVisit: null, nextVisit: null, firstSeen: null, services: new Map(), rows: [] };
      map.set(key, c);
    }
    c.phone = c.phone || r.customer_phone || null;
    c.email = c.email || r.customer_email || null;
    c.firstSeen = r.start_at;
    c.rows.push(r);
    const st = statusOf(r, nowIso);
    if (st === 'cancelled') c.cancelled++;
    else if (st === 'no_show') c.noShows++;
    else if (st === 'upcoming') { c.upcoming++; c.nextVisit = r.start_at; }
    else {
      c.visits++;
      c.spentCents += r.price_cents;
      if (!c.lastVisit) c.lastVisit = r.start_at;
      for (const s of serviceItems(r)) c.services.set(s.name, (c.services.get(s.name) || 0) + 1);
    }
  }
  return [...map.values()];
}

function summary(c, now) {
  const usual = [...c.services.entries()].sort((a, b) => b[1] - a[1])[0];
  const last = c.lastVisit ? time.toLocalParts(c.lastVisit).date : null;
  const next = c.nextVisit ? time.toLocalParts(c.nextVisit) : null;
  return {
    id: c.id, name: c.name, phone: c.phone, email: c.email,
    visits: c.visits, noShows: c.noShows, cancelled: c.cancelled, upcoming: c.upcoming,
    spentCents: c.spentCents, spentLabel: formatPrice(c.spentCents),
    usualService: usual ? usual[0] : null,
    lastVisit: last, lastVisitLabel: last ? time.formatDate(last) : null,
    daysSinceLastVisit: last ? time.diffDays(last, time.todayLocal(now)) : null,
    nextVisit: next ? next.date : null, nextVisitLabel: next ? `${time.formatDate(next.date)} às ${next.time}` : null,
  };
}

/** Lista de clientes, os que vieram mais recentemente primeiro. q: pesquisa por nome, telemóvel ou email. */
async function listClients(db, { q = '', now = new Date() } = {}) {
  const nowIso = now.toISOString();
  const all = group(await db.all(`${SELECT} ORDER BY start_at DESC, id DESC`), nowIso);
  const needle = fold(q).trim();
  const digits = needle.replace(/\D/g, '');
  const found = !needle ? all : all.filter((c) => fold(c.name).includes(needle) || fold(c.email).includes(needle)
    || (digits.length >= 3 && String(c.phone || '').includes(digits)));
  const recent = (c) => c.lastVisit || c.nextVisit || c.rows[0].start_at;
  found.sort((a, b) => (recent(b) > recent(a) ? 1 : recent(b) < recent(a) ? -1 : 0));
  return {
    total: all.length, count: found.length, truncated: found.length > LIST_LIMIT,
    clients: found.slice(0, LIST_LIMIT).map((c) => summary(c, now)),
  };
}

/** Ficha de um cliente: resumo e todas as marcações (incluindo canceladas e faltas). */
async function clientHistory(db, id, { now = new Date() } = {}) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(id)) throw new HttpError(400, 'Cliente inválido.');
  const nowIso = now.toISOString();
  const c = group(await db.all(`${SELECT} ORDER BY start_at DESC, id DESC`), nowIso).find((x) => x.id === id);
  if (!c) throw new HttpError(404, 'Cliente não encontrado.');
  return {
    client: summary(c, now),
    bookings: c.rows.map((r) => {
      const l = time.toLocalParts(r.start_at);
      return { id: r.id, date: l.date, dateLabel: time.formatDate(l.date), time: l.time, serviceName: r.service_name,
        priceLabel: formatPrice(r.price_cents), status: statusOf(r, nowIso), notes: r.notes || null, source: r.source };
    }),
  };
}

module.exports = { listClients, clientHistory };
