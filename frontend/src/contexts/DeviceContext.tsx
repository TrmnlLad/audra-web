import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { DeviceCommand, DeviceCommandName, HeartbeatParams, RemoteDevice } from '@/api/devices'
import {
  cancelDeviceCommands,
  heartbeat as sendHeartbeat,
  heartbeatBeacon,
  isUnregistered,
  pollDeviceCommands,
  sendDeviceCommand,
  watchDevices,
} from '@/api/devices'
import { usePlayer } from '@/contexts/PlayerContext'
import { onTrackEnded } from '@/lib/playbackEvents'
import {
  detectDeviceKind,
  getDeviceId,
  getDeviceName,
  holdDeviceLease,
  setDeviceName as persistDeviceName,
} from '@/lib/deviceIdentity'
import {
  devicePosition,
  handoffIndex,
  interpolatePosition,
  isAcked,
  queueForHandoff,
  reconcileSample,
  resolveFollowTarget,
  windowQueueAt,
  remoteTrackFrom,
  resolvePick,
  missedAckAction,
  commandExpired,
  stateDiverged,
  pendingChoice,
  supersededCommands,
  isEchoTransfer,
  shouldRelayYield,
  type PendingChange,
  type RemoteSample,
} from '@/lib/remotePlayback'
import { reportUpNext, upNextSignature } from '@/lib/playQueue'
import { fetchTrack } from '@/api/catalog'
import type { Track } from '@/types'

/**
 * How long a controller waits for the device it commanded to confirm it acted.
 *
 * A healthy device executes and reports within a second (its command poll is
 * parked on the server and released by the command itself). Past this, it is
 * not slow — it is asleep: iOS has suspended the web app, and the command
 * will sit unread until someone picks the phone up. That is the moment to act,
 * not to keep showing a change that is not happening.
 */
const ACK_EXPECT_MS = 3_500
/** Allowance for clock skew when a device checks a command's expiry. */
const EXPIRY_SKEW_MS = 5_000

/** Idle keep-alive: enough to stay "online", nothing more. */
const HEARTBEAT_MS = 15_000
/**
 * Reporting cadence while this device is playing and someone can see it.
 *
 * Event-driven reporting alone is not enough for a mirror to stay accurate.
 * Between events the watcher is extrapolating, and every small stall on the
 * playing device — a buffer, a moment of throttling — leaves an error that
 * nothing corrects until the next event, which might be the end of the song.
 * A steady tick while anyone is watching bounds that error to one interval.
 * Costs a few small requests a minute, and only when someone is listening.
 */
const LIVE_BEAT_MS = 2_500
/** How often this device checks whether its own state has outrun its last report.
 *  Cheap — a local comparison that only reaches the network when it finds a
 *  real change — so it is worth running often: this interval is the upper bound
 *  on how late a song change appears on the other screen. */
const SELF_CHECK_MS = 500
/**
 * How far this device's own playback may drift from its last report before it
 * speaks up. Tight, because this is what carries a seek to the other screens.
 */
const SELF_DRIFT_TOLERANCE_SEC = 0.5
/** How often the remote clock is re-rendered between samples. */
const TICK_MS = 500
/** Long-poll budget. Must stay under the server's own ceiling. */
const WAIT_SEC = 25
/** How long to trust our own optimistic state if the target never acknowledges. */
const ACK_GRACE_MS = 6_000
/**
 * How long a handed-over device is given to start before it is judged.
 *
 * Resolving a stream and starting playback takes a few seconds, during which
 * the target is online but has nothing loaded. Every "is this target still
 * good?" check has to sit out that window, or a handoff cancels itself.
 */
const SETTLE_MS = 15_000
/** A transfer keeps showing what was handed over for at least this long. */
const TRANSFER_GRACE_MS = 20_000
/** Where playback is delegated, so a reload keeps controlling rather than stranding. */
const REMOTE_KEY = 'audra.device.remote'
/** How often the watchdog checks that both polling loops are still turning. */
const WATCHDOG_MS = 20_000
/**
 * A loop quieter than this has stalled.
 *
 * Comfortably longer than a full parked cycle plus its abort deadline, so a
 * healthy loop is never restarted, and short enough that a session recovers
 * within a few seconds of the listener looking at it.
 */
const STALL_MS = (WAIT_SEC + 25) * 1_000

export interface RemoteView {
  device: RemoteDevice
  track: Track | null
  position: number
  duration: number
  isPlaying: boolean
  volume: number
  /** The target stopped reporting — controls will not land. */
  stale: boolean
  /**
   * The target is online but did not act on the last command in time — an
   * iPhone asleep in a pocket. Controls still queue for it; the banner says
   * so and offers to play here instead.
   */
  unresponsive: boolean
}

interface DeviceApi {
  deviceId: string
  deviceName: string
  devices: RemoteDevice[]
  /** Peers excluding this device, online first. */
  others: RemoteDevice[]
  /** Non-null when this device is a remote control rather than the player. */
  remote: RemoteView | null
  /** True while a transfer is in flight, for optimistic UI. */
  transferringTo: string | null
  transferTo: (deviceId: string, opts?: { play?: boolean }) => Promise<void>
  /**
   * What tapping a device in the picker does: moves *the music* there, from
   * wherever it is — this device, or another one — or, when the music is
   * already on that device, connects to it as a remote.
   */
  selectDevice: (deviceId: string) => Promise<void>
  /** Take playback back from the device currently holding it. */
  playHere: () => Promise<void>
  remoteToggle: () => void
  remoteSeek: (seconds: number) => void
  remoteNext: () => void
  remotePrev: () => void
  remoteSetVolume: (value: number) => void
  renameDevice: (name: string) => void
}

const DeviceContext = createContext<DeviceApi | null>(null)

interface DeviceProviderProps {
  profileId: number
  children: ReactNode
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Run a parked request under a hard local deadline.
 *
 * A long poll is only safe if it is guaranteed to end. iOS freezes a
 * backgrounded PWA mid-request, and a frozen request can come back as a promise
 * that never settles at all — no response, no error, no timeout. The loop
 * awaiting it would then be dead for the rest of the session: the device keeps
 * looking online because heartbeats run on a timer, but silently stops
 * accepting commands. Aborting locally converts that from a permanent wedge
 * into one skipped cycle.
 */
async function withDeadline<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
  slot?: { current: AbortController | null },
): Promise<T> {
  const controller = new AbortController()
  if (slot) slot.current = controller
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
    if (slot && slot.current === controller) slot.current = null
  }
}

/** First retry delay for a failed heartbeat; doubles up to the idle interval. */
const BEAT_RETRY_MS = 1_000

/**
 * Multi-device sessions: handoff, and remote control of whichever device holds
 * playback.
 *
 * Sits inside PlayerProvider so it can both *report* what this device is playing
 * and *execute* what another device asks of it — every session is simultaneously
 * a potential player and a potential remote, which is what lets the listener
 * pick up whichever screen is nearest and have it do the right thing.
 *
 * Transport is deliberately pull-based but never slow: both loops park on the
 * server and are released by the event itself, so "polling" here costs one idle
 * request rather than a tick-tock, and lands in the same breath as a push.
 */
export function DeviceProvider({ profileId, children }: DeviceProviderProps) {
  const {
    current,
    isPlaying,
    loading,
    elapsed,
    duration,
    volume,
    queue,
    queueIndex,
    queuedEnd,
    local,
    registerRemoteSink,
  } = usePlayer()

  const deviceId = useMemo(() => getDeviceId(), [])
  const [deviceName, setDeviceName] = useState(() => getDeviceName(deviceId))
  useEffect(() => holdDeviceLease(deviceId), [deviceId])
  const [devices, setDevices] = useState<RemoteDevice[]>([])
  const [transferringTo, setTransferringTo] = useState<string | null>(null)
  const [remoteTargetId, setRemoteTargetId] = useState<string | null>(() =>
    localStorage.getItem(REMOTE_KEY),
  )
  // Bumped whenever the remote clock should be re-read. Interpolation stays a
  // pure function of the last sample; this is only what re-runs it.
  const [, forceTick] = useState(0)
  // Bumped by the watchdog to rebuild the polling loops from scratch.
  const [loopGeneration, setLoopGeneration] = useState(0)

  // Live state for the loops, which must not re-subscribe on every tick of
  // `elapsed` — a long-poll that restarted every second would be pointless.
  // What this device reports as coming up, recomputed only when the queue moves.
  const upNextReport = useMemo(
    () => reportUpNext({ tracks: queue, index: queueIndex, queuedEnd }, !!current),
    [queue, queueIndex, queuedEnd, current],
  )
  const stateRef = useRef({ current, isPlaying, loading, elapsed, duration, volume, queue, upNextReport })
  stateRef.current = { current, isPlaying, loading, elapsed, duration, volume, queue, upNextReport }
  // Always the *local* transport: these run commands that arrived from a peer,
  // and must drive this device's audio rather than bouncing back out again.
  const actionsRef = useRef(local)
  actionsRef.current = local

  const devicesRef = useRef<RemoteDevice[]>([])
  devicesRef.current = devices
  const remoteTargetRef = useRef<string | null>(remoteTargetId)
  remoteTargetRef.current = remoteTargetId

  /** Last reading taken *of the target*, the base for the running clock. */
  const sampleRef = useRef<RemoteSample | null>(null)
  /** What we are showing ahead of confirmation, and the ack that retires it. */
  const optimisticRef = useRef<(PendingChange & {
    /**
     * Retire when the target is seen playing the predicted track. For a
     * hand-off relayed through another device, whose ack id this session
     * never learns.
     */
    settleOnState?: boolean
  }) | null>(null)
  /** The song a transfer last started here, from the top, and when. */
  const lastTransferRef = useRef<{ trackId: string; at: number } | null>(null)
  /** Last state this device reported about itself. */
  const beatRef = useRef<RemoteSample | null>(null)
  /** Highest command id this device has executed. */
  const executedRef = useRef(0)
  const beatNowRef = useRef<() => void>(() => {})
  /** Rolling estimate of round-trip time, used to age incoming reports. */
  const latencyRef = useRef(0)
  /** When each loop last completed a cycle, so a stalled one can be restarted. */
  const aliveRef = useRef({ watch: 0, commands: 0 })
  /** True when the target was adopted by mirroring, not chosen by the listener. */
  const autoFollowRef = useRef(false)
  /** When the current target was picked, so a starting device is not judged. */
  const targetChosenAtRef = useRef(0)
  /** In-flight long polls, so a resume can abort a request the OS froze. */
  const watchSlotRef = useRef<AbortController | null>(null)
  const commandSlotRef = useRef<AbortController | null>(null)
  /** Set by a resume: the loop's next failure is ours, not the network's — skip the backoff. */
  const wokenRef = useRef({ watch: false, commands: false })
  const deviceNameRef = useRef(deviceName)
  deviceNameRef.current = deviceName
  /** A device that did not act on a command in time (see ACK_EXPECT_MS). */
  const [unresponsiveId, setUnresponsiveId] = useState<string | null>(null)
  const unresponsiveRef = useRef<string | null>(null)
  unresponsiveRef.current = unresponsiveId
  /** The newest command this session is waiting on a device to acknowledge. */
  const awaitingRef = useRef<{ target: string; id: number } | null>(null)
  /** The queue this session last asked a remote to play, for taking it back. */
  const lastRemoteQueueRef = useRef<{ tracks: Track[]; index: number } | null>(null)

  const setRemoteTarget = useCallback((id: string | null) => {
    if (id !== remoteTargetRef.current) {
      awaitingRef.current = null
      setUnresponsiveId(null)
    }
    autoFollowRef.current = false
    targetChosenAtRef.current = performance.now()
    if (id) localStorage.setItem(REMOTE_KEY, id)
    else localStorage.removeItem(REMOTE_KEY)
    sampleRef.current = null
    optimisticRef.current = null
    setRemoteTargetId(id)
  }, [])

  // ── Report this device's state ─────────────────────────────────────────
  useEffect(() => {
    let cancelled = false

    /** What this device would report right now, with optional overrides. */
    const heartbeatParams = (
      overrides?: Partial<Pick<HeartbeatParams, 'positionSec' | 'isPlaying'>>,
    ): HeartbeatParams => {
      const s = stateRef.current
      return {
        deviceId,
        profileId,
        isPlaying: overrides?.isPlaying ?? s.isPlaying,
        trackId: s.current?.id ?? null,
        trackTitle: s.current?.title ?? null,
        trackArtist: s.current?.artist ?? null,
        trackCover: s.current?.cover_large ?? s.current?.cover ?? null,
        positionSec: overrides?.positionSec ?? s.elapsed,
        durationSec: s.duration || s.current?.duration || 0,
        volume: s.volume,
        lastCommandId: executedRef.current,
        name: deviceNameRef.current,
        kind: detectDeviceKind(),
        upNext: s.upNextReport.items,
        upNextTotal: s.upNextReport.total,
      }
    }

    // A failed beat is retried on a short backoff rather than left to the idle
    // timer. The beat that matters most is the one sent the instant a phone
    // wakes — exactly when iOS has not brought the network back yet — and
    // waiting 15 s for the next one is 15 s of the other devices not seeing it.
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let retryDelay = BEAT_RETRY_MS

    const beat = async (
      overrides?: Partial<Pick<HeartbeatParams, 'positionSec' | 'isPlaying'>>,
    ) => {
      const params = heartbeatParams(overrides)
      const sample: RemoteSample = {
        position: params.positionSec,
        at: performance.now(),
        playing: params.isPlaying,
        duration: params.durationSec,
        trackId: params.trackId ?? null,
      }
      beatRef.current = sample
      const startedAt = performance.now()
      try {
        const list = await sendHeartbeat(params)
        if (cancelled) return
        // Smoothed so one slow request cannot skew the clock correction, and
        // capped because a pathological sample should never shift it far.
        const rtt = Math.min(2_000, performance.now() - startedAt)
        latencyRef.current = latencyRef.current
          ? latencyRef.current * 0.7 + rtt * 0.3
          : rtt
        setDevices(list)
        retryDelay = BEAT_RETRY_MS
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer)
          retryTimer = undefined
        }
      } catch {
        if (cancelled || retryTimer !== undefined) return
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          void beat()
        }, retryDelay)
        retryDelay = Math.min(HEARTBEAT_MS, retryDelay * 2)
      }
    }
    beatNowRef.current = () => void beat()

    // The heartbeat registers too: it carries this device's name and kind and
    // the server upserts, so there is no separate register call that can fail
    // on its own and leave the device beating into a row that does not exist.
    void beat()

    const idle = setInterval(() => void beat(), HEARTBEAT_MS)
    // The watching screen extrapolates from the last report, so report the
    // moment that extrapolation stops being true rather than on the next tick.
    const watchSelf = setInterval(() => {
      const s = stateRef.current
      const now = performance.now()
      const nextState = {
        position: s.elapsed,
        playing: s.isPlaying,
        duration: s.duration || s.current?.duration || 0,
        trackId: s.current?.id ?? null,
      }
      if (stateDiverged(beatRef.current, nextState, now, SELF_DRIFT_TOLERANCE_SEC)) {
        void beat()
        return
      }
      // Nothing has changed, but somebody may be mirroring this device — keep
      // their clock fed rather than leaving them to extrapolate blind.
      if (!s.isPlaying) return
      const watched = devicesRef.current.some((d) => d.id !== deviceId && d.online)
      if (!watched) return
      if (now - (beatRef.current?.at ?? 0) >= LIVE_BEAT_MS) void beat()
    }, SELF_CHECK_MS)

    // Two forced beats close the play-through loop server-side; neither adds
    // a timer or an endpoint.
    //
    // 1. The end of a track, reported at position == duration, so the last
    //    stretch is credited and the session is marked complete. Without it
    //    the final seconds — up to a whole idle interval — are never seen.
    const stopEnded = onTrackEnded(({ trackId, duration }) => {
      if (stateRef.current.current?.id !== trackId) return
      void beat({ positionSec: duration, isPlaying: true })
    })

    // 2. The page going away while playing. A normal request from here is
    //    cancelled with the document; a beacon is queued by the browser and
    //    delivered after. Only when playing: an idle tab has nothing to say.
    const beatOnLeave = () => {
      const s = stateRef.current
      if (!s.isPlaying || !s.current) return
      const params = heartbeatParams()
      if (!heartbeatBeacon(params)) void sendHeartbeat(params).catch(() => undefined)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void beat()
      } else {
        beatOnLeave()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', beatOnLeave)

    return () => {
      cancelled = true
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      clearInterval(idle)
      clearInterval(watchSelf)
      stopEnded()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', beatOnLeave)
    }
  }, [deviceId, profileId, deviceName])

  // A song queued here (or from a screen controlling this one) has to show up
  // on every screen watching this device now, not on the next idle beat.
  const upNextSig = upNextSignature(upNextReport)
  const sentUpNextSigRef = useRef(upNextSig)
  useEffect(() => {
    if (sentUpNextSigRef.current === upNextSig) return
    sentUpNextSigRef.current = upNextSig
    beatNowRef.current()
  }, [upNextSig])

  // ── Watch every peer, parked until something actually changes ──────────
  useEffect(() => {
    let cancelled = false
    let fingerprint = ''

    const loop = async () => {
      while (!cancelled) {
        if (document.visibilityState !== 'visible') {
          await sleep(1_000)
          continue
        }
        try {
          const snap = await withDeadline(
            (WAIT_SEC + 10) * 1_000,
            (signal) => watchDevices({ profileId, fingerprint, waitSec: WAIT_SEC, signal }),
            watchSlotRef,
          )
          if (cancelled) return
          aliveRef.current.watch = Date.now()
          fingerprint = snap.fingerprint
          setDevices(snap.devices)
        } catch {
          if (cancelled) return
          aliveRef.current.watch = Date.now()
          // Drop the fingerprint so the next call returns state unconditionally
          // rather than parking on a comparison against something stale.
          fingerprint = ''
          if (wokenRef.current.watch) wokenRef.current.watch = false
          else await sleep(2_000)
        }
      }
    }
    aliveRef.current.watch = Date.now()
    void loop()
    return () => {
      cancelled = true
    }
  }, [profileId, loopGeneration])

  // Re-base the running clock whenever a report says it has drifted. Guarded,
  // because snapshots also arrive because some *other* device moved.
  useEffect(() => {
    const target = remoteTargetId
      ? devices.find((d) => d.id === remoteTargetId) ?? null
      : null
    if (!target) return
    const now = performance.now()
    const reported = {
      // Reports describe a moment that has already passed by the time they
      // arrive. Half the measured round trip is the closest honest estimate of
      // how stale, and leaving it out makes the mirrored clock read late.
      position: devicePosition(target) + latencyRef.current / 2000,
      playing: target.is_playing,
      duration: target.duration_sec,
      trackId: target.track_id ?? null,
    }
    const reconciled = reconcileSample(sampleRef.current, reported, now)
    if (reconciled !== sampleRef.current) {
      sampleRef.current = reconciled
      forceTick((n) => n + 1)
    }
    // Retire optimistic state the moment the target confirms it.
    const awaiting = awaitingRef.current
    if (awaiting && awaiting.target === target.id && isAcked(target, awaiting.id)) {
      awaitingRef.current = null
      setUnresponsiveId((cur) => (cur === target.id ? null : cur))
    }
    const pending = optimisticRef.current
    const settledByState =
      !!pending?.settleOnState &&
      target.is_playing &&
      !!target.track_id &&
      target.track_id === pending.sample.trackId
    if (pending && (isAcked(target, pending.ackId) || settledByState)) {
      optimisticRef.current = null
      // An acknowledged command is a real event, so take the report as-is
      // rather than smoothing it — this is the seek the listener just asked for.
      sampleRef.current = { ...reported, at: now }
      forceTick((n) => n + 1)
    }
  }, [devices, remoteTargetId])

  // ── Execute commands aimed at this device ──────────────────────────────
  useEffect(() => {
    let cancelled = false

    const applyTransfer = (payload: NonNullable<DeviceCommand['payload']>) => {
      const tracks = payload.queue ?? []
      if (!tracks.length) return
      const a = actionsRef.current
      const index = Math.max(0, Math.min(payload.index ?? 0, tracks.length - 1))
      const position = Math.max(0, payload.position ?? 0)
      const trackId = tracks[index]?.id
      const now = performance.now()
      // The same song, from the top, that a transfer started here a moment
      // ago: it is already opening. Restarting it is how a chosen song stalled.
      const s = stateRef.current
      if (
        s.current?.id === trackId &&
        (s.isPlaying || s.loading) &&
        isEchoTransfer(lastTransferRef.current, trackId, position, now)
      ) {
        setRemoteTarget(null)
        return
      }
      if (trackId && position <= 2) lastTransferRef.current = { trackId, at: now }
      // The resume point is handed to the loader rather than chased with a
      // timer afterwards: it is applied the moment the source has metadata, so
      // both screens show the same position instead of one starting at 0:00 and
      // catching up a second later.
      a.playTracks(tracks, index, position)
      if (payload.playing === false) {
        window.setTimeout(() => {
          if (stateRef.current.isPlaying) actionsRef.current.toggle()
        }, 950)
      }
      // Whatever this device was controlling, it is now the one playing.
      setRemoteTarget(null)
    }

    // Not gated on visibility. It used to be, which meant a desktop tab
    // playing music in the background — the normal way to listen on a
    // computer — ignored every transfer, pause and skip until someone clicked
    // back into it. A hidden iOS PWA is suspended by the OS anyway, so the
    // gate saved nothing there. The poll is also this device's presence on
    // the server, so it must keep turning while the tab is hidden.
    const run = async () => {
      while (!cancelled) {
        let commands
        try {
          commands = await withDeadline(
            (WAIT_SEC + 10) * 1_000,
            (signal) => pollDeviceCommands(deviceId, WAIT_SEC, signal),
            commandSlotRef,
          )
        } catch (err) {
          if (cancelled) return
          aliveRef.current.commands = Date.now()
          if (isUnregistered(err)) {
            // The server lost this device's row. A beat recreates it (it
            // carries identity); then poll again straight away.
            beatNowRef.current()
            await sleep(500)
            continue
          }
          if (wokenRef.current.commands) wokenRef.current.commands = false
          else await sleep(2_000)
          continue
        }
        if (cancelled) return
        aliveRef.current.commands = Date.now()
        if (!commands.length) continue

        const a = actionsRef.current
        const moot = supersededCommands(commands)
        // A transfer followed by a yield in the same delivery: the music was
        // sent here and asked for straight back. Playing it here first would
        // only start a stream to stop it again, and the yield would read the
        // old song from `stateRef` (React has not re-rendered mid-loop) and
        // hand *that* back. Pass the transferred song on instead.
        const lastYield = commands.map((c) => c.command).lastIndexOf('yield')
        let passOn: NonNullable<DeviceCommand['payload']> | null = null
        for (const [i, cmd] of commands.entries()) {
          const payload = cmd.payload ?? {}
          if (moot.has(cmd.id)) {
            executedRef.current = Math.max(executedRef.current, cmd.id)
            continue
          }
          // A command that reached a frozen phone arrives when it wakes, which
          // may be long after it meant anything. Acknowledge it (so nobody
          // keeps waiting on it) but do not act: music must never start by
          // itself because a pocket was opened.
          if (commandExpired(cmd.expires_at_ms, Date.now(), EXPIRY_SKEW_MS)) {
            executedRef.current = Math.max(executedRef.current, cmd.id)
            continue
          }
          switch (cmd.command) {
            case 'transfer':
              if (i < lastYield && payload.queue?.length) passOn = payload
              else applyTransfer(payload)
              break
            case 'play':
              if (!stateRef.current.isPlaying) a.toggle()
              break
            case 'pause':
              if (stateRef.current.isPlaying) a.toggle()
              break
            case 'next':
              a.next()
              break
            case 'prev':
              a.prev()
              break
            case 'seek':
              if (typeof payload.position === 'number') a.seek(payload.position)
              break
            case 'volume':
              if (typeof payload.value === 'number') a.setVolume(payload.value)
              break
            case 'enqueue': {
              // A song queued from the device controlling this one.
              const track = payload.queue?.[0]
              if (track) a.addToQueue(track, payload.mode === 'next' ? 'next' : 'end')
              break
            }
            case 'yield': {
              // Another device is asking for the music back. Answer with the
              // same transfer we would have sent by hand, then go quiet.
              const to = payload.to
              const s = stateRef.current
              const holder = remoteTargetRef.current
              if (typeof to === 'string' && passOn?.queue?.length) {
                const tracks = passOn.queue
                const index = Math.max(0, Math.min(passOn.index ?? 0, tracks.length - 1))
                const handoff = windowQueueAt(tracks, index)
                void sendDeviceCommand(to, 'transfer', {
                  queue: handoff.queue,
                  index: handoff.index,
                  position: Math.max(0, passOn.position ?? 0),
                  playing: passOn.playing !== false,
                })
                const track = tracks[index]
                sampleRef.current = {
                  position: Math.max(0, passOn.position ?? 0),
                  at: performance.now(),
                  playing: passOn.playing !== false,
                  duration: track.duration || 0,
                  trackId: track.id,
                }
                passOn = null
                optimisticRef.current = null
                autoFollowRef.current = false
                targetChosenAtRef.current = performance.now()
                setRemoteTargetId(to)
                localStorage.setItem(REMOTE_KEY, to)
                if (s.isPlaying) a.toggle()
                break
              }
              const holderDevice = holder
                ? devicesRef.current.find((d) => d.id === holder) ?? null
                : null
              if (typeof to === 'string' && shouldRelayYield(holderDevice, to, s.isPlaying)) {
                // This device is only a remote, and a third device is playing:
                // its own track is a leftover from before it handed the music
                // on. Pass the request to the device that really has the music
                // and follow it there.
                //
                // Only then. When the one asking is the device this one thinks
                // holds the music, the two disagree about where it is, and
                // relaying back would leave each waiting on the other — the
                // deadlock that broke phone↔Mac handoff. Answering with what is
                // here (below) resolves it.
                void sendDeviceCommand(holder!, 'yield', { to }).catch(() => undefined)
                sampleRef.current = null
                optimisticRef.current = null
                autoFollowRef.current = false
                targetChosenAtRef.current = performance.now()
                setRemoteTargetId(to)
                localStorage.setItem(REMOTE_KEY, to)
                break
              }
              if (typeof to === 'string' && s.current) {
                const list = queueForHandoff(s.queue, s.current)
                const handoff = windowQueueAt(list, handoffIndex(list, s.current))
                void sendDeviceCommand(to, 'transfer', {
                  queue: handoff.queue,
                  index: handoff.index,
                  position: Math.round(s.elapsed),
                  playing: true,
                })
                // Follow the music. Without this the device that just gave
                // playback away keeps a local track loaded and no target, so
                // its transport silently drives paused local audio — which is
                // exactly what "the remote stopped working" looks like. It
                // cannot recover by mirroring either, since mirroring is only
                // for sessions holding nothing of their own.
                sampleRef.current = {
                  position: s.elapsed,
                  at: performance.now(),
                  playing: true,
                  duration: s.duration || s.current.duration || 0,
                  trackId: s.current.id,
                }
                optimisticRef.current = null
                autoFollowRef.current = false
                targetChosenAtRef.current = performance.now()
                setRemoteTargetId(to)
                localStorage.setItem(REMOTE_KEY, to)
              } else if (typeof to === 'string') {
                // Nothing loaded here either: hand back the song the device
                // this one was watching last reported, so the request is
                // answered and the asker plays rather than waiting forever.
                const reported = remoteTrackFrom(holderDevice)
                if (reported && holderDevice) {
                  void sendDeviceCommand(to, 'transfer', {
                    queue: [reported],
                    index: 0,
                    position: Math.round(devicePosition(holderDevice)),
                    playing: true,
                  })
                  sampleRef.current = null
                  optimisticRef.current = null
                  autoFollowRef.current = false
                  targetChosenAtRef.current = performance.now()
                  setRemoteTargetId(to)
                  localStorage.setItem(REMOTE_KEY, to)
                }
              }
              if (stateRef.current.isPlaying) a.toggle()
              break
            }
          }
          executedRef.current = Math.max(executedRef.current, cmd.id)
        }
        // Tell the world what we just became, so the controller's optimistic
        // state is confirmed by real state rather than by a timeout.
        beatNowRef.current()
      }
    }

    aliveRef.current.commands = Date.now()
    void run()
    return () => {
      cancelled = true
    }
  }, [deviceId, setRemoteTarget, loopGeneration])

  /**
   * Restart the polling loops if either stops turning.
   *
   * The abort deadlines already stop a single request from hanging forever, but
   * this is the backstop that makes the failure *impossible* rather than
   * unlikely: whatever the reason a loop stopped — a frozen tab resumed into a
   * broken state, an exception in a path not anticipated here — the session
   * repairs itself instead of quietly becoming uncontrollable. It only ever
   * acts on a visible tab, since a hidden one is expected to be quiet.
   */
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      const { watch, commands } = aliveRef.current
      if (now - watch > STALL_MS || now - commands > STALL_MS) {
        aliveRef.current = { watch: now, commands: now }
        setLoopGeneration((n) => n + 1)
      }
    }, WATCHDOG_MS)

    // Coming back to a suspended tab is when a stall is most likely to have
    // happened, and the one moment the listener is definitely watching.
    //
    // Whatever long poll was in flight when iOS froze the app is at best
    // stale and at worst hung until its local deadline — up to 35 s of the
    // phone not seeing the Mac that is right there. Cut both short and let
    // the loops re-issue at once; the first watch returns the full list.
    const cutInFlight = () => {
      wokenRef.current = { watch: true, commands: true }
      watchSlotRef.current?.abort()
      commandSlotRef.current?.abort()
    }
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      cutInFlight()
      const now = Date.now()
      const { watch, commands } = aliveRef.current
      if (now - watch > STALL_MS || now - commands > STALL_MS) {
        aliveRef.current = { watch: now, commands: now }
        setLoopGeneration((n) => n + 1)
      }
    }
    // Back from the bfcache, or the network returned (a phone leaving a
    // lift, Wi-Fi to cellular): the same stale-request problem.
    const onResume = () => {
      if (document.visibilityState !== 'visible') return
      cutInFlight()
      beatNowRef.current()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('pageshow', onResume)
    window.addEventListener('online', onResume)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pageshow', onResume)
      window.removeEventListener('online', onResume)
    }
  }, [])

  // ── Remote view: the running clock the controller renders ──────────────
  useEffect(() => {
    if (!remoteTargetId) return
    const timer = setInterval(() => forceTick((n) => n + 1), TICK_MS)
    return () => clearInterval(timer)
  }, [remoteTargetId])

  const targetDevice = remoteTargetId
    ? devices.find((d) => d.id === remoteTargetId) ?? null
    : null

  /**
   * Mirror whatever is playing on the account when this session has nothing of
   * its own.
   *
   * Opening Audra on a second computer should show the song already playing in
   * the other room — with its artwork, its clock and its lyrics — not an empty
   * "play something" panel. Nothing is sent to claim it: adopting is purely
   * observational, and simply points this session's display and transport at
   * the device that is actually making sound.
   *
   * Guarded on having no local track at all, so it can never pull the screen
   * away from something this device already loaded.
   */
  useEffect(() => {
    // Never re-aim mid-command: a target that has just been handed the music
    // has not started playing yet, and reacting to that gap would bounce the
    // session straight back off it.
    if (optimisticRef.current || transferringTo) return

    const decision = resolveFollowTarget({
      targetId: remoteTargetId,
      devices,
      selfId: deviceId,
      autoFollow: autoFollowRef.current,
      settling: performance.now() - targetChosenAtRef.current < SETTLE_MS,
      holdsLocalTrack: !!stateRef.current.current,
    })

    if (decision.action === 'keep') return
    if (decision.action === 'release') {
      setRemoteTarget(null)
      return
    }
    sampleRef.current = null
    optimisticRef.current = null
    autoFollowRef.current = !decision.remember
    targetChosenAtRef.current = performance.now()
    if (decision.remember) localStorage.setItem(REMOTE_KEY, decision.id)
    else localStorage.removeItem(REMOTE_KEY)
    setRemoteTargetId(decision.id)
  }, [devices, remoteTargetId, deviceId, transferringTo, setRemoteTarget])

  /**
   * Fill in the mirrored track from the catalog.
   *
   * A peer reports only what it needs to render a row: title, artist, art. That
   * is not a whole track — it has no artist id, album or content rating — and a
   * session mirroring another device was showing exactly that object, so the
   * artist link on the player went dead and the explicit badge vanished. One
   * lookup by id restores the real record.
   */
  const [remoteDetail, setRemoteDetail] = useState<Track | null>(null)
  const remoteTrackId = targetDevice?.track_id ?? null
  useEffect(() => {
    if (!remoteTrackId) {
      setRemoteDetail(null)
      return
    }
    let cancelled = false
    void fetchTrack(remoteTrackId, profileId)
      .then((track) => {
        if (!cancelled) setRemoteDetail(track)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [remoteTrackId, profileId])

  // Stable identity: this is rebuilt on every render otherwise, and a new
  // object each time would defeat every memo downstream that keys on the track.
  const rTrackId = targetDevice?.track_id ?? null
  const rTitle = targetDevice?.track_title ?? null
  const rArtist = targetDevice?.track_artist ?? null
  const rCover = targetDevice?.track_cover ?? null
  const rDuration = targetDevice?.duration_sec ?? 0
  const fallbackTrack = useMemo(
    () =>
      remoteTrackFrom({
        track_id: rTrackId,
        track_title: rTitle,
        track_artist: rArtist,
        track_cover: rCover,
        duration_sec: rDuration,
      }),
    [rTrackId, rTitle, rArtist, rCover, rDuration],
  )

  // A target that vanished from the list, or went quiet, is not controllable —
  // surface that instead of pretending the buttons still do something.
  useEffect(() => {
    if (remoteTargetId && devices.length && !targetDevice) setRemoteTarget(null)
  }, [remoteTargetId, devices, targetDevice, setRemoteTarget])

  // Recomputed every render rather than memoised: the clock has to advance
  // between samples, and a tick *is* a render. Memoising it would mean listing
  // the tick as a dependency it never reads, which is a lie the next reader
  // would have to unpick.
  const remote = ((): RemoteView | null => {
    if (!targetDevice) return null
    const pending = optimisticRef.current
    const usePending =
      pending &&
      performance.now() < pending.deadline &&
      !isAcked(targetDevice, pending.ackId)
    const sample = usePending
      ? pending.sample
      : sampleRef.current ?? {
          position: devicePosition(targetDevice),
          at: performance.now(),
          playing: targetDevice.is_playing,
          duration: targetDevice.duration_sec,
          trackId: targetDevice.track_id ?? null,
        }
    return {
      device: targetDevice,
      // While a command is in flight, show what was asked for. Waiting for the
      // peer to confirm would mean tapping a song and watching the old one sit
      // there for half a second, which reads as "it ignored me".
      track:
        usePending && pending.track !== undefined
          ? pending.track
          : remoteDetail?.id === targetDevice.track_id
            ? remoteDetail
            : fallbackTrack,
      position: interpolatePosition(sample, performance.now()),
      duration: sample.duration || targetDevice.duration_sec || 0,
      isPlaying: sample.playing,
      volume: targetDevice.volume,
      stale: !targetDevice.online,
      unresponsive: unresponsiveId === targetDevice.id && targetDevice.online,
    }
  })()
  const remoteRef = useRef<RemoteView | null>(null)
  remoteRef.current = remote

  /**
   * Watch for the target acting on command `id`; call `onMiss` if it does not.
   *
   * Acknowledgement is execution, not delivery: a device reports the highest
   * command it has *run* on its next beat. The server handing a command to a
   * suspended phone proves nothing — its network stack takes the reply and
   * holds it until the phone wakes.
   */
  const expectAck = useCallback((target: string, id: number, onMiss?: () => void) => {
    awaitingRef.current = { target, id }
    window.setTimeout(() => {
      const awaiting = awaitingRef.current
      if (!awaiting || awaiting.target !== target || awaiting.id !== id) return
      const device = devicesRef.current.find((d) => d.id === target) ?? null
      if (isAcked(device, id)) return
      setUnresponsiveId(target)
      onMiss?.()
    }, ACK_EXPECT_MS)
  }, [])

  /**
   * Stop waiting on a device that is not answering and play here instead.
   * Everything still queued for it is withdrawn first, so waking it later
   * cannot start the same music in two places.
   */
  const takeOverFrom = useCallback(
    (target: string, tracks: Track[], index: number, position: number) => {
      void cancelDeviceCommands(target).catch(() => undefined)
      awaitingRef.current = null
      setUnresponsiveId(null)
      setRemoteTarget(null)
      if (tracks.length) actionsRef.current.playTracks(tracks, index, Math.max(0, position))
    },
    [setRemoteTarget],
  )

  /** Send a command and show its effect immediately, pending acknowledgement. */
  const control = useCallback(
    (
      command: DeviceCommandName,
      payload: Record<string, unknown> | undefined,
      predicted?: RemoteSample,
      predictedTrack?: Track | null,
      onMiss?: () => void,
    ) => {
      const target = remoteTargetRef.current
      if (!target) return
      if (predicted) {
        optimisticRef.current = {
          sample: predicted,
          track: predictedTrack,
          ackId: null,
          deadline: performance.now() + ACK_GRACE_MS,
        }
        forceTick((n) => n + 1)
      }
      void sendDeviceCommand(target, command, payload)
        .then((id) => {
          const pending = optimisticRef.current
          if (pending && pending.ackId === null) pending.ackId = id
          expectAck(target, id, onMiss)
        })
        .catch(() => {
          optimisticRef.current = null
          forceTick((n) => n + 1)
        })
    },
    [expectAck],
  )

  const currentSample = useCallback((): RemoteSample => {
    const pending = optimisticRef.current
    const base =
      (pending && !isAcked(targetDevice, pending.ackId) ? pending.sample : null) ??
      sampleRef.current ?? {
        position: targetDevice ? devicePosition(targetDevice) : 0,
        at: performance.now(),
        playing: targetDevice?.is_playing ?? false,
        duration: targetDevice?.duration_sec ?? 0,
        trackId: targetDevice?.track_id ?? null,
      }
    return { ...base, position: interpolatePosition(base, performance.now()), at: performance.now() }
  }, [targetDevice])

  const remoteToggle = useCallback(() => {
    const base = currentSample()
    const playing = !base.playing
    control(playing ? 'play' : 'pause', undefined, { ...base, playing })
  }, [control, currentSample])

  const remoteSeek = useCallback(
    (seconds: number) => {
      const base = currentSample()
      const position = Math.max(0, Math.round(seconds))
      control('seek', { position }, { ...base, position })
    },
    [control, currentSample],
  )

  // Skips change to a track we cannot know yet, so freeze the clock rather than
  // let it run on against the outgoing song's duration.
  const remoteNext = useCallback(() => {
    control('next', undefined, { ...currentSample(), playing: false })
  }, [control, currentSample])

  const remotePrev = useCallback(() => {
    control('prev', undefined, { ...currentSample(), playing: false })
  }, [control, currentSample])

  const remoteSetVolume = useCallback(
    (value: number) => control('volume', { value: Math.round(value) }, undefined),
    [control],
  )

  // The queue lives on the device that is playing, so a song queued here is
  // sent there. Nothing is predicted: the song that is on does not change.
  const remoteEnqueue = useCallback(
    (track: Track, mode: 'next' | 'end') => control('enqueue', { queue: [track], mode }, undefined),
    [control],
  )

  /**
   * Hand this device's playback to another one.
   *
   * Sends the queue, index and position, then stops locally — so audio never
   * plays from two places at once, which is the thing that makes a handoff feel
   * broken rather than magical. This device becomes the remote for the one it
   * just handed to.
   */
  const transferTo = useCallback(
    async (targetId: string, opts?: { play?: boolean }) => {
      const s = stateRef.current
      const from = remoteTargetRef.current
      const peer = from ? devicesRef.current.find((d) => d.id === from) ?? null : null

      // Where the music is now decides what we hand over. Controlling another
      // device is the interesting case: the position comes from the running
      // remote clock, and the queue from whatever is still loaded here — or,
      // after a reload, from the single track the peer reports.
      // A song picked here a moment ago that the peer has not confirmed yet is
      // the one playing as far as the listener knows; its report is stale.
      const now = performance.now()
      const chosen = from ? pendingChoice(optimisticRef.current, peer, now) : null
      const remoteTrack = chosen?.track ?? remoteTrackFrom(peer)
      const anchor = from ? (remoteTrack ?? s.current) : s.current
      if (!anchor) return
      // The queue sent with that song, when this session sent it, rather than
      // whatever this device last played itself.
      const sent = lastRemoteQueueRef.current
      const sentQueue = from && sent && sent.tracks[sent.index]?.id === anchor.id ? sent : null
      const list = sentQueue ? sentQueue.tracks : queueForHandoff(s.queue, anchor)
      const index = sentQueue ? sentQueue.index : handoffIndex(list, anchor)
      const position = from
        ? Math.round(interpolatePosition(
            chosen?.sample ?? sampleRef.current ?? {
              position: peer ? devicePosition(peer) : 0,
              at: performance.now(),
              playing: peer?.is_playing ?? false,
              duration: peer?.duration_sec ?? 0,
              trackId: peer?.track_id ?? null,
            },
            performance.now(),
          ))
        : Math.round(s.elapsed)
      const playing = opts?.play ?? (from ? (peer?.is_playing ?? true) : s.isPlaying)

      setTransferringTo(targetId)
      try {
        const handoff = windowQueueAt(list, index)
        const ackId = await sendDeviceCommand(targetId, 'transfer', {
          queue: handoff.queue,
          index: handoff.index,
          position,
          playing,
        })
        // Silence the old holder, whichever it was — two devices playing the
        // same song a half-second apart is the worst possible outcome here.
        if (from) {
          void sendDeviceCommand(from, 'pause', undefined).catch(() => undefined)
        } else if (s.isPlaying) {
          actionsRef.current.toggle()
        }
        // Keep showing the song that was just handed over, running, until the
        // target confirms it has picked it up. The alternative is a few seconds
        // of blank player while the other device resolves the stream — which
        // reads as the handoff having failed, right at the moment the listener
        // is watching to see whether it worked.
        const seeded = {
          position,
          at: performance.now(),
          playing: true,
          duration: anchor.duration || 0,
          trackId: anchor.id,
          rate: 1,
        }
        sampleRef.current = seeded
        optimisticRef.current = {
          sample: seeded,
          track: anchor,
          ackId,
          deadline: performance.now() + TRANSFER_GRACE_MS,
        }
        autoFollowRef.current = false
        targetChosenAtRef.current = performance.now()
        setRemoteTargetId(targetId)
        localStorage.setItem(REMOTE_KEY, targetId)
        lastRemoteQueueRef.current = { tracks: handoff.queue, index: handoff.index }
        // If the target never picks it up (asleep), the music has stopped
        // everywhere — this device paused itself a moment ago. Bring it back
        // here, from where it was, and withdraw the handoff so the target
        // cannot start it later.
        expectAck(targetId, ackId, () => {
          const peerNow = devicesRef.current.find((d) => d.id === targetId) ?? null
          const action = missedAckAction(peerNow, remoteTargetRef.current === targetId, anchor.id)
          if (action === 'take-over') takeOverFrom(targetId, handoff.queue, handoff.index, position)
        })
      } finally {
        setTransferringTo(null)
      }
    },
    [expectAck, takeOverFrom],
  )

  const playHere = useCallback(async () => {
    const target = remoteTargetRef.current
    if (!target) return
    const peer = devicesRef.current.find((d) => d.id === target)
    // A device that is not answering cannot hand the music back (a `yield`
    // would sit unread in its queue). Play what the screen shows, here.
    if (unresponsiveRef.current === target) {
      const view = remoteRef.current
      const known = lastRemoteQueueRef.current
      const shown = view?.track ?? null
      const tracks =
        known && shown && known.tracks[known.index]?.id === shown.id
          ? known
          : { tracks: shown ? [shown] : [], index: 0 }
      takeOverFrom(target, tracks.tracks, tracks.index, view?.position ?? 0)
      return
    }
    setRemoteTarget(null)
    if (peer?.online) {
      // The peer answers with a transfer, which this device's command loop
      // applies — same path as any other handoff, no special case.
      await sendDeviceCommand(target, 'yield', { to: deviceId }).catch(() => undefined)
    } else if (stateRef.current.current && !stateRef.current.isPlaying) {
      // The peer is gone; resume whatever is still loaded here.
      actionsRef.current.toggle()
    }
  }, [deviceId, setRemoteTarget, takeOverFrom])

  /**
   * Start a different queue on the device that currently holds playback.
   *
   * This is the flow that makes remote control feel like a real player rather
   * than four buttons: picking any song, anywhere in the app, sends it to the
   * other room. Without it, tapping a track would quietly start it *here* while
   * the screen still showed the remote song — which looks exactly like the app
   * refusing to change the track.
   */
  const remotePlay = useCallback(
    (tracks: Track[], startIndex: number) => {
      const target = remoteTargetRef.current
      if (!target || !tracks.length) return
      const peer = devicesRef.current.find((d) => d.id === target)
      const index = Math.max(0, Math.min(startIndex, tracks.length - 1))

      // A target that stopped reporting cannot start anything. Rather than
      // dropping the tap into a queue nobody drains, take playback back.
      if (peer && !peer.online) {
        setRemoteTarget(null)
        actionsRef.current.playTracks(tracks, index)
        return
      }

      // Mirroring is something this session fell into because another device
      // happened to be playing — the listener never chose it. Silently sending
      // their song to another room on that basis is astonishing; picking a song
      // here means play it here. Deliberate transfers still route everything to
      // the device that was chosen.
      if (autoFollowRef.current) {
        setRemoteTarget(null)
        actionsRef.current.playTracks(tracks, index)
        return
      }

      const track = tracks[index]
      const handoff = windowQueueAt(tracks, index)
      lastRemoteQueueRef.current = { tracks: handoff.queue, index: handoff.index }
      const predicted: RemoteSample = {
        position: 0,
        at: performance.now(),
        playing: true,
        duration: track.duration || 0,
        trackId: track.id,
      }
      control(
        'transfer',
        { queue: handoff.queue, index: handoff.index, position: 0, playing: true },
        predicted,
        track,
        () => {
          // The device did not pick the song up. If it is silent too — a
          // phone locked while paused, which iOS suspends outright — nobody
          // is hearing anything, so play the song here now rather than leave
          // the listener staring at a change that is not happening. If it is
          // still sounding (iOS kept its audio running without its script),
          // playing here as well would be two songs at once: leave that call
          // to the listener, via the banner.
          const peerNow = devicesRef.current.find((d) => d.id === target) ?? null
          const action = missedAckAction(peerNow, remoteTargetRef.current === target, track.id)
          if (action === 'take-over') takeOverFrom(target, handoff.queue, handoff.index, 0)
        },
      )
    },
    [control, setRemoteTarget, takeOverFrom],
  )

  /**
   * The picker's one action. Spotify Connect semantics: there is one session
   * per account, and tapping a device moves it there.
   *
   *  1. Music playing here → hand it over (queue, position, and silence here).
   *  2. Music on another device this session controls → ask *that* device to
   *     hand over. It holds the real queue; reconstructing one from here would
   *     lose everything but the current track.
   *  3. The tapped device is where the music is (or the only place any is) →
   *     connect to it as a remote. This used to be impossible: with nothing
   *     loaded locally the row was disabled ("play something first"), so a
   *     phone could see the Mac playing and not reach it. And when something
   *     was loaded, tapping the Mac *replaced* its song with the phone's.
   *  4. Something paused here → send it over and start it there.
   */
  const selectDevice = useCallback(
    async (targetId: string) => {
      const target = devicesRef.current.find((d) => d.id === targetId) ?? null
      const holderId = remoteTargetRef.current
      const holder = holderId ? devicesRef.current.find((d) => d.id === holderId) ?? null : null
      const s = stateRef.current
      const action = resolvePick({
        target,
        holder: holderId ? (holder ?? { id: holderId, online: false, track_id: null }) : null,
        autoFollow: autoFollowRef.current,
        local: { hasTrack: !!s.current, playing: s.isPlaying },
      })

      if (action.kind === 'none') return
      if (action.kind === 'connect') {
        setRemoteTarget(targetId)
        return
      }
      if (action.kind === 'transfer') {
        await transferTo(targetId, action.play ? { play: true } : undefined)
        return
      }
      if (holder) {
        const now = performance.now()
        const base = currentSample()
        const track = remoteRef.current?.track ?? remoteTrackFrom(holder)
        setTransferringTo(targetId)
        try {
          await sendDeviceCommand(holder.id, 'yield', { to: targetId })
          const seeded: RemoteSample = { ...base, playing: true, at: now }
          sampleRef.current = seeded
          optimisticRef.current = {
            sample: seeded,
            track,
            ackId: null,
            deadline: now + TRANSFER_GRACE_MS,
            settleOnState: true,
          }
          autoFollowRef.current = false
          targetChosenAtRef.current = now
          localStorage.setItem(REMOTE_KEY, targetId)
          setRemoteTargetId(targetId)
        } catch {
          // The holder could not be reached; fall back to handing over what
          // this session knows.
          await transferTo(targetId, { play: true })
        } finally {
          setTransferringTo(null)
        }
      }
    },
    [transferTo, currentSample, setRemoteTarget],
  )

  // Hand the player a redirection while this session is a remote, so every
  // play button in the app routes here without knowing devices exist.
  useEffect(() => {
    if (!remoteTargetId) {
      registerRemoteSink(null)
      return
    }
    registerRemoteSink({
      play: remotePlay,
      toggle: remoteToggle,
      seek: remoteSeek,
      next: remoteNext,
      prev: remotePrev,
      setVolume: remoteSetVolume,
      enqueue: remoteEnqueue,
    })
    return () => registerRemoteSink(null)
  }, [
    remoteTargetId,
    registerRemoteSink,
    remotePlay,
    remoteToggle,
    remoteSeek,
    remoteNext,
    remotePrev,
    remoteSetVolume,
    remoteEnqueue,
  ])

  const renameDevice = useCallback((name: string) => {
    persistDeviceName(name)
    setDeviceName(getDeviceName(deviceId))
  }, [deviceId])

  const others = useMemo(
    () =>
      devices
        .filter((d) => d.id !== deviceId)
        .sort((a, b) => Number(b.online) - Number(a.online)),
    [devices, deviceId],
  )

  const value = useMemo<DeviceApi>(
    () => ({
      deviceId,
      deviceName,
      devices,
      others,
      remote,
      transferringTo,
      transferTo,
      selectDevice,
      playHere,
      remoteToggle,
      remoteSeek,
      remoteNext,
      remotePrev,
      remoteSetVolume,
      renameDevice,
    }),
    [
      deviceId,
      deviceName,
      devices,
      others,
      remote,
      transferringTo,
      transferTo,
      selectDevice,
      playHere,
      remoteToggle,
      remoteSeek,
      remoteNext,
      remotePrev,
      remoteSetVolume,
      renameDevice,
    ],
  )

  return <DeviceContext.Provider value={value}>{children}</DeviceContext.Provider>
}

export function useDevices(): DeviceApi {
  const ctx = useContext(DeviceContext)
  if (!ctx) throw new Error('useDevices must be used within DeviceProvider')
  return ctx
}
