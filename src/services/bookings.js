'use strict';
const crypto = require('node:crypto');
const time = require('../lib/time');
const { HttpError, normalizeEmail, normalizeName, normalizePhone, cleanText, toInt } = require('../lib/validate');
const availability = require('./availability');
const { config } = require('../config');
const clock = require('../lib/clock');

const MIN = 60e3;
// Anti-abuso por email na marcação pública
const MAX_ACTIVE_FUTURE_PER_EMAIL = 3;
const MAX_CREATED_PER_EMAIL_24H = 5;
// Serviços numa só marcação (ex.: Corte + Barba), feitos seguidos
const MAX_SERVICES = 2;
const newToken = (bytes) => crypto.randomBytes(bytes).toString('base64url');

function formatPrice(cents) {
  return (cents / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' });
}

/** Serviços de uma marcação: os vários (services_json) ou o único. */
function serviceItems(row) {
  if (row.services_json) {
    try {
      const items = JSON.parse(row.services_json);
      if (Array.isArray(items) && items.length) return items;
    } catch { /* usa o serviço principal */ }
  }
  return [{ id: row.service_id, name: row.service_name, durationMin: row.duration_min, priceCents: row.price_cents }];
}

/** Lista de ids de serviço do pedido (serviceIds: [1, 2] ou "1,2"; ou o antigo serviceId), sem repetidos. */
function parseServiceIds(body) {
  const raw = Array.isArray(body.serviceIds) ? body.serviceIds
    : body.serviceIds !== undefined && body.serviceIds !== null && body.serviceIds !== '' ? String(body.serviceIds).split(',') : [body.serviceId];
  return [...new Set(raw.map(toInt).filter((x) => x && x > 0))];
}

function serviceIdsError(ids) {
  if (!ids.length) return 'Escolha um serviço.';
  if (ids.length > MAX_SERVICES) return `Pode escolher no máximo ${MAX_SERVICES} serviços por marcação.`;
  return null;
}

/** Junta os serviços escolhidos numa marcação: nome "A + B", durações e preços somados. */
async function resolveServices(db, ids) {
  const list = [];
  for (const id of ids) {
    const s = await db.get('SELECT * FROM services WHERE id = ? AND active = 1 AND deleted = 0', id);
    if (!s) throw new HttpError(400, 'Esse serviço não existe ou já não está disponível.', { fields: { serviceId: 'Serviço indisponível.' } });
    list.push(s);
  }
  return {
    id: list[0].id,
    name: list.map((s) => s.name).join(' + '),
    duration_min: list.reduce((t, s) => t + s.duration_min, 0),
    price_cents: list.reduce((t, s) => t + s.price_cents, 0),
    services_json: list.length > 1
      ? JSON.stringify(list.map((s) => ({ id: s.id, name: s.name, durationMin: s.duration_min, priceCents: s.price_cents }))) : null,
  };
}

/** Duração total de vários serviços ativos (para as horas livres). Lança 404 se algum não existir. */
async function totalDuration(db, ids) {
  const err = serviceIdsError(ids);
  if (err) throw new HttpError(400, err);
  let total = 0;
  for (const id of ids) {
    const s = await db.get('SELECT duration_min FROM services WHERE id = ? AND active = 1 AND deleted = 0', id);
    if (!s) throw new HttpError(404, 'Serviço não encontrado.');
    total += s.duration_min;
  }
  return total;
}

/** Um cliente é o mesmo telemóvel; sem telemóvel, o mesmo email; sem nenhum, o mesmo nome. */
function clientKey(r) {
  if (r.customer_phone) return `p:${r.customer_phone}`;
  if (r.customer_email) return `e:${r.customer_email.toLowerCase()}`;
  return `n:${String(r.customer_name || '').trim().toLowerCase()}`;
}
// Identificador opaco do cliente (os contactos nunca vão no endereço dos pedidos)
const clientIdOf = (r) => crypto.createHash('sha256').update(clientKey(r)).digest('base64url').slice(0, 16);

/**
 * Faltas do cliente (mesmo telemóvel ou mesmo email; sem contactos, o mesmo nome, como na lista de
 * clientes), para o aviso na agenda. Expressão SQL para usar como coluna, com a marcação com o alias "b".
 */
const CLIENT_NO_SHOWS_SQL = `(SELECT COUNT(*) FROM bookings o WHERE o.no_show = 1 AND o.status = 'confirmed'
    AND ((b.customer_phone IS NOT NULL AND b.customer_phone <> '' AND o.customer_phone = b.customer_phone)
      OR (b.customer_email IS NOT NULL AND b.customer_email <> '' AND lower(o.customer_email) = lower(b.customer_email))
      OR (COALESCE(b.customer_phone, '') = '' AND COALESCE(b.customer_email, '') = ''
        AND COALESCE(o.customer_phone, '') = '' AND COALESCE(o.customer_email, '') = ''
        AND lower(trim(o.customer_name)) = lower(trim(b.customer_name)))))`;

function whatsappLinks(row, local) {
  if (!row.customer_phone) return null;
  const phone = `351${row.customer_phone}`;
  const firstName = row.customer_name.split(' ')[0];
  const when = `${time.WEEKDAYS[local.weekday]}, ${time.formatDate(local.date)} às ${local.time}`;
  const confirm = `Olá ${firstName}! A sua marcação na ${config.shopName} está confirmada: ${row.service_name}, ${when}. Até já!`;
  const reminder = `Olá ${firstName}! Lembrete da sua marcação na ${config.shopName}: ${row.service_name}, ${when}. Se não puder vir, avise-nos por favor.`;
  const links = {
    confirm: `https://wa.me/${phone}?text=${encodeURIComponent(confirm)}`,
    reminder: `https://wa.me/${phone}?text=${encodeURIComponent(reminder)}`,
  };
  if (config.googleReviewUrl) {
    const review = `Olá ${firstName}! Obrigado pela sua visita. Se gostou, deixe-nos uma avaliação no Google, ajuda-nos muito: ${config.googleReviewUrl}

${config.shopName}`;
    links.review = `https://wa.me/${phone}?text=${encodeURIComponent(review)}`;
  }
  return links;
}

/** Converte uma linha da BD para o formato da API (hora local de Lisboa). */
function present(row, { admin = false } = {}) {
  const local = time.toLocalParts(row.start_at);
  const localEnd = time.toLocalParts(row.end_at);
  const items = serviceItems(row);
  const base = {
    id: row.id,
    serviceName: row.service_name,
    serviceIds: items.map((s) => s.id),
    items: items.map((s) => ({ name: s.name, durationMin: s.durationMin, priceCents: s.priceCents, priceLabel: formatPrice(s.priceCents) })),
    durationMin: row.duration_min,
    priceCents: row.price_cents,
    priceLabel: formatPrice(row.price_cents),
    date: local.date,
    time: local.time,
    endTime: localEnd.time,
    dateLabel: time.formatDate(local.date),
    weekday: time.WEEKDAYS_LONG[local.weekday],
    longDateLabel: time.formatLongDate(local.date),
  };
  if (!admin) return base;
  return {
    ...base,
    serviceId: row.service_id,
    startAt: row.start_at,
    endAt: row.end_at,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    status: row.status,
    source: row.source,
    notes: row.notes,
    forcedOverlap: !!row.forced_overlap,
    reviewEmailSent: row.review_email_sent,
    createdAt: row.created_at,
    whatsapp: whatsappLinks(row, local),
    ended: row.end_at <= clock.now().toISOString(),
    started: row.start_at <= clock.now().toISOString(),
    noShow: !!row.no_show,
    // Faltas deste cliente em todas as marcações (só vem nas listas da agenda)
    clientNoShows: Number(row.client_no_shows) || 0,
    clientId: clientIdOf(row),
    reviewRequest: row.review_request || null,
    reviewRequestAt: row.review_request_at || null,
  };
}

/** Valida o corpo de uma marcação pública. Lança HttpError 400 com erros por campo. */
function validatePublicInput(body = {}) {
  const errors = {};
  const serviceIds = parseServiceIds(body);
  const svcErr = serviceIdsError(serviceIds);
  if (svcErr) errors.serviceId = svcErr;
  if (!time.isValidDate(body.date)) errors.date = 'Escolha um dia válido.';
  if (!time.isValidTime(body.time)) errors.time = 'Escolha uma hora válida.';
  const name = normalizeName(body.name);
  if (!name) errors.name = 'Indique o seu nome (pelo menos 2 caracteres).';
  const email = normalizeEmail(body.email);
  if (!email) errors.email = 'Indique um email válido.';
  const phone = normalizePhone(body.phone);
  if (!phone) errors.phone = 'Indique um telemóvel português válido (9 dígitos, começa por 9).';
  if (body.consent !== true && body.consent !== 'true' && body.consent !== 'on') {
    errors.consent = 'É necessário aceitar o tratamento de dados para marcar.';
  }
  if (Object.keys(errors).length) throw new HttpError(400, 'Verifique os campos assinalados.', { fields: errors });
  return { serviceId: serviceIds[0], serviceIds, date: body.date, time: body.time, name, email, phone };
}

/** Valida o corpo de uma marcação manual (barbeiro). Email e telefone opcionais. */
function validateManualInput(body = {}) {
  const errors = {};
  const serviceIds = parseServiceIds(body);
  const svcErr = serviceIdsError(serviceIds);
  if (svcErr) errors.serviceId = svcErr;
  if (!time.isValidDate(body.date)) errors.date = 'Data inválida.';
  if (!time.isValidTime(body.time)) errors.time = 'Hora inválida.';
  const name = normalizeName(body.name);
  if (!name) errors.name = 'Nome obrigatório (pelo menos 2 caracteres).';
  let email = null;
  if (body.email && String(body.email).trim()) {
    email = normalizeEmail(body.email);
    if (!email) errors.email = 'Email inválido.';
  }
  let phone = null;
  if (body.phone && String(body.phone).trim()) {
    phone = normalizePhone(body.phone);
    if (!phone) errors.phone = 'Telemóvel inválido (9 dígitos, começa por 9).';
  }
  if (Object.keys(errors).length) throw new HttpError(400, 'Verifique os campos assinalados.', { fields: errors });
  return {
    serviceId: serviceIds[0], serviceIds, date: body.date, time: body.time, name, email, phone,
    notes: cleanText(body.notes, 300) || null,
    force: body.force === true || body.force === 'true',
  };
}

/** Anti-abuso na marcação pública: limita marcações por email e por telemóvel. */
async function checkContactLimits(db, email, phone, now) {
  const nowIso = now.toISOString();
  const activeByPhone = (await db.get(
    "SELECT COUNT(*) AS n FROM bookings WHERE customer_phone = ? AND status = 'confirmed' AND start_at > ?", phone, nowIso
  )).n;
  if (activeByPhone >= MAX_ACTIVE_FUTURE_PER_EMAIL) {
    throw new HttpError(429, `Este telemóvel já tem ${activeByPhone} marcações ativas. Para marcar mais, contacte a barbearia.`);
  }
  const active = (await db.get(
    "SELECT COUNT(*) AS n FROM bookings WHERE customer_email = ? AND status = 'confirmed' AND start_at > ?", email, nowIso
  )).n;
  if (active >= MAX_ACTIVE_FUTURE_PER_EMAIL) {
    throw new HttpError(429, `Já tem ${active} marcações ativas. Para marcar mais, contacte a barbearia.`);
  }
  const since = new Date(now.getTime() - 24 * 3600e3).toISOString();
  const recent = (await db.get('SELECT COUNT(*) AS n FROM bookings WHERE customer_email = ? AND created_at > ?', email, since)).n;
  if (recent >= MAX_CREATED_PER_EMAIL_24H) {
    throw new HttpError(429, 'Foram feitas demasiadas marcações com este email nas últimas 24 horas. Tente mais tarde ou contacte a barbearia.');
  }
}

/**
 * Cria uma marcação. Tudo corre numa transação de escrita (bloqueia outras escritas), que volta a
 * verificar a disponibilidade imediatamente antes do INSERT. Assim, duas marcações simultâneas no
 * mesmo slot nunca passam: a segunda recebe 409.
 *
 * input: já validado (validatePublicInput / validateManualInput)
 * opts:  { source: 'online'|'manual', now: Date, ip }
 */
async function createBooking(db, input, { source, now, ip = null }) {
  return db.tx(async (t) => {
    const service = await resolveServices(t, input.serviceIds || [input.serviceId]);

    const start = time.localToDate(input.date, input.time);
    // Horas inexistentes (ex.: 01:30 no dia em que a hora avança) são rejeitadas.
    if (time.toLocalParts(start).time !== input.time || time.toLocalParts(start).date !== input.date) {
      throw new HttpError(400, 'Essa hora não existe nesse dia (mudança de hora).');
    }
    const end = new Date(start.getTime() + service.duration_min * MIN);
    const settings = await availability.getSettings(t);
    let forced = 0;

    if (source === 'online') {
      if (start.getTime() <= now.getTime()) throw new HttpError(400, 'Não é possível marcar no passado.');
      if (start.getTime() < now.getTime() + settings.minNoticeMinutes * MIN) {
        throw new HttpError(400, `As marcações online têm de ser feitas com pelo menos ${settings.minNoticeMinutes} minutos de antecedência.`);
      }
      if (time.diffDays(time.todayLocal(now), input.date) > settings.maxAdvanceDays) {
        throw new HttpError(400, `Só é possível marcar até ${settings.maxAdvanceDays} dias de antecedência.`);
      }
      await checkContactLimits(t, input.email, input.phone, now);
      const free = await availability.getSlotsForDay(t, { date: input.date, durationMin: service.duration_min, now });
      if (!free.some((s) => s.start.getTime() === start.getTime())) {
        throw new HttpError(409, 'Esse horário já não está disponível. Escolha outra hora, por favor.', { code: 'SLOT_TAKEN' });
      }
    } else {
      const conflicts = await availability.getBusyIntervals(t, start.toISOString(), end.toISOString());
      const warnings = [];
      if (conflicts.some((c) => c.kind === 'booking')) warnings.push('Sobrepõe-se a outra marcação.');
      else if (settings.bufferMinutes > 0) {
        const pad = settings.bufferMinutes * MIN;
        const near = await availability.getBusyIntervals(t, new Date(start.getTime() - pad).toISOString(), new Date(end.getTime() + pad).toISOString());
        if (near.some((c) => c.kind === 'booking')) warnings.push(`Fica sem os ${settings.bufferMinutes} min de intervalo para outra marcação.`);
      }
      if (conflicts.some((c) => c.kind === 'block')) warnings.push('Sobrepõe-se a um horário bloqueado.');
      if (!(await availability.isWithinWorkingHours(t, start, end))) warnings.push('Fica fora do horário de trabalho (ou na pausa).');
      if (end.getTime() <= now.getTime()) warnings.push('A marcação fica no passado.');
      if (warnings.length) {
        if (!input.force) {
          throw new HttpError(409, `Atenção: ${warnings.join(' ')} Quer marcar mesmo assim?`, { code: 'CONFLICT', canForce: true, warnings });
        }
        forced = 1;
      }
    }

    const info = await t.run(
      `INSERT INTO bookings (service_id, service_name, duration_min, price_cents, customer_name, customer_email, customer_phone,
                             start_at, end_at, status, source, notes, forced_overlap, optout_token, consent_at, created_ip, created_at, public_token,
                             services_json, manage_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      service.id, service.name, service.duration_min, service.price_cents,
      input.name, input.email || null, input.phone || null,
      start.toISOString(), end.toISOString(), source, input.notes || null, forced,
      input.email ? crypto.randomBytes(24).toString('base64url') : null,
      source === 'online' ? now.toISOString() : null,
      ip, now.toISOString(), newToken(18), service.services_json, newToken(24)
    );
    return t.get('SELECT * FROM bookings WHERE id = ?', info.lastInsertRowid);
  });
}

/**
 * Altera uma marcação (pelo barbeiro): serviço, dia, hora, nome, contactos e notas.
 * Tal como na marcação manual, conflitos (sobreposição, fora de horas, bloqueio) só passam com force.
 * O preço e a duração só mudam se mudar o serviço. Se a hora mudar, o lembrete volta a ficar por enviar.
 * Devolve { row, changedWhen }.
 */
async function updateBooking(db, id, input, { now }) {
  return db.tx(async (t) => {
    const old = await t.get("SELECT * FROM bookings WHERE id = ? AND status = 'confirmed'", id);
    if (!old) throw new HttpError(404, 'Marcação não encontrada ou já cancelada.');
    // Os mesmos serviços: mantém nomes e preços de quando foi marcada (mesmo que o serviço tenha mudado entretanto)
    const oldIds = serviceItems(old).map((s) => s.id);
    const newIds = input.serviceIds || [input.serviceId];
    const sameService = newIds.length === oldIds.length && newIds.every((id, i) => Number(id) === oldIds[i]);
    const service = sameService
      ? { id: old.service_id, name: old.service_name, duration_min: old.duration_min, price_cents: old.price_cents, services_json: old.services_json }
      : await resolveServices(t, newIds);

    const start = time.localToDate(input.date, input.time);
    if (time.toLocalParts(start).time !== input.time || time.toLocalParts(start).date !== input.date) {
      throw new HttpError(400, 'Essa hora não existe nesse dia (mudança de hora).');
    }
    const end = new Date(start.getTime() + service.duration_min * MIN);
    const settings = await availability.getSettings(t);
    const opts = { excludeBookingId: id };
    const conflicts = await availability.getBusyIntervals(t, start.toISOString(), end.toISOString(), opts);
    const warnings = [];
    if (conflicts.some((c) => c.kind === 'booking')) warnings.push('Sobrepõe-se a outra marcação.');
    else if (settings.bufferMinutes > 0) {
      const pad = settings.bufferMinutes * MIN;
      const near = await availability.getBusyIntervals(t, new Date(start.getTime() - pad).toISOString(), new Date(end.getTime() + pad).toISOString(), opts);
      if (near.some((c) => c.kind === 'booking')) warnings.push(`Fica sem os ${settings.bufferMinutes} min de intervalo para outra marcação.`);
    }
    if (conflicts.some((c) => c.kind === 'block')) warnings.push('Sobrepõe-se a um horário bloqueado.');
    if (!(await availability.isWithinWorkingHours(t, start, end))) warnings.push('Fica fora do horário de trabalho (ou na pausa).');
    if (end.getTime() <= now.getTime()) warnings.push('A marcação fica no passado.');
    if (warnings.length && !input.force) {
      throw new HttpError(409, `Atenção: ${warnings.join(' ')} Quer guardar mesmo assim?`, { code: 'CONFLICT', canForce: true, warnings });
    }

    const changedWhen = start.toISOString() !== old.start_at || !sameService;
    await t.run(
      `UPDATE bookings SET service_id = ?, service_name = ?, duration_min = ?, price_cents = ?,
         customer_name = ?, customer_email = ?, customer_phone = ?, notes = ?, start_at = ?, end_at = ?,
         forced_overlap = ?, optout_token = COALESCE(optout_token, ?), updated_at = ?,
         services_json = ?, manage_token = COALESCE(manage_token, ?),
         reminder_sent = CASE WHEN ? THEN 0 ELSE reminder_sent END,
         reminder_attempts = CASE WHEN ? THEN 0 ELSE reminder_attempts END,
         review_email_sent = CASE WHEN ? AND review_email_sent <> 1 AND COALESCE(review_email_status, '') NOT IN ('optout', 'already_asked')
                                   AND COALESCE(review_email_status, '') NOT LIKE 'manual_%' THEN 0 ELSE review_email_sent END
       WHERE id = ?`,
      service.id, service.name, service.duration_min, service.price_cents,
      input.name, input.email || null, input.phone || null, input.notes || null, start.toISOString(), end.toISOString(),
      warnings.length ? 1 : 0, input.email ? newToken(24) : null, now.toISOString(),
      service.services_json, newToken(24),
      changedWhen ? 1 : 0, changedWhen ? 1 : 0, changedWhen ? 1 : 0, id
    );
    return { row: await t.get('SELECT * FROM bookings WHERE id = ?', id), changedWhen, emailAdded: !!input.email && input.email !== old.customer_email };
  });
}

/** Cancela (apaga logicamente) uma marcação. Nunca envia email de review depois disto. */
async function cancelBooking(db, id, now) {
  const r = await db.run(
    `UPDATE bookings SET status = 'cancelled', cancelled_at = ?,
       review_email_sent = CASE WHEN review_email_sent = 0 THEN -1 ELSE review_email_sent END,
       review_email_status = CASE WHEN review_email_sent = 0 THEN 'cancelled' ELSE review_email_status END
     WHERE id = ? AND status = 'confirmed'`,
    now.toISOString(), id
  );
  return r.changes > 0;
}

/* ---------- Faltas ---------- */

/**
 * Marca (ou desfaz) que o cliente faltou. Só depois da hora da marcação.
 * Uma falta não entra na faturação e o cliente não recebe o pedido de avaliação.
 */
async function setNoShow(db, id, on, now) {
  return db.tx(async (t) => {
    const row = await t.get("SELECT * FROM bookings WHERE id = ? AND status = 'confirmed'", id);
    if (!row) throw new HttpError(404, 'Marcação não encontrada.');
    if (on && row.start_at > now.toISOString()) throw new HttpError(400, 'Só pode marcar a falta depois da hora da marcação.');
    await t.run('UPDATE bookings SET no_show = ?, no_show_at = ? WHERE id = ?', on ? 1 : 0, on ? now.toISOString() : null, id);
    if (on) {
      await t.run("UPDATE bookings SET review_email_sent = -1, review_email_status = 'no_show' WHERE id = ? AND review_email_sent = 0", id);
    } else {
      await t.run("UPDATE bookings SET review_email_sent = 0, review_email_status = NULL WHERE id = ? AND review_email_sent = -1 AND review_email_status = 'no_show'", id);
    }
    return present(await t.get(`SELECT b.*, ${CLIENT_NO_SHOWS_SQL} AS client_no_shows FROM bookings b WHERE b.id = ?`, id), { admin: true });
  });
}

/* ---------- Link do cliente (no email): ver, cancelar e remarcar ---------- */

const MANAGE_TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

async function findByManageToken(db, token) {
  if (typeof token !== 'string' || !MANAGE_TOKEN_RE.test(token)) return null;
  return (await db.get('SELECT * FROM bookings WHERE manage_token = ?', token)) || null;
}

/** Ainda dá para o cliente mudar sozinho? (até X horas antes, definido nas regras) */
function clientCanChange(row, settings, now) {
  return row.status === 'confirmed' && !row.no_show
    && now.getTime() < Date.parse(row.start_at) - settings.clientChangeHours * 3600e3;
}

function changeDeadlineError(settings) {
  const h = settings.clientChangeHours;
  return new HttpError(400, `Já não é possível alterar online: só até ${h === 1 ? '1 hora' : `${h} horas`} antes da marcação. Contacte a barbearia, por favor.`, { code: 'TOO_LATE' });
}

/** O que o cliente vê na página da sua marcação (nunca mostra os contactos guardados). */
async function presentForClient(db, row, now) {
  const settings = await availability.getSettings(db);
  return {
    ...present(row),
    status: row.status,
    firstName: String(row.customer_name || '').split(/\s+/)[0],
    past: row.start_at <= now.toISOString(),
    canChange: clientCanChange(row, settings, now),
    changeHours: settings.clientChangeHours,
  };
}

async function loadForClientChange(t, token, now) {
  const row = await findByManageToken(t, token);
  if (!row || row.status !== 'confirmed') throw new HttpError(404, 'Marcação não encontrada ou já cancelada.');
  const settings = await availability.getSettings(t);
  if (!clientCanChange(row, settings, now)) throw changeDeadlineError(settings);
  return { row, settings };
}

/** O cliente cancela pelo link. Devolve a linha atualizada. */
async function cancelByClient(db, token, now) {
  return db.tx(async (t) => {
    const { row } = await loadForClientChange(t, token, now);
    await cancelBooking(t, row.id, now);
    return t.get('SELECT * FROM bookings WHERE id = ?', row.id);
  });
}

/**
 * O cliente muda o dia/hora pelo link. Mesmas regras da marcação online (antecedência, horas livres);
 * a própria marcação não conta como ocupada. Devolve { row, old }.
 */
async function rescheduleByClient(db, token, { date, time: hhmm }, now) {
  if (!time.isValidDate(date) || !time.isValidTime(hhmm)) throw new HttpError(400, 'Escolha um dia e uma hora válidos.');
  return db.tx(async (t) => {
    const { row, settings } = await loadForClientChange(t, token, now);
    const start = time.localToDate(date, hhmm);
    if (time.toLocalParts(start).time !== hhmm || time.toLocalParts(start).date !== date) {
      throw new HttpError(400, 'Essa hora não existe nesse dia (mudança de hora).');
    }
    if (start.getTime() < now.getTime() + settings.minNoticeMinutes * MIN) {
      throw new HttpError(400, `As marcações online têm de ser feitas com pelo menos ${settings.minNoticeMinutes} minutos de antecedência.`);
    }
    if (time.diffDays(time.todayLocal(now), date) > settings.maxAdvanceDays) {
      throw new HttpError(400, `Só é possível marcar até ${settings.maxAdvanceDays} dias de antecedência.`);
    }
    const free = await availability.getSlotsForDay(t, { date, durationMin: row.duration_min, now, excludeBookingId: row.id });
    if (!free.some((s) => s.start.getTime() === start.getTime())) {
      throw new HttpError(409, 'Esse horário já não está disponível. Escolha outra hora, por favor.', { code: 'SLOT_TAKEN' });
    }
    const end = new Date(start.getTime() + row.duration_min * MIN);
    await t.run(
      `UPDATE bookings SET start_at = ?, end_at = ?, updated_at = ?, reminder_sent = 0, reminder_attempts = 0
       WHERE id = ?`,
      start.toISOString(), end.toISOString(), now.toISOString(), row.id
    );
    return { row: await t.get('SELECT * FROM bookings WHERE id = ?', row.id), old: row };
  });
}

const REVIEW_REQUEST_DAYS = 7;

/**
 * Condição SQL (marcação com o alias "b"): a este cliente — mesmo email ou mesmo telemóvel — já foi
 * pedida avaliação noutra marcação (email automático enviado/a enviar, ou pedido por WhatsApp).
 * Cada pessoa só pode avaliar uma vez no Google, por isso só se pede uma vez a cada cliente.
 */
const ALREADY_ASKED_SQL = `EXISTS (SELECT 1 FROM bookings o WHERE o.id <> b.id
    AND (o.review_email_sent IN (1, 2) OR o.review_request = 'whatsapp')
    AND ((b.customer_email IS NOT NULL AND b.customer_email <> '' AND lower(o.customer_email) = lower(b.customer_email))
      OR (b.customer_phone IS NOT NULL AND b.customer_phone <> '' AND o.customer_phone = b.customer_phone)))`;

/** Já foi pedida avaliação a este cliente noutra marcação? */
async function alreadyAskedForReview(db, bookingId) {
  return Boolean(await db.get(`SELECT 1 AS x FROM bookings b WHERE b.id = ? AND ${ALREADY_ASKED_SQL}`, bookingId));
}

/**
 * Clientes atendidos nos últimos 7 dias, com telemóvel, a quem ainda não foi pedida avaliação
 * (nem por WhatsApp nem por email automático já enviado).
 */
async function listPendingReviewRequests(db, now) {
  const since = new Date(now.getTime() - REVIEW_REQUEST_DAYS * 24 * 3600e3).toISOString();
  const rows = await db.all(
    `SELECT * FROM bookings b
     WHERE status = 'confirmed' AND no_show = 0 AND customer_phone IS NOT NULL AND review_request IS NULL
       AND review_email_sent NOT IN (1, 2) AND end_at <= ? AND end_at > ?
       AND NOT ${ALREADY_ASKED_SQL}
     ORDER BY end_at DESC LIMIT 50`,
    now.toISOString(), since
  );
  // O mesmo cliente com várias marcações na semana aparece uma vez só (a mais recente)
  const seen = new Set();
  return rows.filter((r) => !seen.has(r.customer_phone) && seen.add(r.customer_phone)).map((r) => present(r, { admin: true }));
}

/**
 * Marca o pedido de avaliação: 'whatsapp' (enviado) ou 'dismissed' (dispensado); null desfaz.
 * Se ficar pedido/dispensado, o email automático deixa de ser enviado (não pedir duas vezes).
 */
async function setReviewRequest(db, id, kind, now) {
  if (kind !== null && !['whatsapp', 'dismissed'].includes(kind)) throw new HttpError(400, 'Opção inválida.');
  return db.tx(async (t) => {
    const row = await t.get("SELECT * FROM bookings WHERE id = ? AND status = 'confirmed'", id);
    if (!row) throw new HttpError(404, 'Marcação não encontrada.');
    await t.run('UPDATE bookings SET review_request = ?, review_request_at = ? WHERE id = ?', kind, kind ? now.toISOString() : null, id);
    if (kind) {
      await t.run("UPDATE bookings SET review_email_sent = -1, review_email_status = 'manual_' || ? WHERE id = ? AND review_email_sent = 0", kind, id);
    } else {
      await t.run("UPDATE bookings SET review_email_sent = 0, review_email_status = NULL WHERE id = ? AND review_email_sent = -1 AND review_email_status LIKE 'manual_%'", id);
    }
    return present(await t.get('SELECT * FROM bookings WHERE id = ?', id), { admin: true });
  });
}

async function listBookings(db, fromDate, toDate, { includeCancelled = false } = {}) {
  const from = time.startOfLocalDay(fromDate).toISOString();
  const to = time.startOfLocalDay(time.addDays(toDate, 1)).toISOString();
  const rows = await db.all(
    `SELECT b.*, ${CLIENT_NO_SHOWS_SQL} AS client_no_shows FROM bookings b
     WHERE b.start_at >= ? AND b.start_at < ? ${includeCancelled ? '' : "AND b.status = 'confirmed'"} ORDER BY b.start_at`,
    from, to
  );
  return rows.map((r) => present(r, { admin: true }));
}

module.exports = {
  alreadyAskedForReview,
  validatePublicInput, validateManualInput, createBooking, updateBooking, cancelBooking, listBookings, present, formatPrice,
  listPendingReviewRequests, setReviewRequest, setNoShow,
  findByManageToken, presentForClient, cancelByClient, rescheduleByClient, totalDuration, parseServiceIds, serviceItems,
  clientKey, clientIdOf,
  MAX_ACTIVE_FUTURE_PER_EMAIL, MAX_SERVICES, CLIENT_NO_SHOWS_SQL,
};
