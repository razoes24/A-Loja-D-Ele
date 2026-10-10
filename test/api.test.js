'use strict';
// Testes de integração da API HTTP (servidor real numa porta aleatória, BD em memória).
const bcrypt = require('bcryptjs');
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('palavra-passe-teste', 4);
process.env.SESSION_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
// Os testes não dependem do .env local (ex.: BASE_URL https de um túnel muda os cookies)
process.env.BASE_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '';
process.env.ADMIN_PATH = '/barbeiro';
process.env.GOOGLE_REVIEW_URL = '';
process.env.CALLMEBOT_APIKEY = '';
process.env.RESEND_API_KEY = '';
const vapid = require('web-push').generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
process.env.VAPID_PRIVATE_KEY = vapid.privateKey;

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const clock = require('../src/lib/clock');
const { testDb, at, serviceId } = require('./helpers');

let server, base, db;

test.before(async () => {
  db = await testDb();
  clock.setClock(at('2026-10-12', '10:00'));
  server = createApp({ db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); clock.resetClock(); });

const req = (path, { method = 'GET', body, headers = {}, cookie } = {}) => fetch(base + path, {
  method,
  headers: { 'Content-Type': 'application/json', Origin: base, ...(cookie ? { Cookie: cookie } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});

const booking = (extra = {}) => ({
  serviceId: serviceId(db, 'Corte'), date: '2026-10-16', time: '10:00',
  name: 'Maria Costa', email: 'maria@example.com', phone: '00351 931 234 567', consent: true, website: '', ...extra,
});

test('fluxo público: serviços, dias, slots e marcação; 409 no mesmo slot', async () => {
  const s = await (await req('/api/services')).json();
  assert.equal(s.services.length, 4);
  const days = await (await req(`/api/availability/days?serviceId=${serviceId(db, 'Corte')}&from=2026-10-12&to=2026-10-18`)).json();
  assert.equal(days.days.find((d) => d.date === '2026-10-12').available, false);
  assert.equal(days.days.find((d) => d.date === '2026-10-16').available, true);

  const r = await req('/api/bookings', { method: 'POST', body: booking() });
  assert.equal(r.status, 201);
  const { booking: b } = await r.json();
  assert.equal(b.dateLabel, '16/10/2026');
  assert.equal(b.time, '10:00');
  assert.equal(b.priceLabel.replace(/\s/g, ' '), '12,00 €');
  assert.equal(b.customerEmail, undefined);

  const slots = await (await req(`/api/availability/slots?serviceId=${serviceId(db, 'Corte')}&date=2026-10-16`)).json();
  assert.ok(!slots.slots.includes('10:00'));
  assert.equal(JSON.stringify(slots).includes('maria'), false, 'a API pública não expõe dados de clientes');

  const dup = await req('/api/bookings', { method: 'POST', body: booking({ email: 'outra@example.com' }) });
  assert.equal(dup.status, 409);
  assert.match((await dup.json()).error, /já não está disponível/);
});

test('validação no servidor, honeypot e verificação de origem', async () => {
  const bad = await req('/api/bookings', { method: 'POST', body: booking({ phone: '21 123 4567', time: '11:00' }) });
  assert.equal(bad.status, 400);
  assert.ok((await bad.json()).fields.phone);

  const bot = await req('/api/bookings', { method: 'POST', body: booking({ website: 'http://spam', time: '11:00' }) });
  assert.equal(bot.status, 400);

  const csrf = await req('/api/bookings', { method: 'POST', body: booking({ time: '11:00' }), headers: { Origin: 'https://malicioso.example' } });
  assert.equal(csrf.status, 403);

  const big = await req('/api/bookings', { method: 'POST', body: booking({ name: 'x'.repeat(20000) }) });
  assert.equal(big.status, 413);
});

test('área do barbeiro: protegida, login, token CSRF, gestão e logout', async () => {
  assert.equal((await req('/api/admin/bookings?from=2026-10-16&to=2026-10-16')).status, 401);
  assert.equal((await req('/api/admin/login', { method: 'POST', body: { password: 'errada' } })).status, 401);

  const login = await req('/api/admin/login', { method: 'POST', body: { password: 'palavra-passe-teste' } });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Expires=/i);
  const cookie = setCookie.split(';')[0];
  const { csrfToken } = await login.json();

  const agenda = await (await req('/api/admin/bookings?from=2026-10-12&to=2026-10-18', { cookie })).json();
  assert.equal(agenda.bookings.length, 1);
  assert.equal(agenda.bookings[0].customerPhone, '931234567');
  assert.match(agenda.bookings[0].whatsapp.confirm, /^https:\/\/wa\.me\/351931234567\?text=/);

  // Sem token CSRF -> 403
  const noToken = await req('/api/admin/bookings', { method: 'POST', cookie, body: { serviceId: 1, date: '2026-10-16', time: '10:00', name: 'Rui' } });
  assert.equal(noToken.status, 403);

  const H = { 'X-CSRF-Token': csrfToken };
  const conflict = await req('/api/admin/bookings', { method: 'POST', cookie, headers: H, body: { serviceId: 1, date: '2026-10-16', time: '10:00', name: 'Rui' } });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).canForce, true);
  const forced = await req('/api/admin/bookings', { method: 'POST', cookie, headers: H, body: { serviceId: 1, date: '2026-10-16', time: '10:00', name: 'Rui', force: true } });
  assert.equal(forced.status, 201);
  const { booking: fb } = await forced.json();
  assert.equal(fb.source, 'manual');

  assert.equal((await req(`/api/admin/bookings/${fb.id}`, { method: 'DELETE', cookie, headers: H })).status, 200);
  assert.equal((await req(`/api/admin/bookings/${fb.id}`, { method: 'DELETE', cookie, headers: H })).status, 404);

  const block = await req('/api/admin/blocks', { method: 'POST', cookie, headers: H, body: { kind: 'hours', date: '2026-10-16', from: '15:00', to: '16:00', reason: 'Almoço tardio' } });
  assert.equal(block.status, 201);
  const slots = await (await req(`/api/availability/slots?serviceId=1&date=2026-10-16`)).json();
  assert.ok(!slots.slots.includes('15:00'));

  // Notificações da app: rotas protegidas e com validação
  const pushInfo = await (await req('/api/admin/push', { cookie })).json();
  assert.equal(pushInfo.enabled, true);
  assert.equal(pushInfo.publicKey, process.env.VAPID_PUBLIC_KEY);
  const goodSub = { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'BAbc-123_x', auth: 'xyz' } } };
  assert.equal((await req('/api/admin/push/subscribe', { method: 'POST', cookie, body: goodSub })).status, 403, 'sem token CSRF');
  assert.equal((await req('/api/admin/push/subscribe', { method: 'POST', cookie, headers: H, body: { subscription: { endpoint: 'http://x' } } })).status, 400);
  const subRes = await req('/api/admin/push/subscribe', { method: 'POST', cookie, headers: H, body: goodSub });
  assert.equal(subRes.status, 201);
  assert.equal((await subRes.json()).devices, 1);
  assert.equal((await (await req('/api/admin/push/unsubscribe', { method: 'POST', cookie, headers: H, body: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' } })).json()).devices, 0);

  await req('/api/admin/logout', { method: 'POST', cookie, headers: H });
  assert.equal((await req('/api/admin/push')).status, 401);
  assert.equal((await req('/api/admin/bookings?from=2026-10-16&to=2026-10-16', { cookie })).status, 401);
});

test('opt-out por token', async () => {
  const token = (await db.get('SELECT optout_token FROM bookings WHERE customer_email = ?', 'maria@example.com')).optout_token;
  const page = await fetch(`${base}/optout?token=${token}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Confirmar/);
  const done = await fetch(`${base}/optout`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${token}` });
  assert.equal(done.status, 200);
  assert.ok(await db.get('SELECT 1 FROM email_optouts WHERE email = ?', 'maria@example.com'));
  assert.equal((await fetch(`${base}/optout?token=invalido-invalido-invalido`)).status, 404);
});

test('cabeçalhos de segurança', async () => {
  const h = (await fetch(`${base}/`)).headers;
  assert.match(h.get('content-security-policy'), /script-src 'self'/);
  assert.match(h.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(h.get('permissions-policy'), /camera=()/);
  assert.equal(h.get('x-content-type-options'), 'nosniff');
  assert.equal(h.get('x-powered-by'), null);
  assert.equal(h.get('access-control-allow-origin'), null);
});

test('ficheiros internos nunca são servidos', async () => {
  for (const p of ['/.env', '/data/barbearia.db', '/package.json', '/server.js', '/src/config.js', '/fonts/manrope/..%2f..%2f..%2f..%2f.env']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 404, p);
  }
});

test('área do barbeiro escondida: sem botão na página pública, só em /barbeiro e fora dos motores de busca', async () => {
  const home = await (await fetch(`${base}/`)).text();
  assert.doesNotMatch(home, /Área do barbeiro|barber-page|\/barbeiro/);
  const r = await fetch(`${base}/barbeiro`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
  const html = await r.text();
  assert.match(html, /<meta name="barber-page" content="1">/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.match(html, /href="\/barbeiro\/manifest\.webmanifest"/);
  const man = await (await fetch(`${base}/barbeiro/manifest.webmanifest`)).json();
  assert.equal(man.start_url, '/barbeiro');
  assert.equal((await fetch(`${base}/admin`)).status, 404, 'não há /admin');
});

test('mudar a palavra-passe pela API: exige sessão, token CSRF e a palavra-passe atual', async () => {
  // Sem sessão
  assert.equal((await req('/api/admin/password', { method: 'PUT', body: { current: 'x', next: 'y' } })).status, 401);
  const login = async (pw) => req('/api/admin/login', { method: 'POST', body: { password: pw } });
  const l1 = await login('palavra-passe-teste');
  const cookie = l1.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await l1.json();
  const l2 = await login('palavra-passe-teste'); // outro "dispositivo"
  const cookie2 = l2.headers.get('set-cookie').split(';')[0];
  const H = { 'X-CSRF-Token': csrfToken };
  assert.equal((await req('/api/admin/password', { method: 'PUT', cookie, body: { current: 'palavra-passe-teste', next: 'frase nova muito segura' } })).status, 403, 'sem CSRF');
  const wrong = await req('/api/admin/password', { method: 'PUT', cookie, headers: H, body: { current: 'errada', next: 'frase nova muito segura' } });
  assert.equal(wrong.status, 400);
  assert.ok((await wrong.json()).fields.current);
  const ok = await req('/api/admin/password', { method: 'PUT', cookie, headers: H, body: { current: 'palavra-passe-teste', next: 'frase nova muito segura' } });
  assert.equal(ok.status, 200);
  assert.equal((await req('/api/admin/me', { cookie })).status, 200);
  assert.equal((await (await req('/api/admin/me', { cookie })).json()).authenticated, true, 'esta sessão continua');
  assert.equal((await (await req('/api/admin/me', { cookie: cookie2 })).json()).authenticated, false, 'a outra foi terminada');
  assert.equal((await login('palavra-passe-teste')).status, 401, 'a antiga já não entra');
  assert.equal((await login('frase nova muito segura')).status, 200);
});

test('2FA pela API: ativar, login em dois passos, lembrar dispositivo, desativar', async () => {
  const tf = require('../src/services/twofactor');
  const PW = 'frase nova muito segura'; // definida no teste anterior
  const cookieOf = (r, name) => (r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) || '').split(';')[0];
  const l = await req('/api/admin/login', { method: 'POST', body: { password: PW } });
  const cookie = cookieOf(l, 'bb_sid');
  const H = { 'X-CSRF-Token': (await l.json()).csrfToken };

  const setup = await (await req('/api/admin/2fa/setup', { method: 'POST', cookie, headers: H })).json();
  const secret = tf.base32Decode(setup.secret);
  const code = (ms) => tf.totp(secret, clock.now().getTime() + ms);
  assert.equal((await req('/api/admin/2fa/enable', { method: 'POST', cookie, headers: H, body: { code: '000000' } })).status, 400);
  const en = await (await req('/api/admin/2fa/enable', { method: 'POST', cookie, headers: H, body: { code: code(0) } })).json();
  assert.equal(en.recoveryCodes.length, 10);

  // Login: a palavra-passe certa já não basta
  const p1 = await req('/api/admin/login', { method: 'POST', body: { password: PW } });
  assert.deepEqual(await p1.json(), { authenticated: false, twoFactorRequired: true });
  assert.equal(cookieOf(p1, 'bb_sid'), '', 'sem sessão antes do código');
  const pending = cookieOf(p1, 'bb_2fa');
  // Sem a prova de que a palavra-passe estava certa, o código não serve
  assert.equal((await req('/api/admin/login/2fa', { method: 'POST', body: { code: code(30e3) } })).status, 401);
  assert.equal((await req('/api/admin/login/2fa', { method: 'POST', cookie: pending, body: { code: '123456' } })).status, 401);
  const ok = await req('/api/admin/login/2fa', { method: 'POST', cookie: pending, body: { code: code(30e3), remember: true } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).authenticated, true);
  const trust = cookieOf(ok, 'bb_trust');
  assert.ok(trust, 'dispositivo lembrado');

  // Dispositivo lembrado: só a palavra-passe
  const p2 = await req('/api/admin/login', { method: 'POST', cookie: trust, body: { password: PW } });
  assert.equal((await p2.json()).authenticated, true);

  // Código de recuperação também entra (e fica gasto)
  const p3 = await req('/api/admin/login', { method: 'POST', body: { password: PW } });
  const j3 = await (await req('/api/admin/login/2fa', { method: 'POST', cookie: cookieOf(p3, 'bb_2fa'), body: { code: en.recoveryCodes[3] } })).json();
  assert.equal(j3.usedRecovery, true);
  assert.equal(j3.recoveryLeft, 9);

  // Terminar as outras sessões faz esquecer os dispositivos lembrados
  await req('/api/admin/sessions/logout-others', { method: 'POST', cookie, headers: H });
  const p4 = await req('/api/admin/login', { method: 'POST', cookie: trust, body: { password: PW } });
  assert.equal((await p4.json()).twoFactorRequired, true);

  // Desativar exige palavra-passe + código
  assert.equal((await req('/api/admin/2fa/disable', { method: 'POST', cookie, headers: H, body: { password: 'errada', code: code(60e3) } })).status, 400);
  assert.equal((await req('/api/admin/2fa/disable', { method: 'POST', cookie, headers: H, body: { password: PW, code: en.recoveryCodes[0] } })).status, 200);
  const p5 = await req('/api/admin/login', { method: 'POST', body: { password: PW } });
  assert.equal((await p5.json()).authenticated, true, 'sem 2FA, entra só com a palavra-passe');
});

test('página de termos e privacidade (ligada na caixa de consentimento)', async () => {
  const r = await fetch(`${base}/privacidade`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Termos e privacidade/);
  assert.match(html, /cnpd\.pt/);
  assert.match(html, /um único pedido de avaliação/);
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /href="\/privacidade"/);
});

test('registo de notificações por páginas de 10', async () => {
  for (let i = 0; i < 23; i++) await db.run("INSERT INTO notification_log (channel, kind, status) VALUES ('push', 'test', 'sent')");
  const login = await req('/api/admin/login', { method: 'POST', body: { password: 'frase nova muito segura' } });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('bb_sid=')).split(';')[0];
  const total = (await db.get('SELECT COUNT(*) AS n FROM notification_log')).n;
  const p1 = await (await req('/api/admin/notifications', { cookie })).json();
  assert.equal(p1.page, 1);
  assert.equal(p1.total, total);
  assert.equal(p1.pages, Math.ceil(total / 10));
  assert.equal(p1.notifications.length, 10);
  const last = await (await req(`/api/admin/notifications?page=${p1.pages}`, { cookie })).json();
  assert.equal(last.notifications.length, total - (p1.pages - 1) * 10);
  assert.ok(last.notifications.at(-1).id < p1.notifications[0].id, 'mais recentes primeiro');
  assert.equal((await (await req('/api/admin/notifications?page=999', { cookie })).json()).page, p1.pages, 'página fora do limite vai para a última');
  assert.equal((await (await req('/api/admin/notifications?page=abc', { cookie })).json()).page, 1);
});

test('calendário: a marcação devolve os links e o .ics só abre com o código da própria marcação', async () => {
  const r = await req('/api/bookings', { method: 'POST', body: booking({ time: '17:00', email: 'cal@example.com', phone: '939999999' }) });
  assert.equal(r.status, 201);
  const { calendar } = await r.json();
  assert.match(calendar.google, /^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE/);
  const ics = await fetch(base + calendar.ics);
  assert.equal(ics.status, 200);
  assert.match(ics.headers.get('content-type'), /^text\/calendar/);
  assert.match(await ics.text(), /BEGIN:VEVENT/);
  assert.equal((await fetch(`${base}/api/calendar/codigo-inventado-123456789.ics`)).status, 404);
  assert.equal((await fetch(`${base}/api/calendar/1.ics`)).status, 404, 'não dá para adivinhar pelo número');
});
