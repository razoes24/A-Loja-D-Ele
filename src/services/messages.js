'use strict';
// Emails automáticos aos clientes (confirmação, lembrete e pedido de avaliação): textos padrão,
// textos personalizados pelo barbeiro (guardados em settings), ligar/desligar e a geração do email.
const time = require('../lib/time');
const { HttpError } = require('../lib/validate');
const { config } = require('../config');

const KINDS = {
  confirm: {
    label: 'Confirmação da marcação',
    when: 'Enviado logo que o cliente marca (ou quando o barbeiro marca ou altera uma marcação com email).',
    subject: 'Marcação confirmada: {data} às {hora}',
    body: [
      'Olá {nome},',
      '',
      'A sua marcação na {loja} está confirmada:',
      '{servico} · {data_longa} às {hora}',
      '{morada}',
      '',
      '{link_gerir}',
      'Alguma dúvida? Contacte-nos: {contacto}.',
      '',
      'Até breve,',
      '{assinatura}',
    ].join('\n'),
  },
  reminder: {
    label: 'Lembrete antes da marcação',
    when: 'Enviado automaticamente algumas horas antes da marcação.',
    subject: 'Lembrete: a sua marcação é {quando}',
    body: [
      'Olá {nome},',
      '',
      'Só para lembrar: a sua marcação na {loja} é {quando}.',
      '{servico} · {data_longa} às {hora}',
      '{morada}',
      '',
      'Se não puder vir, cancele ou mude a hora aqui, por favor:',
      '{link_gerir}',
      '',
      'Até já,',
      '{assinatura}',
    ].join('\n'),
  },
  order: {
    label: 'Confirmação de reserva de produtos',
    when: 'Enviado logo que o cliente reserva produtos na loja (só se deixar email).',
    subject: 'Reserva de produtos recebida',
    body: [
      'Olá {nome},',
      '',
      'Recebemos a sua reserva de produtos na {loja}:',
      '{produtos}',
      'Total a pagar na loja: {total}',
      '',
      'Paga quando levantar. Avisamos assim que estiver pronto.',
      '{morada}',
      'Alguma dúvida? Contacte-nos: {contacto}.',
      '',
      'Até breve,',
      '{assinatura}',
    ].join('\n'),
  },
  order_ready: {
    label: 'Produtos prontos a levantar',
    when: 'Enviado quando o barbeiro toca em "Está pronto" numa reserva de produtos (só se o cliente deixou email).',
    subject: 'Os seus produtos estão prontos a levantar',
    body: [
      'Olá {nome},',
      '',
      'A sua reserva já está embalada e pronta a levantar na {loja}:',
      '{produtos}',
      'Total a pagar na loja: {total}',
      '',
      'Pode passar quando quiser, dentro do horário da loja.',
      '{morada}',
      'Alguma dúvida? Contacte-nos: {contacto}.',
      '',
      'Até já,',
      '{assinatura}',
    ].join('\n'),
  },
  review: {
    label: 'Pedido de avaliação no Google',
    when: 'Enviado umas horas depois da visita, só uma vez a cada cliente.',
    subject: 'Obrigado pela visita, {nome}',
    body: [
      'Olá {nome},',
      '',
      'Obrigado por ter vindo à {loja}. Espero que tenha gostado do resultado!',
      '',
      'Se tiver um minuto, deixar uma avaliação no Google ajuda-nos muito:',
      '{link_avaliacao}',
      '',
      'Até à próxima,',
      '{assinatura}',
    ].join('\n'),
    required: ['{link_avaliacao}'],
  },
};

const VARIABLES = [
  ['{nome}', 'Primeiro nome do cliente'],
  ['{nome_completo}', 'Nome completo do cliente'],
  ['{servico}', 'Serviço marcado'],
  ['{data}', 'Dia (16/10/2026)'],
  ['{data_longa}', 'Dia por extenso (sexta-feira, 16 de outubro)'],
  ['{hora}', 'Hora (15:00)'],
  ['{quando}', '"hoje às 15:00", "amanhã às 15:00" ou o dia e a hora'],
  ['{duracao}', 'Duração (40 min)'],
  ['{preco}', 'Preço (12,50 €)'],
  ['{loja}', 'Nome da barbearia'],
  ['{morada}', 'Morada da barbearia'],
  ['{contacto}', 'Contacto da barbearia'],
  ['{assinatura}', 'Assinatura (nome do barbeiro e da barbearia)'],
  ['{link_avaliacao}', 'Link para deixar avaliação no Google (só no pedido de avaliação)'],
  ['{link_gerir}', 'Link para o cliente cancelar ou mudar a hora da marcação'],
  ['{produtos}', 'Lista de produtos reservados (só na confirmação de reserva de produtos)'],
  ['{total}', 'Total da reserva de produtos'],
];

const REMINDER_HOURS = [2, 3, 6, 12, 24, 48];
const DEFAULT_REMINDER_HOURS = 24;
const key = (kind, part) => `msg_${kind}_${part}`;

function assertKind(kind) {
  if (!KINDS[kind]) throw new HttpError(404, 'Mensagem desconhecida.');
}

async function readAll(db) {
  const rows = await db.all("SELECT key, value FROM settings WHERE key LIKE 'msg_%'");
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** Configuração de uma mensagem: ligada?, assunto e texto (personalizados ou padrão). */
async function get(db, kind, all = null) {
  assertKind(kind);
  const s = all || (await readAll(db));
  const def = KINDS[kind];
  const subject = s[key(kind, 'subject')] ?? def.subject;
  const body = s[key(kind, 'body')] ?? def.body;
  const out = {
    kind, label: def.label, when: def.when,
    enabled: (s[key(kind, 'enabled')] ?? '1') === '1',
    subject, body,
    defaultSubject: def.subject, defaultBody: def.body,
    isDefault: subject === def.subject && body === def.body,
  };
  if (kind === 'reminder') {
    const h = Number(s[key(kind, 'hours')]);
    out.hours = REMINDER_HOURS.includes(h) ? h : DEFAULT_REMINDER_HOURS;
  }
  return out;
}

async function getAll(db) {
  const all = await readAll(db);
  const items = {};
  for (const kind of Object.keys(KINDS)) items[kind] = await get(db, kind, all);
  return items;
}

const up = 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';

/** Guarda as alterações do barbeiro. Campos ausentes ficam como estavam. */
async function update(db, kind, body = {}) {
  assertKind(kind);
  const def = KINDS[kind];
  const errors = {};
  let subject;
  let text;
  if (body.subject !== undefined) {
    subject = String(body.subject).replace(/[\r\n]+/g, ' ').trim();
    if (subject.length < 2 || subject.length > 150) errors.subject = 'O assunto tem de ter entre 2 e 150 caracteres.';
  }
  if (body.body !== undefined) {
    text = String(body.body).replace(/\r\n?/g, '\n').trim();
    if (text.length < 5 || text.length > 3000) errors.body = 'O texto tem de ter entre 5 e 3000 caracteres.';
    for (const v of def.required || []) if (!text.includes(v)) errors.body = `O texto tem de incluir ${v} (é aí que vai o link).`;
  }
  let hours;
  if (kind === 'reminder' && body.hours !== undefined) {
    hours = Number(body.hours);
    if (!REMINDER_HOURS.includes(hours)) errors.hours = 'Escolha quantas horas antes enviar o lembrete.';
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') errors.enabled = 'Valor inválido.';
  if (Object.keys(errors).length) throw new HttpError(400, Object.values(errors)[0], { fields: errors });

  await db.tx(async (t) => {
    if (body.enabled !== undefined) await t.run(up, key(kind, 'enabled'), body.enabled ? '1' : '0');
    // Guardar um texto igual ao padrão é o mesmo que não ter personalização
    if (subject !== undefined) {
      if (subject === def.subject) await t.run('DELETE FROM settings WHERE key = ?', key(kind, 'subject'));
      else await t.run(up, key(kind, 'subject'), subject);
    }
    if (text !== undefined) {
      if (text === def.body) await t.run('DELETE FROM settings WHERE key = ?', key(kind, 'body'));
      else await t.run(up, key(kind, 'body'), text);
    }
    if (hours !== undefined) await t.run(up, key(kind, 'hours'), String(hours));
  });
  return get(db, kind);
}

/** Repor o assunto e o texto originais (não mexe em ligar/desligar nem nas horas). */
async function reset(db, kind) {
  assertKind(kind);
  await db.run('DELETE FROM settings WHERE key IN (?, ?)', key(kind, 'subject'), key(kind, 'body'));
  return get(db, kind);
}

/* ---------- Geração do email ---------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** "hoje às 15:00", "amanhã às 15:00" ou "sexta-feira, 16 de outubro às 15:00" */
function whenLabel(startIso, now = new Date()) {
  const l = time.toLocalParts(startIso);
  const today = time.todayLocal(now);
  if (l.date === today) return `hoje às ${l.time}`;
  if (l.date === time.addDays(today, 1)) return `amanhã às ${l.time}`;
  return `${time.WEEKDAYS_LONG[l.weekday]}, ${time.formatLongDate(l.date).replace(/^[^,]+,\s*/, '')} às ${l.time}`;
}

/** Página onde o cliente vê, cancela ou remarca a marcação (link nos emails). */
function manageUrl(row, cfg = config) {
  if (!row.manage_token || !/^https?:\/\//.test(cfg.baseUrl)) return '';
  return `${cfg.baseUrl}/marcar?gerir=${encodeURIComponent(row.manage_token)}`;
}

/** Valores das variáveis para uma reserva de produtos (a que o presentOrder devolve). */
function variablesForOrder(order, { cfg = config } = {}) {
  const name = String(order.customerName || '').trim();
  return {
    nome: name.split(/\s+/)[0] || name,
    nome_completo: name,
    produtos: order.items.map((i) => `${i.qty}× ${i.name} (${i.totalLabel})`).join('\n'),
    total: order.totalLabel,
    loja: cfg.shopName,
    morada: cfg.shopAddress || '',
    contacto: cfg.shopContact || (cfg.replyTo ? 'basta responder a este email' : cfg.shopName),
    assinatura: cfg.barberName ? `${cfg.barberName}, ${cfg.shopName}` : cfg.shopName,
  };
}

/** Valores das variáveis para uma marcação (linha da BD). */
function variablesFor(row, { now = new Date(), reviewUrl = config.googleReviewUrl, cfg = config } = {}) {
  const l = time.toLocalParts(row.start_at);
  const name = String(row.customer_name || '').trim();
  return {
    nome: name.split(/\s+/)[0] || name,
    nome_completo: name,
    servico: row.service_name,
    data: time.formatDate(l.date),
    data_longa: time.formatLongDate(l.date),
    hora: l.time,
    quando: whenLabel(row.start_at, now),
    duracao: `${row.duration_min} min`,
    preco: (row.price_cents / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' }),
    loja: cfg.shopName,
    morada: cfg.shopAddress || '',
    contacto: cfg.shopContact || (cfg.replyTo ? 'basta responder a este email' : cfg.shopName),
    assinatura: cfg.barberName ? `${cfg.barberName}, ${cfg.shopName}` : cfg.shopName,
    link_avaliacao: reviewUrl || '',
    link_gerir: manageUrl(row, cfg),
  };
}

const VAR_RE = /\{([a-z_]+)\}/g;

/**
 * Gera { subject, text, html } a partir de um modelo e das variáveis.
 * - Linhas que só tinham variáveis vazias (ex.: {morada} sem morada) desaparecem.
 * - {link_avaliacao} fica como link "Deixar avaliação no Google" no HTML e como endereço no texto.
 * footer: { text, html } opcional, acrescentado no fim (ex.: link para deixar de receber).
 */
function render({ subject, body }, vars, { footer = null } = {}) {
  const value = (name) => (Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name] ?? '') : `{${name}}`);
  const lines = String(body).split('\n').filter((line) => {
    const used = [...line.matchAll(VAR_RE)].map((m) => m[1]);
    if (!used.length) return true;
    return line.replace(VAR_RE, (_, n) => value(n)).trim() !== '';
  });
  const textValue = (n) => (n === 'link_gerir' && vars.link_gerir ? `Alterar ou cancelar a marcação: ${vars.link_gerir}` : value(n));
  const text = lines.map((line) => line.replace(VAR_RE, (_, n) => textValue(n))).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const htmlLine = (line) => {
    let out = '';
    let last = 0;
    for (const m of line.matchAll(VAR_RE)) {
      out += escapeHtml(line.slice(last, m.index));
      const n = m[1];
      if (n === 'link_avaliacao' && vars.link_avaliacao) out += `<a href="${escapeHtml(vars.link_avaliacao)}">Deixar avaliação no Google</a>`;
      else if (n === 'link_gerir' && vars.link_gerir) out += `<a href="${escapeHtml(vars.link_gerir)}">Alterar ou cancelar a marcação</a>`;
      else out += escapeHtml(value(n)).replace(/\n/g, '<br>');
      last = m.index + m[0].length;
    }
    return out + escapeHtml(line.slice(last));
  };
  const paragraphs = lines.join('\n').split(/\n\s*\n/).map((p) => p.split('\n').map(htmlLine).join('<br>')).filter((p) => p.trim());
  const p = 'margin:0 0 14px;';
  const subj = String(subject).replace(VAR_RE, (_, n) => value(n)).replace(/[\r\n]+/g, ' ').trim();
  const html = `<!doctype html>
<html lang="pt-PT"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subj)}</title></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222;">
${paragraphs.map((x) => `<p style="${p}">${x}</p>`).join('\n')}
${footer ? `<p style="margin:24px 0 0;font-size:12px;color:#888;">${footer.html}</p>` : ''}
</body></html>`;
  return { subject: subj, text: footer ? `${text}\n\n--\n${footer.text}` : text, html };
}

module.exports = { KINDS, VARIABLES, REMINDER_HOURS, DEFAULT_REMINDER_HOURS, get, getAll, update, reset, render, variablesFor, variablesForOrder, whenLabel, escapeHtml, manageUrl };
