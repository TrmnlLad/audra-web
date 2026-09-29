/**
 * Registers the service worker in production builds only.
 *
 * Dev is intentionally skipped so HMR and the other dev servers are never
 * shadowed by a cached shell. When a new build is deployed, the updated worker
 * activates immediately (skipWaiting + clients.claim in sw.js) and we reload
 * once so users get the latest assets without a stale cache.
 */
let playbackBusy: () => boolean = () => false

/** Let the player tell this module when a reload would interrupt something. */
export function setPwaPlaybackBusy(fn: () => boolean): void {
  playbackBusy = fn
}

export function registerServiceWorker(): void {
  if (!import.meta.env.PROD) return
  if (!('serviceWorker' in navigator)) return

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        // When an updated worker takes control, refresh once to pick it up.
        let refreshing = false
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (refreshing) return
          refreshing = true
          // Never cut a song off to apply an update; wait for a quiet moment.
          const reloadWhenIdle = () => {
            if (!playbackBusy()) window.location.reload()
            else window.setTimeout(reloadWhenIdle, 5_000)
          }
          reloadWhenIdle()
        })

        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener('statechange', () => {
            if (
              installing.state === 'installed' &&
              navigator.serviceWorker.controller
            ) {
              installing.postMessage?.('SKIP_WAITING')
            }
          })
        })
      })
      .catch(() => {
        /* registration failures are non-fatal */
      })
  })
}
