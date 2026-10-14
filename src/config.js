'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const TZ = 'Europe/Lisbon';
// Tudo o que dependa do fuso do processo passa a usar Lisboa (o código usa sempre o fuso explícito).
process.env.TZ = TZ;

function int(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

const port = int('PORT', 3000);

const config = {
  TZ,
  env: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  port,
  baseUrl: (process.env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
  dbFile: process.env.DB_FILE || path.join(__dirname, '..', 'data', 'barbearia.db'),
  // Base de dados: Turso na nuvem (DATABASE_URL=libsql://…) ou, por defeito, o ficheiro local acima
  dbUrl: process.env.DATABASE_URL || '',
  dbAuthToken: process.env.DATABASE_AUTH_TOKEN || undefined,
  adminPasswordHash: process.env.ADMIN_PASSWORD_HASH || '',
  sessionSecret: process.env.SESSION_SECRET || '',
  sessionHours: int('SESSION_HOURS', 12),
  shopName: process.env.BARBERSHOP_NAME || 'A Barbearia',
  // Primeiro nome do barbeiro: assina os emails de avaliação e aparece no remetente (opcional)
  barberName: (process.env.BARBER_NAME || '').trim().slice(0, 40),
  // Para onde vão as respostas dos clientes aos emails (ex.: o Gmail da barbearia), opcional
  replyTo: /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test((process.env.REPLY_TO || '').trim()) ? process.env.REPLY_TO.trim() : '',
  // Contacto mostrado na política de privacidade (email ou telefone da barbearia), opcional
  shopContact: (process.env.BARBERSHOP_CONTACT || '').trim().slice(0, 120),
  // Morada da barbearia (usada no evento de calendário), opcional
  shopAddress: (process.env.BARBERSHOP_ADDRESS || '').trim().slice(0, 200),
  barberWhatsapp: (process.env.BARBER_WHATSAPP || '').replace(/[^\d+]/g, ''),
  callmebotApiKey: process.env.CALLMEBOT_APIKEY || '',
  resendApiKey: process.env.RESEND_API_KEY || '',
  emailFrom: process.env.EMAIL_FROM || 'onboarding@resend.dev',
  // Ignora o valor de exemplo do .env.example
  googleReviewUrl: (process.env.GOOGLE_REVIEW_URL || '').startsWith('https://') && !/COLOQUE_AQUI/i.test(process.env.GOOGLE_REVIEW_URL)
    ? process.env.GOOGLE_REVIEW_URL : '',
  reviewDelayHours: int('REVIEW_DELAY_HOURS', 3),
  reviewMaxLateHours: int('REVIEW_MAX_LATE_HOURS', 48),
  trustProxy: process.env.TRUST_PROXY || '',
  // A correr como função (Netlify/AWS Lambda): sem processos em segundo plano depois da resposta
  serverless: Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME),
  netlify: Boolean(process.env.NETLIFY),
  // Endereço (não divulgado) da área do barbeiro. Só letras, números, "-" e "_".
  adminPath: /^\/[A-Za-z0-9_-]{3,64}$/.test(process.env.ADMIN_PATH || '') ? process.env.ADMIN_PATH : '/barbeiro',
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
  vapidSubject: process.env.VAPID_SUBJECT || '',
};

// O "subject" VAPID tem de ser mailto: ou https: (a Apple rejeita valores inválidos).
if (!/^(mailto:|https:\/\/)/.test(config.vapidSubject)) {
  config.vapidSubject = config.baseUrl.startsWith('https://') ? config.baseUrl : 'mailto:barbearia@example.com';
}

if (!config.dbUrl) config.dbUrl = config.dbFile;
config.dbLabel = /^(libsql|https?):/.test(config.dbUrl) ? config.dbUrl.replace(/\?.*$/, '') : config.dbUrl;

const weakSecret = !config.sessionSecret || config.sessionSecret.length < 16;
if (weakSecret) config.sessionSecret = crypto.randomBytes(32).toString('hex');
config.sessionSecretFromEnv = !weakSecret; // a 2FA exige um segredo fixo (cifra a chave do autenticador)

/**
 * Em produção, configurações inseguras impedem o arranque (é melhor não abrir do que abrir
 * vulnerável). Devolve a lista de problemas; vazia = tudo bem.
 */
function productionProblems(cfg = config, rawSecret = process.env.SESSION_SECRET || '', adminHash = cfg.adminPasswordHash) {
  if (!cfg.isProduction) return [];
  const p = [];
  if (rawSecret.length < 32) p.push('SESSION_SECRET tem de ter pelo menos 32 caracteres aleatórios.');
  if (!cfg.baseUrl.startsWith('https://')) p.push('BASE_URL tem de começar por https:// (o site tem de usar HTTPS).');
  if (cfg.serverless && !/^(libsql|https):/.test(cfg.dbUrl)) p.push('Numa função (Netlify) a base de dados tem de ser remota: defina DATABASE_URL=libsql://… (Turso) e DATABASE_AUTH_TOKEN.');
  if (!String(adminHash || '').startsWith('$2')) p.push('ADMIN_PASSWORD_HASH em falta ou inválido (gere com "npm run hash-password").');
  return p;
}

function startupWarnings(log = console, adminHash = config.adminPasswordHash) {
  const w = [];
  if (config.isProduction && !config.trustProxy) w.push('NODE_ENV=production sem TRUST_PROXY: se o site estiver atrás de um proxy/HTTPS (Nginx, Railway, Render), defina TRUST_PROXY=1, senão os limites de pedidos tratam todos os clientes como um só.');
  if (!adminHash) w.push('ADMIN_PASSWORD_HASH não definido: o login do barbeiro está desativado. Gere um com "npm run hash-password".');
  if (weakSecret) w.push('SESSION_SECRET ausente ou curto (<16 caracteres): a usar um segredo temporário (as sessões perdem-se ao reiniciar).');
  if (!config.callmebotApiKey || !config.barberWhatsapp) w.push('CALLMEBOT_APIKEY/BARBER_WHATSAPP não definidos: as notificações WhatsApp ao barbeiro são apenas escritas na consola.');
  if (!config.vapidPublicKey || !config.vapidPrivateKey) w.push('VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY não definidos: as notificações da app do barbeiro estão desativadas. Gere as chaves com "npm run vapid-keys".');
  if (!config.resendApiKey) w.push('RESEND_API_KEY não definido: os emails são apenas escritos na consola.');
  if (!config.googleReviewUrl) w.push('GOOGLE_REVIEW_URL não definido: os emails de pedido de review ficam em espera até o configurar.');
  for (const msg of w) log.warn(`[aviso] ${msg}`);
  return w;
}

module.exports = { config, startupWarnings, productionProblems };
