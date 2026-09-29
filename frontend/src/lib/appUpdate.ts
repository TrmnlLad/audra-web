/**
 * Keeps a long-lived session from running stale code.
 *
 * Hashed asset names only help a page that *reloads*. A tab that is left open —
 * an installed PWA on a desktop, a second computer someone comes back to —
 * never navigates, so it keeps executing the JavaScript it started with. After
 * a deploy that produces the exact symptom of a device-specific bug: the same
 * account behaving differently on two machines, because one of them is running
 * last week's app.
 *
 * So the running app watches for a new build and reloads itself — but never
 * mid-song, because interrupting playback to apply an update is a worse bug
 * than the one being fixed.
 */

declare const __BUILD_ID__: string

/** Stamped in at build time by the `audra-build-stamp` Vite plugin. */
export const BUILD_ID: string = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : ''

/** Rewritten by every build; the deploy agent swaps builds in atomically. */
const STAMP_URL = '/build.json'
/** Remembers which build we already reloaded for, so a mismatch cannot loop. */
const ATTEMPT_KEY = 'audra.update.attempted'

let isBusy: () => boolean = () => false

/**
 * Tell the updater when reloading would interrupt something.
 *
 * Registered by the player: a session that is making sound defers its update
 * until it is not.
 */
export function setUpdateBlocker(fn: () => boolean): void {
  isBusy = fn
}

/**
 * Should a session running `current` reload to pick up `deployed`?
 *
 * Every guard here exists to make a reload loop impossible, which would be a
 * far worse failure than a stale tab:
 *  - unknown ids (a dev build, a failed fetch) never trigger one;
 *  - a build we already reloaded for never triggers another, so a stamp that
 *    somehow stays mismatched costs exactly one reload rather than a cycle;
 *  - a busy session waits.
 */
export function shouldReload(
  current: string,
  deployed: string | null,
  busy: boolean,
  alreadyAttempted: string | null = null,
): boolean {
  if (!current || !deployed) return false
  if (current === deployed) return false
  if (alreadyAttempted === deployed) return false
  return !busy
}

async function fetchDeployedBuildId(): Promise<string | null> {
  try {
    // Cache-busted as well as excluded in the worker: an older worker is still
    // installed on exactly the sessions this needs to reach.
    const res = await fetch(`${STAMP_URL}?b=${Date.now()}`, { cache: 'no-store' })
    if (!res.ok) return null
    const body = (await res.json()) as { id?: unknown }
    return typeof body.id === 'string' && body.id ? body.id : null
  } catch {
    return null
  }
}

/** Reload now if that is safe, otherwise leave it for the next check. */
function applyUpdate(deployed: string): void {
  try {
    sessionStorage.setItem(ATTEMPT_KEY, deployed)
  } catch {
    /* private mode — the id check below still prevents a tight loop */
  }
  window.location.reload()
}

/**
 * Poll for a newer build, on an interval and whenever the tab is looked at.
 *
 * The visibility check is what makes this feel instant in practice: someone
 * walking back to their desktop brings the tab forward, and it is current by
 * the time they have read the screen.
 */
export function watchForNewBuild(intervalMs = 5 * 60_000): () => void {
  if (!BUILD_ID) return () => {}

  let stopped = false

  const check = async () => {
    if (stopped || document.visibilityState !== 'visible') return
    const deployed = await fetchDeployedBuildId()
    if (stopped || !deployed) return
    let attempted: string | null = null
    try {
      attempted = sessionStorage.getItem(ATTEMPT_KEY)
    } catch {
      /* unavailable — treated as "no attempt yet" */
    }
    if (shouldReload(BUILD_ID, deployed, isBusy(), attempted)) applyUpdate(deployed)
  }

  const timer = setInterval(() => void check(), intervalMs)
  const onVisible = () => void check()
  document.addEventListener('visibilitychange', onVisible)
  void check()

  return () => {
    stopped = true
    clearInterval(timer)
    document.removeEventListener('visibilitychange', onVisible)
  }
}
