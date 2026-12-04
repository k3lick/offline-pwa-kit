/* Static checks for web/sw.js (service worker).
 * Run: node tests/test_sw.js
 *
 * A real service worker needs a browser, so these checks verify the file
 * declares the right behaviour: versioned cache, app-shell list covering
 * every shell file that exists on disk, cache-first fetch handling, API
 * paths excluded from caching, and the SKIP_WAITING update flow.
 * Actual Cache Storage behaviour is browser-only (see README).
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const webDir = path.join(__dirname, '..', 'web');
const sw = fs.readFileSync(path.join(webDir, 'sw.js'), 'utf8');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok -', name);
  } catch (err) {
    failed++;
    console.error('FAIL -', name, '\n  ', err.message);
  }
}

test('cache name is versioned', () => {
  assert.match(sw, /CACHE_VERSION\s*=\s*'v\d+'/);
  assert.match(sw, /CACHE_NAME\s*=.*CACHE_VERSION/);
});

test('app shell list covers every shell file on disk', () => {
  const shellBlock = sw.match(/APP_SHELL\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(shellBlock, 'APP_SHELL array not found');
  const listed = [...shellBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const expected = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg',
    '/kit/db.js', '/kit/sync.js', '/kit/app-shell.js', '/example-notes.js'];
  for (const p of expected) {
    assert.ok(listed.includes(p), `APP_SHELL missing ${p}`);
  }
  // Every listed path (except "/") must exist on disk.
  for (const p of listed) {
    if (p === '/') continue;
    assert.ok(fs.existsSync(path.join(webDir, p)), `listed shell file missing on disk: ${p}`);
  }
});

test('install handler caches the shell', () => {
  assert.match(sw, /addEventListener\('install'/);
  assert.match(sw, /cache\.addAll\(APP_SHELL\)/);
});

test('activate handler deletes old caches', () => {
  assert.match(sw, /addEventListener\('activate'/);
  assert.match(sw, /caches\.delete/);
});

test('fetch handler is cache-first', () => {
  assert.match(sw, /addEventListener\('fetch'/);
  const fetchBlock = sw.slice(sw.indexOf("addEventListener('fetch'"));
  const matchIdx = fetchBlock.indexOf('caches.match');
  const fetchIdx = fetchBlock.indexOf('fetch(request)');
  assert.ok(matchIdx !== -1 && fetchIdx !== -1 && matchIdx < fetchIdx,
    'cache lookup must come before network fetch (cache-first)');
});

test('API paths are excluded from caching', () => {
  for (const p of ['/sync', '/changes', '/conflicts', '/healthz', '/api/']) {
    assert.ok(sw.includes(`'${p}'`), `API prefix missing: ${p}`);
  }
  assert.match(sw, /isApiRequest/);
});

test('non-GET requests bypass the cache', () => {
  assert.match(sw, /request\.method !== 'GET'/);
});

test('update flow: SKIP_WAITING message handled', () => {
  assert.match(sw, /SKIP_WAITING/);
  assert.match(sw, /self\.skipWaiting\(\)/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
