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
      if (info.heroPhotoUrl) $('#hero-photo').src = info.heroPhotoUrl;
      renderReviews(info.reviews || [], info.googleReviewUrl);
    } catch {
      $('#home-hours').replaceChildren(el('dd', { class: 'muted' }, 'Veja as horas livres na página de marcações.'));
    }
  }

  /* ---------- Avaliações (carrossel) ---------- */
  function renderReviews(reviews, googleUrl) {
    // Enquanto não houver avaliações, o carrossel mostra cartões de exemplo (para se ver onde vão ficar)
    const placeholder = !reviews.length;
    if (placeholder) {
      reviews = Array.from({ length: 10 }, (_, i) => ({
        rating: 5,
        text: `Exemplo ${i + 1}: aqui vai aparecer a avaliação de um cliente, com as estrelas e o nome de quem a escreveu.`,
        author: 'Nome do cliente',
      }));
    }
    $('#avaliacoes').hidden = false;
    if (googleUrl) {
      $('#home-review-link').href = googleUrl;
      $('#home-review-link').hidden = false;
    }
    const track = $('#home-reviews');
    track.replaceChildren(...reviews.map((r) => el('figure', { class: `review-card-home${placeholder ? ' is-placeholder' : ''}` },
      el('p', { class: 'review-stars', 'aria-label': `${r.rating} de 5 estrelas` }, '★'.repeat(r.rating) + '☆'.repeat(5 - r.rating)),
      el('blockquote', {}, el('p', {}, r.text)),
      el('figcaption', {}, r.author))));
    $('#home-reviews-wrap').hidden = false;
    const many = reviews.length > 1;
    $('#reviews-prev').hidden = !many;
    $('#reviews-next').hidden = !many;
    const dots = $('#reviews-dots');
    dots.replaceChildren(...(many ? reviews.map(() => el('span', {})) : []));
    const current = () => Math.round(track.scrollLeft / Math.max(1, track.firstElementChild.offsetWidth + 12));
    const syncDots = () => [...dots.children].forEach((d, i) => d.classList.toggle('on', i === current()));
    const go = (delta) => {
      const card = track.firstElementChild.offsetWidth + 12;
      const last = reviews.length - 1;
      let i = current() + delta;
      if (i > last) i = 0; // depois da última volta à primeira
      if (i < 0) i = last;
      track.scrollTo({ left: i * card, behavior: 'smooth' });
    };
    $('#reviews-prev').onclick = () => go(-1);
    $('#reviews-next').onclick = () => go(1);
    track.addEventListener('scroll', () => requestAnimationFrame(syncDots), { passive: true });
    syncDots();
    // Passa sozinho a cada 6 segundos (para quando a pessoa mexe no carrossel ou prefere menos movimento)
    if (many && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      let timer = setInterval(() => go(1), 6000);
      const stop = () => { clearInterval(timer); timer = null; };
      ['pointerdown', 'wheel', 'focusin', 'keydown'].forEach((t) => track.addEventListener(t, stop, { passive: true, once: true }));
      $('#reviews-prev').addEventListener('click', stop, { once: true });
      $('#reviews-next').addEventListener('click', stop, { once: true });
    }
  }

  /* ---------- Produtos ---------- */
  const fmtPrice = (c) => (c / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' });

  /** Preço atual e o antigo riscado (a percentagem de desconto está no selo da foto). */
  const priceTag = (p) => el('p', { class: 'product-price' },
    el('strong', {}, p.priceLabel),
    p.originalPriceLabel ? el('s', { 'aria-label': `antes ${p.originalPriceLabel}` }, p.originalPriceLabel) : null);

  const productPhoto = (p) => (p.photoUrl
    ? el('img', { src: p.photoUrl, alt: p.name, width: 600, height: 600, loading: 'lazy' })
    : el('span', { class: 'product-nophoto', 'aria-hidden': 'true' }, p.name.charAt(0)));

  /** Na página /produtos: com várias fotos, desliza-se entre elas (com pontos a indicar qual se vê). */
  const productGallery = (p) => (p.photos && p.photos.length > 1
    ? [el('div', { class: 'product-gallery', 'aria-label': `Fotos de ${p.name} (deslize para ver mais)` },
      ...p.photos.map((src, i) => el('img', { src, alt: `${p.name}, foto ${i + 1} de ${p.photos.length}`, width: 600, height: 600, loading: 'lazy' }))),
    el('span', { class: 'gallery-dots', 'aria-hidden': 'true' }, ...p.photos.map((_, i) => el('span', { class: i === 0 ? 'on' : null })))]
    : [productPhoto(p)]);

  /** Página inicial: até 4 produtos (a secção só aparece se houver produtos). */
  async function loadHomeProducts() {
    try {
      const { products } = await getJson('/api/products');
      if (!products.length) return;
      $('#home-products').replaceChildren(...products.slice(0, 4).map((p) => el('a', { class: 'product product-link', href: `/produtos#p-${p.id}` },
        el('span', { class: 'product-photo' }, productPhoto(p), p.discountPercent && !p.soldOut ? el('span', { class: 'product-badge' }, `-${p.discountPercent}%`) : null, p.soldOut ? el('span', { class: 'product-soldout' }, 'Esgotado') : null),
        el('span', { class: 'product-name' }, p.name),
        priceTag(p))));
      $('#produtos').hidden = false;
    } catch { /* sem produtos: a secção fica escondida */ }
  }

  /* Página /produtos: escolher quantidades e reservar (paga-se na loja) */
  const shop = { products: [], cart: new Map() };

  function toast(msg) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove('show'), 3500);
  }

  function setQty(p, qty) {
    const q = Math.max(0, Math.min(p.maxQty, qty));
    if (q) shop.cart.set(p.id, q); else shop.cart.delete(p.id);
    renderShop();
  }

  function renderShop() {
    const grid = $('#shop-grid');
    grid.replaceChildren(...shop.products.map((p) => {
      const qty = shop.cart.get(p.id) || 0;
      return el('article', { class: `product${qty ? ' in-cart' : ''}${p.soldOut ? ' sold-out' : ''}`, id: `p-${p.id}` },
        el('div', { class: 'product-photo' }, ...productGallery(p), p.discountPercent && !p.soldOut ? el('span', { class: 'product-badge' }, `-${p.discountPercent}%`) : null, p.soldOut ? el('span', { class: 'product-soldout' }, 'Esgotado') : null),
        el('h2', { class: 'product-name' }, p.name),
        p.description ? el('p', { class: 'product-desc' }, p.description) : null,
        priceTag(p),
        p.lowStock ? el('p', { class: 'product-low' }, p.lowStock === 1 ? 'Resta 1 unidade' : `Restam ${p.lowStock} unidades`) : null,
        p.soldOut ? el('button', { type: 'button', class: 'btn btn-ghost btn-small product-add', disabled: true }, 'Esgotado')
        : qty
          ? el('div', { class: 'qty', role: 'group', 'aria-label': `Quantidade de ${p.name}` },
            el('button', { type: 'button', class: 'icon-btn small', 'aria-label': 'Menos um', 'data-act': 'minus', 'data-id': p.id }, '−'),
            el('span', { class: 'qty-n', 'aria-live': 'polite' }, qty),
            el('button', { type: 'button', class: 'icon-btn small', 'aria-label': 'Mais um', 'data-act': 'plus', 'data-id': p.id, disabled: qty >= p.maxQty, title: qty >= p.maxQty && p.lowStock ? 'Não há mais unidades' : null }, '+'))
          : el('button', { type: 'button', class: 'btn btn-ghost btn-small product-add', 'data-act': 'plus', 'data-id': p.id }, 'Adicionar'));
    }));
    if (!shop.products.length) grid.replaceChildren(el('div', { class: 'empty' }, el('strong', {}, 'Produtos em breve'), 'Volte mais tarde.'));
    // Pontos das galerias: acompanham a foto que se está a ver
    grid.querySelectorAll('.product-gallery').forEach((g) => {
      const dots = [...g.parentElement.querySelectorAll('.gallery-dots span')];
      g.addEventListener('scroll', () => {
        const i = Math.round(g.scrollLeft / Math.max(1, g.clientWidth));
        dots.forEach((d, j) => d.classList.toggle('on', j === i));
      }, { passive: true });
    });
    const count = [...shop.cart.values()].reduce((t, n) => t + n, 0);
    const total = [...shop.cart.entries()].reduce((t, [id, n]) => t + n * (shop.products.find((p) => p.id === id) || { priceCents: 0 }).priceCents, 0);
    $('#shop-bar').hidden = !count;
    $('#shop-bar-text').replaceChildren(el('strong', {}, `${count} produto${count === 1 ? '' : 's'}`), el('span', {}, `Total ${fmtPrice(total)} · paga na loja`));
  }

  function showShopView(name) {
    $('#shop-list-view').hidden = name !== 'list';
    $('#shop-form-view').hidden = name !== 'form';
    $('#shop-done-view').hidden = name !== 'done';
    document.querySelector('.shop-head').hidden = name === 'done';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function cartLines() {
    return [...shop.cart.entries()].map(([id, qty]) => ({ p: shop.products.find((x) => x.id === id), qty })).filter((l) => l.p);
  }

  function summaryRows(lines, totalLabel) {
    return [
      ...lines.flatMap(({ p, qty }) => [el('dt', {}, `${qty}× ${p.name}`), el('dd', {}, fmtPrice(p.priceCents * qty))]),
      el('dt', { class: 'shop-total' }, 'Total a pagar na loja'), el('dd', { class: 'shop-total' }, totalLabel),
    ];
  }

  function openShopForm() {
    const lines = cartLines();
    if (!lines.length) return;
    const total = lines.reduce((t, { p, qty }) => t + p.priceCents * qty, 0);
    $('#shop-summary').replaceChildren(...summaryRows(lines, fmtPrice(total)));
    $('#shop-error').textContent = '';
    // Os mesmos dados da última marcação neste telemóvel (guardados pela página de marcações)
    try {
      const saved = JSON.parse(localStorage.getItem('bb_cliente') || 'null');
      const f = $('#shop-form').elements;
      if (saved) for (const k of ['name', 'phone', 'email']) if (!f[k].value && typeof saved[k] === 'string') f[k].value = saved[k];
    } catch { /* sem armazenamento */ }
    showShopView('form');
    $('#shop-form-title').focus({ preventScroll: true });
  }

  async function submitShop(ev) {
    ev.preventDefault();
    const f = ev.currentTarget.elements;
    const err = $('#shop-error');
    err.textContent = '';
    if (f.name.value.trim().length < 2) { err.textContent = 'Indique o seu nome.'; f.name.focus(); return; }
    if (!/^9\d{8}$/.test(f.phone.value.replace(/[\s\-.()]/g, '').replace(/^(\+351|00351)/, ''))) { err.textContent = 'Indique um telemóvel português válido (9 dígitos, começa por 9).'; f.phone.focus(); return; }
    if (!f.consent.checked) { err.textContent = 'É necessário aceitar os termos para reservar.'; return; }
    const btn = $('#shop-submit');
    btn.disabled = true;
    btn.textContent = 'A reservar…';
    try {
      const res = await fetch('/api/product-orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          name: f.name.value, phone: f.phone.value, email: f.email.value, consent: f.consent.checked, website: f.nao_preencher.value,
          items: [...shop.cart.entries()].map(([productId, qty]) => ({ productId, qty })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        err.textContent = data.error || 'Não foi possível reservar. Tente de novo.';
        if (data.code === 'PRODUCT_GONE' || data.code === 'STOCK') { await loadShop(); showShopView('list'); toast(data.error); }
        return;
      }
      const lines = data.order.items.map((i) => ({ p: { name: i.name, priceCents: i.priceCents }, qty: i.qty }));
      $('#shop-done-details').replaceChildren(...summaryRows(lines, data.order.totalLabel));
      shop.cart.clear();
      renderShop();
      showShopView('done');
      $('#shop-done-title').focus({ preventScroll: true });
    } catch {
      err.textContent = 'Sem ligação ao servidor. Verifique a internet e tente de novo.';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Confirmar reserva';
    }
  }

  async function loadShop() {
    const grid = $('#shop-grid');
    try {
      shop.products = (await getJson('/api/products')).products;
      // Produtos que desapareceram ou ficaram com menos stock: ajusta o carrinho
      for (const [id, qty] of [...shop.cart.entries()]) {
        const p = shop.products.find((x) => x.id === id);
        if (!p || p.maxQty < 1) shop.cart.delete(id);
        else if (qty > p.maxQty) shop.cart.set(id, p.maxQty);
      }
      renderShop();
      // Veio de um produto da página inicial: mostra-o
      const target = location.hash && document.getElementById(location.hash.slice(1));
      if (target) target.scrollIntoView({ block: 'center' });
    } catch {
      grid.replaceChildren(el('div', { class: 'empty' }, el('strong', {}, 'Não foi possível carregar os produtos'), 'Tente de novo dentro de momentos.'));
    } finally {
      grid.removeAttribute('aria-busy');
    }
  }

  function initShop() {
    loadShop();
    $('#shop-grid').addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-act]');
      if (!b) return;
      const p = shop.products.find((x) => x.id === Number(b.dataset.id));
      if (!p) return;
      const qty = shop.cart.get(p.id) || 0;
      setQty(p, b.dataset.act === 'plus' ? qty + 1 : qty - 1);
      if (!qty && b.dataset.act === 'plus') toast(`${p.name} adicionado.`);
    });
    $('#shop-continue').addEventListener('click', openShopForm);
    $('#shop-back').addEventListener('click', () => showShopView('list'));
    $('#shop-form').addEventListener('submit', submitShop);
  }

  /**
   * O vídeo da limpeza de pele começa sozinho quando aparece no ecrã e pára quando sai.
   * Os browsers só deixam arrancar sozinho sem som: quem quiser ouvir liga o som nos controlos do vídeo.
   * (Com "reduzir movimento" ativo no telemóvel, não arranca sozinho.)
   */
  function autoplayWhenVisible(video) {
    if (!video || !('IntersectionObserver' in window) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let finished = false;
    video.addEventListener('ended', () => { finished = true; });
    new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting && !finished) video.play().catch(() => { /* o browser não deixou: ficam os controlos */ });
        else if (!e.isIntersecting) video.pause();
      }
    }, { threshold: 0.5 }).observe(video);
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (document.body.classList.contains('shop-page')) { initShop(); return; }
    loadServices();
    loadInfo();
    loadHomeProducts();
    document.querySelectorAll('.skin-video, .story-video').forEach(autoplayWhenVisible);
  });
})();
