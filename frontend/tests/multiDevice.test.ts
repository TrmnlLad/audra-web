/**
 * Tests for several devices driving one account's playback at once.
 *
 * Reported from a real session: a listener switched songs on an iPhone, a
 * Windows PC and a Mac in turn, and the song they picked would not play;
 * the previous one came back instead. The server log showed the pieces:
 * double-clicks sent as two handoffs, so the phone opened the same stream
 * twice within 90 ms; a device switch moments after a pick, which handed over
 * the target's stale report (the old song); and a yield answered with the
 * yielding device's own leftover track.
 *
 * Run with:  node --test tests/multiDevice.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isEchoTransfer,
  pendingChoice,
  shouldRelayYield,
  supersededCommands,
  type PendingChange,
} from '../src/lib/remotePlayback.ts'
import { isRepeatPlay, REPEAT_PLAY_MS } from '../src/lib/playIntent.ts'
import type { RemoteDevice } from '../src/api/devices.ts'
import type { Track } from '../src/types/index.ts'

const track = (id: string): Track => ({
  id,
  title: id,
  artist: 'The Police',
  cover: null,
  cover_large: null,
  duration: 250,
})

const device = (over: Partial<RemoteDevice> = {}): RemoteDevice => ({
  id: 'iphone',
  name: 'iPhone',
  kind: 'phone',
  online: true,
  is_playing: true,
  track_id: 'every-breath',
  track_title: 'Every Breath You Take',
  track_artist: 'The Police',
  track_cover: null,
  position_sec: 40,
  duration_sec: 253,
  volume: 100,
  last_command_id: 10,
  position_ms: 40_000,
  position_age_ms: 0,
  ...over,
})

const pending = (over: Partial<PendingChange> = {}): PendingChange => ({
  sample: { position: 0, at: 1_000, playing: true, duration: 250, trackId: 'bottle' },
  track: track('bottle'),
  ackId: 11,
  deadline: 9_000,
  ...over,
})

const cmds = (...names: string[]) => names.map((command, i) => ({ id: i + 1, command }))

// ── Double-click is one request ─────────────────────────────────────────

test('a second request for the same song right away is a repeat', () => {
  assert.equal(isRepeatPlay({ id: 'a', at: 1_000 }, 'a', 1_000 + 90), true)
})

test('the same song asked for again later is a real request', () => {
  assert.equal(isRepeatPlay({ id: 'a', at: 1_000 }, 'a', 1_000 + REPEAT_PLAY_MS), false)
})

test('a different song is never held back, however fast', () => {
  assert.equal(isRepeatPlay({ id: 'a', at: 1_000 }, 'b', 1_001), false)
  assert.equal(isRepeatPlay(null, 'a', 1_001), false)
})

// ── Handing over the song just picked, not the stale report ──────────────

test('an unconfirmed pick is what gets handed on', () => {
  const choice = pendingChoice(pending(), device({ last_command_id: 10 }), 2_000)
  assert.equal(choice?.track.id, 'bottle')
})

test('once the target confirms, its own report is the truth again', () => {
  assert.equal(pendingChoice(pending(), device({ last_command_id: 11 }), 2_000), null)
})

test('a pick that never landed stops counting at its deadline', () => {
  assert.equal(pendingChoice(pending(), device(), 9_000), null)
})

test('a pending pause or seek changes no song', () => {
  assert.equal(pendingChoice(pending({ track: undefined }), device(), 2_000), null)
})

test('a relayed pick with no ack id holds until its deadline', () => {
  const choice = pendingChoice(pending({ ackId: null }), device({ last_command_id: 99 }), 2_000)
  assert.equal(choice?.track.id, 'bottle')
})

// ── One delivery, many commands ─────────────────────────────────────────

test('only the newest transfer in a delivery is played', () => {
  assert.deepEqual([...supersededCommands(cmds('transfer', 'transfer', 'transfer'))], [2, 1])
})

test('skips and seeks before a transfer are moot; volume is not', () => {
  const moot = supersededCommands(cmds('next', 'seek', 'volume', 'transfer'))
  assert.deepEqual([...moot].sort(), [1, 2])
})

test('commands after the newest transfer all run', () => {
  assert.equal(supersededCommands(cmds('transfer', 'pause', 'seek')).size, 0)
})

test('a yield is a barrier: what came before it is not replaced', () => {
  // transfer, yield, transfer: the first is handed on by the yield.
  assert.equal(supersededCommands(cmds('transfer', 'yield', 'transfer')).size, 0)
})

test('nothing is moot without a transfer', () => {
  assert.equal(supersededCommands(cmds('next', 'next', 'prev')).size, 0)
})

// ── The same start, asked for twice ─────────────────────────────────────

test('the same song from the top moments later is an echo', () => {
  assert.equal(isEchoTransfer({ trackId: 'a', at: 1_000 }, 'a', 0, 1_090), true)
})

test('a handoff that resumes mid-song is never an echo', () => {
  assert.equal(isEchoTransfer({ trackId: 'a', at: 1_000 }, 'a', 95, 1_090), false)
})

test('a different song, or the same one much later, is not an echo', () => {
  assert.equal(isEchoTransfer({ trackId: 'a', at: 1_000 }, 'b', 0, 1_090), false)
  assert.equal(isEchoTransfer({ trackId: 'a', at: 1_000 }, 'a', 0, 6_000), false)
  assert.equal(isEchoTransfer(null, 'a', 0, 1_090), false)
})

// ── Yield: answer it, never bounce it back ──────────────────────────────
// From the log after #11: the Mac asked the iPhone for the music and the
// iPhone, believing the Mac held it, relayed the request back; then the
// iPhone asked the Mac four times and the Mac did the same. Nobody answered.

const holder = (over: Partial<RemoteDevice> = {}) =>
  device({ id: 'winpc', online: true, is_playing: true, track_id: 'x', ...over })

test('a yield from the device this one thinks holds the music is answered, not relayed', () => {
  assert.equal(shouldRelayYield(holder({ id: 'mac' }), 'mac', false), false)
})

test('a yield is passed on when a third device really is playing', () => {
  assert.equal(shouldRelayYield(holder(), 'mac', false), true)
})

test('an idle, gone or empty holder is not relayed to', () => {
  assert.equal(shouldRelayYield(holder({ is_playing: false }), 'mac', false), false)
  assert.equal(shouldRelayYield(holder({ online: false }), 'mac', false), false)
  assert.equal(shouldRelayYield(holder({ track_id: null }), 'mac', false), false)
  assert.equal(shouldRelayYield(null, 'mac', false), false)
})

test('a device playing the music itself answers the yield itself', () => {
  assert.equal(shouldRelayYield(holder(), 'mac', true), false)
})
