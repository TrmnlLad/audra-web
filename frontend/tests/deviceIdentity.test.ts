/**
 * Two tabs of one browser must not pose as one playback device.
 *
 * localStorage is shared by every tab, so a stale tab paused on one song and an
 * active tab used to heartbeat under the same device id: the device's "now
 * playing" flip-flopped and commands (volume, play) landed on the wrong tab.
 *
 * Run with:  node --test tests/deviceIdentity.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LEASE_TTL_MS, getDeviceId, getDeviceName, isSecondaryTab } from '../src/lib/deviceIdentity.ts'

class MemStorage {
  private m = new Map<string, string>()
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null }
  setItem(k: string, v: string) { this.m.set(k, String(v)) }
  removeItem(k: string) { this.m.delete(k) }
}

const g = globalThis as unknown as { localStorage: MemStorage; sessionStorage: MemStorage; navigator: unknown }
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 0 }, configurable: true })

function browser() {
  g.localStorage = new MemStorage()
}
function newTab() {
  g.sessionStorage = new MemStorage()
}

test('the first tab is the browser device and keeps that id across reloads', () => {
  browser(); newTab()
  const first = getDeviceId(1_000)
  assert.equal(getDeviceId(2_000), first) // reload: same tab, same id
  assert.equal(isSecondaryTab(first), false)
  assert.equal(getDeviceName(first), 'Mac')
})

test('a second tab opened while the first is alive gets its own id', () => {
  browser(); newTab()
  const first = getDeviceId(1_000)
  newTab()
  const second = getDeviceId(5_000)
  assert.notEqual(second, first)
  assert.equal(isSecondaryTab(second), true)
  assert.equal(getDeviceName(second), 'Mac (another tab)')
  newTab()
  assert.notEqual(getDeviceId(6_000), second) // a third tab is distinct too
})

test('once the main tab is gone (lease expired), the next tab takes the browser id back', () => {
  browser(); newTab()
  const first = getDeviceId(1_000)
  newTab()
  assert.equal(getDeviceId(1_000 + LEASE_TTL_MS + 1), first)
})
