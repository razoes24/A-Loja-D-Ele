'use strict';
// Envio de email via Resend. Sem RESEND_API_KEY, os emails são apenas escritos na consola.
const { config } = require('../config');

let client = null;
function getClient() {
  if (!client) {
    const { Resend } = require('resend');
    client = new Resend(config.resendApiKey);
  }
  return client;
}

function isConfigured() {
  return Boolean(config.resendApiKey);
}

/**
 * @returns {Promise<{status: 'sent'|'console', id?: string}>}  Lança Error se o envio falhar.
 */
async function sendEmail({ to, subject, html, text, headers, replyTo }) {
  if (!isConfigured()) {
    console.log(`[Email - modo consola] Para: ${to}\n  Assunto: ${subject}\n  ${text.replace(/\n/g, '\n  ')}`);
    return { status: 'console' };
  }
  // Remetente: "Nome · Loja <endereço>" quando há nome do barbeiro (parece mais pessoal)
  const address = (config.emailFrom.match(/<([^>]+)>/) || [null, config.emailFrom])[1].trim();
  const display = config.barberName ? `${config.barberName} · ${config.shopName}` : (config.emailFrom.match(/^(.*?)\s*</) || [null, config.shopName])[1] || config.shopName;
  const from = `${display.replace(/["<>\r\n]/g, '')} <${address}>`;
  const { data, error } = await getClient().emails.send({ from, to, subject, html, text, ...(headers ? { headers } : {}), ...(replyTo ? { replyTo } : {}) });
  if (error) throw new Error(`Resend: ${error.message || error.name || 'erro desconhecido'}`);
  return { status: 'sent', id: data && data.id };
}

module.exports = { sendEmail, isConfigured };
