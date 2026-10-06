/**
 * Browser history as the app's navigation stack.
 *
 * Audra used to keep its back stack in React state and never touched
 * `history`, so Android's system back gesture (and the browser's back button)
 * skipped every in-app page and left the site. Here every page is a real
 * history entry, and every open overlay (now playing, lyrics, the library
 * drawer, dialogs) gets an entry of its own, so back closes the top overlay
 * first, then walks back through pages, as on any Android app.
 *
 * Rules that keep the stack honest:
 * - Navigating from inside overlays (an artist tapped in Now Playing) closes
 *   them and *replaces* the top overlay entry. `history.back()` is async, so
 *   back-then-push would race and undo the navigation.
 * - Closing an overlay from its own UI consumes its entry (`history.back()`,
 *   whose popstate is ignored), so no back press is ever wasted.
 * - An overlay entry left behind (a lower overlay closed by navigation) is
 *   stepped over when back or forward lands on it.
 * - Entries carry the profile id; a reload only restores the page for the
 *   same profile.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { View } from '@/types'

export interface AppEntry {
  audra: 1
  /** Position in this tab's app history; 0 is where the app was entered. */
  idx: number
  view: View
  profileId: number
  /** Set on entries that belong to an open overlay rather than a page. */
  overlay?: string
}

interface Snapshot {
  entry: AppEntry
  /** Furthest page reachable with forward. */
  maxIdx: number
}

interface OverlayReg {
  key: string
  idx: number
  close: () => void
  /** Closed by back (popstate): its entry is already gone. */
  closedByPop: boolean
  /** Closed by a navigation that took over its entry. */
  closedByNav: boolean
}

const HOME: View = { kind: 'home' }

let snapshot: Snapshot | null = null
const listeners = new Set<() => void>()
const overlays: OverlayReg[] = []
let ignorePops = 0
let pendingClose: { key: string; idx: number; timer: number } | null = null
let popListening = false

function emit(next: Snapshot): void {
  snapshot = next
  for (const listener of listeners) listener()
}

function readState(): AppEntry | null {
  const s = window.history.state as Partial<AppEntry> | null
  return s && s.audra === 1 && typeof s.idx === 'number' && s.view ? (s as AppEntry) : null
}

/** An overlay entry whose overlay is no longer open: step over it. */
function isStale(entry: AppEntry): boolean {
  return (
    !!entry.overlay &&
    !overlays.some(
      (o) => o.key === entry.overlay && o.idx === entry.idx && !o.closedByPop && !o.closedByNav,
    )
  )
}

function current(): AppEntry {
  if (!snapshot) throw new Error('appHistory used before initAppHistory')
  return snapshot.entry
}

function onPopState(): void {
  const next = readState()
  if (!snapshot || !next) return
  if (ignorePops > 0) {
    ignorePops -= 1
    emit({ ...snapshot, entry: next })
    // Consuming one overlay's entry can land on another closed overlay's
    // (lyrics and Now Playing closing together): keep going to the page.
    if (isStale(next)) {
      ignorePops += 1
      window.history.back()
    }
    return
  }
  const forward = next.idx > snapshot.entry.idx
  // Close every overlay above where history now stands, topmost first.
  for (let i = overlays.length - 1; i >= 0; i--) {
    const reg = overlays[i]
    if (reg.idx > next.idx || (reg.idx === next.idx && next.overlay !== reg.key)) {
      overlays.splice(i, 1)
      reg.closedByPop = true
      reg.close()
    }
  }
  emit({ ...snapshot, entry: next })
  if (isStale(next)) {
    // An entry for an overlay that is no longer open: step over it.
    if (forward) window.history.forward()
    else window.history.back()
  }
}

/** Start (or resume) app history for this profile. Returns the page to show. */
export function initAppHistory(profileId: number): AppEntry {
  const saved = readState()
  const entry: AppEntry =
    saved && saved.profileId === profileId
      ? { audra: 1, idx: saved.idx, view: saved.view, profileId }
      : { audra: 1, idx: saved?.idx ?? 0, view: HOME, profileId }
  window.history.replaceState(entry, '')
  overlays.length = 0
  ignorePops = 0
  emit({ entry, maxIdx: entry.idx })
  if (!popListening) {
    window.addEventListener('popstate', onPopState)
    popListening = true
  }
  return entry
}

/** Open a page as a new history entry (or over an open overlay's entry). */
export function pushView(view: View): void {
  const top = current()
  const open = overlays.filter((o) => !o.closedByPop && !o.closedByNav)
  if (open.length > 0 && top.overlay) {
    // Leaving overlays for a page: they close, and the page takes the
    // topmost overlay's entry instead of racing an async back().
    for (const reg of open) {
      reg.closedByNav = true
      const at = overlays.indexOf(reg)
      if (at >= 0) overlays.splice(at, 1)
    }
    const entry: AppEntry = { audra: 1, idx: top.idx, view, profileId: top.profileId }
    window.history.replaceState(entry, '')
    emit({ entry, maxIdx: entry.idx })
    for (const reg of open) reg.close()
    return
  }
  const entry: AppEntry = { audra: 1, idx: top.idx + 1, view, profileId: top.profileId }
  window.history.pushState(entry, '')
  emit({ entry, maxIdx: entry.idx })
}

/** Change the current page in place (search typing, clearing the query). */
export function replaceView(view: View): void {
  const top = current()
  if (top.overlay) {
    // Never rewrite an overlay entry into a page: that page would then sit
    // in history twice. Updating what is shown is enough.
    emit({ ...snapshot!, entry: { ...top, view } })
    return
  }
  const entry: AppEntry = { ...top, view }
  window.history.replaceState(entry, '')
  emit({ ...snapshot!, entry })
}

/** The page on screen right now, for handlers that must not read a stale closure. */
export function currentView(): View {
  return current().view
}

export function goBack(): void {
  if (current().idx > 0) window.history.back()
}

export function goForward(): void {
  if (snapshot && snapshot.entry.idx < snapshot.maxIdx) window.history.forward()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): Snapshot | null {
  return snapshot
}

export function useAppHistory(): Snapshot {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  if (!snap) throw new Error('useAppHistory used before initAppHistory')
  return snap
}

/**
 * Give an open overlay a history entry, so back closes it. Returns the
 * function to call when the overlay closes by itself (its own close button,
 * Escape, unmount). Exposed for `useBackDismiss` and tests.
 */
export function openOverlay(key: string, close: () => void): () => void {
  if (!snapshot) return () => undefined
  let reg: OverlayReg
  if (pendingClose && pendingClose.key === key && pendingClose.idx === current().idx) {
    // React StrictMode re-ran the effect: keep the entry it just made.
    window.clearTimeout(pendingClose.timer)
    reg = { key, idx: pendingClose.idx, close, closedByPop: false, closedByNav: false }
    pendingClose = null
  } else {
    const top = current()
    const entry: AppEntry = { ...top, idx: top.idx + 1, overlay: key }
    window.history.pushState(entry, '')
    emit({ entry, maxIdx: entry.idx })
    reg = { key, idx: entry.idx, close, closedByPop: false, closedByNav: false }
  }
  overlays.push(reg)

  return () => {
    const at = overlays.indexOf(reg)
    if (at >= 0) overlays.splice(at, 1)
    if (reg.closedByPop || reg.closedByNav) return
    // Closed from its own UI: consume its entry. Deferred one task so a
    // StrictMode remount can reclaim the entry instead.
    const timer = window.setTimeout(() => {
      pendingClose = null
      const top = snapshot?.entry
      if (top && top.idx === reg.idx && top.overlay === reg.key) {
        ignorePops += 1
        // Nothing is ahead once this entry is consumed.
        emit({ entry: top, maxIdx: reg.idx - 1 })
        window.history.back()
      }
    }, 0)
    pendingClose = { key: reg.key, idx: reg.idx, timer }
  }
}

/**
 * Give an overlay a history entry while it is open, so the system back
 * gesture closes it. `key` names the overlay; it must be stable.
 */
export function useBackDismiss(open: boolean, onClose: () => void, key: string): void {
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    if (!open) return
    return openOverlay(key, () => closeRef.current())
  }, [open, key])
}
