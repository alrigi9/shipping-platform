'use strict';
/* ShipChat PWA service worker — scope /app only.
 * Caches the app shell and its static assets (cache-first with a
 * background refresh). Everything else — all /api/ traffic, Moyasar
 * assets, other origins — is network-only and never cached, so payment
 * and order data can never be served stale from this worker. */
const CACHE = 'shipchat-app-v1';
const SHELL = [
  '/app/',
  '/app/index.html',
  '/app/app.css',
  '/app/app.js',
  '/app/manifest.webmanifest',
  '/app/icons/icon-192.png',
  '/app/icons/icon-512.png',
  '/app/icons/icon-maskable-512.png',
  '/app/icons/apple-touch-icon.png',
  '/fonts/plex-arabic-400.woff2',
  '/fonts/plex-arabic-500.woff2',
  '/fonts/plex-arabic-600.woff2',
  '/fonts/plex-arabic-700.woff2',
  '/fonts/plex-latin-400.woff2',
  '/fonts/plex-latin-700.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/moyasar/')) return;
  const cacheable = url.pathname.startsWith('/app/') || url.pathname.startsWith('/fonts/');
  if (!cacheable) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((hit) => {
      const network = fetch(event.request).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || network;
    })
  );
});
