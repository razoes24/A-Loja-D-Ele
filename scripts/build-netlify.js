'use strict';
// Prepara a pasta dist/ que o Netlify publica: ficheiros de public/, tipos de letra, a página
// (não divulgada) do barbeiro e as regras _redirects/_headers. Corre no Netlify em cada publicação
// (ver netlify.toml) e pode ser testado localmente com "npm run build:netlify".
const fs = require('node:fs');
const path = require('node:path');

process.env.NODE_ENV = process.env.NODE_ENV || 'production';
const express = require('express');
const helmet = require('helmet');
const { config } = require('../src/config');
const { ROOT, PERMISSIONS_POLICY, helmetOptions, buildAdminHtml, adminManifest, FONT_DIRS } = require('../src/lib/pages');

const DIST = path.join(ROOT, 'dist');
const FN = '/.netlify/functions/api';

/** Cabeçalhos de segurança exatamente iguais aos do servidor Express (helmet com as mesmas opções). */
async function securityHeaders() {
  const app = express();
  app.use(helmet(helmetOptions()));
  app.get('/', (req, res) => res.send('ok'));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
    const skip = new Set(['content-type', 'content-length', 'etag', 'date', 'connection', 'keep-alive', 'x-powered-by']);
    const out = {};
    res.headers.forEach((v, k) => { if (!skip.has(k)) out[k] = v; });
    out['permissions-policy'] = PERMISSIONS_POLICY;
    return out;
  } finally {
    server.close();
  }
}

async function main() {
  if (config.isProduction && !config.baseUrl.startsWith('https://')) {
    throw new Error('BASE_URL tem de estar definido (https://…) nas variáveis de ambiente do Netlify.');
  }
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, 'public'), DIST, { recursive: true });

  // Tipos de letra (só os ficheiros usados: latin, woff2)
  for (const [name, dir] of Object.entries(FONT_DIRS)) {
    const target = path.join(DIST, 'fonts', name);
    fs.mkdirSync(target, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (/-latin-.*\.woff2$/.test(f) && !f.includes('latin-ext')) fs.copyFileSync(path.join(dir, f), path.join(target, f));
  }

  // Área do barbeiro como página estática no endereço não divulgado
  const adminDir = path.join(DIST, config.adminPath.slice(1));
  fs.mkdirSync(adminDir, { recursive: true });
  fs.writeFileSync(path.join(adminDir, 'index.html'), buildAdminHtml());
  fs.writeFileSync(path.join(adminDir, 'manifest.webmanifest'), adminManifest());

  // Pedidos dinâmicos -> função "api" (o caminho original segue depois do prefixo da função)
  fs.writeFileSync(path.join(DIST, '_redirects'), [
    `/api/*  ${FN}/api/:splat  200!`,
    `/optout  ${FN}/optout  200!`,
    `/privacidade  ${FN}/privacidade  200!`,
    `${config.adminPath}  ${config.adminPath}/index.html  200`,
    '/marcar  /marcar.html  200',
    '/produtos  /produtos.html  200',
    '',
  ].join('\n'));

  const sec = Object.entries(await securityHeaders()).map(([k, v]) => `  ${k}: ${v}`).join('\n');
  fs.writeFileSync(path.join(DIST, '_headers'), [
    '/*', sec,
    '/sw.js', '  Cache-Control: no-cache', '  Service-Worker-Allowed: /',
    '/marcar', '  Cache-Control: no-cache',
    '/produtos', '  Cache-Control: no-cache',
    '/fonts/*', '  Cache-Control: public, max-age=2592000, immutable',
    `${config.adminPath}`, '  X-Robots-Tag: noindex, nofollow', '  Cache-Control: no-store',
    `${config.adminPath}/*`, '  X-Robots-Tag: noindex, nofollow', '  Cache-Control: no-store',
    '',
  ].join('\n'));

  console.log(`[build] dist/ pronto (área do barbeiro em ${config.adminPath}, ${config.env}).`);
}

main().catch((e) => { console.error(`[build] ${e.message}`); process.exit(1); });
