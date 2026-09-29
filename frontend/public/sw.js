/* Audra service worker — app-shell offline + static asset caching.
 *
 * Design rules:
 *  - NEVER intercept /api/* (auth, catalog, library, and especially the audio
 *    streaming proxy). Letting these pass straight to the network keeps HTTP
 *    Range requests and seeking working perfectly.
 *  - App-shell navigations are network-first with an offline fallback to the
 *    cached index.html, so the installed PWA still opens without a connection.
 *  - Same-origin build assets use stale-while-revalidate for instant loads.
 *  - Cross-origin cover art (Deezer CDN) is cached cache-first.
 */
/* Substituted at build time (see vite.config.ts). A hardcoded version made
 * this file byte-identical across deploys, so the browser never saw an update,
 * never fired `updatefound`, and a long-open tab kept running old code. */
const VERSION = 'audra-__BUILD_ID__'
const SHELL_CACHE = `${VERSION}-shell`
const ASSET_CACHE = `${VERSION}-assets`
const IMAGE_CACHE = `${VERSION}-images`
const OFFLINE_URL = '/index.html'

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.add(OFFLINE_URL)),
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(
        keys
          .filter((k) => !k.startsWith(VERSION))
          .map((k) => caches.delete(k)),
      )
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting()
})

function isApiRequest(url) {
  return url.pathname.startsWith('/api')
}

/* The build stamp must never be answered from cache — it is the one request
 * whose whole purpose is detecting that the cache is out of date. */
function isBuildStamp(url) {
  return url.pathname === '/build.json'
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  const sameOrigin = url.origin === self.location.origin

  // Hands off API + streaming entirely (preserves Range/streaming semantics).
  if (sameOrigin && (isApiRequest(url) || isBuildStamp(url))) return

  // App-shell navigations: network-first, fall back to cached shell offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request)
          const cache = await caches.open(SHELL_CACHE)
          cache.put(OFFLINE_URL, fresh.clone())
          return fresh
        } catch {
          const cached = await caches.match(OFFLINE_URL)
          return cached ?? Response.error()
        }
      })(),
    )
    return
  }

  // Same-origin static build assets: stale-while-revalidate.
  if (sameOrigin) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSET_CACHE)
        const cached = await cache.match(request)
        const network = fetch(request)
          .then((res) => {
            if (res && res.ok) cache.put(request, res.clone())
            return res
          })
          .catch(() => cached)
        return cached || network
      })(),
    )
    return
  }

  // Cross-origin cover art (e.g. Deezer CDN): cache-first.
  if (request.destination === 'image') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(IMAGE_CACHE)
        const cached = await cache.match(request)
        if (cached) return cached
        try {
          const res = await fetch(request)
          // Cache successful or opaque (no-cors) image responses.
          if (res && (res.ok || res.type === 'opaque')) {
            cache.put(request, res.clone())
          }
          return res
        } catch {
          return cached ?? Response.error()
        }
      })(),
    )
  }
})
