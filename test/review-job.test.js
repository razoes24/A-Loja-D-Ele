'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runReviewJob, buildReviewEmail } = require('../src/jobs/reviewEmail');
const bookings = require('../src/services/bookings');
const { testDb, at, onlineInput, serviceId } = require('./helpers');

const CFG = {
  reviewDelayHours: 3, reviewMaxLateHours: 48, googleReviewUrl: 'https://search.google.com/local/writereview?placeid=TESTE',
  shopName: "A Loja d'Ele", baseUrl: 'https://exemplo.pt',
};
const BOOKED_AT = at('2026-10-12', '10:00');

function mockMailer({ failTimes = 0 } = {}) {
  const sent = [];
  let fails = 0;
  const fn = async (msg) => {
    if (fails < failTimes) { fails++; throw new Error('Falha simulada'); }
    sent.push(msg);
    return { status: 'sent', id: `m${sent.length}` };
  };
  fn.sent = sent;
  return fn;
}

// Marcação: sexta 16/10 15:00–15:30 (Lisboa) => email devido às 18:30
async function setup() {
  const db = await testDb();
  const row = await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, { time: '15:00' }), consent: true }), { source: 'online', now: BOOKED_AT });
  return { db, row };
}
const run = async (db, now, sendEmail, extra = {}) => runReviewJob({ db, now, sendEmail, cfg: CFG, ...extra });

test('respeita o atraso de X horas depois do fim da marcação', async () => {
  const { db, row } = await setup();
  const mail = mockMailer();
  assert.equal((await run(db, at('2026-10-16', '15:31'), mail)).sent, 0);
  assert.equal((await run(db, at('2026-10-16', '18:29'), mail)).sent, 0);
  assert.equal((await run(db, at('2026-10-16', '18:30'), mail)).sent, 1);
  assert.equal(mail.sent.length, 1);
  assert.equal(mail.sent[0].to, 'joao@example.com');
  assert.match(mail.sent[0].html, /writereview\?placeid=TESTE/);
  assert.match(mail.sent[0].html, new RegExp(`/optout\\?token=${row.optout_token}`));
  assert.match(mail.sent[0].text, /Olá João/);
  const r = await db.get('SELECT review_email_sent, review_email_sent_at FROM bookings WHERE id = ?', row.id);
  assert.equal(r.review_email_sent, 1);
  assert.equal(r.review_email_sent_at, at('2026-10-16', '18:30').toISOString());
});

test('é idempotente: várias execuções (incluindo em simultâneo) enviam um único email', async () => {
  const { db } = await setup();
  const mail = mockMailer();
  const now = at('2026-10-16', '19:00');
  await Promise.all([run(db, now, mail), run(db, now, mail), run(db, now, mail)]);
  await run(db, at('2026-10-16', '20:00'), mail);
  await run(db, at('2026-10-17', '09:00'), mail);
  assert.equal(mail.sent.length, 1);
});

test('reinício do servidor: envia pendentes atrasados, mas ignora os com mais de 48 h de atraso', async () => {
  const { db, row } = await setup();
  // Servidor "em baixo" 30 h: ao voltar envia
  const mail = mockMailer();
  assert.equal((await run(db, at('2026-10-18', '00:30'), mail)).sent, 1);

  // Outra marcação, servidor em baixo mais de 48 h depois da hora de envio
  const r2 = await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, { time: '16:00', email: 'ana@example.com' }), consent: true }), { source: 'online', now: BOOKED_AT });
  const res = await run(db, at('2026-10-18', '19:31'), mail); // 16:30 + 3 h + 48 h = 18/10 19:30
  assert.equal(res.sent, 0);
  assert.equal(res.skippedLate, 1);
  assert.equal((await db.get('SELECT review_email_status FROM bookings WHERE id = ?', r2.id)).review_email_status, 'skipped_late');
  assert.equal(mail.sent.length, 1);
  assert.ok(row);
});

test('não envia para canceladas, manuais sem email nem emails em opt-out', async () => {
  const { db, row } = await setup();
  await bookings.cancelBooking(db, row.id, BOOKED_AT);
  await bookings.createBooking(db, bookings.validateManualInput({ serviceId: serviceId(db, 'Corte'), date: '2026-10-16', time: '11:00', name: 'Rui' }), { source: 'manual', now: BOOKED_AT });
  const opt = await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, { time: '12:00', email: 'nao@example.com' }), consent: true }), { source: 'online', now: BOOKED_AT });
  await db.run('INSERT INTO email_optouts (email) VALUES (?)', 'nao@example.com');
  const withEmail = await bookings.createBooking(db, bookings.validateManualInput({ serviceId: serviceId(db, 'Barba'), date: '2026-10-16', time: '16:00', name: 'Tiago', email: 'tiago@example.com' }), { source: 'manual', now: BOOKED_AT });

  const mail = mockMailer();
  const res = await run(db, at('2026-10-16', '23:00'), mail);
  assert.equal(res.skippedOptout, 1);
  assert.deepEqual(mail.sent.map((m) => m.to), ['tiago@example.com'], 'manual com email recebe; restantes não');
  assert.equal((await db.get('SELECT review_email_status FROM bookings WHERE id = ?', opt.id)).review_email_status, 'optout');
  assert.ok(withEmail);
});

test('falhas de envio: volta a tentar no minuto seguinte e desiste à 3.ª falha', async () => {
  const { db, row } = await setup();
  const flaky = mockMailer({ failTimes: 1 });
  assert.equal((await run(db, at('2026-10-16', '18:30'), flaky)).failed, 1);
  assert.equal((await run(db, at('2026-10-16', '18:31'), flaky)).sent, 1);
  assert.equal(flaky.sent.length, 1);

  const { db: db2, row: row2 } = await setup();
  const broken = mockMailer({ failTimes: 99 });
  for (let m = 30; m < 36; m++) await run(db2, at('2026-10-16', `18:${m}`), broken);
  const r = await db2.get('SELECT review_email_sent, review_email_status, review_attempts FROM bookings WHERE id = ?', row2.id);
  assert.deepEqual(r, { review_email_sent: -1, review_email_status: 'failed', review_attempts: 3 });
  assert.equal((await db2.get("SELECT COUNT(*) AS n FROM notification_log WHERE kind = 'review_request' AND status = 'failed'")).n, 3);
  assert.ok(row);
});

test('sem GOOGLE_REVIEW_URL não envia e mantém pendente', async () => {
  const { db, row } = await setup();
  const mail = mockMailer();
  const res = await runReviewJob({ db, now: at('2026-10-16', '19:00'), sendEmail: mail, cfg: { ...CFG, googleReviewUrl: '' } });
  assert.equal(res.pendingNoUrl, true);
  assert.equal((await db.get('SELECT review_email_sent FROM bookings WHERE id = ?', row.id)).review_email_sent, 0);
});

test('o email escapa o nome do cliente e tem versão de texto', async () => {
  const m = buildReviewEmail({ name: '<script>x</script> Silva', shopName: "A Loja d'Ele", reviewUrl: 'https://g.co/r', optoutUrl: 'https://x/optout?token=a', logoUrl: null });
  assert.ok(!m.html.includes('<script>'));
  assert.match(m.html, /&lt;script&gt;/);
  assert.match(m.text, /https:\/\/g\.co\/r/);
  assert.match(m.subject, /Obrigado/);
});

test('em produção sem Resend: não dá os emails como enviados (ficam pendentes e na lista do WhatsApp)', async () => {
  const { db, row } = await setup();
  const res = await runReviewJob({ db, now: at('2026-10-16', '19:00'), cfg: { ...CFG, isProduction: true } });
  assert.equal(res.pendingNoEmail, true);
  assert.equal((await db.get('SELECT review_email_sent FROM bookings WHERE id = ?', row.id)).review_email_sent, 0);
  assert.equal((await bookings.listPendingReviewRequests(db, at('2026-10-16', '19:00'))).length, 1);
});

test('só se pede avaliação uma vez a cada cliente (mesmo email ou mesmo telemóvel)', async () => {
  const { db } = await setup(); // João, sexta 16/10 15:00, joao@example.com
  const mail = mockMailer();
  assert.equal((await run(db, at('2026-10-16', '18:30'), mail)).sent, 1);

  // Volta no sábado com o mesmo email (outro telemóvel) e outro dia com o mesmo telemóvel (outro email)
  const sameEmail = await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, { date: '2026-10-17', time: '10:00', phone: '939999999' }), consent: true }), { source: 'online', now: BOOKED_AT });
  const samePhone = await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, { date: '2026-10-17', time: '11:00', email: 'outro@example.com' }), consent: true }), { source: 'online', now: BOOKED_AT });
  // E um cliente novo, que deve receber
  await bookings.createBooking(db, bookings.validatePublicInput({ ...onlineInput(db, { date: '2026-10-17', time: '12:00', email: 'novo@example.com', phone: '938888888' }), consent: true }), { source: 'online', now: BOOKED_AT });

  const res = await run(db, at('2026-10-17', '18:00'), mail);
  assert.equal(res.skippedAlreadyAsked, 2);
  assert.deepEqual(mail.sent.map((m) => m.to), ['joao@example.com', 'novo@example.com']);
  for (const b of [sameEmail, samePhone]) {
    assert.equal((await db.get('SELECT review_email_status FROM bookings WHERE id = ?', b.id)).review_email_status, 'already_asked');
  }
});

test('email pessoal: assinado pelo barbeiro, respostas para o email da barbearia, sem cabeçalhos de lista', async () => {
  const { db } = await setup();
  const mail = mockMailer();
  await run(db, at('2026-10-16', '18:30'), mail, { cfg: { ...CFG, barberName: 'Rui', replyTo: 'loja@example.com' } });
  const [m] = mail.sent;
  assert.equal(m.replyTo, 'loja@example.com');
  assert.equal(m.headers, undefined, 'sem List-Unsubscribe (o Gmail põe esses emails em Promoções)');
  assert.match(m.text, /Até à próxima,\nRui, A Loja d'Ele/);
  assert.match(m.html, /<a href="https:\/\/search\.google\.com\/local\/writereview\?placeid=TESTE">Deixar avaliação no Google<\/a>/);
  assert.doesNotMatch(m.html, /<img|<table/, 'sem imagens nem layout de newsletter');
  assert.match(m.subject, /^Obrigado pela visita, João$/);
});
