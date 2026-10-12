'use strict';
// Job de pedido de review no Google. Corre a cada minuto (node-cron) e ao arrancar.
//
// Garantias:
// - Idempotente: cada marcação é "reservada" com um UPDATE atómico (0 -> 2) antes do envio,
//   e só passa a 1 depois do envio. Uma marcação nunca recebe dois emails, mesmo com
//   execuções sobrepostas ou vários processos. Se o servidor morrer a meio de um envio,
//   a marcação fica em 2 e não é reenviada (preferimos não enviar a enviar duas vezes).
// - Resistente a reinícios: o estado está na BD; ao voltar, envia os pendentes.
// - Pendentes com mais de REVIEW_MAX_LATE_HOURS (48 h) de atraso são marcados como ignorados.
// - Nunca envia para marcações canceladas, sem email ou com email em opt-out.
const { config } = require('../config');
const clock = require('../lib/clock');
const email = require('../notifiers/email');
const { logNotification } = require('../notifiers/log');
const bookings = require('../services/bookings');

const HOUR = 3600e3;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function buildReviewEmail({ name, shopName, reviewUrl, optoutUrl, logoUrl }) {
  const first = String(name).split(' ')[0];
  const subject = `Obrigado pela visita, ${first}! Pode deixar-nos a sua opinião?`;
  const text = [
    `Olá ${first},`,
    '',
    `Obrigado por ter passado pela ${shopName}. Esperamos que tenha gostado do resultado!`,
    'Se tiver um minuto, uma avaliação no Google ajuda-nos imenso a chegar a mais pessoas:',
    '',
    reviewUrl,
    '',
    'Até à próxima!',
    shopName,
    '',
    '---',
    `Não quer receber mais pedidos de avaliação? ${optoutUrl}`,
  ].join('\n');

  const e = escapeHtml;
  const html = `<!doctype html>
<html lang="pt-PT"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3eedf;font-family:Arial,Helvetica,sans-serif;color:#13261a;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3eedf;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;overflow:hidden;">
        <tr><td align="center" style="background:#002102;padding:18px 28px;color:#c9a862;font-family:Georgia,'Times New Roman',serif;font-size:22px;letter-spacing:2px;text-transform:uppercase;">${logoUrl ? `<img src="${e(logoUrl)}" width="240" alt="${e(shopName)}" style="display:block;width:240px;max-width:100%;height:auto;border:0;">` : e(shopName)}</td></tr>
        <tr><td style="padding:28px;">
          <p style="font-size:18px;margin:0 0 14px;">Olá ${e(first)},</p>
          <p style="font-size:16px;line-height:1.55;margin:0 0 14px;">Obrigado por ter passado pela <strong>${e(shopName)}</strong>. Esperamos que tenha gostado do resultado!</p>
          <p style="font-size:16px;line-height:1.55;margin:0 0 26px;">Se tiver um minuto, uma avaliação no Google ajuda-nos imenso a chegar a mais pessoas.</p>
          <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td align="center">
            <a href="${e(reviewUrl)}" style="display:inline-block;background:#c9a862;color:#002102;text-decoration:none;font-weight:bold;font-size:18px;padding:16px 30px;border-radius:999px;">Deixar avaliação no Google ★</a>
          </td></tr></table>
          <p style="font-size:16px;line-height:1.55;margin:26px 0 0;">Até à próxima!<br>${e(shopName)}</p>
        </td></tr>
        <tr><td style="padding:16px 28px;border-top:1px solid #eee;font-size:12px;color:#7a716a;line-height:1.5;">
          Recebeu este email porque fez uma marcação connosco.
          <a href="${e(optoutUrl)}" style="color:#7a716a;">Não quero receber mais pedidos de avaliação</a>.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
  return { subject, html, text };
}

let running = false;

/**
 * @param {object} deps  { db, now, sendEmail, cfg } — injetáveis para testes.
 * @returns {Promise<{sent:number, failed:number, skippedLate:number, skippedOptout:number, pendingNoUrl?:boolean}>}
 */
async function runReviewJob({ db, now = clock.now(), sendEmail = email.sendEmail, cfg = config, maxAttempts = 3, batchSize = 50 } = {}) {
  const stats = { sent: 0, failed: 0, skippedLate: 0, skippedOptout: 0, skippedAlreadyAsked: 0 };
  if (running) return { ...stats, alreadyRunning: true };
  running = true;
  try {
    const dueBefore = new Date(now.getTime() - cfg.reviewDelayHours * HOUR).toISOString();
    const tooLate = new Date(now.getTime() - (cfg.reviewDelayHours + cfg.reviewMaxLateHours) * HOUR).toISOString();

    // 1) Marcações cujo envio já devia ter acontecido há mais de 48 h: não enviar.
    stats.skippedLate = (await db.run(`UPDATE bookings SET review_email_sent = -1, review_email_status = 'skipped_late'
       WHERE review_email_sent = 0 AND end_at < ?`, tooLate)).changes;

    if (!cfg.googleReviewUrl) return { ...stats, pendingNoUrl: true };
    // Em produção sem Resend configurado não "gasta" os pedidos (no modo consola ficavam dados como enviados):
    // ficam pendentes até haver email e, entretanto, continuam na lista para pedir por WhatsApp.
    if (cfg.isProduction && sendEmail === email.sendEmail && !email.isConfigured()) return { ...stats, pendingNoEmail: true };

    // 2) Candidatos
    const candidates = await db.all(`SELECT * FROM bookings
       WHERE review_email_sent = 0 AND status = 'confirmed' AND customer_email IS NOT NULL AND customer_email <> ''
         AND end_at <= ? AND end_at >= ?
       ORDER BY end_at LIMIT ?`, dueBefore, tooLate, batchSize);

    const isOptedOut = (email) => db.get('SELECT 1 AS x FROM email_optouts WHERE email = ?', email);
    // Reserva atómica (0 -> 2): só um processo consegue reservar cada marcação
    const claim = (id) => db.run(
      `UPDATE bookings SET review_email_sent = 2, review_attempts = review_attempts + 1
       WHERE id = ? AND review_email_sent = 0 AND status = 'confirmed'`, id
    );

    for (const b of candidates) {
      if (await isOptedOut(b.customer_email)) {
        await db.run("UPDATE bookings SET review_email_sent = -1, review_email_status = 'optout' WHERE id = ? AND review_email_sent = 0", b.id);
        stats.skippedOptout++;
        continue;
      }
      // Só se pede avaliação uma vez a cada cliente (no Google cada pessoa só avalia uma vez)
      if (await bookings.alreadyAskedForReview(db, b.id)) {
        await db.run("UPDATE bookings SET review_email_sent = -1, review_email_status = 'already_asked' WHERE id = ? AND review_email_sent = 0", b.id);
        stats.skippedAlreadyAsked++;
        continue;
      }
      if ((await claim(b.id)).changes !== 1) continue; // outro processo já a reservou

      const optoutUrl = `${cfg.baseUrl}/optout?token=${encodeURIComponent(b.optout_token || '')}`;
      const logoUrl = cfg.baseUrl.startsWith('https://') ? `${cfg.baseUrl}/img/logo-recortado.png` : null; // imagens de localhost não carregam no email
      const msg = buildReviewEmail({ name: b.customer_name, shopName: cfg.shopName, reviewUrl: cfg.googleReviewUrl, optoutUrl, logoUrl });
      try {
        const r = await sendEmail({
          to: b.customer_email, ...msg,
          headers: { 'List-Unsubscribe': `<${optoutUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
        });
        await db.run("UPDATE bookings SET review_email_sent = 1, review_email_sent_at = ?, review_email_status = 'sent' WHERE id = ?",
          now.toISOString(), b.id);
        await logNotification(db, { channel: 'email', kind: 'review_request', bookingId: b.id, recipient: b.customer_email, status: r && r.status === 'console' ? 'console' : 'sent' });
        stats.sent++;
      } catch (e) {
        const attempts = b.review_attempts + 1;
        const giveUp = attempts >= maxAttempts;
        await db.run('UPDATE bookings SET review_email_sent = ?, review_email_status = ? WHERE id = ?',
          giveUp ? -1 : 0, giveUp ? 'failed' : 'retry', b.id);
        await logNotification(db, { channel: 'email', kind: 'review_request', bookingId: b.id, recipient: b.customer_email, status: 'failed', attempts, error: e.message });
        console.error(`[review] Falhou o email da marcação #${b.id} (tentativa ${attempts}/${maxAttempts}): ${e.message}`);
        stats.failed++;
      }
    }
    if (stats.sent || stats.failed || stats.skippedLate || stats.skippedOptout || stats.skippedAlreadyAsked) console.log('[review]', JSON.stringify(stats));
    return stats;
  } finally {
    running = false;
  }
}

module.exports = { runReviewJob, buildReviewEmail };
