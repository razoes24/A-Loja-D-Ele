'use strict';
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const { rateLimit } = require('express-rate-limit');
const { config } = require('./config');
const { HttpError } = require('./lib/validate');
const { DbRateLimitStore } = require('./lib/rateLimitStore');
const publicRoutes = require('./routes/public');
const adminRoutes = require('./routes/admin');
const optoutRoutes = require('./routes/optout');
const legalRoutes = require('./routes/legal');

const { ROOT, PERMISSIONS_POLICY, helmetOptions, buildAdminHtml, adminManifest, FONT_DIRS } = require('./lib/pages');

function limiter(windowMin, limit, message, extra = {}) {
  return rateLimit({
    windowMs: windowMin * 60e3, limit, standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: message }),
    ...extra,
  });
}

/**
 * Proteção CSRF por verificação de origem: pedidos que alteram dados têm de vir do próprio site.
 * (As rotas de gestão exigem ainda um token CSRF por sessão — ver routes/admin.js.)
 */
function originCheck(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path === '/optout') return next(); // autenticado por token; permite "one-click unsubscribe" dos clientes de email
  // req.host/req.protocol já consideram X-Forwarded-Host/Proto quando TRUST_PROXY está ativo (túnel, Nginx…)
  const allowed = new Set([new URL(config.baseUrl).origin, `${req.protocol}://${req.host}`, `${req.protocol}://${req.get('host')}`]);
  let origin = req.get('origin');
  if (!origin && req.get('referer')) {
    try { origin = new URL(req.get('referer')).origin; } catch { origin = null; }
  }
  if (!origin || !allowed.has(origin)) {
    console.warn(`[segurança] Pedido ${req.method} ${req.path} rejeitado: origem "${origin || 'ausente'}"`);
    return res.status(403).json({ error: 'Pedido recusado (origem inválida). Recarregue a página e tente de novo.' });
  }
  next();
}

function createApp({ db }) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', /^\d+$/.test(config.trustProxy) ? Number(config.trustProxy) : config.trustProxy);
  app.locals.db = db;

  app.use(helmet(helmetOptions()));
  // Funcionalidades do browser que o site nunca usa ficam desligadas
  app.use((req, res, next) => {
    res.set('Permissions-Policy', PERMISSIONS_POLICY);
    next();
  });

  // No Netlify o IP verdadeiro do cliente vem neste cabeçalho, definido pela própria Netlify
  // (o X-Forwarded-For pode ser falsificado pelo cliente). Usado nos limites de pedidos e nos registos.
  if (config.netlify) {
    app.use((req, res, next) => {
      // Sem o cabeçalho (não devia acontecer), usa o último salto do X-Forwarded-For, que é o acrescentado pela Netlify
      const ip = req.get('x-nf-client-connection-ip') || req.ip || String(req.get('x-forwarded-for') || '').split(',').pop().trim() || '0.0.0.0';
      Object.defineProperty(req, 'ip', { value: ip, configurable: true });
      next();
    });
  }

  // Produtos (até 6 fotos) e a foto do topo levam fotos já reduzidas no browser; o resto dos pedidos é pequeno.
  // (As funções do Netlify aceitam pedidos até 6 MB.)
  app.use('/api/admin/products', express.json({ limit: '5mb' }));
  app.use('/api/admin/site-photo', express.json({ limit: '1.5mb' }));
  app.use(express.json({ limit: '10kb' }));
  app.use(express.urlencoded({ extended: false, limit: '10kb' }));
  app.use(cookieParser());
  app.use(originCheck);

  // Limites de pedidos
  app.use('/api/', limiter(15, 600, 'Demasiados pedidos. Aguarde um pouco e tente de novo.'));
  // Limites sensíveis guardados na BD (valem entre todas as instâncias/funções); o geral fica em memória.
  const dbStore = (name) => ({ store: new DbRateLimitStore(db, name) });
  app.use('/api/bookings', limiter(60, 10, 'Demasiadas marcações a partir desta ligação. Tente mais tarde ou contacte a barbearia.', {
    ...dbStore('bookings'),
    skip: (req) => req.method !== 'POST',
  }));
  app.use('/api/product-orders', limiter(60, 10, 'Demasiadas reservas a partir desta ligação. Tente mais tarde ou contacte a loja.', {
    ...dbStore('product-orders'),
    skip: (req) => req.method !== 'POST',
  }));
  app.use('/api/admin/login', limiter(15, 10, 'Demasiadas tentativas de login. Aguarde 15 minutos.', { skipSuccessfulRequests: true, ...dbStore('login') }));
  // Mudar a palavra-passe exige a atual: limitar tentativas para uma sessão roubada não a poder adivinhar
  app.use('/api/admin/2fa', limiter(15, 10, 'Demasiadas tentativas. Aguarde 15 minutos.', { skipSuccessfulRequests: true, ...dbStore('2fa') }));
  app.use('/api/admin/password', limiter(15, 10, 'Demasiadas tentativas. Aguarde 15 minutos.', { skipSuccessfulRequests: true, ...dbStore('password') }));
  // Limite global de tentativas falhadas (todas as origens juntas), contra ataques distribuídos
  app.use('/api/admin/login', limiter(60, 100, 'O login está temporariamente bloqueado por excesso de tentativas falhadas. Tente mais tarde.', {
    skipSuccessfulRequests: true, keyGenerator: () => 'global', ...dbStore('login-global'),
  }));

  // Rotas
  app.use('/api', publicRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/', optoutRoutes);
  app.use('/', legalRoutes);

  // Tipos de letra servidos localmente (sem pedidos a terceiros, RGPD)
  const fontOpts = { maxAge: '30d', immutable: true };
  for (const [name, dir] of Object.entries(FONT_DIRS)) app.use(`/fonts/${name}`, express.static(dir, fontOpts));
  // Área do barbeiro: só neste endereço (sem botão na página pública), fora dos motores de busca,
  // e com um manifesto próprio para a app do barbeiro abrir diretamente na Gestão.
  // Em produção lê o HTML uma vez (no 1.º pedido); em desenvolvimento relê-o, para as alterações aparecerem sem reiniciar.
  // (No Netlify esta página é servida como ficheiro estático — ver scripts/build-netlify.js.)
  let adminHtml = null;
  app.get([config.adminPath, `${config.adminPath}/`], (req, res) => {
    res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' });
    const html = adminHtml || buildAdminHtml();
    if (config.isProduction) adminHtml = html;
    res.type('html').send(html);
  });
  app.get(`${config.adminPath}/manifest.webmanifest`, (req, res) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.type('application/manifest+json').send(adminManifest());
  });
  // Página de marcações (a página principal "/" é a apresentação da barbearia)
  app.get(['/marcar', '/marcar/'], (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(ROOT, 'public', 'marcar.html'));
  });
  app.get(['/produtos', '/produtos/'], (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(ROOT, 'public', 'produtos.html'));
  });
  // O service worker nunca pode ficar em cache, senão as atualizações não chegam aos telemóveis.
  app.get('/sw.js', (req, res) => {
    res.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
    res.sendFile(path.join(ROOT, 'public', 'sw.js'));
  });
  app.use(express.static(path.join(ROOT, 'public'), { maxAge: config.isProduction ? '1h' : 0 }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Recurso não encontrado.' }));

  // Erros
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Pedido demasiado grande.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Pedido mal formado.' });
    console.error(`[erro] ${req.method} ${req.originalUrl}:`, err);
    res.status(500).json({ error: 'Ocorreu um erro inesperado. Tente de novo dentro de momentos.' });
  });

  return app;
}

module.exports = { createApp };
