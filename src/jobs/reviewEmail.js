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

/**
 * Email curto e pessoal, como se fosse escrito à mão (sem logótipo nem botões grandes): assim o Gmail
 * tende a pô-lo na caixa Principal em vez de "Promoções". signer = nome de quem assina (opcional).
 */
function buildReviewEmail({ name, shopName, reviewUrl, optoutUrl, signer = '' }) {
  const first = String(name).split(' ')[0];
  const sign = signer ? `${signer}, ${shopName}` : shopName;
  const subject = `Obrigado pela visita, ${first}`;
  const text = [
    `Olá ${first},`,
    '',
    `Obrigado por ter vindo à ${shopName}. Espero que tenha gostado do resultado!`,
    '',
    'Se tiver um minuto, deixar uma avaliação no Google ajuda-nos muito:',
    reviewUrl,
    '',
    'Até à próxima,',
    sign,
    '',
    '--',
    `Não quer receber mais emails destes? ${optoutUrl}`,
  ].join('\n');

  const e = escapeHtml;
  const p = 'margin:0 0 14px;';
  const html = `<!doctype html>
<html lang="pt-PT"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(subject)}</title></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222;">
<p style="${p}">Olá ${e(first)},</p>
<p style="${p}">Obrigado por ter vindo à ${e(shopName)}. Espero que tenha gostado do resultado!</p>
<p style="${p}">Se tiver um minuto, deixar uma <a href="${e(reviewUrl)}">avaliação no Google</a> ajuda-nos muito.</p>
<p style="${p}">Até à próxima,<br>${e(sign)}</p>
<p style="margin:24px 0 0;font-size:12px;color:#888;">Não quer receber mais emails destes? <a href="${e(optoutUrl)}" style="color:#888;">Clique aqui</a>.</p>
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
      const msg = buildReviewEmail({ name: b.customer_name, shopName: cfg.shopName, reviewUrl: cfg.googleReviewUrl, optoutUrl, signer: cfg.barberName });
      try {
        // Sem cabeçalhos de "lista de envio" (o Gmail trata-os como publicidade); o link para deixar de
        // receber está no fim do email. As respostas do cliente vão para o email da barbearia (REPLY_TO).
        const r = await sendEmail({ to: b.customer_email, ...msg, replyTo: cfg.replyTo || undefined });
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
