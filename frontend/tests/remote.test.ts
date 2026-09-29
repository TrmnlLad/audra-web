/**
 * Tests for controlling playback on another device.
 *
 * Two things here are easy to get subtly wrong and impossible to notice until
 * a listener is staring at the screen:
 *
 *   1. The clock. The playing device reports every few seconds, but the
 *      controller shows a running timer — so the position between reports is
 *      extrapolated. Get the clamping wrong and the timer freezes at 0:00 or
 *      runs past the end of the song.
 *
 *   2. Staleness. The controller shows a pause the instant it is tapped, then
 *      has to decide which incoming reports to believe. The playing device
 *      also beats on a timer, so a report carrying pre-pause state can arrive
 *      *after* the command was sent — accept it and the UI visibly snaps back
 *      to playing for a beat.
 *
 * Run with:  node --test tests/remote.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  devicePosition,
  handoffIndex,
  interpolatePosition,
  isAcked,
  queueForHandoff,
  reconcileSample,
  remoteTrackFrom,
  resolveFollowTarget,
  resolvePick,
  missedAckAction,
  commandExpired,
  stateDiverged,
  type RemoteSample,
  windowQueueAt,
} from '../src/lib/remotePlayback.ts'
import type { Track } from '../src/types/index.ts'
import type { RemoteDevice } from '../src/api/devices.ts'
import { shouldReload } from '../src/lib/appUpdate.ts'

const sample = (over: Partial<RemoteSample> = {}): RemoteSample => ({
  position: 30,
  at: 1_000,
  playing: true,
  duration: 200,
  trackId: 'spotify:a',
  ...over,
})

const device = (over: Partial<RemoteDevice> = {}): RemoteDevice => ({
  id: 'mac',
  name: 'Mac',
  kind: 'laptop',
  online: true,
  is_playing: true,
  track_id: 'spotify:a',
  track_title: 'Amanda',
  track_artist: 'Boston',
  track_cover: 'https://example.test/a.jpg',
  position_sec: 30,
  position_ms: 30_000,
  position_age_ms: 0,
  duration_sec: 200,
  volume: 80,
  last_command_id: 0,
  ...over,
})

// ── The running clock ──────────────────────────────────────────────────────

test('a playing track advances in real time between reports', () => {
  assert.equal(interpolatePosition(sample(), 4_000), 33)
})

test('a paused track does not advance', () => {
  assert.equal(interpolatePosition(sample({ playing: false }), 60_000), 30)
})

test('the clock never runs past the end of the song', () => {
  assert.equal(interpolatePosition(sample({ position: 195 }), 60_000), 200)
})

test('an unknown duration does not peg the clock at zero', () => {
  // duration 0 means "not reported yet", not "zero-length track" — clamping to
  // it would freeze the timer for the first second of every handoff.
  assert.equal(interpolatePosition(sample({ duration: 0 }), 6_000), 35)
})

test('a report from the future cannot rewind the clock', () => {
  assert.equal(interpolatePosition(sample(), 500), 30)
})

// ── Optimistic state and acknowledgement ───────────────────────────────────

test('with nothing pending, any report is accepted', () => {
  assert.equal(isAcked(device(), null), true)
})

test('a report predating our command is rejected', () => {
  // The exact bug this guards: the target beat on its timer just after we sent
  // command 7, still reporting is_playing. Accepting it un-pauses the UI.
  assert.equal(isAcked(device({ last_command_id: 6 }), 7), false)
})

test('a report carrying our command id is accepted', () => {
  assert.equal(isAcked(device({ last_command_id: 7 }), 7), true)
})

test('a later command id still acknowledges an earlier one', () => {
  assert.equal(isAcked(device({ last_command_id: 9 }), 7), true)
})

test('a vanished device never acknowledges', () => {
  assert.equal(isAcked(null, 7), false)
})

// ── Divergence: when to report, and when to re-base ────────────────────────

test('having never reported, report now', () => {
  assert.equal(stateDiverged(null, { position: 0, playing: false, duration: 0, trackId: null }, 0), true)
})

test('a track change diverges', () => {
  const next = { position: 0, playing: true, duration: 180, trackId: 'spotify:b' }
  assert.equal(stateDiverged(sample(), next, 1_000), true)
})

test('a pause diverges', () => {
  const next = { position: 30, playing: false, duration: 200, trackId: 'spotify:a' }
  assert.equal(stateDiverged(sample(), next, 1_000), true)
})

test('a seek diverges', () => {
  const next = { position: 120, playing: true, duration: 200, trackId: 'spotify:a' }
  assert.equal(stateDiverged(sample(), next, 2_000), true)
})

test('ordinary playback does not diverge', () => {
  // Three seconds later, three seconds further in: exactly what was predicted,
  // so neither device needs to say or do anything.
  const next = { position: 33, playing: true, duration: 200, trackId: 'spotify:a' }
  assert.equal(stateDiverged(sample(), next, 4_000), false)
})

test('drift under tolerance does not diverge', () => {
  const next = { position: 34, playing: true, duration: 200, trackId: 'spotify:a' }
  assert.equal(stateDiverged(sample(), next, 4_000), false)
})

// ── Rebuilding a track from a peer's report ────────────────────────────────

test('a reported track is renderable after a reload', () => {
  const track = remoteTrackFrom(device())
  assert.equal(track?.id, 'spotify:a')
  assert.equal(track?.title, 'Amanda')
  assert.equal(track?.duration, 200)
  // Both sizes point at the one URL the peer sent, so `trackCover` resolves.
  assert.equal(track?.cover_large, 'https://example.test/a.jpg')
})

test('a device playing nothing yields no track', () => {
  assert.equal(remoteTrackFrom(device({ track_id: null, track_title: null })), null)
  assert.equal(remoteTrackFrom(null), null)
})

// ── Choosing what to hand over ─────────────────────────────────────────────

const track = (id: string): Track => ({ id, title: id, artist: 'A', duration: 100 })

test('a queue that contains the playing track is sent whole', () => {
  const q = [track('a'), track('b'), track('c')]
  assert.deepEqual(queueForHandoff(q, track('b')), q)
  assert.equal(handoffIndex(q, track('b')), 1)
})

test('a queue that does not contain the playing track is not sent', () => {
  // The listener has been picking songs on the other device, so this session's
  // queue is a leftover. Sending it would rewind them to an older list.
  const stale = [track('x'), track('y')]
  assert.deepEqual(queueForHandoff(stale, track('now')), [track('now')])
  assert.equal(handoffIndex([track('now')], track('now')), 0)
})

test('an empty local queue falls back to the playing track', () => {
  assert.deepEqual(queueForHandoff([], track('now')), [track('now')])
})

test('a missing anchor still starts somewhere', () => {
  assert.equal(handoffIndex([track('a'), track('b')], track('gone')), 0)
})

// ── Reported position resolution ───────────────────────────────────────────

test('millisecond precision is used when reported', () => {
  // Whole seconds are enough for a progress bar but not for synced lyrics: a
  // half-second of rounding highlights the wrong line on the mirroring screen.
  assert.equal(
    devicePosition(device({ position_sec: 30, position_ms: 30_499, position_age_ms: 0 })),
    30.499,
  )
})

test('a device that reports no milliseconds falls back to seconds', () => {
  assert.equal(devicePosition(device({ position_sec: 30, position_ms: 0 })), 30)
})

test('a stale report is advanced to now', () => {
  // The bug this fixes: a watcher re-reading a 12s-old row would rebase its
  // clock 12 seconds into the past and drag the lyrics back with it.
  assert.equal(
    devicePosition(device({ position_ms: 30_000, position_age_ms: 12_000 })),
    42,
  )
})

test('a paused device is not advanced', () => {
  assert.equal(
    devicePosition(
      device({ is_playing: false, position_ms: 30_000, position_age_ms: 12_000 }),
    ),
    30,
  )
})

// ── Staying on the current build ───────────────────────────────────────────
//
// A tab left open never navigates, so it keeps running the JS it loaded with.
// After a deploy that looks exactly like a device-specific bug: two sessions on
// one account behaving differently because one is running an older app. These
// guards exist so fixing that can never turn into a reload loop, which would be
// a far worse failure than a stale tab.

test('a newer deployed build triggers a reload', () => {
  assert.equal(shouldReload('old', 'new', false), true)
})

test('the same build does not', () => {
  assert.equal(shouldReload('same', 'same', false), false)
})

test('an unreachable stamp does not', () => {
  assert.equal(shouldReload('old', null, false), false)
})

test('an unstamped build (dev) does not', () => {
  assert.equal(shouldReload('', 'new', false), false)
})

test('playing audio defers the reload', () => {
  // Interrupting a song to apply an update is worse than the stale code.
  assert.equal(shouldReload('old', 'new', true), false)
})

test('a build already reloaded for is never retried', () => {
  // Costs exactly one reload if the stamp somehow stays mismatched.
  assert.equal(shouldReload('old', 'new', false, 'new'), false)
  assert.equal(shouldReload('old', 'newer', false, 'new'), true)
})

// ── Clock discipline ───────────────────────────────────────────────────────
//
// Synced lyrics scroll the active line into view, so a clock that steps
// backwards across a line boundary makes the panel scroll up, then down, then
// up. Nothing else on screen notices a 200ms correction; the lyrics notice all
// of them.

const reported = (over: Partial<Omit<RemoteSample, 'at'>> = {}) => ({
  position: 30,
  playing: true,
  duration: 200,
  trackId: 'spotify:a',
  ...over,
})

test('the first report is taken as-is', () => {
  assert.equal(reconcileSample(null, reported(), 1_000).position, 30)
})

test('a new track is taken as-is', () => {
  const next = reconcileSample(sample(), reported({ position: 0, trackId: 'spotify:b' }), 5_000)
  assert.equal(next.position, 0)
  assert.equal(next.trackId, 'spotify:b')
})

test('a pause is taken as-is', () => {
  const next = reconcileSample(sample(), reported({ position: 34, playing: false }), 5_000)
  assert.equal(next.playing, false)
})

test('a seek backwards on the other device is honoured', () => {
  // A big jump is a real action, not drift — refusing it would strand the
  // listener's own seek.
  const next = reconcileSample(sample(), reported({ position: 10 }), 5_000)
  assert.equal(next.position, 10)
})

test('a small correction never makes the clock jump', () => {
  // Continuity is the whole point: a step across a lyric boundary scrolls the
  // panel, so corrections are absorbed by speed, not by position.
  const prev = sample()
  const before = interpolatePosition(prev, 5_000)
  const next = reconcileSample(prev, reported({ position: 34.4 }), 5_000)
  assert.ok(Math.abs(interpolatePosition(next, 5_000) - before) < 1e-9)
})

test('a small correction converges within the slew horizon', () => {
  // Four seconds on, the mirror should be reading what the source will read.
  const next = reconcileSample(sample(), reported({ position: 34.4 }), 5_000)
  assert.ok(Math.abs(interpolatePosition(next, 9_000) - 38.4) < 0.05)
})

test('a backward correction is absorbed without going backwards', () => {
  // The exact bug: stepping back here rewinds the highlight a line and bounces
  // the panel. Running slow gets to the same place with nothing visible.
  const prev = sample()
  const next = reconcileSample(prev, reported({ position: 33.6 }), 5_000)
  const start = interpolatePosition(next, 5_000)
  assert.ok(Math.abs(start - 34) < 1e-9)
  for (let t = 5_000; t <= 9_000; t += 250) {
    assert.ok(interpolatePosition(next, t) >= interpolatePosition(next, t - 250))
  }
  assert.ok(Math.abs(interpolatePosition(next, 9_000) - 37.6) < 0.05)
})

test('the clock returns to normal speed once aligned', () => {
  const slewing = reconcileSample(sample(), reported({ position: 33.6 }), 5_000)
  assert.notEqual(slewing.rate, 1)
  const aligned = reconcileSample(slewing, reported({ position: 37.6 }), 9_000)
  assert.equal(aligned.rate, 1)
})

test('correcting never freezes or reverses the clock', () => {
  const next = reconcileSample(sample(), reported({ position: 33.6 }), 5_000)
  assert.ok(interpolatePosition(next, 9_000) > interpolatePosition(next, 5_000))
})

// ── Where control should point ─────────────────────────────────────────────
//
// One rule for every session: whoever is not playing follows whoever is. The
// hard part is knowing when *not* to act — during a handoff, and while a target
// is still starting up.

const follow = (over: Partial<Parameters<typeof resolveFollowTarget>[0]> = {}) =>
  resolveFollowTarget({
    targetId: null,
    devices: [],
    selfId: 'me',
    autoFollow: false,
    settling: false,
    holdsLocalTrack: false,
    ...over,
  })

const idle = (id: string, over: Partial<RemoteDevice> = {}) =>
  device({ id, name: id, is_playing: false, track_id: null, track_title: null, ...over })

test('a target that was just handed the music is not abandoned', () => {
  // The regression this exists for: transferring from a playing phone to a
  // laptop left the phone pointing at nothing. The laptop was online but had no
  // track yet — it was still resolving the stream — and that read as "gone", so
  // the phone released it instantly and sat there controlling nothing until the
  // app was relaunched.
  const mac = idle('mac')
  assert.deepEqual(
    follow({ targetId: 'mac', devices: [mac], settling: true, holdsLocalTrack: true }),
    { action: 'keep' },
  )
})

test('a target that never starts is eventually let go', () => {
  const mac = idle('mac')
  assert.deepEqual(
    follow({ targetId: 'mac', devices: [mac], autoFollow: true, settling: false }),
    { action: 'release' },
  )
})

test('a chosen target that is merely idle is kept', () => {
  // The listener picked it; it is where their music goes and how they resume.
  assert.deepEqual(
    follow({ targetId: 'mac', devices: [idle('mac')], autoFollow: false }),
    { action: 'keep' },
  )
})

test('the device making sound is kept', () => {
  assert.deepEqual(
    follow({ targetId: 'mac', devices: [device({ id: 'mac' })] }),
    { action: 'keep' },
  )
})

test('control follows the music when playback moves on', () => {
  // A device that hands playback away goes silent while still holding its
  // track; staying on it would show a stopped player next to a playing room.
  const mac = idle('mac', { track_id: 't1', track_title: 'Song' })
  const phone = device({ id: 'phone' })
  assert.deepEqual(follow({ targetId: 'mac', devices: [mac, phone] }), {
    action: 'point',
    id: 'phone',
    remember: true,
  })
})

test('a mirrored target is followed without being remembered', () => {
  const mac = idle('mac', { track_id: 't1' })
  const phone = device({ id: 'phone' })
  assert.deepEqual(
    follow({ targetId: 'mac', devices: [mac, phone], autoFollow: true }),
    { action: 'point', id: 'phone', remember: false },
  )
})

test('an offline target is replaced by whatever is playing', () => {
  const mac = idle('mac', { online: false })
  const phone = device({ id: 'phone' })
  assert.deepEqual(follow({ targetId: 'mac', devices: [mac, phone] }), {
    action: 'point',
    id: 'phone',
    remember: true,
  })
})

test('an offline target with nothing else playing is released', () => {
  assert.deepEqual(follow({ targetId: 'mac', devices: [idle('mac', { online: false })] }), {
    action: 'release',
  })
})

test('an idle session adopts the one device playing', () => {
  assert.deepEqual(follow({ devices: [device({ id: 'mac' })] }), {
    action: 'point',
    id: 'mac',
    remember: false,
  })
})

test('a session with its own track loaded is left alone', () => {
  assert.deepEqual(
    follow({ devices: [device({ id: 'mac' })], holdsLocalTrack: true }),
    { action: 'keep' },
  )
})

test('two devices playing different things is not guessed at', () => {
  assert.deepEqual(
    follow({ devices: [device({ id: 'mac' }), device({ id: 'win', track_id: 't2' })] }),
    { action: 'keep' },
  )
})

test('this device is never followed', () => {
  assert.deepEqual(follow({ devices: [device({ id: 'me' })] }), { action: 'keep' })
})

// ── What a handoff actually sends ──────────────────────────────────────────

test('the clicked track is what starts, whatever the queue length', () => {
  // The regression this exists for: the window was returned without its index,
  // and the caller sent 0. For any queue short enough not to be trimmed that
  // plays the *first* song in the list instead of the one that was clicked —
  // invisible in a long playlist, immediate in "recently played".
  for (const size of [1, 2, 5, 20, 59, 60, 61, 200, 500]) {
    const q = Array.from({ length: size }, (_, i) => track(`t${i}`))
    const positions = [...new Set([0, 1, Math.floor(size / 2), size - 1])].filter(
      (i) => i >= 0 && i < size,
    )
    for (const i of positions) {
      const sent = windowQueueAt(q, i, 60)
      assert.equal(
        sent.queue[sent.index]?.id,
        q[i].id,
        `size=${size} index=${i} started the wrong track`,
      )
    }
  }
})

test('a short queue is sent whole, starting where it was clicked', () => {
  const q = Array.from({ length: 10 }, (_, i) => track(`t${i}`))
  const sent = windowQueueAt(q, 3, 60)
  assert.equal(sent.queue.length, 10)
  assert.equal(sent.index, 3)
})

test('a long queue is trimmed to a window at the current track', () => {
  // The queue travels in the request body, so a 500-track playlist turns a tap
  // into a payload the receiver mostly discards — felt as a lag on the tap.
  const q = Array.from({ length: 500 }, (_, i) => track(`t${i}`))
  const sent = windowQueueAt(q, 120, 60)
  assert.equal(sent.queue.length, 60)
  assert.equal(sent.queue[sent.index].id, 't120')
  assert.equal(sent.index, 0)
})

test('a window near the end keeps everything that is left', () => {
  const q = Array.from({ length: 500 }, (_, i) => track(`t${i}`))
  const sent = windowQueueAt(q, 480, 60)
  assert.equal(sent.queue.length, 20)
  assert.equal(sent.queue[sent.index].id, 't480')
})

test('an out-of-range index cannot start nothing', () => {
  const q = Array.from({ length: 5 }, (_, i) => track(`t${i}`))
  assert.equal(windowQueueAt(q, 99, 60).queue[windowQueueAt(q, 99, 60).index].id, 't4')
  assert.equal(windowQueueAt(q, -3, 60).index, 0)
  assert.deepEqual(windowQueueAt([], 0, 60), { queue: [], index: 0 })
})

test('a mirrored track exposes the fields the UI links from', () => {
  // Missing artist_id here is what silently killed the artist link on the
  // player: `current.artist_id && open(...)` short-circuits to nothing.
  const minimal = remoteTrackFrom(device())
  assert.equal(minimal?.artist_id, undefined)
  // Which is why the mirrored track is hydrated from the catalog by id; this
  // fallback is only what shows before that lookup returns.
  assert.equal(minimal?.title, 'Amanda')
})

// ── Picking a device (Spotify Connect semantics) ─────────────────────────────

const mac = { id: 'mac', online: true, is_playing: true, track_id: 't1' }
const idlePc = { id: 'pc', online: true, is_playing: false, track_id: null }

test('pick: a phone with nothing loaded connects to the Mac that is playing', () => {
  // The reported bug: this row used to be disabled ("play something first").
  const action = resolvePick({ target: mac, holder: null, autoFollow: false, local: { hasTrack: false, playing: false } })
  assert.deepEqual(action, { kind: 'connect' })
})

test('pick: a paused song here does not overwrite the song playing on the Mac', () => {
  const action = resolvePick({ target: mac, holder: null, autoFollow: false, local: { hasTrack: true, playing: false } })
  assert.deepEqual(action, { kind: 'connect' })
})

test('pick: music playing here is handed over', () => {
  const action = resolvePick({ target: mac, holder: null, autoFollow: false, local: { hasTrack: true, playing: true } })
  assert.deepEqual(action, { kind: 'transfer' })
})

test('pick: music on a controlled device is relayed from that device, with its queue', () => {
  const action = resolvePick({ target: idlePc, holder: { id: 'mac', online: true, track_id: 't1' }, autoFollow: false, local: { hasTrack: false, playing: false } })
  assert.deepEqual(action, { kind: 'relay', holderId: 'mac' })
})

test('pick: a paused song here is sent to an idle device and started', () => {
  const action = resolvePick({ target: idlePc, holder: null, autoFollow: false, local: { hasTrack: true, playing: false } })
  assert.deepEqual(action, { kind: 'transfer', play: true })
})

test('pick: a holder that went offline falls back to handing over what we know', () => {
  const action = resolvePick({ target: idlePc, holder: { id: 'gone', online: false, track_id: 't1' }, autoFollow: false, local: { hasTrack: false, playing: false } })
  assert.deepEqual(action, { kind: 'transfer', play: true })
})

test('pick: tapping the device already chosen does nothing; a mirrored one is adopted', () => {
  const holder = { id: 'mac', online: true, track_id: 't1' }
  const local = { hasTrack: false, playing: false }
  assert.deepEqual(resolvePick({ target: mac, holder, autoFollow: false, local }), { kind: 'none' })
  assert.deepEqual(resolvePick({ target: mac, holder, autoFollow: true, local }), { kind: 'connect' })
})

test('pick: an offline or unknown device is never acted on', () => {
  const local = { hasTrack: true, playing: true }
  assert.deepEqual(resolvePick({ target: { ...mac, online: false }, holder: null, autoFollow: false, local }), { kind: 'none' })
  assert.deepEqual(resolvePick({ target: null, holder: null, autoFollow: false, local }), { kind: 'none' })
})

// ── A device that does not answer (asleep iPhone) ───────────────────────────

test('missed ack: nothing sounding anywhere → play here now', () => {
  assert.equal(missedAckAction({ is_playing: false, track_id: 'old' }, true, 'new'), 'take-over')
  assert.equal(missedAckAction(null, true, 'new'), 'take-over')
})

test('missed ack: the phone is still sounding the old song → ask, never double-play', () => {
  assert.equal(missedAckAction({ is_playing: true, track_id: 'old' }, true, 'new'), 'banner')
})

test('missed ack: it is playing the requested song → the ack was just late', () => {
  assert.equal(missedAckAction({ is_playing: true, track_id: 'new' }, true, 'new'), 'none')
})

test('missed ack: the listener already moved on → leave it', () => {
  assert.equal(missedAckAction({ is_playing: false, track_id: null }, false, 'new'), 'none')
})

test('a command delivered to a phone that slept past its expiry is not run', () => {
  const now = 1_000_000
  assert.equal(commandExpired(now - 60_000, now), true)
  assert.equal(commandExpired(now - 1_000, now), false) // within clock-skew allowance
  assert.equal(commandExpired(now + 60_000, now), false)
  assert.equal(commandExpired(null, now), false) // older server: no expiry, run it
})

// ── Version-addressed stream URLs (version-picker loop, 2026-09-28) ─────────

test('each version of a song has its own stream URL', async () => {
  const { streamUrl, rememberStreamVersion, forgetStreamVersion } = await import('../src/lib/streamUrl.ts')
  const t = 'spotify:7BqBn9nzAq8spo5e7cZ0dJ'
  forgetStreamVersion(t)
  const unversioned = streamUrl(t, 16)
  assert.equal(unversioned, '/api/stream/spotify%3A7BqBn9nzAq8spo5e7cZ0dJ?profile_id=16')
  rememberStreamVersion(t, 'LjhCEhWiKXk')
  const oldVersion = streamUrl(t, 16)
  rememberStreamVersion(t, 'u7XjPmN-tHw') // the listener picked another version
  const newVersion = streamUrl(t, 16)
  assert.notEqual(oldVersion, newVersion)
  assert.notEqual(unversioned, newVersion)
  assert.match(newVersion, /[?&]v=u7XjPmN-tHw(&|$)/)
  assert.equal(streamUrl(t, 16, null), unversioned) // explicit unversioned
  forgetStreamVersion(t)
  assert.equal(streamUrl(t, 16), unversioned)
})
