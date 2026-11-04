'use strict';
/* Página de apresentação: serviços, horário e contactos vêm do servidor (os mesmos da marcação).
   Tudo é inserido com textContent, nunca innerHTML. */

(() => {
  const $ = (sel) => document.querySelector(sel);

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else node.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  const getJson = async (url) => {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(String(res.status));
    return res.json();
  };

  async function loadServices() {
    const list = $('#home-services');
    try {
      const { services } = await getJson('/api/services');
      list.replaceChildren(...services.map((s) => el('li', { class: 'home-service' },
        el('span', { class: 'home-service-name' }, s.name),
        el('span', { class: 'home-service-dots', 'aria-hidden': 'true' }),
        el('span', { class: 'home-service-meta' }, `${s.durationMin} min`),
        el('span', { class: 'home-service-price' }, s.priceLabel))));
      if (!services.length) list.replaceChildren(el('li', { class: 'muted' }, 'Serviços em breve.'));
    } catch {
      list.replaceChildren(el('li', { class: 'muted' }, 'Não foi possível carregar os serviços. Veja-os na página de marcações.'));
    } finally {
      list.removeAttribute('aria-busy');
    }
  }

  /** "09:30 – 13:00 · 14:30 – 19:00" (com pausa) ou "09:30 – 19:00" */
  function hoursLabel(d) {
    if (d.closed) return 'Fechado';
    if (d.breakStart && d.breakEnd) return `${d.open} – ${d.breakStart} · ${d.breakEnd} – ${d.close}`;
    return `${d.open} – ${d.close}`;
  }

  async function loadInfo() {
    try {
      const info = await getJson('/api/info');
      if (info.shopName) {
        document.querySelectorAll('.js-shop-name').forEach((n) => { n.textContent = info.shopName; });
        document.title = `${info.shopName} · Barbearia`;
      }
      const today = new Date().getDay();
      $('#home-hours').replaceChildren(...info.hours.flatMap((d) => [
        el('dt', { class: d.weekday === today ? 'today' : null }, d.label.replace(/^./, (c) => c.toUpperCase())),
        el('dd', { class: `${d.closed ? 'closed' : ''}${d.weekday === today ? ' today' : ''}`.trim() || null }, hoursLabel(d)),
      ]));
      if (info.address) {
        $('#home-address').textContent = info.address;
        $('#home-address').hidden = false;
      }
      if (info.contact) {
        const c = info.contact;
        const phone = c.replace(/[\s.-]/g, '');
        const node = /^\+?\d{9,13}$/.test(phone) ? el('a', { class: 'link', href: `tel:${phone}` }, c)
          : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c) ? el('a', { class: 'link', href: `mailto:${c}` }, c) : c;
        $('#home-contact').replaceChildren('Contacto: ', node);
        $('#home-contact').hidden = false;
      }
    } catch {
      $('#home-hours').replaceChildren(el('dd', { class: 'muted' }, 'Veja as horas livres na página de marcações.'));
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    loadServices();
    loadInfo();
  });
})();
