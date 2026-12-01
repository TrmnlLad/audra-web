/**
 * Identity for this tab as a playback device.
 *
 * The long-lived id lives in localStorage so a reload, a PWA relaunch or a
 * background kill all come back as the *same* device rather than accumulating
 * ghosts in the picker.
 *
 * But localStorage is shared by every tab of the browser, and two tabs posing
 * as one device is how a stale tab paused on one song hijacked another tab's
 * playback: both heartbeated under one id (so the device's "now playing"
 * flip-flopped), both polled one command inbox (so play/volume/next could land
 * on the wrong tab), and a mirroring session followed the flip-flop. So the
 * browser id is *leased*: the tab holding a fresh lease is that device, and any
 * other tab opened meanwhile gets its own id. The tab's choice is kept in
 * sessionStorage, so a reload keeps it.
 */

const DEVICE_ID_KEY = 'audra.device.id'
const DEVICE_NAME_KEY = 'audra.device.name'
const LEASE_KEY = 'audra.device.lease'
const TAB_ID_KEY = 'audra.device.tabId'
/** A lease not renewed for this long belongs to a closed or frozen tab. */
export const LEASE_TTL_MS = 25_000
export const LEASE_RENEW_MS = 10_000

export type DeviceKind = 'phone' | 'tablet' | 'laptop' | 'desktop'

function randomId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return `dev-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
}

function sessionGet(key: string): string | null {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function sessionSet(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value)
  } catch {
    /* private mode: this tab just gets a fresh id next load */
  }
}

/** The browser's long-lived device id (created on first use). */
function browserId(): string {
  let id = localStorage.getItem(DEVICE_ID_KEY)
  if (!id) {
    id = randomId()
    localStorage.setItem(DEVICE_ID_KEY, id)
  }
  return id
}

interface Lease {
  id: string
  ts: number
}

function readLease(): Lease | null {
  try {
    const lease = JSON.parse(localStorage.getItem(LEASE_KEY) ?? 'null') as Lease | null
    return lease && typeof lease.id === 'string' && typeof lease.ts === 'number' ? lease : null
  } catch {
    return null
  }
}

function writeLease(id: string, now: number): void {
  localStorage.setItem(LEASE_KEY, JSON.stringify({ id, ts: now }))
}

export function getDeviceId(now: number = Date.now()): string {
  const base = browserId()
  const mine = sessionGet(TAB_ID_KEY)
  if (mine) {
    if (mine === base) writeLease(base, now)
    return mine
  }
  const lease = readLease()
  const free = !lease || lease.id !== base || now - lease.ts > LEASE_TTL_MS
  const id = free ? base : randomId()
  sessionSet(TAB_ID_KEY, id)
  if (free) writeLease(base, now)
  return id
}

/** True when this tab is not the browser's main device (another tab is). */
export function isSecondaryTab(id: string): boolean {
  return id !== localStorage.getItem(DEVICE_ID_KEY)
}

/**
 * Keep the main tab's lease alive while it is open, and hand it back when the
 * tab goes away so the next tab opened becomes the main device again.
 * Returns a cleanup function.
 */
export function holdDeviceLease(id: string): () => void {
  if (isSecondaryTab(id)) return () => undefined
  const renew = () => writeLease(id, Date.now())
  const release = () => {
    if (readLease()?.id === id) localStorage.removeItem(LEASE_KEY)
  }
  renew()
  const timer = setInterval(renew, LEASE_RENEW_MS)
  window.addEventListener('pagehide', release)
  return () => {
    clearInterval(timer)
    window.removeEventListener('pagehide', release)
  }
}

export function detectDeviceKind(): DeviceKind {
  const ua = navigator.userAgent
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    return 'tablet'
  }
  if (/iPhone|iPod|Android.*Mobile/.test(ua)) return 'phone'
  if (/Android/.test(ua)) return 'tablet'
  if (/Macintosh|Mac OS X/.test(ua)) return 'laptop'
  return 'desktop'
}

function defaultDeviceName(kind: DeviceKind): string {
  const ua = navigator.userAgent
  if (kind === 'phone') return /iPhone/.test(ua) ? 'iPhone' : 'Phone'
  if (kind === 'tablet') return /iPad/.test(ua) ? 'iPad' : 'Tablet'
  if (kind === 'laptop') return 'Mac'
  if (/Windows/.test(ua)) return 'Windows PC'
  return 'Desktop'
}

/** Display name, user-overridable and remembered. Extra tabs say so. */
export function getDeviceName(id?: string): string {
  let name = localStorage.getItem(DEVICE_NAME_KEY)
  if (!name) {
    name = defaultDeviceName(detectDeviceKind())
    localStorage.setItem(DEVICE_NAME_KEY, name)
  }
  return id && isSecondaryTab(id) ? `${name} (another tab)` : name
}

export function setDeviceName(name: string): void {
  const trimmed = name.trim().slice(0, 80)
  if (trimmed) localStorage.setItem(DEVICE_NAME_KEY, trimmed)
}
