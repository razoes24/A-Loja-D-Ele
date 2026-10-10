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
async function sendEmail({ to, subject, html, text, headers }) {
  if (!isConfigured()) {
    console.log(`[Email - modo consola] Para: ${to}\n  Assunto: ${subject}\n  ${text.replace(/\n/g, '\n  ')}`);
    return { status: 'console' };
  }
  const from = config.emailFrom.includes('<') ? config.emailFrom : `${config.shopName} <${config.emailFrom}>`;
  const { data, error } = await getClient().emails.send({ from, to, subject, html, text, headers });
  if (error) throw new Error(`Resend: ${error.message || error.name || 'erro desconhecido'}`);
  return { status: 'sent', id: data && data.id };
}

module.exports = { sendEmail, isConfigured };
