/**
 * A stopped AudioContext must come back on the next tap, every time.
 *
 * Regression (2026-10-08, iPhone): after the app sat in the background, iOS
 * put the context in `interrupted`. Every play then sat at 0:00 "playing"
 * with the whole file downloaded, because the keep-alive only listened for
 * the FIRST gesture of the session and only for `suspended`.
 *
 * Run with:  node --test tests/audioWake.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'

type Fn = (...args: unknown[]) => void
const winListeners: Record<string, Fn[]> = {}
const docListeners: Record<string, Fn[]> = {}

class FakeNode {
  gain = { value: 1, cancelScheduledValues() {}, setTargetAtTime() {} }
  fftSize = 0
  minDecibels = 0
  maxDecibels = 0
  smoothingTimeConstant = 0
  connect() {}
}
class FakeCtx {
  state = 'suspended'
  resumes = 0
  currentTime = 0
  destination = {}
  listeners: Record<string, Fn[]> = {}
  resume() {
    this.resumes += 1
    this.state = 'running'
    return Promise.resolve()
  }
  close() {
    return Promise.resolve()
  }
  addEventListener(type: string, fn: Fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  fire(type: string) {
    for (const fn of this.listeners[type] ?? []) fn()
  }
  createMediaElementSource() {
    return new FakeNode()
  }
  createGain() {
    return new FakeNode()
  }
  createAnalyser() {
    return new FakeNode()
  }
  createChannelSplitter() {
    return new FakeNode()
  }
}
const created: FakeCtx[] = []
class TrackedCtx extends FakeCtx {
  constructor() {
    super()
    created.push(this)
  }
}
const g = globalThis as unknown as Record<string, unknown>
g.window = {
  AudioContext: TrackedCtx,
  addEventListener(type: string, fn: Fn) {
    ;(winListeners[type] ||= []).push(fn)
  },
}
g.document = {
  visibilityState: 'visible',
  addEventListener(type: string, fn: Fn) {
    ;(docListeners[type] ||= []).push(fn)
  },
}
const fireWin = (type: string) => {
  for (const fn of winListeners[type] ?? []) fn()
}

const { getAudioGraph, resumeGraph, audioGraphStopped, hasAudioGraph, retireAudioGraphs } =
  await import('../src/lib/audio/graph.ts')

const elementListeners: Record<string, Fn[]> = {}
const element = {
  paused: true,
  volume: 1,
  muted: false,
  addEventListener(type: string, fn: Fn) {
    ;(elementListeners[type] ||= []).push(fn)
  },
} as unknown as HTMLAudioElement

const graph = getAudioGraph(element, { fftSize: 2048, minDecibels: -90, maxDecibels: -10 } as never)
const ctx = created[created.length - 1]

test('the graph builds against the fake context', () => {
  assert.ok(graph)
  assert.equal(ctx.state, 'suspended')
})

test('the first tap wakes a suspended context', () => {
  fireWin('pointerdown')
  assert.equal(ctx.state, 'running')
})

test('a LATER tap wakes a context iOS interrupted (the regression)', () => {
  ctx.state = 'interrupted' // hours in the background, a call, Siri…
  const before = ctx.resumes
  fireWin('pointerdown')
  assert.equal(ctx.resumes, before + 1)
  assert.equal(ctx.state, 'running')
  // …and again, any number of times.
  ctx.state = 'interrupted'
  fireWin('touchend')
  assert.equal(ctx.state, 'running')
})

test('a tap does nothing when the context is already running', () => {
  ctx.state = 'running'
  const before = ctx.resumes
  fireWin('pointerdown')
  fireWin('click')
  assert.equal(ctx.resumes, before)
})

test('an interruption while playing is chased awake', () => {
  ;(element as unknown as { paused: boolean }).paused = false
  ctx.state = 'interrupted'
  const before = ctx.resumes
  ctx.fire('statechange')
  assert.equal(ctx.resumes, before + 1)
})

test('a stop while paused is left alone (never fight a user pause)', () => {
  ;(element as unknown as { paused: boolean }).paused = true
  ctx.state = 'suspended'
  const before = ctx.resumes
  ctx.fire('statechange')
  assert.equal(ctx.resumes, before)
})

test('coming back to the app while playing wakes it', () => {
  ;(element as unknown as { paused: boolean }).paused = false
  ctx.state = 'interrupted'
  for (const fn of winListeners.pageshow ?? []) fn()
  assert.equal(ctx.state, 'running')
})

test('resumeGraph is a no-op for running and closed contexts', () => {
  for (const state of ['running', 'closed']) {
    ctx.state = state
    const before = ctx.resumes
    resumeGraph(graph!)
    assert.equal(ctx.resumes, before, state)
  }
})

test('audioGraphStopped reports a stopped context, for elements with a graph only', () => {
  ctx.state = 'interrupted'
  assert.equal(audioGraphStopped(element), true)
  ctx.state = 'running'
  assert.equal(audioGraphStopped(element), false)
  const bare = { addEventListener() {} } as unknown as HTMLAudioElement
  assert.equal(audioGraphStopped(bare), false)
  assert.equal(hasAudioGraph(bare), false)
  assert.equal(hasAudioGraph(element), true)
})

test('once retired, a replacement element is never routed through Web Audio', () => {
  retireAudioGraphs()
  // The wedged element keeps its graph (it cannot leave it)…
  assert.equal(getAudioGraph(element, {} as never), graph)
  // …but a fresh one plays straight to the speaker.
  const fresh = { paused: true, volume: 1, muted: false, addEventListener() {} } as unknown as HTMLAudioElement
  const contexts = created.length
  assert.equal(getAudioGraph(fresh, {} as never), null)
  assert.equal(created.length, contexts)
  assert.equal(hasAudioGraph(fresh), false)
})
