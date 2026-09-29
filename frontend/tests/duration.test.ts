/**
 * Regression tests for end-of-track duration reconciliation.
 *
 * The bug: on the iPhone PWA a song showed the wrong length and then played
 * silence past its real end, only advancing around the 6-minute mark. iOS
 * WebKit (used by every iPhone browser, Chrome included) estimates the
 * duration of the progressive MP4s proxied from YouTube by bitrate instead of
 * reading the container, so it announced a ~4-minute song as ~6 minutes. Every
 * end-of-track check keyed off that value, so the element ran on emitting
 * silence until the invented end. Desktop parses the container correctly,
 * which is why it looked iPhone-exclusive.
 *
 * Run with:  npm run test:duration   (or npm test)
 *
 * Executes under Node's native TypeScript type-stripping — no runner, no
 * bundler. Hence the explicit `.ts` import specifier.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { trustedDuration } from '../src/lib/trustedDuration.ts'

test('the iOS over-estimate is rejected in favour of the stream length', () => {
  // Boston "Amanda": the served file is 257s; iOS announces roughly 6 minutes.
  assert.equal(trustedDuration(360, 257), 257)
})

test('a corroborating native duration is kept for sub-second precision', () => {
  // yt-dlp reports whole seconds; the container knows the exact tail.
  assert.equal(trustedDuration(256.92, 257), 256.92)
})

test('rounding-scale disagreement stays within tolerance', () => {
  assert.equal(trustedDuration(259, 257), 259)
})

test('a wildly short native duration is rejected too', () => {
  // The guard is symmetric: truncated metadata must not end the track early.
  assert.equal(trustedDuration(30, 257), 257)
})

test('Infinity (live/unknown stream) falls back to the stream length', () => {
  assert.equal(trustedDuration(Infinity, 257), 257)
})

test('NaN before metadata arrives falls back to the stream length', () => {
  assert.equal(trustedDuration(NaN, 257), 257)
})

test('without a stream length the native duration is used', () => {
  // Before stream-info resolves there is nothing better to go on.
  assert.equal(trustedDuration(257, 0), 257)
})

test('with neither source available the result is 0, never NaN', () => {
  // Callers gate on `> 0`; NaN would silently disable end-of-track detection.
  assert.equal(trustedDuration(NaN, 0), 0)
  assert.equal(trustedDuration(0, 0), 0)
})

test('short tracks use the absolute floor, not the percentage', () => {
  // 5% of 20s is 1s, which is tighter than encoder rounding; the 3s floor wins.
  assert.equal(trustedDuration(22, 20), 22)
  assert.equal(trustedDuration(40, 20), 20)
})

test('long tracks scale tolerance with length', () => {
  // 5% of 600s is 30s — a 20s disagreement on a 10-minute track is plausible.
  assert.equal(trustedDuration(620, 600), 620)
  assert.equal(trustedDuration(900, 600), 600)
})
