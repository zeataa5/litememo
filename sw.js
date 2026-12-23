const CACHE_NAME = 'litememo-v20';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './js/app.js',
  './js/security.js',
  './js/db.js',
  './js/backupValidator.js',
  './js/localFileBackup.js',
  './js/nativeBridge.js',
  './js/storage/adapter.js',
  './js/storage/indexedDbAdapter.js',
  './js/storage/capacitorAdapter.js',
  './js/storage/index.js',
  './js/imageCompressor.js',
  './js/store.js',
  './js/editor.js',
  './js/toolbar.js',
  './js/sidebar.js',
  './js/persistence.js',
  './js/textHighlight.js',
  './js/noteOps.js',
  './js/dialogs.js',
  './js/bulkSelect.js',
  './js/findInNote.js',
  './js/wikiLink.js',
  './js/inlineFormat.js',
  './js/pinLock.js',
  './js/pinUi.js',
  './js/lightboxGallery.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  let url;
  try {
    url = new URL(event.request.url);
  } catch {
    return;
  }
  if (
    url.origin !== self.location.origin ||
    (url.protocol !== 'http:' && url.protocol !== 'https:')
  ) {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
