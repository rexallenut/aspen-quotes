// Background helper for the installed app.
// Pages and data are NEVER stored on the phone: everything comes fresh from the server, so nothing
// private is left behind and nobody sees old prices. Only the look (styles, icons) is kept, plus a
// friendly "you're offline" page for when there's no signal.
const CACHE = 'aspen-static-v1';
const KEEP = ['/static/style.css', '/static/offline.html', '/static/icons/icon-192.png', '/static/icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(KEEP)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.mode === 'navigate') {
    // Always the live page; if there's no connection, show the offline notice.
    e.respondWith(fetch(req).catch(() => caches.match('/static/offline.html')));
    return;
  }
  if (url.pathname.startsWith('/static/')) {
    // Fresh copy when online (so updates show up right away), saved copy when offline.
    e.respondWith(fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req)));
  }
});
