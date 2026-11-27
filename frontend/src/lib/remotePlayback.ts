/**
 * The maths behind controlling playback on another device.
 *
 * Kept pure and separate from the React context so the two things that are easy
 * to get subtly wrong — a clock that has to run between sparse samples, and
 * deciding when a sample is stale — can be tested directly.
 */
import type { RemoteDevice } from '@/api/devices'
import type { Track } from '@/types'

/** A point-in-time reading of what another device is doing. */
export interface RemoteSample {
  /** Position reported, in seconds. */
  position: number
  /** `performance.now()` when this reading was taken locally. */
  at: number
  playing: boolean
  duration: number
  trackId: string | null
  /**
   * Speed the local clock runs at, briefly, to close a small error.
   *
   * Playback itself is always 1x. This exists so a mirror can absorb drift
   * *continuously* instead of stepping: a clock that jumps is a clock that
   * scrolls the lyrics backwards. Returns to 1 once aligned.
   */
  rate?: number
}

/**
 * Where the remote track is *now*, given a reading from a moment ago.
 *
 * The other device only reports every few seconds, but the listener is looking
 * at a clock — so it has to keep running between readings. Extrapolating from
 * the last sample is exact while playback continues normally, and any drift is
 * erased by the next sample rather than accumulating.
 */
export function interpolatePosition(sample: RemoteSample, nowMs: number): number {
  if (!sample.playing) return clampPosition(sample.position, sample.duration)
  const elapsed = Math.max(0, (nowMs - sample.at) / 1000)
  return clampPosition(sample.position + elapsed * (sample.rate ?? 1), sample.duration)
}

function clampPosition(position: number, duration: number): number {
  const floored = Math.max(0, position)
  // A zero duration means "not known yet", not "zero-length track" — clamping
  // to it would peg the clock at 0:00 for the first second of every handoff.
  if (duration > 0) return Math.min(floored, duration)
  return floored
}

/**
 * Has the target executed the command we are optimistically showing?
 *
 * Comparing command ids rather than timestamps matters: the target heartbeats
 * on a timer as well as on demand, so a beat carrying pre-command state can
 * easily arrive *after* we sent it. Time-based staleness would accept that beat
 * and snap the UI backwards; the id cannot be fooled that way.
 */
export function isAcked(device: RemoteDevice | null, pendingId: number | null): boolean {
  if (pendingId == null) return true
  if (!device) return false
  return (device.last_command_id ?? 0) >= pendingId
}

/**
 * Rebuild a displayable track from what a device reports about itself.
 *
 * A controller that was reloaded has no local copy of the queue, so everything
 * on screen — art, title, duration — has to come from the peer's own report.
 */
export type ReportedTrack = Pick<
  RemoteDevice,
  'track_id' | 'track_title' | 'track_artist' | 'track_cover' | 'duration_sec'
>

export function remoteTrackFrom(device: ReportedTrack | null): Track | null {
  if (!device?.track_id || !device.track_title) return null
  return {
    id: device.track_id,
    title: device.track_title,
    artist: device.track_artist ?? '',
    cover: device.track_cover ?? null,
    cover_large: device.track_cover ?? null,
    duration: device.duration_sec || 0,
  }
}

/**
 * A device's reported position in seconds, at the best resolution it offers.
 *
 * Falls back to whole seconds for a device that has not reported milliseconds
 * yet — a session running an older build, or one that has registered but not
 * beaten since.
 */
export function devicePosition(device: RemoteDevice): number {
  const reported = device.position_ms > 0 ? device.position_ms / 1000 : device.position_sec
  // A device only reports when something changes, so this row may have been
  // written many seconds ago. A playing track has moved on by exactly that
  // much; without adding it back, a reader rewinds its clock to a moment that
  // has already passed every time it happens to re-read an old row.
  if (!device.is_playing) return reported
  return reported + (device.position_age_ms ?? 0) / 1000
}

/**
 * Has reality drifted away from what the last sample predicts?
 *
 * One predicate, two jobs. The playing device asks it about itself to decide
 * whether to report *now* instead of waiting for its timer — because a watcher
 * is extrapolating, and silence is only safe while the extrapolation stays
 * true. The watching device asks it about an incoming report to decide whether
 * to re-base its clock, so a snapshot triggered by some *other* device does not
 * rewind a running timer by a fraction of a second.
 *
 * Track changes, pausing and seeking all break the prediction instantly, and
 * those are exactly the moments the other screen must not lag behind.
 */
export function stateDiverged(
  last: RemoteSample | null,
  next: Omit<RemoteSample, 'at' | 'rate'>,
  nowMs: number,
  driftToleranceSec = 2,
): boolean {
  if (!last) return true
  if (last.trackId !== next.trackId) return true
  if (last.playing !== next.playing) return true
  if (last.duration !== next.duration) return true
  const expected = interpolatePosition({ ...last, duration: next.duration }, nowMs)
  return Math.abs(next.position - expected) > driftToleranceSec
}

/**
 * Fold a fresh report into the running clock without ever ticking backwards.
 *
 * This is clock discipline, and it exists because of a very visible bug: synced
 * lyrics scroll the active line into view, so a clock that steps back across a
 * line boundary scrolls up, then down, then up — the panel appears to bounce.
 * Nothing else on screen notices a 200ms correction; the lyrics notice all of
 * them.
 *
 * The rules, in order:
 *  - a different track, a different length, or a change in play state is a real
 *    event, so take the report as-is;
 *  - a large discrepancy is a seek on the other device — also take it as-is,
 *    including backwards, because that is what the listener just did;
 *  - a small forward correction is applied, since reports are always slightly
 *    older than the sound and catching up is what keeps the two in step;
 *  - a small *backward* correction is refused. The clock keeps running and the
 *    error is absorbed by the next report, rather than being paid for with a
 *    visible jump.
 */
export function reconcileSample(
  prev: RemoteSample | null,
  reported: Omit<RemoteSample, 'at' | 'rate'>,
  nowMs: number,
  stepSec = 3,
  slewHorizonSec = 4,
): RemoteSample {
  const snap = (): RemoteSample => ({ ...reported, at: nowMs, rate: 1 })
  if (!prev) return snap()
  if (
    prev.trackId !== reported.trackId ||
    prev.playing !== reported.playing ||
    prev.duration !== reported.duration
  ) {
    return snap()
  }

  const predicted = interpolatePosition({ ...prev, duration: reported.duration }, nowMs)
  const drift = reported.position - predicted

  // A large gap is a seek on the other device, not drift. Take it, backwards
  // included — that is what the listener just did.
  if (Math.abs(drift) > stepSec) return snap()

  // Close enough. Return to normal speed if we were still correcting.
  if (Math.abs(drift) < 0.02) {
    if ((prev.rate ?? 1) === 1) return prev
    return { ...reported, position: predicted, at: nowMs, rate: 1 }
  }

  // Absorb the error by running slightly fast or slow. The displayed position
  // is continuous across this — it starts from exactly where the clock already
  // was — so nothing on screen jumps, and it converges within the horizon.
  const rate = Math.max(0.85, Math.min(1.15, 1 + drift / slewHorizonSec))
  return { ...reported, position: predicted, at: nowMs, rate }
}

/**
 * Which queue to send when handing playback to another device.
 *
 * The local queue is only meaningful if it is the one actually playing. Once a
 * listener has been picking songs *remotely*, this session's queue is a
 * leftover from whatever it played last — sending it would silently rewind them
 * to an older list. In that case the honest answer is the single track we know
 * is playing right now.
 */
export function queueForHandoff(localQueue: Track[], anchor: Track): Track[] {
  if (localQueue.length && localQueue.some((t) => t.id === anchor.id)) {
    return localQueue
  }
  return [anchor]
}

/**
 * The slice of a queue worth sending to another device, and where to start in
 * it — returned together, because they are one answer.
 *
 * A handoff carries its queue in the request body, so a long playlist turns a
 * tap into a payload of hundreds of tracks that the receiver mostly discards.
 * Trimming to a window at the current track keeps it instant and still leaves
 * somewhere to go next.
 *
 * The two values come back as a pair on purpose. Returning only the slice
 * invites the caller to guess the index, and the guess that looks obvious —
 * "the window starts at the track, so send 0" — is wrong for any queue short
 * enough not to be trimmed. That mistake plays the *first* song in the list
 * instead of the one that was clicked, which is invisible in a long playlist
 * and immediate in a short one. Pairing them makes it unrepresentable.
 */
export function windowQueueAt<T>(
  queue: T[],
  index: number,
  max = 60,
): { queue: T[]; index: number } {
  const start = Math.max(0, Math.min(index, Math.max(0, queue.length - 1)))
  if (queue.length <= max) return { queue, index: start }
  return { queue: queue.slice(start, start + max), index: 0 }
}

/**
 * Index of the track to start on, given the queue actually being sent.
 *
 * Never returns -1: a queue whose anchor was dropped still has to start
 * somewhere, and the top is the only defensible choice.
 */
export function handoffIndex(queue: Track[], anchor: Track): number {
  return Math.max(0, queue.findIndex((t) => t.id === anchor.id))
}

/** What a session should be pointing at, given everything it can see. */
export type FollowDecision =
  | { action: 'keep' }
  | { action: 'point'; id: string; remember: boolean }
  | { action: 'release' }

export interface FollowInputs {
  /** Who this session is currently pointing at, if anyone. */
  targetId: string | null
  devices: RemoteDevice[]
  selfId: string
  /** The current target was adopted by mirroring rather than chosen. */
  autoFollow: boolean
  /**
   * The target was chosen moments ago and has not had time to start.
   *
   * This is load-bearing. A device that has just been handed the music is
   * online but has no track yet — it is still resolving the stream. Reading
   * that as "gone" is what made handing playback from a phone to a laptop leave
   * the phone pointing at nothing, controlling nothing, until the app was
   * relaunched.
   */
  settling: boolean
  /** This session has a track of its own loaded. */
  holdsLocalTrack: boolean
}

/**
 * Decide where playback control should point.
 *
 * One rule for every session, so there is a single place to reason about it:
 * whoever is not playing follows whoever is. The subtleties are all about
 * *when not to act* — during a handoff, and while a target is starting up.
 */
export function resolveFollowTarget({
  targetId,
  devices,
  selfId,
  autoFollow,
  settling,
  holdsLocalTrack,
}: FollowInputs): FollowDecision {
  const sounding = devices.filter(
    (d) => d.id !== selfId && d.online && d.is_playing && d.track_id,
  )
  // With two devices playing different things there is no "the" song to
  // follow, and guessing would be worse than staying put.
  const sole = sounding.length === 1 ? sounding[0] : null

  if (targetId) {
    const held = devices.find((d) => d.id === targetId)
    if (!held || !held.online) {
      if (settling) return { action: 'keep' }
      if (sole) return { action: 'point', id: sole.id, remember: !autoFollow }
      return { action: 'release' }
    }
    // It is the one making sound: exactly where we should be.
    if (held.is_playing) return { action: 'keep' }
    // Handed the music a moment ago — starting a stream takes a few seconds.
    if (settling) return { action: 'keep' }
    // Playback moved on to somewhere else; go with it.
    if (sole && sole.id !== targetId) {
      return { action: 'point', id: sole.id, remember: !autoFollow }
    }
    // A mirror of a device with nothing loaded has nothing to show. A device
    // the listener *chose* is kept even when idle — that is where their music
    // goes, and it is how they resume it.
    if (autoFollow && !held.track_id) return { action: 'release' }
    return { action: 'keep' }
  }

  // Nothing chosen. Mirror the account's playback, but never take the screen
  // away from something this session already has loaded.
  if (holdsLocalTrack || !sole) return { action: 'keep' }
  return { action: 'point', id: sole.id, remember: false }
}

/** What tapping a device in the picker does. See `resolvePick`. */
export type PickAction =
  | { kind: 'none' }
  /** Hand this device's own music (or what it knows of the remote's) over. */
  | { kind: 'transfer'; play?: boolean }
  /** Ask the device holding the music to hand it over — it has the real queue. */
  | { kind: 'relay'; holderId: string }
  /** The music is already there: control it. */
  | { kind: 'connect' }

export interface PickInputs {
  target: Pick<RemoteDevice, 'id' | 'online' | 'is_playing' | 'track_id'> | null
  /** The device this session controls, if any. */
  holder: Pick<RemoteDevice, 'id' | 'online' | 'track_id'> | null
  /** The holder was adopted by mirroring rather than chosen. */
  autoFollow: boolean
  local: { hasTrack: boolean; playing: boolean }
}

/**
 * Spotify Connect semantics: one session per account, and a tap moves it.
 * Ordered by where the music actually is, most certain first.
 */
export function resolvePick({ target, holder, autoFollow, local }: PickInputs): PickAction {
  if (!target || !target.online) return { kind: 'none' }
  if (holder?.id === target.id) return autoFollow ? { kind: 'connect' } : { kind: 'none' }
  // 1. Playing here.
  if (!holder && local.hasTrack && local.playing) return { kind: 'transfer' }
  // 2. Playing (or loaded) on the device this session controls.
  if (holder && holder.online && holder.track_id) return { kind: 'relay', holderId: holder.id }
  // 3. The tapped device is where the music is, or the only place any is.
  if (target.track_id && (target.is_playing || !local.hasTrack)) return { kind: 'connect' }
  // 4. Something paused here, or a holder that went away: send it and play.
  if (local.hasTrack || holder) return { kind: 'transfer', play: true }
  return { kind: 'connect' }
}

/**
 * What to do when a device did not act on a command in time.
 *
 *  - `none`: the listener has already moved on (controls something else now).
 *  - `banner`: the device is still making sound — iOS can keep audio running
 *    while it has frozen the page's script. Playing here too would put two
 *    songs in the room, so the listener decides, via "Play here".
 *  - `take-over`: nothing is sounding anywhere; play here now.
 *
 * `expectTrackId` names the song that device should be playing if it did act
 * (a handoff): sounding *that* means it did, and the ack is merely late.
 */
export function missedAckAction(
  peer: Pick<RemoteDevice, 'is_playing' | 'track_id'> | null,
  stillControlling: boolean,
  expectTrackId?: string | null,
): 'none' | 'banner' | 'take-over' {
  if (!stillControlling) return 'none'
  if (peer?.is_playing) {
    if (expectTrackId && peer.track_id === expectTrackId) return 'none'
    return 'banner'
  }
  return 'take-over'
}

/** A command that expired before this device could act on it (it was asleep). */
export function commandExpired(
  expiresAtMs: number | null | undefined,
  nowMs: number,
  skewMs = 5_000,
): boolean {
  return typeof expiresAtMs === 'number' && nowMs > expiresAtMs + skewMs
}

/** What a controller is showing ahead of the target's confirmation. */
export interface PendingChange {
  sample: RemoteSample
  /** Set when the command also changes *what* is playing. */
  track?: Track | null
  ackId: number | null
  deadline: number
}

/**
 * The song a controller has just asked its target to play, while the target
 * has not confirmed it yet.
 *
 * In that window the target's own report still names the song it was playing
 * before. Anything that hands playback on (picking another device in the
 * picker) has to start from the song the listener chose, or it hands over the
 * old one: pick a song, switch devices a second later, and the previous song
 * comes back.
 */
export function pendingChoice(
  pending: PendingChange | null,
  peer: RemoteDevice | null,
  nowMs: number,
): { track: Track; sample: RemoteSample } | null {
  if (!pending?.track || nowMs >= pending.deadline) return null
  if (pending.ackId !== null && isAcked(peer, pending.ackId)) return null
  return { track: pending.track, sample: pending.sample }
}

/**
 * Commands in one delivery that a later one in the same delivery makes moot.
 *
 * A phone that was busy (or had the app in the background) can pick up several
 * commands at once. Running each `transfer` in turn loads every song in the
 * batch one after another, and on iOS a burst of loads is what leaves the
 * element stuck with nothing playing. Only the newest transfer matters; skips
 * and seeks queued before it applied to a song that is about to be replaced.
 */
export function supersededCommands(
  commands: ReadonlyArray<{ id: number; command: string }>,
): Set<number> {
  const moot = new Set<number>()
  // Walk back from the newest. A yield is a barrier: it hands on whatever is
  // playing at that point, so nothing before it is replaced by what follows.
  let transferAhead = false
  for (let i = commands.length - 1; i >= 0; i--) {
    const c = commands[i]
    if (c.command === 'yield') {
      transferAhead = false
      continue
    }
    if (transferAhead && SUPERSEDABLE.has(c.command)) moot.add(c.id)
    if (c.command === 'transfer') transferAhead = true
  }
  return moot
}

const SUPERSEDABLE = new Set(['transfer', 'next', 'prev', 'seek', 'play'])

/** How long a repeat of the same start counts as the same start. */
export const ECHO_TRANSFER_MS = 4_000

/**
 * A transfer asking for the song this device started from the top moments
 * ago: a double-click on the controller, or two controllers asking for the
 * same thing. Reloading would restart the stream it is still opening, which is
 * what made a chosen song stall instead of playing.
 */
export function isEchoTransfer(
  last: { trackId: string; at: number } | null,
  trackId: string | null | undefined,
  position: number,
  nowMs: number,
  windowMs = ECHO_TRANSFER_MS,
): boolean {
  if (!last || !trackId || last.trackId !== trackId) return false
  if (position > 2) return false
  return nowMs - last.at < windowMs
}

/**
 * Should a device asked to yield pass the request on to the device it controls?
 *
 * Only when that device is a third one, online and actually playing, and this
 * one is silent: then the music really is there. In every other case (the one
 * asking is the device this one thinks holds the music, or the holder is
 * gone or idle) relaying would send the request in a circle with nobody
 * answering. The device answers with what it has instead.
 */
export function shouldRelayYield(
  holder: Pick<RemoteDevice, 'id' | 'online' | 'is_playing' | 'track_id'> | null,
  requesterId: string,
  playingHere: boolean,
): boolean {
  if (!holder || playingHere) return false
  if (holder.id === requesterId) return false
  return holder.online && holder.is_playing && !!holder.track_id
}
