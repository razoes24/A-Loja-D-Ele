'use strict';

async function logNotification(db, { channel, kind, bookingId = null, recipient = null, status, attempts = 1, error = null }) {
  try {
    await db.run('INSERT INTO notification_log (channel, kind, booking_id, recipient, status, attempts, error) VALUES (?, ?, ?, ?, ?, ?, ?)', channel, kind, bookingId, recipient, status, attempts, error ? String(error).slice(0, 500) : null);
  } catch (e) {
    console.error('[notificações] Não foi possível registar no notification_log:', e.message);
  }
}

module.exports = { logNotification };
