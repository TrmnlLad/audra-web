/**
 * App navigation on browser history: Android's back gesture must walk back
 * through pages and close overlays first, and nothing may leave a dead entry
 * that costs the listener a back press.
 *
 * A fake `history` that, like browsers, delivers popstate asynchronously.
 *
 * Run with:  node --test tests/appHistory.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'

type Listener = () => void
const fake = {
  entries: [null] as unknown[],
  i: 0,
  listeners: [] as Listener[],
  reset(initial: unknown = null) {
    this.entries = [initial]
    this.i = 0
  },
  go(delta: number) {
    setTimeout(() => {
      const next = this.i + delta
      if (next < 0 || next >= this.entries.length) return
      this.i = next
      for (const l of this.listeners) l()
    }, 0)
  },
}
;(globalThis as unknown as { window: unknown }).window = {
  history: {
    get state() {
      return fake.entries[fake.i]
    },
    pushState(state: unknown) {
      fake.entries.splice(fake.i + 1)
      fake.entries.push(state)
      fake.i += 1
    },
    replaceState(state: unknown) {
      fake.entries[fake.i] = state
    },
    back: () => fake.go(-1),
    forward: () => fake.go(1),
  },
  addEventListener: (type: string, l: Listener) => {
    if (type === 'popstate') fake.listeners.push(l)
  },
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
}

const nav = await import('../src/lib/appHistory.ts')
const settle = () => new Promise((r) => setTimeout(r, 5))
const at = () => fake.entries[fake.i] as { idx: number; view: { kind: string; query?: string }; overlay?: string }
const back = async () => {
  ;(globalThis as unknown as { window: { history: { back: () => void } } }).window.history.back()
  await settle()
  await settle()
}

test('pages are history entries; back walks them', async () => {
  fake.reset()
  nav.initAppHistory(1)
  nav.pushView({ kind: 'artist', id: 'spotify:a' })
  nav.pushView({ kind: 'album', id: 'spotify:b' })
  assert.equal(at().idx, 2)
  await back()
  assert.equal(nav.currentView().kind, 'artist')
  await back()
  assert.equal(nav.currentView().kind, 'home')
})

test('typing refines one search entry; back leaves search in one step', async () => {
  fake.reset()
  nav.initAppHistory(1)
  nav.pushView({ kind: 'search', query: 'M' })
  nav.replaceView({ kind: 'search', query: 'Mac' })
  nav.replaceView({ kind: 'search', query: 'Mac Miller' })
  assert.equal(fake.entries.length, 2)
  assert.equal(at().view.query, 'Mac Miller')
  await back()
  assert.equal(nav.currentView().kind, 'home')
})

test('back closes an open overlay and stays on the page', async () => {
  fake.reset()
  nav.initAppHistory(1)
  let closed = 0
  nav.openOverlay('now-playing', () => closed++)
  assert.equal(at().overlay, 'now-playing')
  await back()
  assert.equal(closed, 1)
  assert.equal(nav.currentView().kind, 'home')
  assert.equal(at().idx, 0)
})

test('closing an overlay from its own button consumes its entry', async () => {
  fake.reset()
  nav.initAppHistory(1)
  nav.pushView({ kind: 'artist', id: 'spotify:a' })
  const dispose = nav.openOverlay('now-playing', () => undefined)
  dispose()
  await settle()
  await settle()
  assert.equal(at().idx, 1)
  assert.equal(at().overlay, undefined)
  await back()
  assert.equal(nav.currentView().kind, 'home', 'the next back goes to the previous page, not a dead entry')
})

test('navigating from inside an overlay replaces its entry instead of racing back()', async () => {
  fake.reset()
  nav.initAppHistory(1)
  let closed = 0
  nav.openOverlay('now-playing', () => closed++)
  nav.pushView({ kind: 'artist', id: 'spotify:a' })
  assert.equal(closed, 1)
  assert.equal(at().view.kind, 'artist')
  assert.equal(at().overlay, undefined)
  await back()
  assert.equal(nav.currentView().kind, 'home')
})

test('a lower overlay closed by navigation is stepped over on back', async () => {
  fake.reset()
  nav.initAppHistory(1)
  nav.openOverlay('library-drawer', () => undefined)
  nav.openOverlay('create-playlist', () => undefined)
  nav.pushView({ kind: 'playlist', id: 7 })
  await back()
  assert.equal(nav.currentView().kind, 'home')
  assert.equal(at().overlay, undefined)
})

test('two overlays closing together leave no dead entry', async () => {
  fake.reset()
  nav.initAppHistory(1)
  const np = nav.openOverlay('now-playing', () => undefined)
  const lyrics = nav.openOverlay('lyrics', () => undefined)
  lyrics()
  np()
  for (let k = 0; k < 6; k++) await settle()
  assert.equal(at().idx, 0)
  assert.equal(at().overlay, undefined)
})

test('back closes the top overlay first (lyrics, then now playing)', async () => {
  fake.reset()
  nav.initAppHistory(1)
  const closed: string[] = []
  nav.openOverlay('now-playing', () => closed.push('now-playing'))
  nav.openOverlay('lyrics', () => closed.push('lyrics'))
  await back()
  assert.deepEqual(closed, ['lyrics'])
  await back()
  assert.deepEqual(closed, ['lyrics', 'now-playing'])
})

test('StrictMode remount keeps one entry and never calls back()', async () => {
  fake.reset()
  nav.initAppHistory(1)
  const first = nav.openOverlay('now-playing', () => undefined)
  first()
  nav.openOverlay('now-playing', () => undefined)
  await settle()
  await settle()
  assert.equal(fake.entries.length, 2)
  assert.equal(at().overlay, 'now-playing')
})

test('reload restores the page for the same profile only', () => {
  fake.reset({ audra: 1, idx: 3, view: { kind: 'album', id: 'spotify:x' }, profileId: 1 })
  assert.equal(nav.initAppHistory(1).view.kind, 'album')
  fake.reset({ audra: 1, idx: 3, view: { kind: 'playlist', id: 9 }, profileId: 1 })
  const other = nav.initAppHistory(2)
  assert.equal(other.view.kind, 'home', "another profile never opens the last user's page")
})

test('reload while an overlay was open restores the page beneath it', () => {
  fake.reset({ audra: 1, idx: 2, view: { kind: 'artist', id: 'spotify:a' }, profileId: 1, overlay: 'now-playing' })
  const entry = nav.initAppHistory(1)
  assert.equal(entry.view.kind, 'artist')
  assert.equal(entry.overlay, undefined)
})
