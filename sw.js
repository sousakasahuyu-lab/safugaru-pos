const CACHE_NAME = 'safugaru-pos-vv3.7-20261222-085911';
const ASSETS = [
  './seed_data.js',
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      return cache.addAll(ASSETS);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  event.respondWith(
    caches.match(event.request).then(cached => {
      return cached || fetch(event.request).then(response => {
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => {
          cache.put(event.request, clone);
        });
        return response;
      }).catch(() => cached);
    })
  );
});

// [Updater] jsQR.min.js を任意キャッシュ（未配置でもinstall失敗しない）
self.addEventListener('install', function (event) {
  event.waitUntil(caches.open('safugaru-pos-v2-cache-2').then(function (cache) {
    return cache.add('./jsQR.min.js').catch(function () {});
  }));
});
