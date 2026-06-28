// Minimal service worker for Kitchen Agent.
// - Network-first for HTML/JS (so updates ship instantly when you push)
// - Caches static CDN libs so subsequent loads are faster offline-ish
// - Forwards notification clicks back to the app

const CACHE = 'ka-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  // Only cache external CDN libs — keep our HTML/JS network-first.
  if (url.origin !== self.location.origin) {
    event.respondWith(
      caches.open(CACHE).then(cache =>
        cache.match(event.request).then(hit => {
          if (hit) return hit;
          return fetch(event.request).then(res => {
            if (res.ok) cache.put(event.request, res.clone());
            return res;
          }).catch(() => hit);
        })
      )
    );
  }
});

// When a notification is clicked, focus or open the app and route to the URL hash if any.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      for (const c of clients) {
        if ('focus' in c) { c.focus(); if (targetUrl !== '/') c.postMessage({ type:'navigate', url: targetUrl }); return; }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
