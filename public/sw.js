'use strict';
/* Service worker: torna o site instalável e recebe as notificações (Web Push) mesmo com a
   app fechada. Não guarda páginas em cache, para que a agenda esteja sempre atualizada. */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data && event.data.text() }; }
  const title = data.title || 'Nova marcação';
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || '',
    icon: '/img/icon-192.png',
    badge: '/img/favicon-48.png',
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
    lang: 'pt-PT',
    data: { url: data.url || '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data && event.notification.data.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin) {
        await w.focus();
        if ('navigate' in w) return w.navigate(target);
        return undefined;
      }
    }
    return self.clients.openWindow(target);
  })());
});
