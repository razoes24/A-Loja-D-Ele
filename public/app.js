'use strict';
/* Frontend sem framework. Todo o conteúdo vindo do servidor é inserido com textContent
   (nunca innerHTML), por isso fica sempre escapado. */

(() => {
  // Sem zoom de nenhuma forma: o Safari do iPhone ignora user-scalable=no no viewport,
  // por isso também se bloqueiam os gestos de pinça (dois dedos) aqui.
  ['gesturestart', 'gesturechange', 'gestureend'].forEach((t) => document.addEventListener(t, (e) => e.preventDefault(), { passive: false }));
  document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  /** Cria elementos: el('button', { class: 'x', onclick }, 'texto', filho) */
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      // Pelo CSSOM (e não pelo atributo), para respeitar a política de segurança (CSP sem estilos inline)
      else if (k === 'style') node.style.cssText = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  /* ---------- Datas (strings "aaaa-mm-dd", sem depender do fuso do browser) ---------- */
  const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const WEEKDAYS_LONG = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
  const pad = (n) => String(n).padStart(2, '0');
  const parts = (d) => d.split('-').map(Number);
  const toStr = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
  const weekday = (d) => { const [y, m, dd] = parts(d); return new Date(Date.UTC(y, m - 1, dd)).getUTCDay(); };
  const addDays = (d, n) => { const [y, m, dd] = parts(d); const t = new Date(Date.UTC(y, m - 1, dd + n)); return toStr(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); };
  const fmtDate = (d) => { const [y, m, dd] = parts(d); return `${pad(dd)}/${pad(m)}/${y}`; };
  const fmtLong = (d) => { const [, m, dd] = parts(d); return `${WEEKDAYS_LONG[weekday(d)]}, ${dd} de ${MONTHS[m - 1]}`; };
  const fmtPrice = (c) => (c / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' });
  const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mondayOf = (d) => addDays(d, -((weekday(d) + 6) % 7));

  /* ---------- API ---------- */
  let csrfToken = null;
  async function api(path, { method = 'GET', body } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (csrfToken && method !== 'GET') headers['X-CSRF-Token'] = csrfToken;
    let res;
    try {
      res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    } catch {
      throw Object.assign(new Error('Sem ligação ao servidor. Verifique a internet e tente de novo.'), { status: 0 });
    }
    let data = {};
    try { data = await res.json(); } catch { /* sem corpo */ }
    if (!res.ok) {
      const err = Object.assign(new Error(data.error || 'Ocorreu um erro. Tente de novo.'), { status: res.status, data });
      if (res.status === 401 && data.code === 'AUTH') onSessionExpired();
      throw err;
    }
    return data;
  }

  let toastTimer;
  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('error', isError);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3800);
  }

  /* ================================================================
     ÁREA DO CLIENTE
     ================================================================ */
  // service: os serviços escolhidos, juntos ({ ids, name, durationMin, priceCents, priceLabel })
  // manage: o cliente abriu o link do email para mudar ou cancelar ({ token, booking, rescheduling })
  const state = { config: null, services: [], picked: [], service: null, date: null, time: null, month: null, step: 1, slotMessage: null, manage: null };
  const STEPS = 5;
  const MAX_PICK = 2;

  /** Mostra um passo. push=true acrescenta-o ao histórico, para o "voltar" do telemóvel funcionar. */
  function goStep(n, { focus = true, push = true } = {}) {
    state.step = n;
    for (let i = 1; i <= STEPS; i++) $(`#step-${i}`).hidden = i !== n;
    renderSummary(n);
    updateBackButton();
    if (push) history.pushState({ step: n }, '');
    if (focus) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      const title = $(`#step-${n} [tabindex="-1"]`);
      if (title) title.focus({ preventScroll: true });
    }
  }

  function updateBackButton() {
    if (!$('#view-admin').hidden) { // Gestão: seta só dentro das Definições
      $('#back-btn').hidden = !SETTINGS_PANELS.includes(currentPanel);
      return;
    }
    $('#back-btn').hidden = $('#view-book').hidden || state.step <= 1 || state.step >= STEPS;
  }

  /** Mostra o passo pedido pelo histórico, recuando se faltar informação para ele. */
  function showStepFromHistory(n) {
    if (state.step === STEPS) { startNewBooking({ push: false }); return; }
    if (n >= 2 && !state.service) n = 1;
    if (n >= 3 && !state.date) n = 2;
    if (n >= 4 && !state.time) n = 3;
    if (n >= STEPS) n = 4;
    goStep(n, { push: false });
    if (n === 2) renderCalendar();
    if (n === 3) loadSlots();
    if (n === 4) renderReview();
  }

  function goBack() {
    if (state.step > 1 && state.step < STEPS) history.back();
  }

  const serviceLabel = (s) => `${s.name} · ${s.durationMin} min · ${s.priceLabel}`;

  function renderSummary(step) {
    const bar = $('#summary-bar');
    bar.replaceChildren();
    bar.hidden = !(state.service && (step === 2 || step === 3));
    if (bar.hidden) return;
    if (state.manage) bar.append(el('span', { class: 'chip chip-strong' }, 'A mudar a sua marcação'));
    bar.append(el('span', { class: 'chip' }, serviceLabel(state.service)));
    if (state.date && step === 3) bar.append(el('span', { class: 'chip' }, fmtLong(state.date)));
  }

  /* ---------- Passo 1: serviço (até dois) ---------- */
  async function loadServices() {
    const box = $('#services');
    try {
      const { services } = await api('/api/services');
      state.services = services;
      state.picked = state.picked.filter((p) => services.some((s) => s.id === p.id));
      box.replaceChildren();
      if (!services.length) {
        box.append(el('div', { class: 'empty' }, el('strong', {}, 'Sem serviços disponíveis'), 'Volte a tentar mais tarde.'));
      }
      for (const s of services) {
        box.append(el('button', {
          type: 'button', class: 'service', 'aria-pressed': 'false', dataset: { id: s.id },
          'aria-label': `${s.name}, ${s.durationMin} minutos, ${s.priceLabel}`,
          onclick: () => toggleService(s),
        },
        el('span', { class: 'service-name' }, s.name),
        el('span', { class: 'service-meta' }, `${s.durationMin} min`),
        el('span', { class: 'service-price' }, s.priceLabel),
        el('span', { class: 'service-check', 'aria-hidden': 'true' })));
      }
      syncPicked();
    } catch (e) {
      box.replaceChildren(el('div', { class: 'empty' }, el('strong', {}, 'Não foi possível carregar os serviços'), e.message,
        el('p', {}, el('button', { type: 'button', class: 'btn btn-ghost btn-small', onclick: loadServices }, 'Tentar de novo'))));
    } finally {
      box.removeAttribute('aria-busy');
    }
  }

  /** Vários serviços numa marcação: nome "A + B", durações e preços somados. */
  function combine(list) {
    const cents = list.reduce((t, s) => t + s.priceCents, 0);
    return {
      ids: list.map((s) => s.id), name: list.map((s) => s.name).join(' + '),
      durationMin: list.reduce((t, s) => t + s.durationMin, 0), priceCents: cents, priceLabel: fmtPrice(cents),
    };
  }

  function toggleService(s) {
    const i = state.picked.findIndex((p) => p.id === s.id);
    if (i >= 0) state.picked.splice(i, 1);
    else if (state.picked.length >= MAX_PICK) {
      toast(`Pode escolher no máximo ${MAX_PICK} serviços. Toque num dos escolhidos para o tirar.`);
      return;
    } else state.picked.push(s);
    syncPicked();
  }

  /** Marca os serviços escolhidos e mostra a barra "Continuar" com o total. */
  function syncPicked() {
    $$('#services .service').forEach((b) => {
      b.setAttribute('aria-pressed', String(state.picked.some((p) => String(p.id) === b.dataset.id)));
    });
    const bar = $('#svc-bar');
    bar.hidden = !state.picked.length;
    if (!state.picked.length) return;
    const c = combine(state.picked);
    $('#svc-bar-text').replaceChildren(el('strong', {}, c.name), el('span', {}, `${c.durationMin} min · ${c.priceLabel}`));
  }

  function continueWithServices() {
    if (!state.picked.length) return;
    state.service = combine(state.picked);
    state.date = null;
    state.time = null;
    const [y, m] = parts(state.config.today);
    state.month = { y, m };
    goStep(2);
    renderCalendar();
  }

  /** Dias/horas livres: para uma marcação nova, ou (ao remarcar) sem contar a própria marcação. */
  const availUrl = (what, query) => (state.manage
    ? `/api/manage/${encodeURIComponent(state.manage.token)}/${what}?${query}`
    : `/api/availability/${what}?serviceIds=${state.service.ids.join(',')}&${query}`);

  /* ---------- Passo 2: dia ---------- */
  async function renderCalendar() {
    const { y, m } = state.month;
    const grid = $('#cal-grid');
    $('#cal-month').textContent = `${MONTHS[m - 1]} ${y}`;
    const today = state.config.today;
    const maxDate = state.config.maxDate;
    const first = toStr(y, m, 1);
    const last = toStr(y, m, daysInMonth(y, m));
    const [ty, tm] = parts(today);
    const [my, mm] = parts(maxDate);
    $('#cal-prev').disabled = y < ty || (y === ty && m <= tm);
    $('#cal-next').disabled = y > my || (y === my && m >= mm);

    grid.setAttribute('aria-busy', 'true');
    grid.replaceChildren(el('p', { class: 'muted loading' }, 'A verificar disponibilidade…'));
    const from = first < today ? today : first;
    const to = last > maxDate ? maxDate : last;
    let avail = {};
    if (from <= to) {
      try {
        const { days } = await api(availUrl('days', `from=${from}&to=${to}`));
        avail = Object.fromEntries(days.map((d) => [d.date, d]));
      } catch (e) {
        grid.replaceChildren(el('div', { class: 'empty' }, el('strong', {}, 'Erro ao carregar o calendário'), e.message));
        grid.removeAttribute('aria-busy');
        return;
      }
    }
    // Se o utilizador mudou de mês entretanto, ignorar esta resposta
    if (state.month.y !== y || state.month.m !== m) return;

    grid.replaceChildren();
    const offset = (weekday(first) + 6) % 7; // segunda primeiro
    for (let i = 0; i < offset; i++) grid.append(el('span', { class: 'cal-blank', 'aria-hidden': 'true' }));
    let anyFree = false;
    for (let d = 1; d <= daysInMonth(y, m); d++) {
      const ds = toStr(y, m, d);
      const info = avail[ds];
      const free = !!(info && info.available);
      anyFree = anyFree || free;
      let why = 'sem horas livres';
      if (ds < today) why = 'dia passado';
      else if (ds > maxDate) why = 'ainda não disponível';
      else if (info && info.closed) why = 'fechado';
      grid.append(el('button', {
        type: 'button', class: `cal-day${ds === today ? ' today' : ''}`, disabled: !free,
        'aria-pressed': String(ds === state.date),
        'aria-label': `${fmtLong(ds)}${free ? ', com horas livres' : `, ${why}`}`,
        onclick: () => chooseDate(ds),
      }, d));
    }
    grid.removeAttribute('aria-busy');
    if (!anyFree) {
      grid.append(el('p', { class: 'empty' }, el('strong', {}, 'Sem vagas neste mês'), $('#cal-next').disabled ? 'Tente mais tarde ou contacte a barbearia.' : 'Experimente o mês seguinte.'));
    }
  }

  function shiftMonth(delta) {
    let { y, m } = state.month;
    m += delta;
    if (m < 1) { m = 12; y--; }
    if (m > 12) { m = 1; y++; }
    state.month = { y, m };
    renderCalendar();
  }

  function chooseDate(ds) {
    state.date = ds;
    state.time = null;
    goStep(3);
    loadSlots();
  }

  /* ---------- Passo 3: hora ---------- */
  async function loadSlots() {
    const box = $('#slots');
    const message = state.slotMessage;
    state.slotMessage = null;
    $('#slots-date').textContent = `${fmtLong(state.date)} · ${state.service.name} (${state.service.durationMin} min)`;
    box.setAttribute('aria-busy', 'true');
    box.replaceChildren(el('p', { class: 'muted loading' }, 'A procurar horas livres…'));
    // Ao remarcar: a hora atual aparece assinalada (e não se pode escolher, porque é a mesma)
    const current = state.manage && state.manage.booking && state.manage.booking.date === state.date ? state.manage.booking.time : null;
    try {
      const { slots } = await api(availUrl('slots', `date=${state.date}`));
      box.replaceChildren();
      if (message) box.append(el('p', { class: 'form-error slot-group-label', role: 'alert' }, message));
      if (!slots.length) {
        box.append(el('div', { class: 'empty' }, el('strong', {}, 'Sem horas livres neste dia'), 'Escolha outro dia, por favor.'));
        return;
      }
      const groups = [['Manhã', slots.filter((t) => t < '13:00')], ['Tarde', slots.filter((t) => t >= '13:00')]];
      for (const [label, list] of groups) {
        if (!list.length) continue;
        box.append(el('p', { class: 'slot-group-label' }, label));
        for (const t of list) {
          box.append(t === current
            ? el('button', { type: 'button', class: 'slot slot-current', disabled: true, 'aria-label': `${t}, a sua hora atual` }, t, el('small', {}, 'atual'))
            : el('button', { type: 'button', class: 'slot', 'aria-pressed': 'false', onclick: () => chooseTime(t) }, t));
        }
      }
    } catch (e) {
      box.replaceChildren(el('div', { class: 'empty' }, el('strong', {}, 'Não foi possível carregar as horas'), e.message,
        el('p', {}, el('button', { type: 'button', class: 'btn btn-ghost btn-small', onclick: () => loadSlots() }, 'Tentar de novo'))));
    } finally {
      box.removeAttribute('aria-busy');
    }
  }

  function chooseTime(t) {
    if (state.manage) { confirmReschedule(t); return; }
    state.time = t;
    goStep(4);
    renderReview();
  }

  /* ---------- Passo 4: dados do cliente e confirmação ---------- */
  function renderReview() {
    $('#booking-error').textContent = '';
    const s = state.service;
    $('#review-details').replaceChildren(
      el('dt', {}, s.ids.length > 1 ? 'Serviços' : 'Serviço'), el('dd', {}, `${s.name} (${s.durationMin} min)`),
      el('dt', {}, 'Dia'), el('dd', {}, fmtLong(state.date)),
      el('dt', {}, 'Hora'), el('dd', {}, state.time),
      el('dt', {}, 'Preço'), el('dd', {}, s.priceLabel),
    );
    prefillClient();
  }

  // Os dados ficam guardados só neste telemóvel, para a próxima marcação já vir preenchida
  const CLIENT_KEY = 'bb_cliente';
  function rememberClient(c) {
    try { localStorage.setItem(CLIENT_KEY, JSON.stringify({ name: c.name, email: c.email, phone: c.phone })); } catch { /* sem armazenamento */ }
  }
  function prefillClient() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CLIENT_KEY) || 'null'); } catch { saved = null; }
    if (!saved || typeof saved !== 'object') return;
    const f = $('#client-form').elements;
    for (const k of ['name', 'email', 'phone']) if (!f[k].value && typeof saved[k] === 'string') f[k].value = saved[k];
  }

  function setFieldError(form, name, msg) {
    const input = form.elements[name];
    const err = $(`#e-${name}`);
    if (err) err.textContent = msg || '';
    if (input) {
      if (msg) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
    }
  }

  function clientValidate(form) {
    const errors = {};
    const name = form.elements.name.value.trim();
    const email = form.elements.email.value.trim();
    const phone = form.elements.phone.value.replace(/[\s\-.()]/g, '').replace(/^(\+351|00351)/, '');
    if (name.length < 2) errors.name = 'Indique o seu nome (pelo menos 2 caracteres).';
    if (!/^9\d{8}$/.test(phone)) errors.phone = 'Indique um telemóvel português válido (9 dígitos, começa por 9).';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errors.email = 'Indique um email válido.';
    if (!form.elements.consent.checked) errors.consent = 'É necessário aceitar para continuar.';
    return errors;
  }

  async function submitBooking(ev) {
    ev.preventDefault();
    const form = $('#client-form');
    ['name', 'email', 'phone', 'consent'].forEach((f) => setFieldError(form, f, ''));
    $('#booking-error').textContent = '';
    const errors = clientValidate(form);
    if (Object.keys(errors).length) {
      for (const [f, m] of Object.entries(errors)) setFieldError(form, f, m);
      form.elements[Object.keys(errors)[0]].focus();
      return;
    }
    const f = form.elements;
    const client = {
      name: f.name.value.trim(), email: f.email.value.trim(), phone: f.phone.value.trim(),
      consent: f.consent.checked, website: f.nao_preencher.value,
    };
    const btn = $('#booking-submit');
    btn.disabled = true;
    btn.textContent = 'A confirmar…';
    try {
      const r = await api('/api/bookings', {
        method: 'POST',
        body: { serviceIds: state.service.ids, date: state.date, time: state.time, ...client },
      });
      rememberClient(client);
      showConfirmation(r.booking, r.calendar, r.manageToken);
    } catch (e) {
      if (e.status === 409) {
        // A hora foi ocupada entretanto: volta às horas, já atualizadas
        state.time = null;
        state.slotMessage = e.message;
        history.back();
      } else if (e.data && e.data.fields) {
        const fields = Object.entries(e.data.fields).filter(([k]) => ['name', 'email', 'phone', 'consent'].includes(k));
        if (fields.length) for (const [k, m] of fields) setFieldError(form, k, m);
        else $('#booking-error').textContent = e.message;
      } else {
        $('#booking-error').textContent = e.message;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Confirmar marcação';
    }
  }

  /* ---------- Passo 5: feito ---------- */
  function showConfirmation(b, calendar, manageToken) {
    // Botões "Guardar no calendário" (Google e iPhone/Outlook); no Android o Google aparece primeiro
    $('#cal-add').hidden = !calendar;
    if (calendar) {
      $('#cal-google').href = calendar.google;
      $('#cal-ics').href = calendar.ics;
      if (/android/i.test(navigator.userAgent)) $('#cal-add-btns').prepend($('#cal-google'));
    }
    $('#manage-link').href = manageToken ? `/marcar?gerir=${encodeURIComponent(manageToken)}` : '/marcar';
    $('#confirm-details').replaceChildren(
      el('dt', {}, b.items && b.items.length > 1 ? 'Serviços' : 'Serviço'), el('dd', {}, b.serviceName),
      el('dt', {}, 'Dia'), el('dd', {}, `${b.weekday}, ${b.dateLabel}`),
      el('dt', {}, 'Hora'), el('dd', {}, `${b.time} – ${b.endTime}`),
      el('dt', {}, 'Preço'), el('dd', {}, b.priceLabel),
    );
    goStep(STEPS);
  }

  /** Nova marcação: recomeça na escolha do serviço (os dados do cliente ficam no formulário). */
  function startNewBooking({ push = true } = {}) {
    state.service = null; state.date = null; state.time = null; state.picked = [];
    syncPicked();
    goStep(1, { push });
  }

  /* ---------- O cliente gere a marcação pelo link do email (/marcar?gerir=…) ---------- */
  async function openManage(token) {
    state.manage = { token, booking: null, rescheduling: false };
    history.replaceState({ manage: true }, '');
    setView('manage');
    try {
      const { booking } = await api(`/api/manage/${encodeURIComponent(token)}`);
      state.manage.booking = booking;
      renderManage();
    } catch (e) {
      $('#mg-eyebrow').textContent = 'Link inválido';
      $('#mg-title').textContent = 'Marcação não encontrada';
      $('#mg-note').textContent = e.status === 404
        ? 'O link pode estar incompleto ou a marcação já não existe. Se precisar, contacte a barbearia.' : e.message;
      $('#mg-new').hidden = false;
    }
  }

  function renderManage(message) {
    const b = state.manage.booking;
    if (!b) return;
    const cancelled = b.status !== 'confirmed';
    const h = b.changeHours;
    $('#mg-eyebrow').textContent = cancelled ? 'Marcação cancelada' : b.past ? 'Marcação passada' : 'A sua marcação';
    $('#mg-title').textContent = cancelled ? 'Esta marcação foi cancelada' : `Olá, ${b.firstName}!`;
    const details = $('#mg-details');
    details.hidden = false;
    details.classList.toggle('is-cancelled', cancelled);
    details.replaceChildren(
      el('dt', {}, b.items && b.items.length > 1 ? 'Serviços' : 'Serviço'), el('dd', {}, b.serviceName),
      el('dt', {}, 'Dia'), el('dd', {}, `${b.weekday}, ${b.dateLabel}`),
      el('dt', {}, 'Hora'), el('dd', {}, `${b.time} – ${b.endTime}`),
      el('dt', {}, 'Preço'), el('dd', {}, b.priceLabel),
    );
    $('#mg-note').textContent = message || (cancelled ? 'O horário ficou livre. Se quiser, faça uma nova marcação.'
      : b.past ? 'Esta marcação já passou.'
        : b.canChange ? `Pode mudar a hora ou cancelar até ${h === 0 ? 'à hora da marcação' : h === 1 ? '1 hora antes' : `${h} horas antes`}.`
          : 'Já não é possível mudar online, porque falta pouco tempo. Se precisar, contacte a barbearia.');
    $('#mg-actions').hidden = !b.canChange;
    $('#mg-new').hidden = !(cancelled || b.past);
    $('#mg-error').textContent = '';
  }

  function showManage(message) {
    state.manage.rescheduling = false;
    state.service = null; state.date = null; state.time = null;
    setView('manage');
    renderManage(message);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function cancelFromManage() {
    const b = state.manage.booking;
    const ok = await askConfirm({
      title: 'Cancelar a marcação?',
      text: `${b.serviceName} · ${b.weekday}, ${b.dateLabel} às ${b.time}. O horário fica livre para outra pessoa.`,
      ok: 'Sim, cancelar',
    });
    if (!ok) return;
    try {
      const { booking } = await api(`/api/manage/${encodeURIComponent(state.manage.token)}/cancel`, { method: 'POST' });
      state.manage.booking = booking;
      renderManage();
      toast('Marcação cancelada.');
    } catch (e) { $('#mg-error').textContent = e.message; }
  }

  function startReschedule() {
    const b = state.manage.booking;
    state.manage.rescheduling = true;
    state.service = { ids: b.serviceIds, name: b.serviceName, durationMin: b.durationMin, priceCents: b.priceCents, priceLabel: b.priceLabel };
    state.date = null;
    state.time = null;
    const [y, m] = parts(b.date >= state.config.today ? b.date : state.config.today);
    state.month = { y, m };
    setView('book');
    goStep(2);
    renderCalendar();
  }

  async function confirmReschedule(t) {
    const b = state.manage.booking;
    const ok = await askConfirm({
      title: 'Mudar a marcação?',
      text: `De ${b.weekday}, ${b.dateLabel} às ${b.time} para ${fmtLong(state.date)} às ${t}.`,
      ok: 'Sim, mudar', danger: false,
    });
    if (!ok) return;
    try {
      const { booking } = await api(`/api/manage/${encodeURIComponent(state.manage.token)}/reschedule`, { method: 'POST', body: { date: state.date, time: t } });
      state.manage.booking = booking;
      history.pushState({ manage: true }, '');
      showManage('Feito: a marcação mudou. Enviámos a confirmação para o seu email.');
      toast('Marcação mudada.');
    } catch (e) {
      if (e.status === 409) { state.slotMessage = e.message; loadSlots(); } else toast(e.message, true);
    }
  }

  /* ================================================================
     ÁREA DO BARBEIRO
     ================================================================ */
  const adm = { editing: null, waReviews: false, authed: false, range: 'upcoming', anchor: null, services: [], knownIds: null, newIds: new Set() };

  function setView(view) {
    $('#view-book').hidden = view !== 'book';
    $('#view-manage').hidden = view !== 'manage';
    $('#view-admin').hidden = view !== 'admin';
    // Fundo de mármore só na Gestão (e no pedido de palavra-passe da página do barbeiro); os clientes têm o fundo claro
    const marble = view === 'admin' || IS_BARBER_PAGE;
    document.body.classList.toggle('marble', marble);
    document.body.classList.toggle('light', !marble);
    // A frase sobre os dados é só para os clientes: escondida enquanto a Gestão está no ecrã
    const privacy = $('#footer-privacy');
    if (privacy) privacy.hidden = view === 'admin';
    $$('#main-tabs .tab[data-view]').forEach((t) => {
      if (t.dataset.view === view) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
    });
    if (view === 'admin') { showPanel(currentPanel || 'agenda'); }
    else if (view === 'book' && state.service && !$('#step-2').hidden) renderCalendar();
    updateBackButton();
    $('#main').focus({ preventScroll: true });
  }

  // A área do barbeiro só existe no endereço próprio (ex.: /barbeiro); não há botão na página pública.
  const IS_BARBER_PAGE = !!document.querySelector('meta[name="barber-page"]');

  function setAuthed(on, token) {
    adm.authed = on;
    csrfToken = on ? token : null;
    $('#main-tabs').hidden = !on;
    if (!on) { adm.knownIds = null; adm.newIds.clear(); currentPanel = 'agenda'; } // ao voltar a entrar, abre na Agenda
    // Página dos clientes (/marcar): mostra sempre a marcação, mesmo com a sessão da gestão aberta neste
    // telemóvel. A gestão só abre no endereço do barbeiro.
    if (!IS_BARBER_PAGE) { $('#main-tabs').hidden = true; return; }
    if (!on && IS_BARBER_PAGE) {
      // Página do barbeiro sem sessão: só o pedido de palavra-passe
      $('#view-book').hidden = true;
      $('#view-admin').hidden = true;
      updateBackButton();
      openLogin();
      return;
    }
    setView(on ? 'admin' : 'book');
  }

  function onSessionExpired() {
    if (!adm.authed) return;
    setAuthed(false);
    toast('A sua sessão expirou. Entre novamente.', true);
  }

  async function checkSession() {
    try {
      const me = await api('/api/admin/me');
      setAuthed(me.authenticated, me.csrfToken);
    } catch { setAuthed(false); }
  }

  function openLogin() {
    if ($('#login-dialog').open) return;
    $('#login-error').textContent = '';
    $('#login-form').reset();
    $('#login-form').hidden = false;
    $('#otp-form').hidden = true;
    $('#login-dialog').showModal();
    $('#l-password').focus();
  }

  async function submitLogin(ev) {
    ev.preventDefault();
    const pw = $('#l-password').value;
    if (!pw) { $('#login-error').textContent = 'Indique a palavra-passe.'; return; }
    try {
      const r = await api('/api/admin/login', { method: 'POST', body: { password: pw } });
      if (r.twoFactorRequired) { showOtpStep(true); return; }
      setAuthed(true, r.csrfToken);
      $('#login-dialog').close();
      toast('Bem-vindo de volta!');
    } catch (e) {
      $('#login-error').textContent = e.message;
      $('#l-password').select();
    }
  }

  async function logout() {
    try { await api('/api/admin/logout', { method: 'POST' }); } catch { /* ignora */ }
    setAuthed(false);
    toast('Sessão terminada.');
  }

  let currentPanel = 'agenda';
  // Separador onde estava antes de atualizar a página pelo logótipo
  try {
    const saved = sessionStorage.getItem('bb_panel');
    sessionStorage.removeItem('bb_panel');
    if (saved && /^[a-z]+$/.test(saved) && document.getElementById(`panel-${saved}`)) currentPanel = saved;
  } catch { /* ignorar */ }
  // Secções que vivem dentro das Definições (roda dentada no topo)
  const SETTINGS_PANELS = ['settings', 'billing', 'services', 'site', 'products', 'hours', 'notifications', 'emails', 'account'];
  const PANEL_TITLES = { settings: 'Definições', billing: 'Faturação', services: 'Serviços', site: 'Página inicial', products: 'Produtos', hours: 'Horário e regras', notifications: 'Notificações', emails: 'Emails aos clientes', account: 'Conta e segurança' };

  function showPanel(name) {
    if (name !== 'manual' && adm.editing) endEdit();
    currentPanel = name;
    const inSettings = SETTINGS_PANELS.includes(name);
    $('.subtabs').hidden = inSettings;
    $('#admin-title').textContent = PANEL_TITLES[name] || 'Gestão';
    $('#settings-btn').setAttribute('aria-pressed', String(inSettings));
    updateBackButton();
    $$('.subtab').forEach((t) => {
      t.setAttribute('aria-selected', String(t.dataset.panel === name));
      t.tabIndex = t.dataset.panel === name ? 0 : -1;
      if (t.dataset.panel === name) t.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    $$('#view-admin .panel').forEach((p) => { p.hidden = p.id !== `panel-${name}`; });
    ({ agenda: loadAgenda, manual: initManual, clients: loadClients, blocks: loadBlocks, services: loadServicesAdmin, site: loadSiteAdmin, products: loadProductsAdmin, hours: loadHours, account: () => { resetPasswordForm(); loadTwofa(); }, notifications: () => { refreshPushCard(); loadNotifLog(1); }, emails: loadEmails, billing: () => { setBillingView('summary'); loadBilling(); }, settings: loadWaReviewsToggle })[name]();
    window.scrollTo(0, 0);
  }

  /* ---------- Notificações da app (Web Push) ---------- */
  let swRegistration = Promise.resolve(null);
  let pushInfo = null;

  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const deviceLabel = () => (isIOS() ? 'iPhone/iPad' : /android/i.test(navigator.userAgent) ? 'Android' : 'Computador');
  const devicesLabel = (n) => (n === 1 ? '1 dispositivo registado.' : `${n} dispositivos registados.`);

  function b64ToUint8(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  function showPushCard(text, { enable = false, test = false, disable = false, on = false, prompt = false } = {}) {
    // Agenda: só o pedido para ativar (ou instruções para instalar no iPhone)
    $('#push-prompt').hidden = !(enable || prompt);
    $('#push-prompt-text').textContent = text;
    $('#push-prompt-enable').hidden = !enable;
    // Definições → Notificações: gestão completa
    $('#push-card').hidden = false;
    $('#push-status').textContent = text;
    $('#push-enable').hidden = !enable;
    $('#push-test').hidden = !test;
    $('#push-disable').hidden = !disable;
    $('#push-card').classList.toggle('on', on);
  }

  async function refreshPushCard() {
    try { pushInfo = await api('/api/admin/push'); } catch { $('#push-card').hidden = true; $('#push-prompt').hidden = true; return; }
    if (!pushInfo.enabled) { showPushCard('Ainda não configuradas no servidor (faltam as chaves VAPID no .env).'); return; }
    if (!pushSupported()) {
      if (isIOS() && !isStandalone()) {
        showPushCard('No iPhone: no Safari, toque em Partilhar → "Adicionar ao ecrã principal", abra a app pelo ícone e entre aqui de novo.', { prompt: true });
      } else {
        showPushCard('Este browser não suporta notificações. No Android use o Chrome; no iPhone instale a app no ecrã principal.');
      }
      return;
    }
    if (Notification.permission === 'denied') {
      showPushCard('As notificações estão bloqueadas para este site. Desbloqueie-as nas definições do telemóvel ou do browser.');
      return;
    }
    const reg = await swRegistration;
    const sub = reg && await reg.pushManager.getSubscription();
    if (sub) {
      // Garante que o servidor conhece esta subscrição (por exemplo, depois de um restauro da BD)
      try {
        const r = await api('/api/admin/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), label: deviceLabel() } });
        pushInfo.devices = r.devices;
      } catch { /* mostra o estado na mesma */ }
      showPushCard(`Ativas neste telemóvel. ${devicesLabel(pushInfo.devices)}`, { test: true, disable: true, on: true });
      return;
    }
    const hint = isIOS() && !isStandalone() ? ' No iPhone, instale primeiro a app no ecrã principal.' : '';
    showPushCard(`Receba um aviso no telemóvel a cada marcação online.${hint}`, { enable: true });
  }

  async function enablePush() {
    // O pedido de permissão tem de ser a primeira coisa no clique (exigência do iPhone).
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      toast('Sem autorização, não é possível enviar notificações.', true);
      refreshPushCard();
      return;
    }
    try {
      const reg = await swRegistration;
      if (!reg) throw new Error('Não foi possível preparar a app para notificações. Recarregue a página.');
      const sub = (await reg.pushManager.getSubscription())
        || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(pushInfo.publicKey) });
      await api('/api/admin/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), label: deviceLabel() } });
      toast('Notificações ativadas neste telemóvel!');
    } catch (e) {
      toast(e.message || 'Não foi possível ativar as notificações.', true);
    }
    refreshPushCard();
  }

  async function disablePush() {
    try {
      const reg = await swRegistration;
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) {
        await api('/api/admin/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
        await sub.unsubscribe();
      }
      toast('Notificações desativadas neste telemóvel.');
    } catch (e) { toast(e.message, true); }
    refreshPushCard();
  }

  async function testPush() {
    try {
      const r = await api('/api/admin/push/test', { method: 'POST' });
      toast(r.sent ? 'Notificação de teste enviada. Deve chegar dentro de segundos.' : 'O envio falhou. Veja o registo de notificações.', !r.sent);
    } catch (e) { toast(e.message, true); }
  }

  /** Notificação aberta (/barbeiro?dia=AAAA-MM-DD): a agenda abre nesse dia. */
  function handleDeepLink() {
    if (!IS_BARBER_PAGE) return;
    const dia = new URLSearchParams(location.search).get('dia');
    if (dia && /^\d{4}-\d{2}-\d{2}$/.test(dia)) { adm.anchor = dia; adm.range = 'day'; }
    if (location.search) history.replaceState({ step: 1 }, '', location.pathname);
  }

  /* ---------- Conta: palavra-passe e sessões ---------- */
  function resetPasswordForm() {
    const f = $('#password-form');
    f.reset();
    ['current', 'next', 'confirm'].forEach((k) => setAccountError(k, ''));
    $('#password-error').textContent = '';
    togglePasswordVisibility(false);
  }

  function setAccountError(field, msg) {
    const input = $(`#pw-${field}`);
    $(`#e-pw-${field}`).textContent = msg || '';
    if (msg) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
  }

  function togglePasswordVisibility(show) {
    $('#pw-show').checked = show;
    ['current', 'next', 'confirm'].forEach((k) => { $(`#pw-${k}`).type = show ? 'text' : 'password'; });
  }

  async function submitPassword(ev) {
    ev.preventDefault();
    const f = ev.currentTarget.elements;
    ['current', 'next', 'confirm'].forEach((k) => setAccountError(k, ''));
    $('#password-error').textContent = '';
    let bad = false;
    if (!f.current.value) { setAccountError('current', 'Indique a palavra-passe atual.'); bad = true; }
    if (f.next.value.length < 10) { setAccountError('next', 'Pelo menos 10 caracteres.'); bad = true; }
    if (f.next.value !== f.confirm.value) { setAccountError('confirm', 'As duas palavras-passe novas não são iguais.'); bad = true; }
    if (bad) { ev.currentTarget.querySelector('[aria-invalid="true"]').focus(); return; }
    const btn = $('#password-submit');
    btn.disabled = true;
    btn.textContent = 'A guardar…';
    try {
      await api('/api/admin/password', { method: 'PUT', body: { current: f.current.value, next: f.next.value } });
      resetPasswordForm();
      toast('Palavra-passe alterada. Os outros dispositivos terão de entrar de novo.');
    } catch (e) {
      const fields = (e.data && e.data.fields) || {};
      if (fields.current) setAccountError('current', fields.current);
      if (fields.next) setAccountError('next', fields.next);
      $('#password-error').textContent = e.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Mudar palavra-passe';
    }
  }

  async function logoutOthers() {
    const ok = await askConfirm({
      title: 'Terminar as outras sessões?',
      text: 'Todos os outros telemóveis e computadores com sessão iniciada terão de voltar a entrar com a palavra-passe. Este dispositivo continua com sessão.',
      ok: 'Sim, terminar',
    });
    if (!ok) return;
    try {
      const r = await api('/api/admin/sessions/logout-others', { method: 'POST' });
      toast(r.ended ? `Sessão terminada em ${r.ended} outro(s) dispositivo(s).` : 'Não havia outras sessões abertas.');
    } catch (e) { toast(e.message, true); }
  }

  /* ---------- Verificação em dois passos (2FA) ---------- */
  let twofaAction = null; // 'disable' | 'codes'

  function showTwofa(part) {
    for (const id of ['twofa-off', 'twofa-setup-form', 'twofa-codes', 'twofa-on', 'twofa-action-form']) $(`#${id}`).hidden = id !== part;
  }

  async function loadTwofa() {
    const st = $('#twofa-status');
    try {
      const s = await api('/api/admin/2fa');
      if (s.enabled) {
        st.textContent = `Ativa. Restam ${s.recoveryLeft} código(s) de recuperação.${s.recoveryLeft <= 3 ? ' Gere novos códigos em breve.' : ''}`;
        st.className = 'twofa-status on';
        showTwofa('twofa-on');
      } else {
        st.textContent = s.canEnable ? 'Desativada.' : 'Indisponível: falta definir um SESSION_SECRET fixo no .env.';
        st.className = 'twofa-status';
        showTwofa('twofa-off');
        $('#twofa-start').disabled = !s.canEnable;
      }
    } catch (e) { st.textContent = e.message; }
  }

  async function startTwofa() {
    try {
      const s = await api('/api/admin/2fa/setup', { method: 'POST' });
      $('#twofa-qr').src = s.qr;
      $('#twofa-secret').textContent = s.secret;
      $('#twofa-code').value = '';
      $('#twofa-setup-error').textContent = '';
      showTwofa('twofa-setup-form');
      $('#twofa-code').focus();
    } catch (e) { toast(e.message, true); }
  }

  function showRecoveryCodes(codes) {
    $('#twofa-code-list').replaceChildren(...codes.map((c) => el('li', {}, el('code', {}, c))));
    showTwofa('twofa-codes');
    $('#twofa-status').textContent = 'Ativa.';
    $('#twofa-status').className = 'twofa-status on';
  }

  async function submitTwofaSetup(ev) {
    ev.preventDefault();
    $('#twofa-setup-error').textContent = '';
    try {
      const r = await api('/api/admin/2fa/enable', { method: 'POST', body: { code: $('#twofa-code').value } });
      toast('Verificação em dois passos ativada!');
      showRecoveryCodes(r.recoveryCodes);
    } catch (e) {
      $('#twofa-setup-error').textContent = e.message;
      $('#twofa-code').select();
    }
  }

  async function copyRecoveryCodes() {
    const text = $$('#twofa-code-list code').map((c) => c.textContent).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      toast('Códigos copiados.');
    } catch {
      toast('Não foi possível copiar. Escreva-os à mão ou tire uma captura de ecrã.', true);
    }
  }

  function openTwofaAction(action) {
    twofaAction = action;
    $('#twofa-action-text').textContent = action === 'disable'
      ? 'Para desativar, confirme a palavra-passe e um código da app. O login passa a pedir só a palavra-passe.'
      : 'Para gerar novos códigos, escreva um código da app. Os códigos de recuperação antigos deixam de funcionar.';
    $('#twofa-action-pw-field').hidden = action !== 'disable';
    $('#twofa-action-pw').value = '';
    $('#twofa-action-code').value = '';
    $('#twofa-action-error').textContent = '';
    $('#twofa-action-submit').textContent = action === 'disable' ? 'Desativar' : 'Gerar códigos';
    $('#twofa-action-submit').className = action === 'disable' ? 'btn btn-danger-solid' : 'btn btn-primary';
    showTwofa('twofa-action-form');
    (action === 'disable' ? $('#twofa-action-pw') : $('#twofa-action-code')).focus();
  }

  async function submitTwofaAction(ev) {
    ev.preventDefault();
    $('#twofa-action-error').textContent = '';
    try {
      if (twofaAction === 'disable') {
        await api('/api/admin/2fa/disable', { method: 'POST', body: { password: $('#twofa-action-pw').value, code: $('#twofa-action-code').value } });
        toast('Verificação em dois passos desativada.');
        loadTwofa();
      } else {
        const r = await api('/api/admin/2fa/recovery', { method: 'POST', body: { code: $('#twofa-action-code').value } });
        showRecoveryCodes(r.recoveryCodes);
      }
    } catch (e) { $('#twofa-action-error').textContent = e.message; }
  }

  /* Segundo passo do login */
  function showOtpStep(show) {
    $('#login-form').hidden = show;
    $('#otp-form').hidden = !show;
    $('#otp-error').textContent = '';
    if (show) { $('#otp-code').value = ''; $('#otp-code').focus(); } else { $('#l-password').focus(); }
  }

  async function submitOtp(ev) {
    ev.preventDefault();
    const code = $('#otp-code').value.trim();
    if (!code) { $('#otp-error').textContent = 'Escreva o código.'; return; }
    try {
      const r = await api('/api/admin/login/2fa', { method: 'POST', body: { code, remember: $('#otp-remember').checked } });
      setAuthed(true, r.csrfToken);
      $('#login-dialog').close();
      toast(r.usedRecovery ? `Entrou com um código de recuperação. Restam ${r.recoveryLeft}.` : 'Bem-vindo de volta!', r.usedRecovery);
    } catch (e) {
      if (e.data && e.data.code === '2FA_EXPIRED') {
        showOtpStep(false);
        $('#login-error').textContent = e.message;
      } else {
        $('#otp-error').textContent = e.message;
        $('#otp-code').select();
      }
    }
  }

  /* ---------- Agenda ---------- */
  /**
   * Agenda. adm.range: 'upcoming' (próximas marcações, por defeito), 'day' ou 'week'.
   * silent=true: atualização automática em segundo plano (sem "A carregar…").
   */
  async function loadAgenda({ silent = false } = {}) {
    if (!silent) refreshPushCard();
    loadReviewRequests();
    loadOrders();
    const today = state.config.today;
    adm.anchor = adm.anchor || today;
    let from;
    let to;
    if (adm.range === 'upcoming') { from = today; to = addDays(today, 60); }
    else if (adm.range === 'day') { from = adm.anchor; to = adm.anchor; }
    else if (adm.range === 'month') { from = shiftMonthOf(adm.anchor, 0); to = addDays(shiftMonthOf(adm.anchor, 1), -1); }
    else { from = mondayOf(adm.anchor); to = addDays(from, 6); }

    $('#ag-range').textContent = adm.range === 'upcoming' ? 'Próximas marcações'
      : adm.range === 'day' ? `${fmtLong(from)}${from === today ? ' (hoje)' : ''}`
        : adm.range === 'month' ? `${MONTHS[parts(from)[1] - 1].replace(/^./, (c) => c.toUpperCase())} de ${parts(from)[0]}`
          : `Semana de ${fmtDate(from)} a ${fmtDate(to)}`;
    $('.agenda-nav').hidden = adm.range === 'upcoming';
    // Botão do meio: diz o período que está a ver; tocar volta ao período atual
    const shortDate = (d) => { const [, mm, dd] = parts(d); return `${String(dd).padStart(2, '0')}/${String(mm).padStart(2, '0')}`; };
    let navLabel;
    let isCurrent;
    if (adm.range === 'day') {
      isCurrent = from === today;
      navLabel = from === today ? 'Hoje' : from === addDays(today, 1) ? 'Amanhã' : from === addDays(today, -1) ? 'Ontem'
        : `${WEEKDAYS_LONG[weekday(from)].slice(0, 3)}, ${shortDate(from)}`;
    } else if (adm.range === 'week') {
      const thisWeek = mondayOf(today);
      isCurrent = from === thisWeek;
      navLabel = isCurrent ? 'Esta semana' : from === addDays(thisWeek, 7) ? 'Próxima semana' : from === addDays(thisWeek, -7) ? 'Semana passada'
        : `${shortDate(from)} – ${shortDate(to)}`;
    } else if (adm.range === 'month') {
      isCurrent = from === shiftMonthOf(today, 0);
      navLabel = isCurrent ? 'Este mês' : `${MONTHS[parts(from)[1] - 1].replace(/^./, (c) => c.toUpperCase())} ${parts(from)[0]}`;
    }
    if (navLabel) {
      const navBtn = $('#ag-today');
      navBtn.textContent = navLabel;
      navBtn.classList.toggle('is-away', !isCurrent);
      const back = adm.range === 'day' ? 'Voltar a hoje' : adm.range === 'week' ? 'Voltar a esta semana' : 'Voltar a este mês';
      navBtn.title = isCurrent ? '' : back;
      navBtn.setAttribute('aria-label', isCurrent ? navLabel : `${navLabel}. ${back}`);
    }
    $$('.seg-btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === adm.range)));
    const box = $('#agenda');
    // Mantém a altura enquanto carrega, para o ecrã não saltar
    box.style.minHeight = `${box.offsetHeight}px`;
    if (!silent) box.replaceChildren(el('p', { class: 'muted loading' }, 'A carregar agenda…'));
    // Semana em grelha: guarda onde estava deslizada, para a atualização automática não a mexer
    const prevWk = box.querySelector('.wk-scroll');
    const keepScroll = prevWk && prevWk.dataset.from === from ? prevWk.scrollLeft : null;
    try {
      const { bookings } = await api(`/api/admin/bookings?from=${from}&to=${to}`);
      noticeNewBookings(bookings, silent);
      if (adm.range === 'week' || adm.range === 'day') {
        const grid = await renderGrid(adm.range === 'week' ? Array.from({ length: 7 }, (_, i) => addDays(from, i)) : [from], bookings);
        box.replaceChildren(grid);
        box.style.minHeight = '';
        const sc = grid.querySelector('.wk-scroll');
        if (keepScroll !== null) sc.scrollLeft = keepScroll;
        else if (adm.range === 'week') {
          // Esta semana: começa já no dia de hoje (no telemóvel só se vê parte da semana)
          const t = sc.querySelector('.wk-day.today');
          if (t) sc.scrollLeft = Math.max(0, t.offsetLeft - sc.querySelector('.wk-times').offsetWidth - 2);
        }
        return;
      }
      box.replaceChildren();
      const byDay = {};
      for (const b of bookings) (byDay[b.date] = byDay[b.date] || []).push(b);
      if (adm.range === 'month') {
        box.append(await renderMonth(from, byDay));
        box.style.minHeight = '';
        return;
      }
      const days = adm.range === 'day' ? [from]
        : adm.range === 'week' ? Array.from({ length: 7 }, (_, i) => addDays(from, i))
          : Object.keys(byDay).sort();
      for (const d of days) {
        const list = byDay[d] || [];
        if (adm.range !== 'day' && !list.length) continue;
        const label = `${fmtLong(d)}${d === today ? ' (hoje)' : d === addDays(today, 1) ? ' (amanhã)' : ''}`;
        const section = el('section', { class: 'agenda-day', 'aria-label': label },
          el('h3', { class: 'agenda-day-title' }, el('span', {}, label), el('span', {}, `${list.length} marcaç${list.length === 1 ? 'ão' : 'ões'}`)));
        if (!list.length) section.append(el('div', { class: 'empty' }, el('strong', {}, 'Sem marcações'), 'Dia livre na agenda.'));
        for (const b of list) section.append(bookingCard(b, adm.newIds.has(b.id)));
        box.append(section);
      }
      if (adm.range !== 'day' && !bookings.length) {
        box.append(el('div', { class: 'empty' }, el('strong', {}, adm.range === 'week' ? 'Semana sem marcações' : 'Sem marcações futuras'), ''));
      }
    } catch (e) {
      if (!silent) box.replaceChildren(el('div', { class: 'empty' }, el('strong', {}, 'Erro ao carregar a agenda'), e.message));
    }
    box.style.minHeight = '';
  }

  /* ---------- Grelha horária (vistas Dia e Semana) ---------- */
  const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
  const fromMin = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const WK_PPM = 44 / 30; // píxeis por minuto: cada meia hora tem 44 px

  /** Grelha horária para um ou mais dias (Semana = 7 colunas a deslizar; Dia = 1 coluna à largura toda). */
  async function renderGrid(days, bookings) {
    const today = state.config.today;
    const from = days[0];
    const single = days.length === 1;
    let hours = [];
    let blocks = [];
    let step = 30;
    try {
      const [wh, bl, st] = await Promise.all([api('/api/admin/working-hours'), api('/api/admin/blocks'), api('/api/admin/settings')]);
      hours = wh.days; blocks = bl.blocks;
      if (st.settings && st.settings.slotStepMinutes) step = st.settings.slotStepMinutes;
    } catch { /* sem horário: mostra só as marcações */ }
    const hourOf = (d) => hours.find((h) => h.weekday === weekday(d));
    const endOf = (b) => { const s = toMin(b.time), e = toMin(b.endTime); return e > s ? e : s + b.durationMin; };

    // Horas mostradas: da abertura mais cedo ao fecho mais tarde (e qualquer marcação fora disso)
    let start = 24 * 60;
    let end = 0;
    for (const d of days) { const h = hourOf(d); if (h && !h.closed) { start = Math.min(start, toMin(h.open)); end = Math.max(end, toMin(h.close)); } }
    for (const b of bookings) { start = Math.min(start, toMin(b.time)); end = Math.max(end, endOf(b)); }
    if (start >= end) { start = 9 * 60; end = 19 * 60; }
    start = Math.floor(start / 60) * 60;
    end = Math.min(24 * 60, Math.ceil(end / 60) * 60);
    const H = (end - start) * WK_PPM;
    const y = (m) => (m - start) * WK_PPM;

    const grid = el('div', { class: `wk${single ? ' wk-single' : ''}` });
    grid.append(el('div', { class: 'wk-corner', 'aria-hidden': 'true' }));
    for (const d of days) {
      grid.append(el('div', { class: `wk-h${d === today ? ' today' : ''}${d < today ? ' past' : ''}` },
        el('span', { class: 'wk-wd' }, WEEKDAYS_LONG[weekday(d)].slice(0, 3)), el('span', { class: 'wk-dn' }, parts(d)[2])));
    }
    const times = el('div', { class: 'wk-times', style: `height:${H}px`, 'aria-hidden': 'true' });
    for (let m = start; m < end; m += 60) times.append(el('span', { style: `top:${y(m)}px` }, fromMin(m)));
    grid.append(times);

    for (const d of days) {
      const col = el('div', { class: `wk-day${d === today ? ' today' : ''}`, style: `height:${H}px`, 'aria-label': fmtLong(d) });
      const off = (a, b, label) => {
        a = Math.max(a, start); b = Math.min(b, end);
        if (b <= a) return;
        col.append(el('div', { class: 'wk-off', style: `top:${y(a)}px;height:${(b - a) * WK_PPM}px` }, label ? el('span', {}, label) : null));
      };
      const h = hourOf(d);
      const dayBlock = blocks.find((b) => b.allDay && b.startDate <= d && b.endDate >= d);
      if (dayBlock) off(start, end, dayBlock.reason || 'Folga');
      else if (!h || h.closed) off(start, end, 'Fechado');
      else {
        off(start, toMin(h.open));
        off(toMin(h.close), end);
        if (h.breakStart && h.breakEnd) off(toMin(h.breakStart), toMin(h.breakEnd), 'Pausa');
        for (const b of blocks.filter((x) => !x.allDay && x.startDate <= d && x.endDate >= d)) {
          off(b.startDate === d ? toMin(b.startTime) : start, b.endDate === d ? toMin(b.endTime) : end, b.reason || 'Bloqueado');
        }
      }

      // Marcações; as que se sobrepõem (forçadas) ficam lado a lado
      const items = bookings.filter((b) => b.date === d).map((b) => ({ b, s: toMin(b.time), e: endOf(b) })).sort((p, q) => p.s - q.s);
      let group = [];
      let groupEnd = -1;
      const flush = () => {
        const lanes = [];
        for (const it of group) {
          let i = lanes.findIndex((laneEnd) => laneEnd <= it.s);
          if (i < 0) { i = lanes.length; lanes.push(0); }
          lanes[i] = it.e; it.lane = i;
        }
        for (const it of group) it.n = lanes.length;
        group = [];
      };
      for (const it of items) {
        if (group.length && it.s >= groupEnd) flush();
        groupEnd = group.length ? Math.max(groupEnd, it.e) : it.e;
        group.push(it);
      }
      if (group.length) flush();
      for (const it of items) {
        const b = it.b;
        const hpx = (it.e - it.s) * WK_PPM;
        col.append(el('button', {
          type: 'button',
          class: `wk-bk${b.source === 'online' ? ' online' : ''}${b.ended ? ' done' : ''}${adm.newIds.has(b.id) ? ' new' : ''}${hpx < 46 ? ' compact' : ''}${b.noShow ? ' noshow' : ''}`,
          style: `top:${y(it.s) + 1}px;height:${Math.max(hpx - 2, 24)}px;left:calc(${(it.lane / it.n) * 100}% + 2px);width:calc(${100 / it.n}% - 4px)`,
          'aria-label': `${b.time} a ${b.endTime}, ${b.customerName}, ${b.serviceName}${b.noShow ? ', faltou' : ''}${b.clientNoShows ? `, cliente com ${b.clientNoShows} falta(s)` : ''}`,
          onclick: (ev) => { ev.stopPropagation(); openBookingDialog(b); },
        }, b.clientNoShows ? el('i', { class: 'wk-warn', title: `Cliente com ${b.clientNoShows} falta(s)`, 'aria-hidden': 'true' }, '⚠') : null,
        el('b', {}, b.customerName), el('span', { class: 'wk-t' }, `${b.time}–${b.endTime}${single && hpx < 66 ? ` · ${b.serviceName}` : ''}`),
          hpx >= 66 ? el('span', { class: 'wk-s' }, single ? `${b.serviceName} · ${b.priceLabel}` : b.serviceName) : null));
      }

      if (d === today) {
        const now = new Date();
        const nm = now.getHours() * 60 + now.getMinutes();
        if (nm >= start && nm <= end) col.append(el('div', { class: 'wk-now', style: `top:${y(nm)}px`, 'aria-hidden': 'true' }));
      }
      // Tocar num espaço livre: nova marcação já com o dia e a hora, arredondada ao intervalo das marcações
      // (o mesmo que o barbeiro escolheu em Horário e regras, ex.: de 30 em 30 minutos)
      col.addEventListener('click', (ev) => {
        if (ev.target !== col) return;
        const r = col.getBoundingClientRect();
        const m = start + Math.floor((ev.clientY - r.top) / WK_PPM / step) * step;
        adm.prefill = { date: d, time: fromMin(Math.min(Math.max(m, start), end - step)) };
        showPanel('manual');
      });
      grid.append(col);
    }

    const scroller = el('div', { class: 'wk-scroll', dataset: { from } }, grid);
    return el('div', { class: `wk-outer${single ? ' wk-outer-single' : ''}` }, scroller,
      el('p', { class: 'wk-legend muted small' },
        el('span', {}, el('i', { class: 'lg-online' }), 'online'),
        el('span', {}, el('i', { class: 'lg-manual' }), 'manual'),
        el('span', {}, el('i', { class: 'lg-off' }), 'fechado / pausa / bloqueio'),
        el('span', { class: 'wk-hint' }, 'Toque num espaço livre para marcar')));
  }

  /** Detalhe de uma marcação (a partir da grelha), com WhatsApp, Editar e Apagar. */
  function openBookingDialog(b) {
    const dlg = $('#bk-dialog');
    $('#bk-dialog-body').replaceChildren(
      el('p', { class: 'bk-dialog-date' }, `${fmtLong(b.date)}${b.date === state.config.today ? ' (hoje)' : ''}`),
      bookingCard(b, adm.newIds.has(b.id)));
    if (!dlg.open) dlg.showModal();
  }
  function closeBookingDialog() { const dlg = $('#bk-dialog'); if (dlg && dlg.open) dlg.close(); }

  /** Vista de mês: calendário com o número de marcações por dia. Tocar num dia abre a vista "Dia". */
  async function renderMonth(first, byDay) {
    const [y, m] = parts(first);
    const today = state.config.today;
    // Dias fechados (horário semanal) e dias inteiros bloqueados (folgas, férias)
    let closedWeekdays = new Set();
    let blockedDays = new Set();
    try {
      const [{ days }, { blocks }] = await Promise.all([api('/api/admin/working-hours'), api('/api/admin/blocks')]);
      closedWeekdays = new Set(days.filter((d) => d.closed).map((d) => d.weekday));
      for (const b of blocks.filter((x) => x.allDay)) {
        for (let d = b.startDate; d <= b.endDate; d = addDays(d, 1)) blockedDays.add(d);
      }
    } catch { /* sem esta informação o calendário mostra-se na mesma */ }

    const grid = el('div', { class: 'month-grid', role: 'grid', 'aria-label': `Marcações de ${MONTHS[m - 1]} de ${y}` });
    for (const w of ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom']) grid.append(el('span', { class: 'month-wd', 'aria-hidden': 'true' }, w));
    const offset = (weekday(first) + 6) % 7;
    for (let i = 0; i < offset; i++) grid.append(el('span', { class: 'month-blank', 'aria-hidden': 'true' }));
    let total = 0;
    for (let d = 1; d <= daysInMonth(y, m); d++) {
      const ds = toStr(y, m, d);
      const n = (byDay[ds] || []).length;
      total += n;
      const off = closedWeekdays.has(weekday(ds)) || blockedDays.has(ds);
      const cls = ['month-day', n ? 'has' : '', off ? 'off' : '', ds === today ? 'today' : '', ds < today ? 'past' : ''].filter(Boolean).join(' ');
      const what = n ? `${n} marcaç${n === 1 ? 'ão' : 'ões'}` : off ? (blockedDays.has(ds) ? 'bloqueado' : 'fechado') : 'sem marcações';
      grid.append(el('button', {
        type: 'button', class: cls, 'aria-label': `${fmtLong(ds)}: ${what}`,
        onclick: () => { adm.range = 'day'; adm.anchor = ds; loadAgenda(); },
      }, el('span', { class: 'month-num' }, d), n ? el('span', { class: 'month-count' }, n) : null));
    }
    return el('div', { class: 'card month-card' },
      grid,
      el('p', { class: 'month-legend muted small' },
        el('span', {}, el('span', { class: 'lg lg-has' }), 'com marcações'),
        el('span', {}, el('span', { class: 'lg lg-free' }), 'livre'),
        el('span', {}, el('span', { class: 'lg lg-off' }), 'fechado / folga')),
      el('p', { class: 'muted small month-total' }, total ? `${total} marcaç${total === 1 ? 'ão' : 'ões'} neste mês. Toque num dia para ver o detalhe.` : 'Sem marcações neste mês.'));
  }

  /** Primeiro dia do mês de `d` deslocado `delta` meses. */
  function shiftMonthOf(d, delta) {
    const [y, m] = parts(d);
    const t = new Date(Date.UTC(y, m - 1 + delta, 1));
    return toStr(t.getUTCFullYear(), t.getUTCMonth() + 1, 1);
  }

  /** Avisa (toast) quando aparecem marcações novas desde a última atualização. */
  function noticeNewBookings(bookings, silent) {
    const ids = new Set(bookings.map((b) => b.id));
    if (silent && adm.knownIds) {
      const fresh = bookings.filter((b) => !adm.knownIds.has(b.id));
      if (fresh.length) {
        fresh.forEach((b) => adm.newIds.add(b.id));
        const b = fresh[0];
        toast(fresh.length === 1
          ? `Nova marcação: ${b.customerName}, ${b.dateLabel} às ${b.time}`
          : `${fresh.length} marcações novas`);
        loadNotifLog();
      }
    }
    adm.knownIds = new Set([...(adm.knownIds || []), ...ids]);
  }

  /** Atualiza a agenda sozinha enquanto está visível (a cada 30 s e ao voltar à app). */
  function agendaVisible() {
    return adm.authed && !$('#view-admin').hidden && currentPanel === 'agenda' && document.visibilityState === 'visible';
  }
  setInterval(() => { if (agendaVisible()) loadAgenda({ silent: true }); }, 30000);
  document.addEventListener('visibilitychange', () => { if (agendaVisible()) loadAgenda({ silent: true }); });

  function bookingCard(b, isNew = false) {
    const actions = el('div', { class: 'bk-actions' });
    if (b.whatsapp && !b.ended) {
      actions.append(
        el('a', { class: 'btn btn-small btn-ghost', href: b.whatsapp.confirm, target: '_blank', rel: 'noopener noreferrer' }, 'WhatsApp: confirmação'),
        el('a', { class: 'btn btn-small btn-ghost', href: b.whatsapp.reminder, target: '_blank', rel: 'noopener noreferrer' }, 'WhatsApp: lembrete'),
      );
    }
    // Depois do serviço: pedir avaliação no Google por WhatsApp
    if (adm.waReviews && b.ended && b.whatsapp && b.whatsapp.review) actions.append(reviewLink(b));
    actions.append(el('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => startEdit(b) }, 'Editar'));
    if (b.clientId) actions.append(el('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => openClientFromAgenda(b.clientId) }, 'Ficha'));
    // Depois da hora marcada: registar que o cliente faltou (ou desfazer)
    if (b.started) {
      actions.append(b.noShow
        ? el('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => markNoShow(b, false) }, 'Afinal veio')
        : el('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: () => markNoShow(b, true) }, 'Faltou'));
    }
    if (!b.ended) actions.append(el('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: () => cancelBooking(b) }, 'Apagar'));
    // Faltas noutras marcações do mesmo cliente (sem contar esta)
    const otherNoShows = b.clientNoShows - (b.noShow ? 1 : 0);
    return el('article', { class: `bk${isNew ? ' bk-new' : ''}${b.ended ? ' bk-done' : ''}${b.noShow ? ' bk-noshow' : ''}` },
      el('div', { class: 'bk-time' }, b.time, el('small', {}, `até ${b.endTime}`), el('small', {}, `${b.durationMin} min`)),
      el('div', { class: 'bk-main' },
        el('p', { class: 'bk-name' }, b.customerName,
          el('span', { class: `badge badge-${b.source}` }, b.source === 'online' ? 'online' : 'manual'),
          b.forcedOverlap ? el('span', { class: 'badge badge-warn' }, 'forçada') : null,
          b.noShow ? el('span', { class: 'badge badge-warn' }, 'faltou') : null),
        otherNoShows > 0 ? el('p', { class: 'bk-line bk-warn' }, `⚠ Este cliente já faltou ${otherNoShows === 1 ? '1 vez' : `${otherNoShows} vezes`}`) : null,
        el('p', { class: 'bk-line' }, `${b.serviceName} · ${b.priceLabel}`),
        b.customerPhone ? el('p', { class: 'bk-line' }, '☎ ', el('a', { href: `tel:+351${b.customerPhone}` }, b.customerPhone)) : null,
        b.customerEmail ? el('p', { class: 'bk-line' }, '✉ ', b.customerEmail) : null,
        b.notes ? el('p', { class: 'bk-line' }, `Notas: ${b.notes}`) : null),
      actions);
  }

  async function markNoShow(b, on) {
    if (on) {
      const ok = await askConfirm({
        title: 'O cliente faltou?',
        text: `${b.customerName} · ${b.serviceName} · ${b.dateLabel} às ${b.time}. Não conta na faturação e aparece um aviso nas próximas marcações deste cliente.`,
        ok: 'Sim, faltou',
      });
      if (!ok) return;
    }
    try {
      await api(`/api/admin/bookings/${b.id}/no-show`, { method: on ? 'POST' : 'DELETE' });
      closeBookingDialog();
      toast(on ? 'Falta registada.' : 'Falta retirada.');
      loadAgenda({ silent: true });
    } catch (e) { toast(e.message, true); }
  }

  /* ---------- Pedidos de avaliação por WhatsApp ---------- */

  /** Botão que abre o WhatsApp com o pedido de avaliação e marca a marcação como "pedida". */
  function reviewLink(b, { label } = {}) {
    const asked = b.reviewRequest === 'whatsapp';
    return el('a', {
      class: `btn btn-small ${asked ? 'btn-ghost' : 'btn-primary'}`,
      href: b.whatsapp.review, target: '_blank', rel: 'noopener noreferrer',
      onclick: () => { if (!asked) markReview(b.id, 'whatsapp'); },
    }, label || (asked ? 'Avaliação pedida ✓ · reenviar' : 'WhatsApp: pedir avaliação'));
  }

  async function markReview(id, kind) {
    try {
      await api(`/api/admin/bookings/${id}/review-request`, { method: 'POST', body: { kind } });
      if (kind === 'dismissed') toast('Retirado da lista.');
    } catch (e) { toast(e.message, true); }
    // Pequena espera para o WhatsApp abrir antes de a lista mudar
    setTimeout(() => { loadReviewRequests(); loadAgenda({ silent: true }); }, kind === 'whatsapp' ? 800 : 0);
  }

  /** Interruptor "Pedir avaliações por WhatsApp" nas Definições. */
  async function loadWaReviewsToggle() {
    const input = $('#wa-reviews-toggle');
    try {
      const { enabled } = await api('/api/admin/review-requests');
      input.checked = Boolean(enabled);
      adm.waReviews = Boolean(enabled);
    } catch { /* mantém o estado atual */ }
  }

  async function toggleWaReviews() {
    const input = $('#wa-reviews-toggle');
    input.disabled = true;
    try {
      const { enabled } = await api('/api/admin/settings/whatsapp-reviews', { method: 'PUT', body: { enabled: input.checked } });
      adm.waReviews = enabled;
      toast(enabled ? 'Pedidos de avaliação por WhatsApp ativados.' : 'Pedidos de avaliação por WhatsApp desativados.');
    } catch (e) {
      input.checked = !input.checked;
      toast(e.message, true);
    } finally { input.disabled = false; }
  }

  /** Lista "Por pedir avaliação" no topo da Agenda (clientes atendidos nos últimos 7 dias). */
  async function loadReviewRequests() {
    const card = $('#review-card');
    try {
      const { enabled, configured, pending } = await api('/api/admin/review-requests');
      const list = $('#review-list');
      // Se a opção mudou (ex.: noutro telemóvel), redesenha a agenda para mostrar/esconder os botões
      if (Boolean(enabled) !== adm.waReviews) { adm.waReviews = Boolean(enabled); loadAgenda({ silent: true }); }
      if (!enabled) { card.hidden = true; return; }
      if (!configured) {
        card.hidden = false;
        $('#review-count').textContent = '';
        list.replaceChildren(el('li', { class: 'muted small' }, 'Falta configurar o link de avaliação do Google (GOOGLE_REVIEW_URL no .env).'));
        return;
      }
      card.hidden = pending.length === 0;
      $('#review-count').textContent = pending.length;
      list.replaceChildren(...pending.map((b) => el('li', { class: 'review-item' },
        el('div', { class: 'review-who' },
          el('strong', {}, b.customerName),
          el('span', { class: 'muted small' }, `${b.serviceName} · ${b.weekday.split('-')[0]} ${b.dateLabel.slice(0, 5)} às ${b.time}`)),
        el('div', { class: 'review-actions' },
          reviewLink(b, { label: 'Pedir no WhatsApp' }),
          el('button', { type: 'button', class: 'btn btn-small btn-ghost', title: 'Não pedir a este cliente (ex.: faltou)', onclick: () => markReview(b.id, 'dismissed') }, 'Dispensar')))));
    } catch { card.hidden = true; }
  }

  /**
   * Janela de confirmação própria da app (em vez de window.confirm, que alguns browsers e
   * apps instaladas bloqueiam em silêncio). Resolve true se o utilizador confirmar.
   */
  function askConfirm({ title = 'Tem a certeza?', text = '', ok = 'Confirmar', danger = true } = {}) {
    const dlg = $('#confirm-dialog');
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    const okBtn = $('#confirm-ok');
    okBtn.textContent = ok;
    okBtn.className = danger ? 'btn btn-danger-solid' : 'btn btn-primary';
    return new Promise((resolve) => {
      dlg.returnValue = '';
      dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
      dlg.showModal();
      $('#confirm-cancel').focus(); // por segurança, o foco fica em "Cancelar"
    });
  }

  async function cancelBooking(b) {
    const ok = await askConfirm({
      title: 'Apagar esta marcação?',
      text: `${b.customerName} · ${b.serviceName} · ${b.weekday}, ${b.dateLabel} às ${b.time}. O horário fica livre e o cliente não é avisado automaticamente.`,
      ok: 'Sim, apagar',
    });
    if (!ok) return;
    try {
      await api(`/api/admin/bookings/${b.id}`, { method: 'DELETE' });
      closeBookingDialog();
      toast('Marcação apagada.');
      loadAgenda();
    } catch (e) { toast(e.message, true); }
  }

  let notifPage = 1;

  async function loadNotifLog(page = notifPage) {
    const box = $('#notif-log');
    try {
      const r = await api(`/api/admin/notifications?page=${page}`);
      const { notifications } = r;
      notifPage = r.page;
      if (!notifications.length) { box.replaceChildren(el('p', { class: 'muted small' }, 'Ainda sem notificações.')); return; }
      const STATUS = { sent: 'enviado', failed: 'falhou', console: 'só consola' };
      const KIND = { new_booking: 'Nova marcação → barbeiro', review_request: 'Pedido de review', test: 'Teste de notificação', client_cancel: 'Cliente cancelou', product_order: 'Reserva de produtos', client_reschedule: 'Cliente mudou a hora', confirm: 'Confirmação ao cliente', order: 'Confirmação de reserva de produtos', order_ready: 'Produtos prontos a levantar', reminder: 'Lembrete ao cliente' };
      const CHANNEL = { whatsapp: 'WhatsApp', email: 'email', push: 'app' };
      box.replaceChildren(el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, 'Quando'), el('th', {}, 'Tipo'), el('th', {}, 'Estado'))),
        el('tbody', {}, notifications.map((n) => el('tr', {},
          el('td', {}, n.createdLabel),
          el('td', {}, `${KIND[n.kind] || n.kind} (${CHANNEL[n.channel] || n.channel})`),
          el('td', {}, STATUS[n.status] || n.status, n.error ? el('div', { class: 'muted' }, n.error) : null))))),
        r.pages > 1 ? el('nav', { class: 'pager', 'aria-label': 'Páginas do registo' },
          el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Página anterior', disabled: r.page <= 1, onclick: () => loadNotifLog(r.page - 1) }, '‹'),
          el('span', { class: 'pager-info', 'aria-live': 'polite' }, `Página ${r.page} de ${r.pages}`),
          el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Página seguinte', disabled: r.page >= r.pages, onclick: () => loadNotifLog(r.page + 1) }, '›')) : null);
    } catch { box.replaceChildren(el('p', { class: 'muted small' }, 'Não foi possível carregar o registo.')); }
  }

  /* ---------- Marcação manual ---------- */
  async function ensureAdminServices() {
    const { services } = await api('/api/admin/services');
    adm.services = services;
    return services;
  }

  async function initManual() {
    const sel = $('#m-service');
    try {
      const services = (await ensureAdminServices()).filter((s) => s.active);
      const prev = sel.value;
      const prev2 = $('#m-service2').value;
      const options = () => services.map((s) => el('option', { value: s.id }, `${s.name} (${s.durationMin} min · ${s.priceLabel})`));
      sel.replaceChildren(...options());
      $('#m-service2').replaceChildren(el('option', { value: '' }, 'Nenhum'), ...options());
      if (prev && services.some((s) => String(s.id) === prev)) sel.value = prev;
      if (prev2 && services.some((s) => String(s.id) === prev2)) $('#m-service2').value = prev2;
    } catch (e) { toast(e.message, true); }
    if (adm.editing) fillEditForm(adm.editing);
    else if (adm.prefill) { $('#m-date').value = adm.prefill.date; $('#m-time').value = adm.prefill.time; }
    else if (!$('#m-date').value) $('#m-date').value = state.config.today;
    adm.prefill = null;
    applyManualMode();
    loadManualSlots();
  }

  /* ---------- Editar marcação (usa o formulário da marcação manual) ---------- */
  function startEdit(b) {
    closeBookingDialog();
    adm.editing = b;
    showPanel('manual');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function fillEditForm(b) {
    const f = $('#manual-form').elements;
    const sel = $('#m-service');
    // Serviço que entretanto foi desativado ou apagado: continua disponível para esta marcação
    const first = b.items && b.items[0] ? b.items[0] : { name: b.serviceName, durationMin: b.durationMin, priceLabel: b.priceLabel };
    if (![...sel.options].some((o) => Number(o.value) === b.serviceIds[0])) {
      sel.prepend(el('option', { value: b.serviceIds[0] }, `${first.name} (${first.durationMin} min · ${first.priceLabel})`));
    }
    sel.value = String(b.serviceIds[0]);
    // Segundo serviço da marcação (se tiver); um serviço entretanto desativado continua disponível
    const sel2 = $('#m-service2');
    const second = b.items && b.items[1] ? { id: b.serviceIds[1], ...b.items[1] } : null;
    if (second && ![...sel2.options].some((o) => Number(o.value) === second.id)) {
      sel2.append(el('option', { value: second.id }, `${second.name} (${second.durationMin} min · ${second.priceLabel})`));
    }
    sel2.value = second ? String(second.id) : '';
    f.date.value = b.date;
    f.time.value = b.time;
    f.name.value = b.customerName || '';
    f.phone.value = b.customerPhone || '';
    f.email.value = b.customerEmail || '';
    f.notes.value = b.notes || '';
  }

  function applyManualMode() {
    const editing = !!adm.editing;
    $('#manual-title').textContent = editing ? 'Editar marcação' : 'Nova marcação manual';
    $('#manual-hint').textContent = editing
      ? 'Mude o que precisar e guarde. Se mudar o dia, a hora ou o serviço e o cliente tiver email, recebe a confirmação atualizada.'
      : 'Para clientes que ligam ou aparecem na loja. Só o nome é obrigatório.';
    $('#manual-submit').textContent = editing ? 'Guardar alterações' : 'Guardar marcação';
    $('#manual-cancel').hidden = !editing;
  }

  function endEdit() {
    if (!adm.editing) return;
    adm.editing = null;
    const f = $('#manual-form').elements;
    ['name', 'phone', 'email', 'notes', 'time', 'serviceId2'].forEach((k) => { f[k].value = ''; });
    $('#manual-error').textContent = '';
    applyManualMode();
  }

  async function loadManualSlots() {
    const box = $('#m-slots');
    const ids = manualServiceIds();
    const date = $('#m-date').value;
    if (!ids.length || !date) { box.replaceChildren(); return; }
    box.replaceChildren(el('p', { class: 'muted loading small' }, 'A carregar…'));
    try {
      const { slots } = await api(`/api/availability/slots?serviceIds=${ids.join(',')}&date=${date}`);
      box.replaceChildren();
      if (!slots.length) { box.append(el('p', { class: 'muted small slots-note' }, 'Sem horas livres online neste dia. Pode escrever uma hora acima e forçar.')); return; }
      for (const t of slots) {
        box.append(el('button', {
          type: 'button', class: 'slot', 'aria-pressed': String($('#m-time').value === t),
          onclick: (ev) => {
            $('#m-time').value = t;
            $$('#m-slots .slot').forEach((b) => b.setAttribute('aria-pressed', String(b === ev.currentTarget)));
          },
        }, t));
      }
    } catch (e) { box.replaceChildren(el('p', { class: 'form-error' }, e.message)); }
  }

  /** Serviço e (opcional) segundo serviço do formulário, sem repetir. */
  function manualServiceIds() {
    return [...new Set([$('#m-service').value, $('#m-service2').value].filter(Boolean).map(Number))];
  }

  async function submitManual(ev, force = false) {
    if (ev) ev.preventDefault();
    const form = $('#manual-form');
    const f = form.elements;
    $('#manual-error').textContent = '';
    if (f.name.value.trim().length < 2) { $('#manual-error').textContent = 'Indique o nome do cliente.'; f.name.focus(); return; }
    if (!f.date.value || !f.time.value) { $('#manual-error').textContent = 'Indique o dia e a hora.'; return; }
    const body = {
      serviceIds: manualServiceIds(), date: f.date.value, time: f.time.value.slice(0, 5),
      name: f.name.value, phone: f.phone.value, email: f.email.value, notes: f.notes.value, force,
    };
    const editing = adm.editing;
    try {
      if (editing) {
        const { booking } = await api(`/api/admin/bookings/${editing.id}`, { method: 'PUT', body });
        toast(`Marcação alterada: ${booking.customerName}, ${booking.dateLabel} às ${booking.time}.`);
        endEdit();
        showPanel('agenda');
        return;
      }
      const { booking } = await api('/api/admin/bookings', { method: 'POST', body });
      toast(`Marcação guardada: ${booking.customerName}, ${booking.dateLabel} às ${booking.time}.`);
      ['name', 'phone', 'email', 'notes', 'time', 'serviceId2'].forEach((k) => { f[k].value = ''; });
      loadManualSlots();
    } catch (e) {
      if (e.status === 409 && e.data && e.data.canForce) {
        const ok = await askConfirm({
          title: editing ? 'Guardar mesmo assim?' : 'Marcar mesmo assim?',
          text: e.message.replace(/^Atenção: /, '').replace(/ Quer (marcar|guardar) mesmo assim\?$/, ''),
          ok: editing ? 'Sim, guardar' : 'Sim, marcar', danger: false,
        });
        if (ok) submitManual(null, true);
      } else {
        $('#manual-error').textContent = e.data && e.data.fields ? Object.values(e.data.fields).join(' ') : e.message;
      }
    }
  }

  /* ---------- Produtos reservados (Agenda) ---------- */
  async function loadOrders() {
    const card = $('#orders-card');
    try {
      const { orders } = await api('/api/admin/product-orders');
      card.hidden = !orders.length;
      $('#orders-count').textContent = orders.length || '';
      $('#orders-list').replaceChildren(...orders.map((o) => el('li', { class: 'review-item order-item' },
        el('div', { class: 'review-who' },
          el('strong', {}, o.customerName, ' · ', o.totalLabel),
          el('span', { class: 'muted small' }, o.items.map((i) => `${i.qty}× ${i.name}`).join(', ')),
          el('span', { class: 'muted small' }, `Reservado a ${o.createdLabel}`,
            o.customerPhone ? [' · ☎ ', el('a', { href: `tel:+351${o.customerPhone}` }, o.customerPhone)] : null),
          o.ready ? el('span', { class: 'badge badge-ready' }, o.customerEmail ? 'Pronto · email enviado' : 'Pronto') : null),
        el('div', { class: 'review-actions' },
          // Quando está embalado: o cliente que deixou email recebe o aviso
          el('button', {
            type: 'button', class: `btn btn-small ${o.ready ? 'btn-ghost' : 'btn-primary'}`,
            title: o.customerEmail ? 'Envia um email ao cliente' : 'O cliente não deixou email: avise por WhatsApp ou telefone',
            onclick: () => setOrderStatus(o, 'ready'),
          }, o.ready ? (o.customerEmail ? 'Reenviar aviso' : 'Pronto ✓') : 'Está pronto'),
          o.whatsappReady ? el('a', { class: 'btn btn-small btn-ghost', href: o.whatsappReady, target: '_blank', rel: 'noopener noreferrer' }, 'WhatsApp: está pronto') : null,
          el('button', { type: 'button', class: `btn btn-small ${o.ready ? 'btn-primary' : 'btn-ghost'}`, onclick: () => setOrderStatus(o, 'done') }, 'Entregue'),
          el('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: () => setOrderStatus(o, 'cancelled') }, 'Cancelar')))));
    } catch { card.hidden = true; }
  }

  async function setOrderStatus(o, status) {
    if (status === 'cancelled') {
      const ok = await askConfirm({ title: 'Cancelar a reserva?', text: `${o.customerName} · ${o.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}. O cliente não é avisado automaticamente.`, ok: 'Sim, cancelar' });
      if (!ok) return;
    }
    try {
      const r = await api(`/api/admin/product-orders/${o.id}`, { method: 'PUT', body: { status } });
      if (status === 'ready') {
        toast(r.email === 'sent' ? `Email enviado a ${o.customerName}.`
          : r.email === 'failed' ? 'Marcado como pronto, mas o email falhou. Avise o cliente por WhatsApp.'
            : r.email === 'skipped' && o.customerEmail ? 'Marcado como pronto. O email "Produtos prontos" está desligado nas Definições.'
              : 'Marcado como pronto. O cliente não deixou email: avise por WhatsApp ou telefone.', r.email === 'failed');
      } else toast(status === 'done' ? 'Reserva entregue.' : 'Reserva cancelada.');
      loadOrders();
    } catch (e) { toast(e.message, true); }
  }

  /* ---------- Produtos (Definições) ---------- */
  // photos: as fotos do formulário, pela ordem ({ id, url } já guardadas ou { data } novas)
  const prod = { list: [], editing: null, photos: [] };

  async function loadProductsAdmin() {
    const box = $('#products-admin');
    if (!prod.editing) renderProductPhotos();
    try {
      prod.list = (await api('/api/admin/products')).products;
      renderProductsAdmin();
    } catch (e) { box.replaceChildren(el('li', { class: 'form-error' }, e.message)); }
  }

  function renderProductsAdmin() {
    const box = $('#products-admin');
    if (!prod.list.length) {
      box.replaceChildren(el('li', { class: 'muted small' }, 'Ainda sem produtos. Adicione o primeiro acima.'));
      return;
    }
    box.replaceChildren(...prod.list.map((p, i) => el('li', { class: `product-row${p.active ? '' : ' inactive'}` },
      p.photoUrl ? el('img', { class: 'product-thumb', src: p.photoUrl, alt: '', width: 56, height: 56 }) : el('span', { class: 'product-thumb product-nophoto', 'aria-hidden': 'true' }, p.name.charAt(0)),
      el('div', { class: 'product-row-main' },
        el('strong', {}, p.name, p.active ? null : el('span', { class: 'badge badge-warn' }, 'escondido')),
        el('span', { class: 'muted small' }, p.originalPriceLabel ? `${p.priceLabel} (antes ${p.originalPriceLabel}, -${p.discountPercent}%)` : p.priceLabel),
        // Stock: sem limite, esgotado (a vermelho) ou poucas unidades (aviso)
        p.stock == null ? el('span', { class: 'muted small' }, 'Stock: sem limite')
          : el('span', { class: `stock-line${p.stock === 0 ? ' out' : p.stock <= 3 ? ' low' : ''}` }, p.stock === 0 ? 'Esgotado' : `Stock: ${p.stock} ${p.stock === 1 ? 'unidade' : 'unidades'}${p.stock <= 3 ? ' · a acabar' : ''}`)),
      el('div', { class: 'product-row-actions' },
        el('button', { type: 'button', class: 'icon-btn small', 'aria-label': `Subir ${p.name}`, disabled: i === 0, onclick: () => moveProduct(i, -1) }, '↑'),
        el('button', { type: 'button', class: 'icon-btn small', 'aria-label': `Descer ${p.name}`, disabled: i === prod.list.length - 1, onclick: () => moveProduct(i, 1) }, '↓'),
        el('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => editProduct(p) }, 'Editar'),
        el('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: () => removeProduct(p) }, 'Apagar')))));
  }

  const MAX_PRODUCT_PHOTOS = 6;

  /** Galeria do formulário: miniaturas com "Principal" (passa para primeira) e "Tirar". */
  function renderProductPhotos() {
    const box = $('#pr-photos');
    box.replaceChildren(...prod.photos.map((ph, i) => el('li', { class: `photo-tile${i === 0 ? ' main' : ''}` },
      el('img', { src: ph.url || ph.data, alt: `Foto ${i + 1}`, width: 96, height: 96 }),
      i === 0 ? el('span', { class: 'photo-main-tag' }, 'Principal') : el('button', {
        type: 'button', class: 'photo-tile-btn', title: 'Passar a foto principal', 'aria-label': `Passar a foto ${i + 1} a principal`,
        onclick: () => { prod.photos.unshift(prod.photos.splice(i, 1)[0]); renderProductPhotos(); },
      }, '★'),
      el('button', {
        type: 'button', class: 'photo-tile-btn photo-tile-del', 'aria-label': `Tirar a foto ${i + 1}`,
        onclick: () => { prod.photos.splice(i, 1); renderProductPhotos(); },
      }, '✕'))));
    if (!prod.photos.length) box.replaceChildren(el('li', { class: 'photo-empty' }, 'Sem fotos'));
    const full = prod.photos.length >= MAX_PRODUCT_PHOTOS;
    $('#pr-photo-add').hidden = full;
    $('#pr-photo-add').textContent = prod.photos.length ? 'Adicionar mais fotos' : 'Adicionar fotos';
  }

  function resetProductForm() {
    prod.editing = null;
    prod.photos = [];
    $('#product-form').reset();
    $('#pr-active').checked = true;
    renderProductPhotos();
    $('#product-error').textContent = '';
    $('#product-form-title').textContent = 'Novo produto';
    $('#product-submit').textContent = 'Adicionar produto';
    $('#product-cancel').hidden = true;
  }

  const centsToInput = (c) => (c == null ? '' : (c / 100).toFixed(2).replace('.', ','));

  function editProduct(p) {
    resetProductForm();
    prod.editing = p;
    $('#pr-name').value = p.name;
    $('#pr-desc').value = p.description || '';
    $('#pr-price').value = centsToInput(p.priceCents);
    $('#pr-original').value = centsToInput(p.originalPriceCents);
    $('#pr-stock').value = p.stock == null ? '' : p.stock;
    $('#pr-active').checked = p.active;
    prod.photos = (p.photoItems || []).map((ph) => ({ id: ph.id, url: ph.url }));
    renderProductPhotos();
    $('#product-form-title').textContent = 'Editar produto';
    $('#product-submit').textContent = 'Guardar alterações';
    $('#product-cancel').hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /** Reduz a foto no telemóvel (máx. `max` px, WebP ou JPEG) antes de a enviar. */
  function shrinkPhoto(file, max = 1000) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Não foi possível ler a foto.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Esse ficheiro não é uma imagem que o browser consiga abrir.'));
        img.onload = () => {
          const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
          const c = document.createElement('canvas');
          c.width = Math.round(img.naturalWidth * scale);
          c.height = Math.round(img.naturalHeight * scale);
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(img, 0, 0, c.width, c.height);
          let url = c.toDataURL('image/webp', 0.82);
          if (!url.startsWith('data:image/webp')) url = c.toDataURL('image/jpeg', 0.85);
          resolve(url);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function pickProductPhoto(ev) {
    const files = [...(ev.target.files || [])];
    ev.target.value = '';
    $('#product-error').textContent = '';
    const room = MAX_PRODUCT_PHOTOS - prod.photos.length;
    if (files.length > room) $('#product-error').textContent = `Só cabem mais ${room} foto${room === 1 ? '' : 's'} (máximo ${MAX_PRODUCT_PHOTOS} por produto).`;
    for (const file of files.slice(0, room)) {
      try {
        prod.photos.push({ data: await shrinkPhoto(file) });
        renderProductPhotos();
      } catch (e) { $('#product-error').textContent = e.message; }
    }
  }

  async function submitProduct(ev) {
    ev.preventDefault();
    $('#product-error').textContent = '';
    const body = {
      name: $('#pr-name').value, description: $('#pr-desc').value, price: $('#pr-price').value,
      originalPrice: $('#pr-original').value, stock: $('#pr-stock').value, active: $('#pr-active').checked,
      // A lista completa, pela ordem: as fotos já guardadas vão só pelo número, as novas com a imagem
      photos: prod.photos.map((ph) => (ph.id ? { id: ph.id } : { data: ph.data })),
    };
    const btn = $('#product-submit');
    btn.disabled = true;
    try {
      if (prod.editing) await api(`/api/admin/products/${prod.editing.id}`, { method: 'PUT', body });
      else await api('/api/admin/products', { method: 'POST', body });
      toast(prod.editing ? 'Produto guardado.' : 'Produto adicionado à loja.');
      resetProductForm();
      loadProductsAdmin();
    } catch (e) {
      $('#product-error').textContent = e.message;
    } finally { btn.disabled = false; }
  }

  async function removeProduct(p) {
    const ok = await askConfirm({ title: 'Apagar este produto?', text: `${p.name} deixa de aparecer na loja. As reservas já feitas não mudam. Se for só por uns tempos, edite e desligue "Visível na loja".`, ok: 'Sim, apagar' });
    if (!ok) return;
    try {
      await api(`/api/admin/products/${p.id}`, { method: 'DELETE' });
      if (prod.editing && prod.editing.id === p.id) resetProductForm();
      toast('Produto apagado.');
      loadProductsAdmin();
    } catch (e) { toast(e.message, true); }
  }

  async function moveProduct(i, delta) {
    const ids = prod.list.map((p) => p.id);
    [ids[i], ids[i + delta]] = [ids[i + delta], ids[i]];
    try {
      prod.list = (await api('/api/admin/products/order', { method: 'PUT', body: { ids } })).products;
      renderProductsAdmin();
    } catch (e) { toast(e.message, true); }
  }

  /* ---------- Página inicial: foto do topo e avaliações (Definições) ---------- */
  const DEFAULT_HERO = '/img/loja/a-cortar.webp';
  const rev = { list: [], editing: null };

  async function loadSiteAdmin() {
    $('#site-hero-error').textContent = '';
    try {
      const [{ heroPhotoUrl }, r] = await Promise.all([api('/api/info'), api('/api/admin/reviews')]);
      showHeroPreview(heroPhotoUrl);
      rev.list = r.reviews;
      $('#rv-google-status').textContent = r.googleReviewUrl
        ? 'O botão "Avaliar no Google" aparece por baixo do carrossel.'
        : 'Falta configurar o link de avaliação do Google (GOOGLE_REVIEW_URL): sem ele o botão "Avaliar no Google" não aparece.';
      renderReviewsAdmin();
    } catch (e) { $('#site-hero-error').textContent = e.message; }
  }

  function showHeroPreview(url) {
    $('#site-hero-preview').src = url || DEFAULT_HERO;
    $('#site-hero-reset').hidden = !url;
  }

  async function pickHeroPhoto(ev) {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    $('#site-hero-error').textContent = '';
    try {
      const photo = await shrinkPhoto(file, 1400);
      const { photos } = await api('/api/admin/site-photo/hero', { method: 'PUT', body: { photo } });
      showHeroPreview(photos.hero);
      toast('Foto do topo trocada.');
    } catch (e) { $('#site-hero-error').textContent = e.message; }
  }

  async function resetHeroPhoto() {
    const ok = await askConfirm({ title: 'Repor a foto original?', text: 'A página inicial volta a mostrar a foto original do site.', ok: 'Sim, repor', danger: false });
    if (!ok) return;
    try {
      const { photos } = await api('/api/admin/site-photo/hero', { method: 'DELETE' });
      showHeroPreview(photos.hero);
      toast('Foto original reposta.');
    } catch (e) { toast(e.message, true); }
  }

  const stars = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);

  function renderReviewsAdmin() {
    const box = $('#reviews-admin');
    if (!rev.list.length) {
      box.replaceChildren(el('li', { class: 'muted small' }, 'Ainda sem avaliações. Enquanto não houver, o carrossel não aparece na página inicial.'));
      return;
    }
    box.replaceChildren(...rev.list.map((r, i) => el('li', { class: 'review-row' },
      el('div', { class: 'review-row-main' },
        el('strong', {}, r.author, ' ', el('span', { class: 'review-stars', 'aria-label': `${r.rating} estrelas` }, stars(r.rating))),
        el('span', { class: 'muted small' }, r.text)),
      el('div', { class: 'product-row-actions' },
        el('button', { type: 'button', class: 'icon-btn small', 'aria-label': 'Subir', disabled: i === 0, onclick: () => moveReview(i, -1) }, '↑'),
        el('button', { type: 'button', class: 'icon-btn small', 'aria-label': 'Descer', disabled: i === rev.list.length - 1, onclick: () => moveReview(i, 1) }, '↓'),
        el('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => editReview(r) }, 'Editar'),
        el('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: () => removeReview(r) }, 'Apagar')))));
  }

  function resetReviewForm() {
    rev.editing = null;
    $('#review-form').reset();
    $('#review-error').textContent = '';
    $('#review-submit').textContent = 'Adicionar avaliação';
    $('#review-cancel').hidden = true;
  }

  function editReview(r) {
    rev.editing = r;
    $('#rv-author').value = r.author;
    $('#rv-rating').value = String(r.rating);
    $('#rv-text').value = r.text;
    $('#review-submit').textContent = 'Guardar alterações';
    $('#review-cancel').hidden = false;
    $('#review-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function submitReview(ev) {
    ev.preventDefault();
    $('#review-error').textContent = '';
    const body = { author: $('#rv-author').value, rating: Number($('#rv-rating').value), text: $('#rv-text').value };
    try {
      if (rev.editing) await api(`/api/admin/reviews/${rev.editing.id}`, { method: 'PUT', body });
      else await api('/api/admin/reviews', { method: 'POST', body });
      toast(rev.editing ? 'Avaliação guardada.' : 'Avaliação adicionada à página inicial.');
      resetReviewForm();
      rev.list = (await api('/api/admin/reviews')).reviews;
      renderReviewsAdmin();
    } catch (e) { $('#review-error').textContent = e.message; }
  }

  async function removeReview(r) {
    const ok = await askConfirm({ title: 'Apagar esta avaliação?', text: `A avaliação de ${r.author} deixa de aparecer na página inicial. (No Google fica tudo igual.)`, ok: 'Sim, apagar' });
    if (!ok) return;
    try {
      await api(`/api/admin/reviews/${r.id}`, { method: 'DELETE' });
      if (rev.editing && rev.editing.id === r.id) resetReviewForm();
      rev.list = rev.list.filter((x) => x.id !== r.id);
      renderReviewsAdmin();
      toast('Avaliação apagada.');
    } catch (e) { toast(e.message, true); }
  }

  async function moveReview(i, delta) {
    const ids = rev.list.map((r) => r.id);
    [ids[i], ids[i + delta]] = [ids[i + delta], ids[i]];
    try {
      rev.list = (await api('/api/admin/reviews/order', { method: 'PUT', body: { ids } })).reviews;
      renderReviewsAdmin();
    } catch (e) { toast(e.message, true); }
  }

  /* ---------- Clientes ---------- */
  const cli = { q: '', shown: 20, data: null, timer: null };
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const daysAgo = (n) => (n <= 0 ? 'hoje' : n === 1 ? 'ontem' : n < 60 ? `há ${n} dias` : `há ${Math.round(n / 30)} meses`);

  async function loadClients() {
    $('#client-detail').hidden = true;
    $('#clients-list-view').hidden = false;
    const list = $('#clients-list');
    if (!cli.data) list.replaceChildren(el('li', { class: 'muted loading' }, 'A carregar clientes…'));
    try {
      cli.data = await api(`/api/admin/clients?q=${encodeURIComponent(cli.q)}`);
      cli.shown = 20;
      renderClients();
    } catch (e) { list.replaceChildren(el('li', { class: 'form-error' }, e.message)); }
  }

  function renderClients() {
    const d = cli.data;
    $('#clients-count').textContent = cli.q ? `${d.count} de ${plural(d.total, 'cliente', 'clientes')}` : plural(d.total, 'cliente', 'clientes');
    const items = d.clients.slice(0, cli.shown);
    $('#clients-list').replaceChildren(...(items.length ? items.map((c) => el('li', {},
      el('button', { type: 'button', class: 'client-row', onclick: () => openClient(c.id) },
        el('span', { class: 'client-main' },
          el('strong', {}, c.name, c.noShows ? el('span', { class: 'badge badge-warn' }, `⚠ ${plural(c.noShows, 'falta', 'faltas')}`) : null),
          el('span', { class: 'muted small' }, [c.phone, c.usualService].filter(Boolean).join(' · ') || c.email || '')),
        el('span', { class: 'client-side' },
          el('span', { class: 'client-visits' }, plural(c.visits, 'visita', 'visitas')),
          el('span', { class: 'muted small' }, c.nextVisit ? `marcado ${c.nextVisitLabel.slice(0, 5)}` : c.lastVisit ? daysAgo(c.daysSinceLastVisit) : 'ainda não veio')))))
      : [el('li', { class: 'empty' }, el('strong', {}, cli.q ? 'Nenhum cliente encontrado' : 'Ainda sem clientes'),
        cli.q ? 'Experimente outro nome ou número.' : 'Os clientes aparecem aqui à medida que marcam.')]));
    $('#clients-more').hidden = d.clients.length <= cli.shown;
  }

  /** Ficha do cliente: contactos, visitas, faltas e todas as marcações. */
  async function openClient(id) {
    const box = $('#client-detail');
    $('#clients-list-view').hidden = true;
    box.hidden = false;
    const back = () => el('button', { type: 'button', class: 'btn btn-small btn-ghost client-back', onclick: closeClient }, '‹ Todos os clientes');
    box.replaceChildren(back(), el('p', { class: 'muted loading' }, 'A carregar…'));
    window.scrollTo(0, 0);
    try {
      const { client: c, bookings } = await api(`/api/admin/clients/${encodeURIComponent(id)}`);
      const STATUS = { done: 'feita', upcoming: 'marcada', cancelled: 'cancelada', no_show: 'faltou' };
      const stat = (n, label) => el('div', { class: 'client-stat' }, el('strong', {}, n), el('span', {}, label));
      box.replaceChildren(back(),
        el('div', { class: 'card client-card' },
          el('h2', { class: 'panel-title' }, c.name),
          c.noShows ? el('p', { class: 'bk-line bk-warn' }, `⚠ Faltou ${c.noShows === 1 ? '1 vez' : `${c.noShows} vezes`}`) : null,
          c.phone ? el('p', { class: 'bk-line' }, '☎ ', el('a', { href: `tel:+351${c.phone}` }, c.phone)) : null,
          c.email ? el('p', { class: 'bk-line' }, '✉ ', c.email) : null,
          el('div', { class: 'client-stats' },
            stat(c.visits, c.visits === 1 ? 'visita' : 'visitas'),
            stat(c.spentLabel, 'no total'),
            stat(c.noShows, c.noShows === 1 ? 'falta' : 'faltas'),
            stat(c.cancelled, c.cancelled === 1 ? 'cancelada' : 'canceladas')),
          c.usualService ? el('p', { class: 'muted small client-fact' }, `Serviço habitual: ${c.usualService}`) : null,
          c.lastVisit ? el('p', { class: 'muted small client-fact' }, `Última visita: ${c.lastVisitLabel} (${daysAgo(c.daysSinceLastVisit)})`) : null,
          c.nextVisit ? el('p', { class: 'muted small client-fact' }, `Próxima marcação: ${c.nextVisitLabel}`) : null),
        el('h3', { class: 'agenda-day-title' }, el('span', {}, 'Histórico'), el('span', {}, plural(bookings.length, 'marcação', 'marcações'))),
        el('ul', { class: 'plain-list client-history' }, bookings.map((b) => el('li', { class: `hist-${b.status}` },
          el('span', { class: 'hist-main' }, el('strong', {}, `${b.dateLabel} às ${b.time}`), el('span', { class: 'muted small' }, `${b.serviceName} · ${b.priceLabel}`),
            b.notes ? el('span', { class: 'muted small' }, `Notas: ${b.notes}`) : null),
          el('span', { class: `badge hist-badge hist-badge-${b.status}` }, STATUS[b.status] || b.status)))));
    } catch (e) {
      box.replaceChildren(back(), el('p', { class: 'form-error' }, e.message));
    }
  }

  function closeClient() {
    $('#client-detail').hidden = true;
    $('#clients-list-view').hidden = false;
    if (!cli.data) loadClients();
    window.scrollTo(0, 0);
  }

  /** Da agenda para a ficha do cliente. */
  function openClientFromAgenda(id) {
    closeBookingDialog();
    showPanel('clients');
    openClient(id);
  }

  /* ---------- Bloqueios ---------- */
  async function loadBlocks() {
    const form = $('#block-form');
    if (!form.elements.date.value) form.elements.date.value = state.config.today;
    if (!form.elements.startDate.value) form.elements.startDate.value = state.config.today;
    const list = $('#blocks');
    list.replaceChildren(el('li', { class: 'muted loading' }, 'A carregar…'));
    try {
      const { blocks } = await api('/api/admin/blocks');
      list.replaceChildren();
      if (!blocks.length) list.append(el('li', { class: 'muted' }, 'Sem bloqueios futuros.'));
      for (const b of blocks) {
        list.append(el('li', {},
          el('span', {}, el('strong', {}, b.label), b.reason ? el('span', { class: 'muted' }, ` · ${b.reason}`) : null),
          el('button', {
            type: 'button', class: 'btn btn-small btn-danger',
            onclick: async () => {
              const ok = await askConfirm({
                title: 'Remover este bloqueio?',
                text: `${b.label}${b.reason ? ` · ${b.reason}` : ''}. O horário volta a ficar disponível para marcações.`,
                ok: 'Sim, remover',
              });
              if (!ok) return;
              try { await api(`/api/admin/blocks/${b.id}`, { method: 'DELETE' }); toast('Bloqueio removido.'); loadBlocks(); } catch (e) { toast(e.message, true); }
            },
          }, 'Remover')));
      }
    } catch (e) { list.replaceChildren(el('li', { class: 'form-error' }, e.message)); }
  }

  function syncBlockKind() {
    const kind = $('#block-form').elements.kind.value;
    $('.kind-hours').hidden = kind !== 'hours';
    $('.kind-days').hidden = kind !== 'days';
  }

  async function submitBlock(ev) {
    ev.preventDefault();
    const f = ev.currentTarget.elements;
    $('#block-error').textContent = '';
    const kind = f.kind.value;
    const body = kind === 'hours'
      ? { kind, date: f.date.value, from: f.from.value.slice(0, 5), to: f.to.value.slice(0, 5), reason: f.reason.value }
      : { kind, startDate: f.startDate.value, endDate: f.endDate.value || f.startDate.value, reason: f.reason.value };
    try {
      const r = await api('/api/admin/blocks', { method: 'POST', body });
      toast(r.affectedBookings
        ? `Bloqueado. Atenção: há ${r.affectedBookings} marcação(ões) nesse período, veja a agenda.`
        : 'Horário bloqueado.', !!r.affectedBookings);
      f.reason.value = '';
      loadBlocks();
    } catch (e) { $('#block-error').textContent = e.message; }
  }

  /* ---------- Serviços ---------- */
  async function loadServicesAdmin() {
    const box = $('#services-admin');
    box.replaceChildren(el('p', { class: 'muted loading' }, 'A carregar…'));
    try {
      const services = await ensureAdminServices();
      box.replaceChildren();
      services.forEach((s, i) => box.append(serviceForm(s, i, services)));
    } catch (e) { box.replaceChildren(el('p', { class: 'form-error' }, e.message)); }
  }

  function serviceForm(s, index, all) {
    const id = `sv${s.id}`;
    const err = el('p', { class: 'form-error', role: 'alert' });
    const form = el('form', { class: `form card svc-row${s.active ? '' : ' inactive'}`, novalidate: true },
      el('div', { class: 'grid-3' },
        el('div', { class: 'field' }, el('label', { for: `${id}-n` }, 'Nome'), el('input', { id: `${id}-n`, name: 'name', value: s.name, maxlength: 60, required: true })),
        el('div', { class: 'field' }, el('label', { for: `${id}-d` }, 'Min'), el('input', { id: `${id}-d`, name: 'durationMin', type: 'number', min: 5, max: 480, step: 5, value: s.durationMin })),
        el('div', { class: 'field' }, el('label', { for: `${id}-p` }, 'Preço €'), el('input', { id: `${id}-p`, name: 'price', inputmode: 'decimal', value: (s.priceCents / 100).toFixed(2).replace('.', ',') }))),
      el('div', { class: 'row-actions' },
        el('label', { class: 'check-inline' }, el('input', { type: 'checkbox', name: 'active', checked: s.active }), 'Ativo (visível para clientes)'),
        el('button', { type: 'submit', class: 'btn btn-small btn-primary' }, 'Guardar')),
      el('div', { class: 'row-actions svc-tools' },
        el('div', { class: 'svc-move' },
          el('button', { type: 'button', class: 'icon-btn small', 'aria-label': `Subir ${s.name}`, title: 'Subir', disabled: index === 0, onclick: () => moveService(all, index, -1) }, '↑'),
          el('button', { type: 'button', class: 'icon-btn small', 'aria-label': `Descer ${s.name}`, title: 'Descer', disabled: index === all.length - 1, onclick: () => moveService(all, index, 1) }, '↓')),
        el('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: () => removeService(s) }, 'Apagar')),
      err);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      const f = form.elements;
      try {
        await api(`/api/admin/services/${s.id}`, { method: 'PUT', body: { name: f.name.value, durationMin: Number(f.durationMin.value), price: f.price.value, active: f.active.checked } });
        toast('Serviço guardado.');
        loadServicesAdmin();
        loadServices();
      } catch (e) { err.textContent = e.data && e.data.fields ? Object.values(e.data.fields).join(' ') : e.message; }
    });
    return form;
  }

  /** Troca o serviço com o de cima/baixo e grava a nova ordem (a mesma que os clientes veem). */
  async function moveService(all, index, delta) {
    const ids = all.map((x) => x.id);
    const j = index + delta;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j], ids[index]];
    try {
      await api('/api/admin/services/order', { method: 'PUT', body: { ids } });
      await loadServicesAdmin();
      loadServices();
    } catch (e) { toast(e.message, true); }
  }

  async function removeService(s) {
    const ok = await askConfirm({
      title: 'Apagar este serviço?',
      text: `${s.name} deixa de aparecer aos clientes e na gestão. As marcações já feitas com este serviço não são afetadas.`,
      ok: 'Apagar',
    });
    if (!ok) return;
    try {
      await api(`/api/admin/services/${s.id}`, { method: 'DELETE' });
      toast('Serviço apagado.');
      await loadServicesAdmin();
      loadServices();
    } catch (e) { toast(e.message, true); }
  }

  async function submitNewService(ev) {
    ev.preventDefault();
    const form = ev.currentTarget;
    const f = form.elements;
    $('#service-error').textContent = '';
    try {
      await api('/api/admin/services', { method: 'POST', body: { name: f.name.value, durationMin: Number(f.durationMin.value), price: f.price.value } });
      form.reset();
      toast('Serviço criado.');
      loadServicesAdmin();
      loadServices();
    } catch (e) { $('#service-error').textContent = e.data && e.data.fields ? Object.values(e.data.fields).join(' ') : e.message; }
  }

  /* ---------- Faturação ---------- */
  const bill = { range: 'month', date: null, data: null, view: 'summary', chartView: 'month', chart: null, sel: null };

  async function loadBilling({ keep = false } = {}) {
    if (!keep) bill.date = state.config.today;
    $$('.bill-btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === bill.range)));
    const body = $('#bill-body');
    body.replaceChildren(el('p', { class: 'muted loading' }, 'A carregar…'));
    try {
      const d = await api(`/api/admin/billing?range=${bill.range}&date=${bill.date}`);
      bill.data = d;
      $('#bill-label').textContent = d.label;
      $('#bill-nav').hidden = bill.range === 'all';
      $('#bill-prev').dataset.date = d.prev || '';
      $('#bill-next').dataset.date = d.next || '';
      // O botão do meio diz o período em que está (Hoje, Amanhã, Novembro 2026…); tocar volta ao atual
      const nowBtn = $('#bill-now');
      const today = state.config.today;
      const dm = (x) => { const [, mm, dd] = parts(x); return `${pad(dd)}/${pad(mm)}`; };
      let name = '';
      if (bill.range === 'day') name = d.from === today ? 'Hoje' : d.from === addDays(today, 1) ? 'Amanhã' : d.from === addDays(today, -1) ? 'Ontem' : `${WEEKDAYS_LONG[weekday(d.from)].slice(0, 3)}, ${dm(d.from)}`;
      else if (bill.range === 'week') name = d.isCurrent ? 'Esta semana' : d.from === addDays(mondayOf(today), 7) ? 'Próxima semana' : d.from === addDays(mondayOf(today), -7) ? 'Semana passada' : `${dm(d.from)} – ${dm(d.to)}`;
      else if (bill.range === 'month') name = d.isCurrent ? 'Este mês' : `${MONTHS[parts(d.from)[1] - 1].replace(/^./, (c) => c.toUpperCase())} ${parts(d.from)[0]}`;
      else if (bill.range === 'year') name = d.isCurrent ? 'Este ano' : String(parts(d.from)[0]);
      nowBtn.textContent = name;
      nowBtn.classList.toggle('is-away', !d.isCurrent);
      nowBtn.title = d.isCurrent ? '' : 'Voltar ao período atual';
      nowBtn.setAttribute('aria-label', d.isCurrent ? name : `${name}. Voltar ao período atual`);
      renderBilling(d);
    } catch (e) { body.replaceChildren(el('p', { class: 'form-error' }, e.message)); }
  }

  function renderBilling(d) {
    const body = $('#bill-body');
    const noun = d.totals.count === 1 ? 'serviço' : 'serviços';
    const box = el('div', { class: 'bill' },
      el('div', { class: 'bill-total card' },
        el('div', {}, el('span', { class: 'bill-big' }, d.totals.totalLabel), el('span', { class: 'muted small' }, 'valor total')),
        el('div', {}, el('span', { class: 'bill-big' }, String(d.totals.count)), el('span', { class: 'muted small' }, noun))));
    // Lista curta (os 8 mais recentes); "Ver todos" abre a lista completa
    const PREVIEW = 8;
    const item = (r) => el('li', {},
      el('span', {}, el('strong', {}, r.customerName), el('span', { class: 'muted small' }, `${r.dateLabel} ${r.time} · ${r.serviceName}`)), el('b', {}, r.priceLabel));
    const list = el('ul', { class: 'bill-list bill-rows' }, ...d.rows.slice(0, PREVIEW).map(item));
    let open = false;
    const more = el('button', { type: 'button', class: 'btn btn-ghost btn-block' }, `Ver todos (${d.totals.count})`);
    more.addEventListener('click', () => {
      open = !open;
      list.replaceChildren(...(open ? d.rows : d.rows.slice(0, PREVIEW)).map(item));
      more.textContent = open ? 'Ver menos' : `Ver todos (${d.totals.count})`;
    });
    if (!d.totals.count) {
      box.append(el('div', { class: 'empty' }, el('strong', {}, 'Sem serviços realizados'), 'Neste período ainda não há serviços já feitos.'));
    } else {
      box.append(
        el('h3', { class: 'bill-h' }, 'Por serviço'),
        el('ul', { class: 'bill-list' }, ...d.byService.map((s) => el('li', {},
          el('span', {}, el('strong', {}, s.name), el('span', { class: 'muted' }, ` · ${s.count}×`)), el('b', {}, s.totalLabel)))),
        el('h3', { class: 'bill-h' }, 'Lista de serviços'),
        list,
        ...(d.rows.length > PREVIEW ? [more] : []),
        ...(d.truncated ? [el('p', { class: 'hint' }, `Mostra os ${d.rowLimit} serviços mais recentes. O ficheiro leva todos.`)] : []),
        el('button', { type: 'button', class: 'btn btn-primary btn-block', onclick: (ev) => downloadBilling(ev.currentTarget) }, 'Descarregar para Excel (CSV)'));
    }
    box.append(el('p', { class: 'hint' }, 'Conta só os serviços já realizados (a hora da marcação já passou) e não apagados. Reflete o que foi marcado, não o que foi cobrado: não é um documento fiscal.'));
    body.replaceChildren(box);
  }

  function setBillingView(v) {
    bill.view = v;
    $$('.bill-view-btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
    $('#bill-summary').hidden = v !== 'summary';
    $('#bill-charts').hidden = v !== 'charts';
    if (v === 'charts') loadChart();
  }

  /* Gráficos: colunas por semana (12) ou por mês (12); toque numa coluna para ver o detalhe */
  const SVGNS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs = {}, text) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) n.setAttribute(k, String(v));
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const shortEuro = (cents) => { const e = Math.round(cents / 100); return e >= 1000 ? `${(e / 1000).toFixed(1).replace('.', ',')}k` : String(e); };

  async function loadChart() {
    $$('.bill-chart-btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === bill.chartView)));
    const box = $('#chart-box');
    box.replaceChildren(el('p', { class: 'muted loading' }, 'A carregar…'));
    try {
      const c = await api(`/api/admin/billing/chart?view=${bill.chartView}`);
      bill.chart = c;
      bill.sel = c.items.length - 1;
      $('#chart-title').textContent = c.view === 'week' ? 'Faturação das últimas 12 semanas (a atual ainda não acabou)' : 'Faturação dos últimos 12 meses (o atual ainda não acabou)';
      drawChart();
      renderChartStats(c);
    } catch (e) { box.replaceChildren(el('p', { class: 'form-error' }, e.message)); }
  }

  function drawChart() {
    const c = bill.chart;
    const W = 340; const H = 220; const padX = 4; const top = 22; const bottom = 26;
    const plotH = H - top - bottom;
    const n = c.items.length;
    const slot = (W - padX * 2) / n;
    const bw = slot * 0.68;
    const max = Math.max(1, ...c.items.map((x) => x.totalCents));
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Gráfico de colunas da faturação' });
    svg.append(svgEl('line', { class: 'cbase', x1: padX, x2: W - padX, y1: top + plotH, y2: top + plotH }));
    c.items.forEach((x, i) => {
      const h = x.totalCents > 0 ? Math.max(3, (x.totalCents / max) * plotH) : 0;
      const cx = padX + i * slot + slot / 2;
      const cls = ['cbar', i === c.bestIndex ? 'best' : '', x.isCurrent ? 'cur' : '', i === bill.sel ? 'sel' : ''].filter(Boolean).join(' ');
      if (h) svg.append(svgEl('rect', { class: cls, x: cx - bw / 2, y: top + plotH - h, width: bw, height: h, rx: 3 }));
      if (x.totalCents > 0) svg.append(svgEl('text', { class: `cval${i === c.bestIndex ? ' best' : ''}`, x: cx, y: top + plotH - h - 4 }, shortEuro(x.totalCents)));
      if (c.view === 'month' || (n - 1 - i) % 2 === 0) svg.append(svgEl('text', { class: `clab${i === bill.sel ? ' sel' : ''}`, x: cx, y: H - 8 }, x.label));
      const hit = svgEl('rect', { class: 'chit', x: cx - slot / 2, y: 0, width: slot, height: H, tabindex: 0, role: 'button', 'aria-label': `${x.longLabel}: ${x.totalLabel}` });
      const pick = () => { bill.sel = i; drawChart(); };
      hit.addEventListener('click', pick);
      hit.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pick(); } });
      svg.append(hit);
    });
    $('#chart-box').replaceChildren(svg);
    const x = c.items[bill.sel];
    $('#chart-detail').replaceChildren(el('strong', {}, x.longLabel + (x.isCurrent ? ' (em curso)' : '')),
      ` · ${x.count} ${x.count === 1 ? 'serviço' : 'serviços'} · `, el('b', {}, x.totalLabel));
  }

  function renderChartStats(c) {
    const unit = c.view === 'week' ? 'semana' : 'mês';
    const best = c.bestIndex >= 0 ? c.items[c.bestIndex] : null;
    const box = el('div', { class: 'bill' });
    if (!best) {
      box.append(el('div', { class: 'empty' }, el('strong', {}, 'Sem serviços realizados'), 'Quando houver serviços feitos, aparecem aqui as colunas.'));
    } else {
      box.append(
        el('div', { class: 'bill-total card' },
          el('div', {}, el('span', { class: 'bill-big' }, best.totalLabel), el('span', { class: 'muted small' }, `melhor ${unit}: ${best.longLabel.replace(/^Semana de /, '')}`)),
          el('div', {}, el('span', { class: 'bill-big' }, c.avgLabel), el('span', { class: 'muted small' }, `média por ${unit} (desde o 1.º serviço)`))),
        el('h3', { class: 'bill-h' }, c.view === 'week' ? 'Melhores semanas' : 'Melhores meses'),
        el('ol', { class: 'bill-list chart-top' }, ...c.top.map((i, k) => el('li', {},
          el('span', {}, el('strong', {}, `${k + 1}. ${c.items[i].longLabel}`), el('span', { class: 'muted small' }, `${c.items[i].count} ${c.items[i].count === 1 ? 'serviço' : 'serviços'}`)),
          el('b', {}, c.items[i].totalLabel)))));
    }
    $('#chart-stats').replaceChildren(box);
  }

  /** Descarrega o CSV; no telemóvel abre a folha de partilha (guardar em Ficheiros, enviar por email ou WhatsApp). */
  async function downloadBilling(btn) {
    btn.disabled = true;
    try {
      const res = await fetch(`/api/admin/billing.csv?range=${bill.range}&date=${bill.date}`, { credentials: 'same-origin' });
      if (!res.ok) { let m = 'Não foi possível gerar o ficheiro.'; try { m = (await res.json()).error || m; } catch { /* sem corpo */ } throw new Error(m); }
      const blob = await res.blob();
      const name = bill.data.fileName;
      const file = new File([blob], name, { type: 'text/csv' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
      }
      const url = URL.createObjectURL(blob);
      const a = el('a', { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast('Ficheiro descarregado.');
    } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
  }

  /* ---------- Emails aos clientes ---------- */
  async function loadEmails() {
    const list = $('#emails-list');
    list.replaceChildren(el('p', { class: 'muted loading' }, 'A carregar…'));
    try {
      const data = await api('/api/admin/messages');
      $('#emails-status').textContent = data.emailConfigured
        ? 'Os emails saem sozinhos para os clientes que deixam email. Ligue ou desligue cada um.'
        : 'Atenção: o envio de emails ainda não está configurado neste site, por isso nada é enviado.';
      list.replaceChildren(...['confirm', 'reminder', 'order', 'order_ready', 'review'].map((k) => emailCard(data.items[k], data)));
    } catch (e) { list.replaceChildren(el('p', { class: 'form-error' }, e.message)); }
  }

  /** Um email: ligar/desligar e, no lembrete, quanto tempo antes. Os textos são fixos (os padrão). */
  function emailCard(item, data) {
    const toggle = el('input', { type: 'checkbox', role: 'switch', checked: item.enabled, 'aria-label': `Ligar ou desligar: ${item.label}` });
    const card = el('div', { class: `card email-card${item.enabled ? '' : ' off'}` },
      el('label', { class: 'email-head settings-switch' },
        el('div', {}, el('h3', { class: 'email-title' }, item.label), el('p', { class: 'muted small' }, item.when)),
        toggle));
    if (item.kind === 'review' && !data.reviewUrlConfigured) {
      card.append(el('p', { class: 'hint' }, 'Falta configurar o link de avaliação do Google: sem ele este email não é enviado.'));
    }
    const save = async (payload, okMsg) => {
      try {
        const { item: fresh } = await api(`/api/admin/messages/${item.kind}`, { method: 'PUT', body: payload });
        card.classList.toggle('off', !fresh.enabled);
        toast(okMsg(fresh));
        return true;
      } catch (e) { toast(e.message, true); return false; }
    };
    toggle.addEventListener('change', async () => {
      if (!(await save({ enabled: toggle.checked }, (f) => `${item.label}: ${f.enabled ? 'ligado' : 'desligado'}.`))) toggle.checked = !toggle.checked;
    });
    if (item.kind === 'reminder') {
      const label = (h) => (h === 24 ? '1 dia antes (24 horas)' : h === 48 ? '2 dias antes (48 horas)' : `${h} horas antes`);
      const sel = el('select', { id: 'em-reminder-hours' }, ...data.reminderHours.map((h) => el('option', { value: h, selected: h === item.hours }, label(h))));
      let prev = sel.value;
      sel.addEventListener('change', async () => {
        if (await save({ hours: Number(sel.value) }, (f) => `Lembrete: ${label(f.hours).toLowerCase()} da marcação.`)) prev = sel.value;
        else sel.value = prev;
      });
      card.append(el('div', { class: 'field' }, el('label', { for: 'em-reminder-hours' }, 'Quando enviar o lembrete'), sel));
    }
    return card;
  }

  /* ---------- Horário e regras ---------- */
  async function loadHours() {
    const box = $('#hours-rows');
    try {
      const [{ days }, { settings }] = await Promise.all([api('/api/admin/working-hours'), api('/api/admin/settings')]);
      box.replaceChildren(...days.map(hoursRow));
      $('#st-notice').value = settings.minNoticeMinutes;
      $('#st-advance').value = settings.maxAdvanceDays;
      $('#st-buffer').value = settings.bufferMinutes;
      $('#st-step').value = String(settings.slotStepMinutes);
      $('#st-change').value = settings.clientChangeHours;
    } catch (e) { box.replaceChildren(el('p', { class: 'form-error' }, e.message)); }
  }

  function hoursRow(d) {
    const id = `wd${d.weekday}`;
    const t = (name, label, value) => el('div', { class: 'field' },
      el('label', { for: `${id}-${name}` }, label),
      el('input', { id: `${id}-${name}`, name, type: 'time', step: 300, value }));
    const closed = el('input', { type: 'checkbox', name: 'closed', checked: d.closed });
    const row = el('div', { class: `hours-row${d.closed ? ' closed' : ''}`, dataset: { weekday: d.weekday } },
      el('div', { class: 'hours-row-head' }, el('strong', {}, d.label),
        el('label', { class: 'check-inline' }, closed, 'Fechado')),
      el('div', { class: 'hours-times' },
        t('open', 'Abre', d.open), t('close', 'Fecha', d.close), t('breakStart', 'Pausa de', d.breakStart), t('breakEnd', 'Pausa até', d.breakEnd)));
    closed.addEventListener('change', () => row.classList.toggle('closed', closed.checked));
    return row;
  }

  async function submitHours(ev) {
    ev.preventDefault();
    $('#hours-error').textContent = '';
    const days = $$('#hours-rows .hours-row').map((r) => {
      const v = (n) => (r.querySelector(`[name="${n}"]`).value || '').slice(0, 5);
      return { weekday: Number(r.dataset.weekday), closed: r.querySelector('[name="closed"]').checked, open: v('open'), close: v('close'), breakStart: v('breakStart'), breakEnd: v('breakEnd') };
    });
    try {
      await api('/api/admin/working-hours', { method: 'PUT', body: { days } });
      toast('Horário guardado.');
    } catch (e) { $('#hours-error').textContent = e.message; }
  }

  async function submitSettings(ev) {
    ev.preventDefault();
    $('#settings-error').textContent = '';
    try {
      await api('/api/admin/settings', { method: 'PUT', body: { minNoticeMinutes: Number($('#st-notice').value), maxAdvanceDays: Number($('#st-advance').value), bufferMinutes: Number($('#st-buffer').value), slotStepMinutes: Number($('#st-step').value), clientChangeHours: Number($('#st-change').value) } });
      state.config = await api('/api/config');
      toast('Regras guardadas.');
    } catch (e) { $('#settings-error').textContent = e.message; }
  }

  /* ================================================================
     Arranque
     ================================================================ */
  async function init() {
    // Se o ficheiro do logótipo ainda não existir, esconde-o em vez de mostrar uma imagem partida
    $$('.js-logo').forEach((img) => {
      const hide = () => { img.hidden = true; };
      if (img.complete && img.naturalWidth === 0) hide(); else img.addEventListener('error', hide);
    });
    try {
      state.config = await api('/api/config');
      $('#shop-name').textContent = state.config.shopName;
      $$('.js-shop-name').forEach((e) => { e.textContent = state.config.shopName; });
      document.title = `Marcações · ${state.config.shopName}`;
    } catch (e) {
      toast(e.message, true);
      state.config = { today: new Date().toISOString().slice(0, 10), maxDate: addDays(new Date().toISOString().slice(0, 10), 60), shopName: 'Barbearia' };
    }
    // Link do email (/marcar?gerir=…): página para o cliente mudar a hora ou cancelar
    const gerir = !IS_BARBER_PAGE && new URLSearchParams(location.search).get('gerir');
    if (gerir) openManage(gerir);
    else {
      history.replaceState({ step: 1 }, '');
      goStep(1, { focus: false, push: false });
    }
    loadServices();
    if ('serviceWorker' in navigator) swRegistration = navigator.serviceWorker.register('/sw.js').catch(() => null);
    handleDeepLink();
    checkSession();

    window.addEventListener('popstate', (ev) => {
      const s = ev.state || {};
      if (state.manage) {
        if (s.manage || !state.manage.rescheduling) showManage(); else showStepFromHistory(s.step || 2);
        return;
      }
      showStepFromHistory(s.step || 1);
    });
    $('#back-btn').addEventListener('click', () => {
      if ($('#view-admin').hidden) { goBack(); return; }
      showPanel(currentPanel === 'settings' ? 'agenda' : 'settings');
    });
    $('#settings-btn').addEventListener('click', () => showPanel(currentPanel === 'settings' ? 'agenda' : 'settings'));
    $$('.settings-item[data-open]').forEach((b) => b.addEventListener('click', () => showPanel(b.dataset.open)));
    // Na área do barbeiro, tocar no logótipo atualiza a página e volta ao mesmo separador
    if (IS_BARBER_PAGE) {
      $('.brand').addEventListener('click', (ev) => {
        ev.preventDefault();
        try { sessionStorage.setItem('bb_panel', currentPanel); } catch { /* sem armazenamento: abre na Agenda */ }
        location.reload();
      });
    }
    $('#client-form').addEventListener('submit', submitBooking);
    $('#svc-continue').addEventListener('click', continueWithServices);
    $('#mg-reschedule').addEventListener('click', startReschedule);
    $('#mg-cancel').addEventListener('click', cancelFromManage);
    $('#cal-prev').addEventListener('click', () => shiftMonth(-1));
    $('#cal-next').addEventListener('click', () => shiftMonth(1));
    $('#book-again').addEventListener('click', () => startNewBooking());

    $('#push-enable').addEventListener('click', enablePush);
    $('#push-prompt-enable').addEventListener('click', enablePush);
    $('#push-disable').addEventListener('click', disablePush);
    $('#push-test').addEventListener('click', testPush);
    $('#login-form').addEventListener('submit', submitLogin);
    $('#login-cancel').addEventListener('click', () => $('#login-dialog').close());
    // Na página do barbeiro, fechar o login sem entrar volta à página pública
    $('#login-dialog').addEventListener('close', () => { if (IS_BARBER_PAGE && !adm.authed) location.href = '/'; });
    $('#logout-btn').addEventListener('click', logout);
    $$('#main-tabs .tab[data-view]').forEach((t) => t.addEventListener('click', () => setView(t.dataset.view)));

    $$('.subtab').forEach((t) => t.addEventListener('click', () => { if (t.dataset.panel === 'manual') endEdit(); showPanel(t.dataset.panel); }));
    $('.subtabs').addEventListener('keydown', (ev) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
      const tabs = $$('.subtab');
      const i = tabs.indexOf(document.activeElement);
      if (i < 0) return;
      const next = tabs[(i + (ev.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      next.focus();
      next.click();
    });

    // Mudar de vista (Dia/Semana/Mês) volta sempre ao período de hoje
    $$('.seg-btn').forEach((b) => b.addEventListener('click', () => { adm.range = b.dataset.range; adm.anchor = state.config.today; loadAgenda(); }));
    $('#ag-prev').addEventListener('click', () => { adm.anchor = adm.range === 'month' ? shiftMonthOf(adm.anchor, -1) : addDays(adm.anchor, adm.range === 'day' ? -1 : -7); loadAgenda(); });
    $('#ag-next').addEventListener('click', () => { adm.anchor = adm.range === 'month' ? shiftMonthOf(adm.anchor, 1) : addDays(adm.anchor, adm.range === 'day' ? 1 : 7); loadAgenda(); });
    $('#ag-today').addEventListener('click', () => { adm.anchor = state.config.today; loadAgenda(); });

    $('#manual-form').addEventListener('submit', (ev) => submitManual(ev));
    $('#manual-cancel').addEventListener('click', () => { endEdit(); showPanel('agenda'); });
    $$('.bill-btn').forEach((b) => b.addEventListener('click', () => { bill.range = b.dataset.range; loadBilling(); }));
    $('#bill-prev').addEventListener('click', (ev) => { if (ev.currentTarget.dataset.date) { bill.date = ev.currentTarget.dataset.date; loadBilling({ keep: true }); } });
    $('#bill-next').addEventListener('click', (ev) => { if (ev.currentTarget.dataset.date) { bill.date = ev.currentTarget.dataset.date; loadBilling({ keep: true }); } });
    $('#bill-now').addEventListener('click', () => loadBilling());
    $$('.bill-view-btn').forEach((b) => b.addEventListener('click', () => setBillingView(b.dataset.view)));
    $$('.bill-chart-btn').forEach((b) => b.addEventListener('click', () => { bill.chartView = b.dataset.view; loadChart(); }));
    $('#bk-dialog-close').addEventListener('click', closeBookingDialog);
    // Tocar fora da janela fecha-a
    $('#bk-dialog').addEventListener('click', (ev) => {
      const r = ev.currentTarget.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) closeBookingDialog();
    });
    $('#m-service').addEventListener('change', loadManualSlots);
    $('#m-service2').addEventListener('change', loadManualSlots);
    $('#clients-q').addEventListener('input', (ev) => {
      clearTimeout(cli.timer);
      cli.timer = setTimeout(() => { cli.q = ev.target.value.trim(); loadClients(); }, 250);
    });
    $('#clients-more').addEventListener('click', () => { cli.shown += 20; renderClients(); });
    $('#product-form').addEventListener('submit', submitProduct);
    $('#site-hero-file').addEventListener('change', pickHeroPhoto);
    $('#site-hero-reset').addEventListener('click', resetHeroPhoto);
    $('#review-form').addEventListener('submit', submitReview);
    $('#review-cancel').addEventListener('click', resetReviewForm);
    $('#product-cancel').addEventListener('click', resetProductForm);
    $('#pr-photo').addEventListener('change', pickProductPhoto);
    $('#m-date').addEventListener('change', loadManualSlots);
    $('#block-form').addEventListener('submit', submitBlock);
    $$('#block-form [name="kind"]').forEach((r) => r.addEventListener('change', syncBlockKind));
    $('#service-new').addEventListener('submit', submitNewService);
    $('#hours-form').addEventListener('submit', submitHours);
    $('#settings-form').addEventListener('submit', submitSettings);
    $('#wa-reviews-toggle').addEventListener('change', toggleWaReviews);
    $('#password-form').addEventListener('submit', submitPassword);
    $('#pw-show').addEventListener('change', (ev) => togglePasswordVisibility(ev.currentTarget.checked));
    $('#logout-others').addEventListener('click', logoutOthers);
    $('#otp-form').addEventListener('submit', submitOtp);
    $('#otp-back').addEventListener('click', () => showOtpStep(false));
    $('#twofa-start').addEventListener('click', startTwofa);
    $('#twofa-setup-form').addEventListener('submit', submitTwofaSetup);
    $('#twofa-setup-cancel').addEventListener('click', loadTwofa);
    $('#twofa-copy').addEventListener('click', copyRecoveryCodes);
    $('#twofa-codes-done').addEventListener('click', loadTwofa);
    $('#twofa-disable').addEventListener('click', () => openTwofaAction('disable'));
    $('#twofa-new-codes').addEventListener('click', () => openTwofaAction('codes'));
    $('#twofa-action-form').addEventListener('submit', submitTwofaAction);
    $('#twofa-action-cancel').addEventListener('click', loadTwofa);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
