/* offline-pwa-kit — service worker (KIT file).
 *
 * Strategy:
 *   - App shell: cache-first (works fully offline after first load).
 *   - API calls (/sync, /changes, /conflicts, /healthz, /api/*):
 *     network-only — never cached, never served stale.
 *   - Other same-origin GETs: cache-first, falling back to network and
 *     caching the fresh copy.
 *
 * Bump CACHE_VERSION whenever you change shell files so clients pick up
 * the new version (the app shows an "update available" toast).
 */
'use strict';

var CACHE_VERSION = 'v1';
var CACHE_NAME = 'offline-pwa-kit-shell-' + CACHE_VERSION;

var APP_SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icon.svg',
  '/kit/db.js',
  '/kit/sync.js',
  '/kit/app-shell.js',
  '/example-notes.js'
];

var API_PREFIXES = ['/sync', '/changes', '/conflicts', '/healthz', '/api/'];

function isApiRequest(url) {
  return API_PREFIXES.some(function (p) { return url.pathname.indexOf(p) === 0; });
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(APP_SHELL);
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(names.map(function (name) {
        if (name !== CACHE_NAME) return caches.delete(name);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return; // let writes hit the network
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isApiRequest(url)) return; // network-only for API

  event.respondWith(
    caches.match(request).then(function (cached) {
      if (cached) return cached; // cache-first
      return fetch(request).then(function (response) {
        if (response && response.status === 200) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(request, copy);
          });
        }
        return response;
      }).catch(function () {
        // Offline and not cached: for page navigations, serve the shell.
        if (request.mode === 'navigate') {
          return caches.match('/index.html');
        }
        throw new Error('offline and not cached: ' + url.pathname);
      });
    })
  );
});
