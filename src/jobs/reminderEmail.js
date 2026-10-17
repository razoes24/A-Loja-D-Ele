'use strict';
// Lembrete por email X horas antes da marcação (X escolhido nas Definições → Emails aos clientes).
//
// - Só para marcações confirmadas, com email, ainda por acontecer.
// - Não envia a quem marcou já dentro dessa janela (acabou de receber a confirmação).
// - Idempotente: reserva atómica 0 -> 2 antes do envio; 1 depois; à 3.ª falha desiste (-1).
// - Se o barbeiro mudar a hora da marcação, o lembrete volta a ficar por enviar.
const clock = require('../lib/clock');
const email = require('../notifiers/email');
const messages = require('../services/messages');
const clientEmails = require('../notifiers/clientEmails');
const { config } = require('../config');

const HOUR = 3600e3;
let running = false;

async function runReminderJob({ db, now = clock.now(), sendEmail = email.sendEmail, cfg = config, maxAttempts = 3, batchSize = 20 } = {}) {
  const stats = { sent: 0, failed: 0 };
  if (running) return { ...stats, alreadyRunning: true };
  running = true;
  try {
    const tpl = await messages.get(db, 'reminder');
    if (!tpl.enabled) return { ...stats, disabled: true };
    // Em produção sem Resend não "gasta" os lembretes (no modo consola ficavam dados como enviados)
    if (cfg.isProduction && sendEmail === email.sendEmail && !email.isConfigured()) return { ...stats, pendingNoEmail: true };

    const nowIso = now.toISOString();
    const windowEnd = new Date(now.getTime() + tpl.hours * HOUR).toISOString();
    const candidates = await db.all(
      `SELECT * FROM bookings
       WHERE status = 'confirmed' AND reminder_sent = 0 AND customer_email IS NOT NULL AND customer_email <> ''
         AND start_at > ? AND start_at <= ?
       ORDER BY start_at LIMIT ?`,
      nowIso, windowEnd, batchSize
    );
    for (const b of candidates) {
      // Marcou (ou foi alterada) já dentro da janela do lembrete: a confirmação chega
      const madeAt = Date.parse(b.updated_at || b.created_at);
      if (madeAt > Date.parse(b.start_at) - tpl.hours * HOUR) continue;
      const claim = await db.run(
        'UPDATE bookings SET reminder_sent = 2, reminder_attempts = reminder_attempts + 1 WHERE id = ? AND reminder_sent = 0', b.id
      );
      if (claim.changes !== 1) continue;
      try {
        await clientEmails.sendTemplate(db, 'reminder', b, { now, sendEmail, cfg });
        await db.run('UPDATE bookings SET reminder_sent = 1, reminder_sent_at = ? WHERE id = ?', nowIso, b.id);
        stats.sent++;
      } catch {
        const giveUp = b.reminder_attempts + 1 >= maxAttempts;
        await db.run('UPDATE bookings SET reminder_sent = ? WHERE id = ?', giveUp ? -1 : 0, b.id);
        stats.failed++;
      }
    }
    if (stats.sent || stats.failed) console.log('[lembrete]', JSON.stringify(stats));
    return stats;
  } finally {
    running = false;
  }
}

module.exports = { runReminderJob };
