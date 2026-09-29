/**
 * Stable identity for this browser session.
 *
 * The id lives in localStorage so a reload, a PWA relaunch or a background kill
 * all come back as the *same* device rather than accumulating ghosts in the
 * picker. Name and kind are derived from the UA once — good enough to tell a
 * phone from a laptop at a glance, which is all the picker needs.
 */

const DEVICE_ID_KEY = 'audra.device.id'
const DEVICE_NAME_KEY = 'audra.device.name'

export type DeviceKind = 'phone' | 'tablet' | 'laptop' | 'desktop'

function randomId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return `dev-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
}

export function getDeviceId(): string {
  let id = localStorage.getItem(DEVICE_ID_KEY)
  if (!id) {
    id = randomId()
    localStorage.setItem(DEVICE_ID_KEY, id)
  }
  return id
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

/** Display name, user-overridable and remembered. */
export function getDeviceName(): string {
  const stored = localStorage.getItem(DEVICE_NAME_KEY)
  if (stored) return stored
  const name = defaultDeviceName(detectDeviceKind())
  localStorage.setItem(DEVICE_NAME_KEY, name)
  return name
}

export function setDeviceName(name: string): void {
  const trimmed = name.trim().slice(0, 80)
  if (trimmed) localStorage.setItem(DEVICE_NAME_KEY, trimmed)
}
