'use strict';
// Páginas simples geradas no servidor (opt-out, política de privacidade), com o aspeto do site.
const { config } = require('../config');

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** `body` é HTML já escapado/confiável; `title` é escapado aqui. */
function page(title, body, { className = '' } = {}) {
  return `<!doctype html><html lang="pt-PT"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>${esc(title)} · ${esc(config.shopName)}</title><link rel="icon" href="/img/favicon-48.png" type="image/png"><link rel="stylesheet" href="/styles.css"></head>
<body><main class="simple-page ${className}"><img class="simple-logo" src="/img/icon-192.png" alt="${esc(config.shopName)}" width="96" height="96"><h1>${esc(title)}</h1>${body}
<p><a class="link" href="/">Voltar à página de marcações</a></p>
<p class="credit">Desenvolvido por <a href="mailto:pedro.razoes.business@gmail.com">pedro.razoes.business@gmail.com</a></p></main></body></html>`;
}

module.exports = { esc, page };
