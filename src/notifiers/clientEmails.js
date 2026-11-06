'use strict';
// Emails de serviço aos clientes: confirmação da marcação (logo a seguir) e lembrete (job).
// Nunca fazem falhar a marcação: os erros ficam só no registo de notificações.
const { config } = require('../config');
const email = require('./email');
const { logNotification } = require('./log');
const messages = require('../services/messages');
const calendar = require('../services/calendar');

/** Rodapé com o link para guardar no calendário (Apple/Outlook). */
function calendarFooter(row, cfg = config) {
  const links = calendar.links(row);
  if (!links || !links.ics || !cfg.baseUrl.startsWith('http')) return null;
  const url = cfg.baseUrl + links.ics;
  return {
    text: `Guardar no calendário: ${url}`,
    html: `<a href="${messages.escapeHtml(url)}" style="color:#888;">Guardar no calendário</a>`,
  };
}

async function sendTemplate(db, kind, row, { now = new Date(), sendEmail = email.sendEmail, cfg = config } = {}) {
  if (!row.customer_email) return { status: 'skipped', reason: 'sem email' };
  const tpl = await messages.get(db, kind);
  if (!tpl.enabled) return { status: 'skipped', reason: 'desligado' };
  const msg = messages.render(tpl, messages.variablesFor(row, { now, cfg }), { footer: calendarFooter(row, cfg) });
  try {
    const r = await sendEmail({ to: row.customer_email, ...msg, replyTo: cfg.replyTo || undefined });
    await logNotification(db, { channel: 'email', kind, bookingId: row.id, recipient: row.customer_email, status: r && r.status === 'console' ? 'console' : 'sent' });
    return { status: 'sent' };
  } catch (e) {
    await logNotification(db, { channel: 'email', kind, bookingId: row.id, recipient: row.customer_email, status: 'failed', error: e.message });
    console.error(`[email] Falhou a ${kind === 'confirm' ? 'confirmação' : 'mensagem'} da marcação #${row.id}: ${e.message}`);
    throw e;
  }
}

/** Confirmação da marcação (se estiver ligada e o cliente tiver email). */
function sendConfirmation(db, row, opts) {
  return sendTemplate(db, 'confirm', row, opts);
}

/** Emails da reserva de produtos: 'order' (reserva recebida) e 'order_ready' (pronta a levantar). Só com email e se estiverem ligados. */
async function sendOrderEmail(db, kind, order, { sendEmail = email.sendEmail, cfg = config } = {}) {
  if (!order.customerEmail) return { status: 'skipped', reason: 'sem email' };
  const tpl = await messages.get(db, kind);
  if (!tpl.enabled) return { status: 'skipped', reason: 'desligado' };
  const msg = messages.render(tpl, messages.variablesForOrder(order, { cfg }));
  try {
    const r = await sendEmail({ to: order.customerEmail, ...msg, replyTo: cfg.replyTo || undefined });
    await logNotification(db, { channel: 'email', kind, recipient: order.customerEmail, status: r && r.status === 'console' ? 'console' : 'sent' });
    return { status: 'sent' };
  } catch (e) {
    await logNotification(db, { channel: 'email', kind, recipient: order.customerEmail, status: 'failed', error: e.message });
    console.error(`[email] Falhou o email (${kind}) da reserva de produtos #${order.id}: ${e.message}`);
    throw e;
  }
}

const sendOrderConfirmation = (db, order, opts) => sendOrderEmail(db, 'order', order, opts);
const sendOrderReady = (db, order, opts) => sendOrderEmail(db, 'order_ready', order, opts);

module.exports = { sendConfirmation, sendOrderConfirmation, sendOrderReady, sendTemplate, calendarFooter };
