const CACHE = 'krikbuzz-shell-v15';
const ASSETS = ['/', '/index.html', '/styles.css', '/app.js', '/explore.js', '/prediction-ui.js', '/conversation-ui.js', '/manifest.json', '/icon.svg'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith('krikbuzz-shell-') && name !== CACHE)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || !ASSETS.includes(url.pathname)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    let response;
    try {
      response = await fetch(request);
    } catch {
      return (await cache.match(url.pathname)) || Response.error();
    }
    if (response.ok && !url.search) {
      try {
        await cache.put(url.pathname, response.clone());
      } catch {
        // A full cache must not prevent the online scorecard from loading.
      }
    }
    return response;
  })());
});
