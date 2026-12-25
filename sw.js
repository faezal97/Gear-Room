/* Keeps the app shell available offline and picks up new versions automatically.
   Same-origin files: network first, cached copy if offline. Data never goes through here. */
const CACHE = 'equiption-v3';
const SHELL = ['./', 'index.html', 'config.js', 'platform.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== 'equiption-photos').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const lib = /cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.(googleapis|gstatic)\.com/.test(u.host);
  if (u.origin === location.origin) {
    e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); return r; })
      .catch(() => caches.match(e.request).then(r => r || caches.match('index.html'))));
  } else if (lib) {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); return r; })));
  }
});

/* Overdue reminders sent by supabase/functions/remind */
self.addEventListener('push', e => {
  let m = {}; try { m = e.data.json(); } catch { /* show the plain one below */ }
  e.waitUntil(self.registration.showNotification(m.title || 'Equiption', {
    body: m.body || 'Something in your name is overdue.', tag: m.tag || 'equiption', renotify: true,
    icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', data: { url: /^#\w+$/.test(m.url || '') ? m.url : '' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL('./' + (e.notification.data?.url || ''), self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async l => {
    const c = l.find(x => x.url.startsWith(self.registration.scope));
    if (!c) return self.clients.openWindow(url);
    await c.focus(); return c.navigate(url).catch(() => {});
  }));
});
