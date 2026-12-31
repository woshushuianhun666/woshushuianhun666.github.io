/* OpenCard PWA Service Worker
 * - Precaches index.html + hashed JS/CSS entry bundles so first offline reload works immediately.
 * - Navigation HTML: network-first (fresh deploys immediately), offline fallback to cached shell.
 * - Static game/icon assets: stale-while-revalidate with bounded cache size.
 * - Never intercepts /api/* (auth, leaderboard, co-op rooms & WebSocket), non-GET, or cross-origin.
 */
const CACHE_VERSION = 'v3';
const SHELL_CACHE = `opencard-shell-${CACHE_VERSION}`;
const ASSET_CACHE = `opencard-assets-${CACHE_VERSION}`;
const KNOWN_CACHES = [SHELL_CACHE, ASSET_CACHE];
const MAX_ASSET_ENTRIES = 260;

const EXTRA_SHELL_URLS = [
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];

function extractBundleUrls(html) {
  const urls = new Set();
  const re = /(?:src|href)="(\/assets\/[^"]+\.(?:js|css|mjs))"/g;
  let m = re.exec(html);
  while (m) {
    urls.add(m[1]);
    m = re.exec(html);
  }
  return Array.from(urls);
}

async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE);
  // Fetch fresh index HTML and extract its content-hashed entry JS/CSS so offline boot has code too.
  try {
    const res = await fetch('/', { cache: 'no-cache' });
    if (res && res.ok) {
      const html = await res.clone().text();
      await cache.put('/index.html', res.clone());
      await cache.put('/', res);
      const bundleUrls = extractBundleUrls(html);
      await Promise.allSettled(bundleUrls.map((u) => cache.add(u)));
    }
  } catch {
    // Offline during update: keep existing cached shell
  }
  await Promise.allSettled(EXTRA_SHELL_URLS.map((u) => cache.add(u)));
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('opencard-') && !KNOWN_CACHES.includes(key))
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

async function trimCache(cache, maxEntries) {
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const toDelete = keys.slice(0, keys.length - maxEntries);
  await Promise.all(toDelete.map((req) => cache.delete(req)));
}

let assetPutCounter = 0;

function isCacheableStaticAsset(pathname) {
  return (
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/assets-m/') ||
    pathname.startsWith('/icons/') ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/favicon.ico'
  );
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  if ((request.headers.get('upgrade') || '').toLowerCase() === 'websocket') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
          const response = await fetch(request);
          if (response && response.ok) {
            const html = await response.clone().text();
            await cache.put('/index.html', response.clone());
            await cache.put('/', response.clone());
            // Opportunistically precache any newly hashed bundles from the latest HTML
            const bundleUrls = extractBundleUrls(html);
            event.waitUntil(
              Promise.allSettled(bundleUrls.map((u) => cache.add(u)))
            );
          }
          return response;
        } catch {
          const cached = (await cache.match('/index.html')) || (await cache.match('/'));
          if (cached) return cached;
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        }
      })()
    );
    return;
  }

  if (isCacheableStaticAsset(url.pathname)) {
    event.respondWith(
      (async () => {
        // Search all caches so entry bundles precached in SHELL_CACHE are found too
        const cached = await caches.match(request);
        const networkPromise = caches.open(ASSET_CACHE).then(async (cache) => {
          try {
            const response = await fetch(request);
            if (response && response.ok && response.type === 'basic') {
              await cache.put(request, response.clone());
              assetPutCounter += 1;
              if (assetPutCounter % 40 === 0) {
                await trimCache(cache, MAX_ASSET_ENTRIES);
              }
            }
            return response;
          } catch {
            return null;
          }
        });

        if (cached) {
          event.waitUntil(networkPromise);
          return cached;
        }
        const fresh = await networkPromise;
        return fresh || new Response('', { status: 504, statusText: 'Offline' });
      })()
    );
  }
});
