/**
 * A playing element whose clock stands still must be noticed.
 *
 * Regression (2026-12-03, iPhone): after iOS stranded the Web Audio context,
 * a song froze 1s in for five minutes and later taps sat at 0:00 "playing",
 * with no `waiting` or `error` for the player to act on.
 *
 * Run with:  node --test tests/frozenClock.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { FROZEN_CLOCK_MS, FrozenClock, type ClockSample } from '../src/lib/audio/frozenClock.ts'

const base: Omit<ClockSample, 'now' | 'currentTime'> = {
  wantsToPlay: true,
  hasData: true,
  engineStopped: false,
}

/** Feed one sample a second from `from` for `seconds`, returning the first stuck time. */
function run(
  clock: FrozenClock,
  seconds: number,
  timeAt: (sec: number) => number,
  extra: Partial<ClockSample> = {},
  from = 0,
): number | null {
  for (let s = from; s <= from + seconds; s++) {
    if (clock.sample({ ...base, ...extra, now: s * 1000, currentTime: timeAt(s) })) return s
  }
  return null
}

test('a clock that advances is never stuck', () => {
  assert.equal(run(new FrozenClock(), 60, (s) => s), null)
})

test('a frozen clock with data is stuck after the window, once per window', () => {
  const clock = new FrozenClock()
  const first = run(clock, 30, () => 1.3)
  assert.equal(first, FROZEN_CLOCK_MS / 1000)
  // It does not re-fire every second after that; the next report is a window later.
  assert.equal(run(clock, 30, () => 1.3, {}, first! + 1), first! * 2)
})

test('stuck at 0:00 counts too (taps that never start)', () => {
  assert.notEqual(run(new FrozenClock(), 10, () => 0), null)
})

test('network starvation is left to the waiting/start watchdogs', () => {
  assert.equal(run(new FrozenClock(), 30, () => 2, { hasData: false }), null)
})

test('a stopped engine is stuck even when WebKit reports little data', () => {
  assert.notEqual(run(new FrozenClock(), 10, () => 0, { hasData: false, engineStopped: true }), null)
})

test('paused, ended or seeking is not stuck', () => {
  assert.equal(run(new FrozenClock(), 30, () => 5, { wantsToPlay: false }), null)
})

test('a suspended page (big gap between samples) restarts the window', () => {
  const clock = new FrozenClock()
  clock.sample({ ...base, now: 0, currentTime: 3 })
  clock.sample({ ...base, now: 1000, currentTime: 3 })
  // JS was frozen for a minute: that minute says nothing about audio.
  assert.equal(clock.sample({ ...base, now: 61_000, currentTime: 3 }), false)
  assert.equal(clock.sample({ ...base, now: 62_000, currentTime: 3 }), false)
})

test('tiny jitter does not count as progress', () => {
  assert.notEqual(run(new FrozenClock(), 10, (s) => 1 + (s % 2) * 0.05), null)
})
