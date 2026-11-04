'use strict';
// Peças partilhadas entre o servidor Express e a preparação para o Netlify (scripts/build-netlify.js),
// para que os cabeçalhos de segurança e a página do barbeiro sejam iguais nos dois casos.
const fs = require('node:fs');
const path = require('node:path');
const { config } = require('../config');

const ROOT = path.join(__dirname, '..', '..');
const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()';

/** Opções do helmet (CSP e restantes cabeçalhos de segurança). */
function helmetOptions(cfg = config) {
  return {
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'"],
        'img-src': ["'self'", 'data:'],
        'font-src': ["'self'"],
        'connect-src': ["'self'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
        'upgrade-insecure-requests': cfg.isProduction ? [] : null,
      },
    },
    strictTransportSecurity: cfg.isProduction ? { maxAge: 31536000, includeSubDomains: true } : false,
  };
}

/** Área do barbeiro: o mesmo HTML da página pública, com manifesto próprio e fora dos motores de busca. */
function buildAdminHtml(cfg = config) {
  return fs.readFileSync(path.join(ROOT, 'public', 'marcar.html'), 'utf8')
    .replace('<link rel="manifest" href="/manifest.webmanifest">', `<link rel="manifest" href="${cfg.adminPath}/manifest.webmanifest">`)
    // Fundo de mármore verde na Gestão (a página dos clientes é clara)
    .replace('<body class="light">', '<body class="marble">')
    .replace('<meta name="theme-color" content="#f5efe3">', '<meta name="theme-color" content="#002102">')
    // A parte dos clientes começa escondida: assim não aparece por instantes antes de abrir a Gestão
    .replace('<section id="view-book" class="wrap view" aria-label="Marcação">', '<section id="view-book" class="wrap view" aria-label="Marcação" hidden>')
    // A frase sobre os dados é para os clientes; na área do barbeiro fica só o crédito
    .replace(/\s*<p[^>]*>Os seus dados servem apenas para gerir a marcação\.<\/p>/, '')
    // O logótipo no topo leva à própria área do barbeiro (e não à página dos clientes)
    .replace('<a class="brand" href="/">', `<a class="brand" href="${cfg.adminPath}">`)
    .replace('<meta name="description"', '<meta name="robots" content="noindex, nofollow">\n  <meta name="barber-page" content="1">\n  <meta name="description"');
}

/** Manifesto da app do barbeiro (abre diretamente na Gestão). */
function adminManifest(cfg = config) {
  return JSON.stringify({
    name: `${cfg.shopName} — Gestão`, short_name: 'Gestão', lang: 'pt-PT',
    id: cfg.adminPath, start_url: cfg.adminPath, scope: '/', display: 'standalone', orientation: 'portrait',
    background_color: '#002102', theme_color: '#002102',
    icons: [
      { src: '/img/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/img/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    ],
  });
}

const FONT_DIRS = {
  'cormorant-garamond': path.join(ROOT, 'node_modules/@fontsource/cormorant-garamond/files'),
  manrope: path.join(ROOT, 'node_modules/@fontsource/manrope/files'),
};

module.exports = { ROOT, PERMISSIONS_POLICY, helmetOptions, buildAdminHtml, adminManifest, FONT_DIRS };
