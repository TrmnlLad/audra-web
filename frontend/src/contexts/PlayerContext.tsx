import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import type { StreamInfo, StreamSource, Track } from '@/types'
import {
  canUseHls,
  chooseTrackVideo,
  fetchTrack,
  hlsUrl,
  forgetStreamVersion,
  invalidateStreamWarm,
  normalizeStreamDuration,
  prefetchStream,
  prefetchTracks,
  streamUrl,
  waitForStream,
} from '@/api/catalog'
import { addRecent } from '@/api/library'
import { supportsSoftwareVolume, configureIOSAudioSession, isIOS } from '@/lib/mediaCapabilities'
import {
  audioGraphStopped,
  hasAudioGraph,
  resumeAudioGraph,
  retireAudioGraphs,
  setElementVolume,
} from '@/lib/audio/graph'
import { FrozenClock } from '@/lib/audio/frozenClock'
import { setUpdateBlocker } from '@/lib/appUpdate'
import { setPwaPlaybackBusy } from '@/pwa'
import { trustedDuration } from '@/lib/trustedDuration'
import { announceTrackEnded } from '@/lib/playbackEvents'
import { isRepeatPlay } from '@/lib/playIntent'
import {
  clearQueued,
  enqueue,
  removeAt,
  removeEntry,
  startList,
  type EnqueueMode,
  type QueueState,
} from '@/lib/playQueue'
import { VersionPicker } from '@/components/player/VersionPicker'

async function enrichTrackArt(track: Track, profileId: number): Promise<Track> {
  if (track.cover || track.cover_large) return track
  try {
    return await fetchTrack(track.id, profileId)
  } catch {
    return track
  }
}

interface PlayerState {
  queue: Track[]
  current: Track | null
  isPlaying: boolean
  loading: boolean
  elapsed: number
  duration: number
  volume: number // 0..100
  source: StreamSource | null
  error: string | null
}

/**
 * Where a session sends playback commands while it is acting as a remote
 * control for another device. Registered by DeviceProvider.
 */
export interface RemoteSink {
  play: (tracks: Track[], startIndex: number) => void
  toggle: () => void
  seek: (seconds: number) => void
  next: () => void
  prev: () => void
  setVolume: (value: number) => void
  /** Queue a song on the device being controlled. */
  enqueue: (track: Track, mode: EnqueueMode) => void
}

/** The unredirected transport, for executing commands that arrive from a peer. */
export interface LocalTransport {
  playTracks: (tracks: Track[], startIndex?: number, startAt?: number) => void
  toggle: () => void
  seek: (seconds: number) => void
  next: () => void
  prev: () => void
  setVolume: (value: number) => void
  addToQueue: (track: Track, mode: EnqueueMode) => QueueResult
}

/**
 * What queueing a song did, so the confirmation can say so:
 * - `queued`: it is in this device's queue; `entry` undoes it.
 * - `playing`: nothing was playing, so it started straight away.
 * - `remote`: it was sent to the device this session is controlling.
 */
export type QueueResult =
  | { kind: 'queued'; entry: Track; mode: EnqueueMode }
  | { kind: 'playing' }
  | { kind: 'remote'; mode: EnqueueMode }

interface PlayerApi extends PlayerState {
  profileId: number
  /**
   * The single long-lived audio element, exposed read-only so the visualizer
   * can tap it with Web Audio.
   *
   * Read the element, never reassign the ref or mutate playback state through
   * it — everything about scheduling, generations and error recovery below
   * assumes this module is the only writer. `createMediaElementSource` may be
   * called on it exactly once per page lifetime; `src/lib/audio/graph.ts` owns
   * that call and guards it.
   */
  audioElementRef: RefObject<HTMLAudioElement | null>
  /**
   * Start a queue. Routes to another device when this session is a remote, so
   * picking a song from any list does the expected thing wherever the music is.
   * `startAt` resumes mid-track and is honoured once the source has metadata.
   */
  playTracks: (tracks: Track[], startIndex?: number, startAt?: number) => void
  playTrack: (track: Track) => void
  /** Drive this device directly, ignoring any remote redirection. */
  local: LocalTransport
  registerRemoteSink: (sink: RemoteSink | null) => void
  toggle: () => void
  next: () => void
  prev: () => void
  seek: (seconds: number) => void
  setVolume: (value: number) => void
  /**
   * Open the "pick the right recording" dialog for a track.
   *
   * Always available, not only on low-confidence matches: the ranker can be
   * confidently wrong, and a listener who recognises the wrong cut needs a way
   * to fix it without hunting through settings.
   */
  openVersionPicker: (track?: Track | null) => void
  /** Position of the current song in `queue`. */
  queueIndex: number
  /** Last hand-queued position (see `lib/playQueue`); at or below `queueIndex` when none. */
  queuedEnd: number
  /** "Add to queue" (`end`) or "Play next" (`next`), on whichever device is playing. */
  addToQueue: (track: Track, mode: EnqueueMode) => QueueResult
  /** Take back a song this session just queued here. */
  undoEnqueue: (entry: Track) => void
  removeFromQueue: (at: number) => void
  clearQueue: () => void
  /** Skip straight to a song further down the queue. */
  jumpTo: (at: number) => void
}

const PlayerContext = createContext<PlayerApi | null>(null)

const VOLUME_KEY = 'audra.volume'
/** A requested start that has not produced sound by now is stuck, not slow. */
const START_STALL_MS = 10_000
/** The `v` (version) a stream URL names, if any. */
function versionOf(url: string): string | null {
  const q = url.indexOf('?')
  return q === -1 ? null : new URLSearchParams(url.slice(q + 1)).get('v')
}

/** A mid-song stall with a frozen clock this long is stuck, not buffering. */
const STALL_RECOVER_MS = 12_000
/** Reloads a single track may spend on stalls before the player gives up. */
const MAX_STALL_RECOVERIES = 2
/** How long a track must play before the next one is worth warming. */
const NEXT_WARM_DELAY_MS = 4_000

/**
 * Publish the trusted timeline to the OS media controls (iOS lock screen,
 * Android notification, macOS Now Playing).
 *
 * Without an explicit `setPositionState`, the platform reads the media
 * element's own `duration` — and on iOS WebKit that is the bogus bitrate
 * estimate that announces a 4-minute song as roughly 6. The in-app UI already
 * ignores it via `trustedDuration`; this closes the same hole at the OS
 * boundary, which is the surface the listener sees once the phone is locked.
 *
 * Guarded deliberately: `setPositionState` throws a TypeError on a non-finite
 * duration or a position past the end, and it is called from `timeupdate` —
 * the same handler that advances the queue at end-of-track. An uncaught throw
 * there would take playback down, so the values are clamped and the call is
 * wrapped. Transient mismatches happen naturally while a new src loads.
 */
function publishPositionState(
  audio: HTMLMediaElement,
  streamDuration: number,
): void {
  if (!('mediaSession' in navigator)) return
  const ms = navigator.mediaSession
  if (typeof ms.setPositionState !== 'function') return

  const duration = trustedDuration(audio.duration, streamDuration)
  if (!Number.isFinite(duration) || duration <= 0) return

  const position = Math.min(Math.max(audio.currentTime || 0, 0), duration)
  const playbackRate = audio.playbackRate || 1

  try {
    ms.setPositionState({ duration, position, playbackRate })
  } catch {
    // Stale timings during a source swap — the next tick corrects it.
  }
}

interface PlayerProviderProps {
  profileId: number
  children: ReactNode
}

export function PlayerProvider({ profileId, children }: PlayerProviderProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const queueRef = useRef<Track[]>([])
  const indexRef = useRef(0)
  const seekingRef = useRef(false)
  /**
   * Where playback commands go when this session is acting as a remote.
   *
   * Registered by DeviceProvider, which cannot be a parent of this one (it
   * needs the player it is redirecting). Inverting control through a ref means
   * every existing call site — a track row, a hero play button, the mobile
   * transport — routes to the other device without knowing that devices exist.
   * The alternative, teaching a dozen components about handoff, is how you end
   * up with the one that was missed playing two songs at once.
   */
  const remoteSinkRef = useRef<RemoteSink | null>(null)
  /** The last song a listener asked for here, to fold a double-click into one. */
  const lastPlayRequestRef = useRef<{ id: string; at: number } | null>(null)
  const shouldResumeAfterSeekRef = useRef(false)
  const playGenerationRef = useRef(0)
  const activeAudioGenerationRef = useRef(0)
  const playRetryGenRef = useRef<number | null>(null)
  /** Generation whose start we are waiting on (play requested, not yet sounding). */
  const startPendingRef = useRef(0)
  const startWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const waitingClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nearEndHandledRef = useRef(false)
  // Authoritative length of the RESOLVED stream, from stream-info. Set only
  // from that response — never from catalog metadata, whose duration is the
  // Spotify master's and can differ from the YouTube upload by 10s+ (Boston's
  // "Amanda": 272s catalog vs 257s actual), far too coarse to end a track on.
  const streamDurationRef = useRef(0)
  const nextRef = useRef<() => void>(() => undefined)
  const prevRef = useRef<() => void>(() => undefined)
  const toggleRef = useRef<() => void>(() => undefined)
  // Needed by the OS media-control handlers, which are registered in an effect
  // that runs before `seek` / `loadIndex` are defined.
  const seekRef = useRef<(seconds: number) => void>(() => undefined)
  const loadIndexRef = useRef<
    (idx: number, startAt?: number, opts?: { recovery?: boolean }) => void
  >(() => undefined)
  /** Mid-song stall recovery: per-track budget, and the pending check. */
  const stallRecoveriesRef = useRef<{ trackId: string | null; count: number }>({
    trackId: null,
    count: 0,
  })
  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /**
   * Bumped to throw the <audio> element away and build a fresh one (see the
   * frozen-clock guard). The element effect depends on it; when it re-runs it
   * reloads `pendingReloadRef` into the new element.
   */
  const [audioEpoch, setAudioEpoch] = useState(0)
  const pendingReloadRef = useRef<{ idx: number; at: number } | null>(null)
  const currentRef = useRef<Track | null>(null)
  const isPlayingRef = useRef(false)
  // Mirrors `loading` for the wedge check below, which runs outside React.
  const loadingRef = useRef(false)
  const profileIdRef = useRef(profileId)
  profileIdRef.current = profileId

  const [queue, setQueue] = useState<Track[]>([])
  const [queueIndex, setQueueIndex] = useState(0)
  /** See `lib/playQueue`: the end of the hand-queued stretch after `indexRef`. */
  const queuedEndRef = useRef(0)
  const [queuedEnd, setQueuedEnd] = useState(0)
  const [current, setCurrent] = useState<Track | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [loading, setLoading] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const elapsedRef = useRef(0)
  elapsedRef.current = elapsed
  const [duration, setDuration] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [source, setSource] = useState<StreamSource | null>(null)
  // Track whose recording is being chosen (null = dialog closed), and whether
  // it opened on its own because the match was uncertain.
  const [pickerTrack, setPickerTrack] = useState<Track | null>(null)
  const [pickerUncertain, setPickerUncertain] = useState(false)
  // Kept in sync every render, mirroring the profileIdRef pattern above.
  loadingRef.current = loading

  const [volume, setVolumeState] = useState<number>(() => {
    const stored = Number(localStorage.getItem(VOLUME_KEY))
    return Number.isFinite(stored) && stored > 0 ? stored : 70
  })

  const applyVolume = useCallback((audio: HTMLAudioElement, level: number) => {
    const clamped = Math.max(0, Math.min(100, level))
    audio.muted = clamped === 0
    if (supportsSoftwareVolume()) {
      setElementVolume(audio, clamped / 100)
    }
  }, [])

  const resumeIfNeeded = useCallback((audio: HTMLAudioElement) => {
    if (shouldResumeAfterSeekRef.current && audio.paused) {
      void audio.play().catch(() => undefined)
    }
    shouldResumeAfterSeekRef.current = false
    seekingRef.current = false
  }, [])

  const stopAudio = useCallback((audio: HTMLAudioElement) => {
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
  }, [])

  const clearStartWatchdog = useCallback(() => {
    if (startWatchdogRef.current) {
      clearTimeout(startWatchdogRef.current)
      startWatchdogRef.current = null
    }
  }, [])

  /**
   * Throw away a wedged <audio> element and resume `idx` at `at` on a new one.
   *
   * An element that has been routed into Web Audio stays there for life, so
   * when iOS strands its context (interrupted, and refusing to resume) no
   * reload of that element can make a sound again. A fresh element can. It is
   * not tapped by the visualizer (`retireAudioGraphs`), so it cannot wedge the
   * same way. iOS may refuse to autoplay the new element outside a tap; the
   * player then sits paused at the right spot and the next tap plays it.
   */
  const replaceAudioElement = useCallback((idx: number, at: number) => {
    retireAudioGraphs()
    pendingReloadRef.current = { idx, at }
    setAudioEpoch((n) => n + 1)
  }, [])

  /**
   * `audio.play()` with its failure handled rather than swallowed.
   *
   * A rejection used to vanish into `.catch(() => undefined)`, leaving the
   * spinner up and the button inert — the state a listener could only escape
   * by closing the app. Now: a play superseded by a newer load is ignored (it
   * is supposed to die); anything else ends the loading state so the next tap
   * — a real user gesture, which is what a refusal is asking for — starts it.
   */
  const requestPlay = useCallback(
    (audio: HTMLAudioElement, generation: number) => {
      let attempt: Promise<void> | undefined
      try {
        attempt = audio.play()
      } catch {
        attempt = undefined
      }
      void attempt?.catch((err: unknown) => {
        if (playGenerationRef.current !== generation) return
        if ((err as { name?: string } | null)?.name === 'AbortError') return
        startPendingRef.current = 0
        clearStartWatchdog()
        setLoading(false)
        setIsPlaying(false)
      })
    },
    [clearStartWatchdog],
  )

  const loadIndex = useCallback(
    (idx: number, startAt = 0, opts?: { recovery?: boolean }) => {
      const track = queueRef.current[idx]
      const audio = audioRef.current
      if (!track || !audio) return
      const recovery = !!opts?.recovery
      if (stallTimerRef.current) {
        clearTimeout(stallTimerRef.current)
        stallTimerRef.current = null
      }
      // A fresh play of a track gets a fresh recovery budget; a recovery
      // reload spends from the current one.
      if (!recovery || stallRecoveriesRef.current.trackId !== track.id) {
        stallRecoveriesRef.current = { trackId: track.id, count: 0 }
      }

      const generation = ++playGenerationRef.current
      const isStale = () => playGenerationRef.current !== generation

      indexRef.current = idx
      setQueueIndex(idx)
      playRetryGenRef.current = null
      startPendingRef.current = 0
      clearStartWatchdog()
      nearEndHandledRef.current = false
      streamDurationRef.current = 0 // until stream-info lands for THIS track
      setCurrent(track)
      setError(null)
      setLoading(true)
      setIsPlaying(false)
      // Showing the resume point straight away keeps a handoff from flashing
      // 0:00 on the receiving screen before the seek lands.
      setElapsed(startAt)
      setDuration(track.duration || 0)
      seekingRef.current = false
      shouldResumeAfterSeekRef.current = false

      if (waitingClearTimerRef.current) {
        clearTimeout(waitingClearTimerRef.current)
        waitingClearTimerRef.current = null
      }

      // Hard-stop the outgoing track so switches never bleed or hang.
      stopAudio(audio)
      activeAudioGenerationRef.current = 0

      prefetchStream(track.id, profileId)

      // Spotify on Safari/iOS streams via HLS (progressive, starts in seconds);
      // everything else keeps the direct /stream path.
      const useHls = canUseHls(track.id, audio)
      let fullUrl = useHls
        ? hlsUrl(track.id, profileId)
        : streamUrl(track.id, profileId)

      const applyStreamInfo = (info?: StreamInfo) => {
        if (!info) return
        const normalized = normalizeStreamDuration(info.duration)
        if (normalized > 0) {
          // Authoritative from here on: display AND end-of-track detection.
          streamDurationRef.current = normalized
          setDuration(normalized)
          // Correct the lock screen the moment the real length is known,
          // rather than leaving WebKit's estimate on screen until playback.
          publishPositionState(audio, normalized)
        }
        if (info.source === 'spotify') setSource('spotify')
        else if (info.source === 'preview') setSource('preview')
        else if (info.source === 'youtube') setSource('youtube')
      }

      /** Point the element at the stream and start fetching — without playing. */
      const attachSource = (resumeAt = 0) => {
        if (isStale() || queueRef.current[idx]?.id !== track.id) return false

        activeAudioGenerationRef.current = generation
        audio.src = fullUrl
        audio.load()

        if (resumeAt > 0) {
          const seekToPreview = () => {
            if (isStale()) return
            if (Number.isFinite(audio.duration)) {
              audio.currentTime = Math.min(resumeAt, audio.duration)
            }
          }
          if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) seekToPreview()
          else audio.addEventListener('loadedmetadata', seekToPreview, { once: true })
        }
        return true
      }

      const startPlayback = (info?: StreamInfo, sourceOverride?: StreamSource) => {
        if (isStale() || queueRef.current[idx]?.id !== track.id) return
        applyStreamInfo(info)
        // The element was pointed at the stream before stream-info answered.
        // If the server now names a different version than that URL carries
        // (a pin changed since this session last saw the track), switch to
        // the current version's URL before a single byte is played.
        // An unversioned URL (first play) is served consistently by the server
        // and keeps the bytes already buffered; only a URL naming a different
        // version is replaced.
        const loadedVersion = versionOf(fullUrl)
        if (!useHls && info?.video_id && loadedVersion && loadedVersion !== info.video_id) {
          const current = streamUrl(track.id, profileId, info.video_id)
          if (current !== fullUrl) {
            fullUrl = current
            activeAudioGenerationRef.current = generation
            audio.src = fullUrl
            audio.load()
          }
        }
        const streamSource: StreamSource =
          sourceOverride ??
          (info?.source === 'spotify'
            ? 'spotify'
            : info?.source === 'preview'
              ? 'preview'
              : 'youtube')
        setSource(streamSource)
        startPendingRef.current = generation
        requestPlay(audio, generation)
        armStartWatchdog(0)
      }

      /**
       * A start that never starts. After a burst of skipping, iOS can leave
       * the element loading forever — no error, no progress — and nothing
       * else would ever notice. Reload once; if that stalls too, stop and say
       * so, with the play button primed to try again (see `toggleLocal`).
       */
      const armStartWatchdog = (attempt: number) => {
        clearStartWatchdog()
        startWatchdogRef.current = setTimeout(() => {
          startWatchdogRef.current = null
          if (isStale() || startPendingRef.current !== generation) return
          if (activeAudioGenerationRef.current !== generation) return
          if (!audio.paused && audio.currentTime > 0) return
          // A start stuck behind a stopped audio engine: reloading this element
          // cannot help (its sound still goes through the dead context).
          if (audioGraphStopped(audio)) {
            startPendingRef.current = 0
            replaceAudioElement(idx, audio.currentTime || startAt)
            return
          }
          if (attempt === 0) {
            invalidateStreamWarm(track.id, profileId)
            audio.src = fullUrl
            audio.load()
            requestPlay(audio, generation)
            armStartWatchdog(1)
            return
          }
          startPendingRef.current = 0
          setLoading(false)
          setIsPlaying(false)
          setError('Couldn’t start this song. Tap play to try again.')
        }, START_STALL_MS)
      }

      const warmThenPlay = (resumeAt = 0) => {
        // HLS path: no whole-file prepare. Hand the <audio> element the playlist
        // URL directly — iOS fetches master → media playlist, which resolves the
        // track server-side and streams segment 0 within a couple of seconds.
        // Errors surface via the element's own 'error' event. This is what makes
        // playback work on the throttled link instead of failing in stream-info.
        if (useHls) {
          setLoading(true)
          if (track.duration > 0) setDuration(track.duration)
          if (attachSource(resumeAt)) startPlayback(undefined, 'spotify')
          return
        }

        // One round trip, not two. The element starts fetching `/stream`
        // right now — the server resolves inline and starts the bytes from a
        // bridge URL the moment the video is picked — while `stream-info`
        // runs alongside and answers from the same server-side job. Only
        // `play()` waits for it, because an uncertain match must be asked
        // about before it is heard. On desktop the audio is usually already
        // buffered by then; iOS defers the fetch until `play()`, and gets a
        // stream whose resolution has already been done.
        setLoading(true)
        attachSource(resumeAt)
        void (async () => {
          let info: StreamInfo | undefined
          try {
            info = await waitForStream(track.id, profileId)
          } catch {
            if (isStale()) return
            stopAudio(audio)
            activeAudioGenerationRef.current = 0
            setError('Could not prepare this track for playback.')
            setLoading(false)
            return
          }
          if (isStale()) return
          if (info?.needs_choice) {
            // The resolver is not sure this is the right recording. Ask before
            // playing rather than after: hearing three seconds of a karaoke
            // backing track is a worse experience than one tap to confirm.
            stopAudio(audio)
            activeAudioGenerationRef.current = 0
            setLoading(false)
            setPickerTrack(track)
            setPickerUncertain(true)
            return
          }
          startPlayback(info)
        })()
      }

      // Go straight to the real track — never bridge through the preview clip.
      //
      // This used to start the 30s preview instantly and swap in the full
      // stream once it resolved, back when a cold yt-dlp resolve took tens of
      // seconds. It is now ~4s cold and usually already warm (prefetchStream
      // fires on pointer-down), so the bridge mostly produced a ~1s blip of the
      // WRONG audio: provider previews are excerpts from the middle of a song,
      // so listeners heard the hook and then got yanked back to the intro.
      // A brief loading state is far better UX than briefly-wrong audio.
      // Previews remain the backend's genuine last-resort fallback when no
      // YouTube match resolves at all (StreamInfo.source === 'preview').
      setSource(null)
      warmThenPlay(startAt)

      void (async () => {
        const enriched = await enrichTrackArt(track, profileId)
        if (enriched.id === queueRef.current[idx]?.id) {
          if (enriched.cover || enriched.cover_large) {
            queueRef.current[idx] = enriched
            setQueue([...queueRef.current])
            setCurrent(enriched)
          }
          // Only a real play is a "recently played" — not a reload to
          // recover a stall or to apply a version choice.
          if (!recovery) void addRecent(profileId, enriched).catch(() => undefined)
        }
      })()
    },
    [profileId, stopAudio, requestPlay, clearStartWatchdog, replaceAudioElement],
  )

  loadIndexRef.current = loadIndex

  const queueSnapshot = useCallback(
    (): QueueState => ({
      tracks: queueRef.current,
      index: indexRef.current,
      queuedEnd: queuedEndRef.current,
    }),
    [],
  )

  /** Commit a new queue (refs first, for code that reads them right away). */
  const applyQueue = useCallback((next: QueueState) => {
    queueRef.current = next.tracks
    queuedEndRef.current = next.queuedEnd
    setQueue(next.tracks)
    setQueuedEnd(next.queuedEnd)
  }, [])

  const playTracksLocal = useCallback(
    (tracks: Track[], startIndex = 0, startAt = 0, keepQueued = false) => {
      if (tracks.length === 0) return
      // A list the listener picked keeps their hand-queued songs right after
      // the tapped one; a handoff from another device brings its own queue.
      const next = startList(queueSnapshot(), tracks, startIndex, keepQueued)
      applyQueue(next)
      // No warming here: `loadIndex` starts this track, and the next one is
      // warmed only once this one has actually been listened to (see the
      // effect below). Warming it on every tap meant a listener skipping
      // through ten songs also queued ten guesses on the server.
      loadIndex(next.index, startAt)
    },
    [loadIndex, queueSnapshot, applyQueue],
  )

  const addToQueueLocal = useCallback(
    (track: Track, mode: EnqueueMode): QueueResult => {
      if (!currentRef.current) {
        playTracksLocal([track], 0)
        return { kind: 'playing' }
      }
      const result = enqueue(queueSnapshot(), track, mode)
      applyQueue(result.state)
      // The queue had run out and stopped: queueing a song is asking to hear
      // it, so start it rather than leave it waiting behind a silent player.
      const audio = audioRef.current
      const idle =
        !isPlayingRef.current && !loadingRef.current && !!audio && !audio.currentSrc
      if (idle) {
        loadIndex(result.at)
        return { kind: 'playing' }
      }
      return { kind: 'queued', entry: result.entry, mode }
    },
    [playTracksLocal, queueSnapshot, applyQueue, loadIndex],
  )

  const addToQueue = useCallback(
    (track: Track, mode: EnqueueMode): QueueResult => {
      const sink = remoteSinkRef.current
      if (sink) {
        sink.enqueue(track, mode)
        return { kind: 'remote', mode }
      }
      return addToQueueLocal(track, mode)
    },
    [addToQueueLocal],
  )

  const undoEnqueue = useCallback(
    (entry: Track) => applyQueue(removeEntry(queueSnapshot(), entry)),
    [applyQueue, queueSnapshot],
  )

  const removeFromQueue = useCallback(
    (at: number) => applyQueue(removeAt(queueSnapshot(), at)),
    [applyQueue, queueSnapshot],
  )

  const clearQueue = useCallback(
    () => applyQueue(clearQueued(queueSnapshot())),
    [applyQueue, queueSnapshot],
  )

  const jumpTo = useCallback(
    (at: number) => {
      if (at > indexRef.current && at < queueRef.current.length) loadIndex(at)
    },
    [loadIndex],
  )

  const playTracks = useCallback(
    (tracks: Track[], startIndex = 0, startAt = 0) => {
      if (tracks.length === 0) return
      const idx = Math.max(0, Math.min(startIndex, tracks.length - 1))
      // A double-click or double tap is one request (see `isRepeatPlay`).
      const id = tracks[idx].id
      const now = performance.now()
      if (startAt === 0 && isRepeatPlay(lastPlayRequestRef.current, id, now)) return
      lastPlayRequestRef.current = { id, at: now }
      const sink = remoteSinkRef.current
      if (sink) {
        sink.play(tracks, idx)
        return
      }
      playTracksLocal(tracks, idx, startAt, true)
    },
    [playTracksLocal],
  )

  const playTrack = useCallback(
    (track: Track) => playTracks([track], 0),
    [playTracks],
  )

  const nextLocal = useCallback(() => {
    const idx = indexRef.current + 1
    if (idx < queueRef.current.length) loadIndex(idx)
    else {
      const audio = audioRef.current
      if (audio) stopAudio(audio)
      setIsPlaying(false)
      setLoading(false)
    }
  }, [loadIndex, stopAudio])

  nextRef.current = nextLocal
  currentRef.current = current
  isPlayingRef.current = isPlaying

  const next = useCallback(() => {
    const sink = remoteSinkRef.current
    if (sink) sink.next()
    else nextLocal()
  }, [nextLocal])

  const prevLocal = useCallback(() => {
    const audio = audioRef.current
    if (audio && audio.currentTime > 3) {
      audio.currentTime = 0
      setElapsed(0)
      return
    }
    const idx = indexRef.current - 1
    if (idx >= 0) loadIndex(idx)
    else if (audio) {
      audio.currentTime = 0
      setElapsed(0)
    }
  }, [loadIndex])

  prevRef.current = prevLocal

  const prev = useCallback(() => {
    const sink = remoteSinkRef.current
    if (sink) sink.prev()
    else prevLocal()
  }, [prevLocal])

  // An app update must never cut a song off. Both reload paths — the build
  // watcher and the service worker taking control — defer while this is true.
  useEffect(() => {
    const busy = () => isPlayingRef.current
    setUpdateBlocker(busy)
    setPwaPlaybackBusy(busy)
  }, [])

  useEffect(() => {
    configureIOSAudioSession()
  }, [])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return

    const ms = navigator.mediaSession
    const track = current

    if (track) {
      const art = track.cover_large || track.cover
      const artwork =
        art && art.startsWith('http')
          ? [{ src: art, sizes: '512x512', type: 'image/jpeg' as const }]
          : []
      ms.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album || '',
        artwork,
      })
    } else {
      ms.metadata = null
    }

    ms.playbackState = isPlaying ? 'playing' : 'paused'

    ms.setActionHandler('play', () => toggleRef.current())
    ms.setActionHandler('pause', () => toggleRef.current())
    ms.setActionHandler('previoustrack', () => prevRef.current())
    ms.setActionHandler('nexttrack', () => nextRef.current())

    // Scrubbing from the lock screen. Without these the OS renders a progress
    // bar the user cannot actually drag — and on iOS an unhandled `seekto` is
    // part of why the controls felt broken. Each is registered defensively:
    // older WebKit throws NotSupportedError for actions it does not implement,
    // and one throw would abort the rest of this setup.
    const safeHandler = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler,
    ) => {
      try {
        ms.setActionHandler(action, handler)
      } catch {
        /* action unsupported on this platform */
      }
    }

    safeHandler('seekto', (details) => {
      const audio = audioRef.current
      if (!audio) return
      const target = details.seekTime
      if (typeof target !== 'number' || !Number.isFinite(target)) return
      seekRef.current(target)
    })
    safeHandler('seekbackward', (details) => {
      const audio = audioRef.current
      if (!audio) return
      const offset = details.seekOffset ?? 10
      seekRef.current(Math.max(0, audio.currentTime - offset))
    })
    safeHandler('seekforward', (details) => {
      const audio = audioRef.current
      if (!audio) return
      const offset = details.seekOffset ?? 10
      const total = trustedDuration(audio.duration, streamDurationRef.current)
      const target = audio.currentTime + offset
      seekRef.current(total > 0 ? Math.min(target, total) : target)
    })

    // Seed the timeline immediately on track change so the lock screen never
    // shows the previous song's length while the new one loads.
    const audio = audioRef.current
    if (audio) publishPositionState(audio, streamDurationRef.current)

    return () => {
      ms.setActionHandler('play', null)
      ms.setActionHandler('pause', null)
      ms.setActionHandler('previoustrack', null)
      ms.setActionHandler('nexttrack', null)
      for (const action of [
        'seekto',
        'seekbackward',
        'seekforward',
      ] as const) {
        try {
          ms.setActionHandler(action, null)
        } catch {
          /* never registered */
        }
      }
    }
  }, [current, isPlaying])

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return
      const audio = audioRef.current
      if (!audio || !currentRef.current) return

      // Recover a wedged transport before anything else.
      //
      // iOS freezes JS and networking for a backgrounded PWA. When the queue
      // advances while the phone is locked, `loadIndex` clears the element's
      // src and then awaits `stream-info` — and that fetch can be suspended
      // mid-flight and never resolve. The element is left with no source, so
      // the next song simply never plays and the app stays dead until it is
      // force-quit, which is exactly what was reported. Reloading the current
      // index rebuilds it. Redundant reloads are safe: `loadIndex` bumps the
      // play generation, so any load still in flight becomes stale and its
      // completion is ignored rather than fighting this one.
      // Only when we were actually mid-playback or mid-load. At the end of a
      // queue the element is legitimately source-less and idle; reloading then
      // would restart the last song on its own.
      if (
        currentRef.current &&
        !audio.currentSrc &&
        (isPlayingRef.current || loadingRef.current)
      ) {
        loadIndexRef.current(indexRef.current)
        return
      }

      const total = trustedDuration(audio.duration, streamDurationRef.current)
      if (audio.ended || (total > 0 && audio.currentTime >= total - 0.25)) {
        nearEndHandledRef.current = true
        announceTrackEnded({
          trackId: currentRef.current.id,
          duration: total || currentRef.current.duration,
        })
        nextRef.current()
        return
      }

      if (isPlayingRef.current && audio.paused && !audio.ended) {
        void audio.play().catch(() => undefined)
      }

      // Re-assert the timeline: iOS drops position state while suspended, so
      // the controls can come back showing a stale length or a frozen scrubber.
      publishPositionState(audio, streamDurationRef.current)
    }

    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    const audio = new Audio()
    audio.preload = 'auto'
    audio.setAttribute('playsinline', 'true')
    applyVolume(audio, volume)
    audioRef.current = audio

    const isCurrentGeneration = () =>
      activeAudioGenerationRef.current === playGenerationRef.current &&
      activeAudioGenerationRef.current !== 0

    const onTime = () => {
      if (!seekingRef.current && isCurrentGeneration()) {
        setElapsed(audio.currentTime)
        publishPositionState(audio, streamDurationRef.current)

        // Advance at the REAL end. Two failure modes converge here: iOS often
        // suspends JS before `ended` fires when the screen locks, and iOS also
        // over-reports duration — so when the audio data runs out the element
        // plays silence toward its invented end and `ended` never arrives.
        // Keying off the trusted length ends the track on time in both cases.
        const total = trustedDuration(audio.duration, streamDurationRef.current)
        if (
          isIOS() &&
          total > 0 &&
          audio.currentTime >= total - 0.4 &&
          !nearEndHandledRef.current
        ) {
          nearEndHandledRef.current = true
          const ended = currentRef.current
          if (ended) announceTrackEnded({ trackId: ended.id, duration: total })
          nextRef.current()
        }
      }
    }
    const onMeta = () => {
      if (!isCurrentGeneration()) return
      // Never clobber the authoritative length with the element's estimate.
      const total = trustedDuration(audio.duration, streamDurationRef.current)
      if (total > 0) setDuration(total)
      publishPositionState(audio, streamDurationRef.current)
    }
    // `playing` only fires once the element actually has data to render, so on
    // a cold start it can trail the click by seconds — and for that whole
    // window the transport showed Play while the track was already starting.
    // `play` fires the moment playback is no longer paused, which is the honest
    // moment to flip the button. `pause` still corrects it if the start fails,
    // so this is optimistic but self-healing rather than a guess.
    const onPlay = () => {
      if (!isCurrentGeneration()) return
      setIsPlaying(true)
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing'
      }
    }
    const onPlaying = () => {
      if (!isCurrentGeneration()) return
      if (stallTimerRef.current) {
        clearTimeout(stallTimerRef.current)
        stallTimerRef.current = null
      }
      startPendingRef.current = 0
      if (startWatchdogRef.current) {
        clearTimeout(startWatchdogRef.current)
        startWatchdogRef.current = null
      }
      if (waitingClearTimerRef.current) {
        clearTimeout(waitingClearTimerRef.current)
        waitingClearTimerRef.current = null
      }
      playRetryGenRef.current = null
      setLoading(false)
      setIsPlaying(true)
      setError(null)

      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing'
      }
    }
    const onWaiting = () => {
      if (!isCurrentGeneration()) return
      // Mid-song stall guard. A stream that keeps asking for data it never
      // gets (the version-switch loop was one) fires `waiting` and nothing
      // else — no error for the handler below to act on. If the clock has not
      // moved in STALL_RECOVER_MS, reload from the same spot, at most
      // MAX_STALL_RECOVERIES times per track, then give up visibly.
      if (audio.currentTime > 1 && !stallTimerRef.current) {
        const at = audio.currentTime
        const gen = playGenerationRef.current
        stallTimerRef.current = setTimeout(() => {
          stallTimerRef.current = null
          if (playGenerationRef.current !== gen || !isCurrentGeneration()) return
          if (audio.paused || Math.abs(audio.currentTime - at) > 0.5) return
          const budget = stallRecoveriesRef.current
          const track = queueRef.current[indexRef.current]
          if (!track) return
          if (budget.trackId === track.id && budget.count >= MAX_STALL_RECOVERIES) {
            setLoading(false)
            setError('Playback keeps stalling on this song. Tap play to retry.')
            stopAudio(audio)
            return
          }
          stallRecoveriesRef.current = {
            trackId: track.id,
            count: (budget.trackId === track.id ? budget.count : 0) + 1,
          }
          forgetStreamVersion(track.id)
          invalidateStreamWarm(track.id, profileIdRef.current)
          loadIndexRef.current(indexRef.current, at, { recovery: true })
        }, STALL_RECOVER_MS)
      }
      setLoading(true)
      if (waitingClearTimerRef.current) clearTimeout(waitingClearTimerRef.current)
      waitingClearTimerRef.current = setTimeout(() => {
        if (isCurrentGeneration()) setLoading(false)
      }, 15_000)
    }
    const onPause = () => {
      if (isCurrentGeneration()) {
        setIsPlaying(false)
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'paused'
        }
      }
    }
    const onEnded = () => {
      if (!isCurrentGeneration()) return
      nearEndHandledRef.current = true
      const ended = currentRef.current
      if (ended) {
        announceTrackEnded({
          trackId: ended.id,
          duration:
            trustedDuration(audio.duration, streamDurationRef.current) || ended.duration,
        })
      }
      nextRef.current()
    }
    const onSeeked = () => {
      if (!isCurrentGeneration()) return
      setElapsed(audio.currentTime)
      publishPositionState(audio, streamDurationRef.current)
      resumeIfNeeded(audio)
    }
    const onError = () => {
      if (!isCurrentGeneration()) return

      setLoading(false)
      const code = audio.error?.code
      if (code === MediaError.MEDIA_ERR_ABORTED || seekingRef.current) {
        seekingRef.current = false
        shouldResumeAfterSeekRef.current = false
        return
      }

      const gen = playGenerationRef.current
      const track = queueRef.current[indexRef.current]
      if (track && playRetryGenRef.current !== gen) {
        playRetryGenRef.current = gen
        // HLS retry stays on the progressive path — just reload the playlist.
        if (canUseHls(track.id, audio)) {
          audio.src = hlsUrl(track.id, profileIdRef.current)
          audio.load()
          requestPlay(audio, gen)
          return
        }
        // A 409 (the version behind this URL changed) or a dead stream: drop
        // the remembered version so the reload asks the server what is current.
        forgetStreamVersion(track.id)
        invalidateStreamWarm(track.id, profileIdRef.current)
        void waitForStream(track.id, profileIdRef.current)
          .catch(() => undefined)
          .finally(() => {
            if (playGenerationRef.current !== gen || !audioRef.current) return
            audioRef.current.src = streamUrl(track.id, profileIdRef.current)
            audioRef.current.load()
            requestPlay(audioRef.current, gen)
          })
        return
      }

      setError('Sorry, we couldn’t find a playable version of this track.')
      stopAudio(audio)
      setIsPlaying(false)
    }

    audio.addEventListener('timeupdate', onTime)
    audio.addEventListener('loadedmetadata', onMeta)
    audio.addEventListener('durationchange', onMeta)
    audio.addEventListener('play', onPlay)
    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('waiting', onWaiting)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('seeked', onSeeked)
    audio.addEventListener('error', onError)

    // Frozen-clock guard. An element can say it is playing — not paused, no
    // `waiting`, no `error` — while its clock stands still: iOS stranded the
    // Web Audio context behind it (2026-12-03, e68's iPhone: stuck 1s into a
    // song for five minutes, then every tap sat at 0:00). Sample once a second.
    // A stopped context gets one resume; after that, or for a frozen element
    // with no graph, rebuild — spending the same per-track budget as stalls.
    const frozen = new FrozenClock()
    let resumedGen = 0
    const frozenTimer = setInterval(() => {
      const engineStopped = audioGraphStopped(audio)
      const stuck = frozen.sample({
        now: performance.now(),
        currentTime: audio.currentTime,
        wantsToPlay:
          isCurrentGeneration() &&
          !!audio.currentSrc &&
          !audio.paused &&
          !audio.ended &&
          !seekingRef.current,
        hasData: audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA,
        engineStopped,
      })
      if (!stuck) return
      const gen = playGenerationRef.current
      if (engineStopped && resumedGen !== gen) {
        resumedGen = gen
        resumeAudioGraph(audio)
        return
      }
      const idx = indexRef.current
      const track = queueRef.current[idx]
      if (!track) return
      const at = audio.currentTime
      const budget = stallRecoveriesRef.current
      if (budget.trackId === track.id && budget.count >= MAX_STALL_RECOVERIES) {
        setLoading(false)
        setIsPlaying(false)
        setError('Playback keeps stalling on this song. Tap play to retry.')
        stopAudio(audio)
        return
      }
      stallRecoveriesRef.current = {
        trackId: track.id,
        count: (budget.trackId === track.id ? budget.count : 0) + 1,
      }
      if (hasAudioGraph(audio)) {
        replaceAudioElement(idx, at)
      } else {
        invalidateStreamWarm(track.id, profileIdRef.current)
        loadIndexRef.current(idx, at, { recovery: true })
      }
    }, 1_000)

    // A replacement element picks up where the wedged one stopped.
    const pending = pendingReloadRef.current
    if (pending) {
      pendingReloadRef.current = null
      loadIndexRef.current(pending.idx, pending.at, { recovery: true })
    }

    return () => {
      clearInterval(frozenTimer)
      if (waitingClearTimerRef.current) clearTimeout(waitingClearTimerRef.current)
      stopAudio(audio)
      audio.removeEventListener('timeupdate', onTime)
      audio.removeEventListener('loadedmetadata', onMeta)
      audio.removeEventListener('durationchange', onMeta)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('waiting', onWaiting)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('seeked', onSeeked)
      audio.removeEventListener('error', onError)
      audioRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [next, applyVolume, resumeIfNeeded, stopAudio, requestPlay, replaceAudioElement, audioEpoch])

  // Warm the next track once this one has settled into playing — a listener
  // still skipping around has not decided, and every guess costs the server
  // YouTube requests that the song they do land on needs.
  const currentId = current?.id ?? null
  useEffect(() => {
    if (!isPlaying || !currentId) return
    const timer = setTimeout(() => {
      const nextTrack = queueRef.current[indexRef.current + 1]
      if (nextTrack) prefetchTracks([nextTrack], profileId, 'queue')
    }, NEXT_WARM_DELAY_MS)
    return () => clearTimeout(timer)
  }, [isPlaying, currentId, profileId])

  const toggleLocal = useCallback(() => {
    const audio = audioRef.current
    if (!audio || !current) return
    if (!audio.paused) {
      startPendingRef.current = 0
      clearStartWatchdog()
      audio.pause()
      return
    }
    // After a failure the element may hold nothing to play: its source was
    // cleared, it errored, or it belongs to an older load. `play()` on that is
    // a silent no-op, which is how a stuck track used to need an app restart.
    // Reload the current track from where it was instead.
    const detached =
      !audio.currentSrc ||
      audio.error !== null ||
      activeAudioGenerationRef.current !== playGenerationRef.current ||
      activeAudioGenerationRef.current === 0
    if (detached) {
      loadIndexRef.current(indexRef.current, audio.currentTime || elapsedRef.current)
      return
    }
    requestPlay(audio, playGenerationRef.current)
  }, [current, requestPlay, clearStartWatchdog])

  // Internal callers (media-session handlers, end-of-track advance) always mean
  // *this* element, so they keep the local implementations.
  toggleRef.current = toggleLocal

  const toggle = useCallback(() => {
    const sink = remoteSinkRef.current
    if (sink) sink.toggle()
    else toggleLocal()
  }, [toggleLocal])

  const seekLocal = useCallback(
    (seconds: number) => {
      const audio = audioRef.current
      if (!audio) return

      // Clamp seeks to the real end too — otherwise the scrubber lets you drag
      // into the silent tail iOS invents past the end of the audio.
      const maxDuration =
        trustedDuration(audio.duration, streamDurationRef.current) || duration
      const target = Math.max(0, Math.min(seconds, maxDuration || seconds))
      shouldResumeAfterSeekRef.current = !audio.paused && !audio.ended
      seekingRef.current = true
      setElapsed(target)

      const applySeek = () => {
        try {
          audio.currentTime = target
        } catch {
          seekingRef.current = false
          shouldResumeAfterSeekRef.current = false
          return
        }

        if (audio.seeking) return
        resumeIfNeeded(audio)
      }

      if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
        audio.addEventListener('loadedmetadata', applySeek, { once: true })
        return
      }

      applySeek()

      window.setTimeout(() => {
        if (seekingRef.current) resumeIfNeeded(audio)
      }, 300)
    },
    [duration, resumeIfNeeded],
  )

  seekRef.current = seekLocal

  const seek = useCallback(
    (seconds: number) => {
      const sink = remoteSinkRef.current
      if (sink) sink.seek(seconds)
      else seekLocal(seconds)
    },
    [seekLocal],
  )

  const setVolumeLocal = useCallback(
    (value: number) => {
      const clamped = Math.max(0, Math.min(100, value))
      setVolumeState(clamped)
      localStorage.setItem(VOLUME_KEY, String(clamped))
      if (audioRef.current) applyVolume(audioRef.current, clamped)
    },
    [applyVolume],
  )

  const setVolume = useCallback(
    (value: number) => {
      const sink = remoteSinkRef.current
      if (sink) sink.setVolume(value)
      else setVolumeLocal(value)
    },
    [setVolumeLocal],
  )

  /** Take over playback commands for this session. Pass null to hand back. */
  const registerRemoteSink = useCallback((sink: RemoteSink | null) => {
    remoteSinkRef.current = sink
  }, [])

  // Everything a remote must be able to drive *here*, bypassing its own
  // redirection — this is what executes a handoff that arrives from elsewhere.
  const local = useMemo(
    () => ({
      playTracks: playTracksLocal,
      toggle: toggleLocal,
      seek: seekLocal,
      next: nextLocal,
      prev: prevLocal,
      setVolume: setVolumeLocal,
      addToQueue: addToQueueLocal,
    }),
    [
      playTracksLocal,
      toggleLocal,
      seekLocal,
      nextLocal,
      prevLocal,
      setVolumeLocal,
      addToQueueLocal,
    ],
  )

  const openVersionPicker = useCallback((track?: Track | null) => {
    const target = track ?? currentRef.current
    if (!target) return
    setPickerUncertain(false)
    setPickerTrack(target)
  }, [])

  const closeVersionPicker = useCallback(() => {
    setPickerTrack(null)
    setPickerUncertain(false)
  }, [])

  /**
   * Pin the chosen version and start it.
   *
   * The pin is server-side and permanent, so this fixes both the current play
   * and every future one — nobody should have to correct the same track twice.
   */
  const applyVersionChoice = useCallback(
    async (videoId: string) => {
      const track = pickerTrack
      if (!track) return
      const info = await chooseTrackVideo(track.id, videoId, profileId)

      // The pinned version is authoritative the moment the server confirms it,
      // so adopt its length immediately rather than waiting for the reload to
      // re-derive it. Prevents the transport showing the previous version's
      // duration during the swap.
      const picked = normalizeStreamDuration(info.duration)
      if (picked > 0) streamDurationRef.current = picked

      const queueIdx = queueRef.current.findIndex((t) => t.id === track.id)
      if (queueIdx !== -1) {
        // Replay through the normal load path so generations, duration and
        // source state are established exactly as a fresh play would. The
        // URL now names the chosen version (see `streamUrl`), so the element
        // starts a new resource instead of reading the old one's layout into
        // the new file. Not a new "recently played" entry: same song.
        loadIndex(queueIdx, 0, { recovery: true })
        return
      }
      // Chosen for a track that is not in the current queue. Silently doing
      // nothing here is what makes the picker read as "broken" — the user
      // confirms a version and the app appears to ignore it. Play it instead.
      playTracks([track], 0)
    },
    [pickerTrack, profileId, loadIndex, playTracks],
  )

  const value = useMemo<PlayerApi>(
    () => ({
      profileId,
      audioElementRef: audioRef,
      queue,
      current,
      isPlaying,
      loading,
      elapsed,
      duration,
      volume,
      source,
      error,
      playTracks,
      playTrack,
      local,
      registerRemoteSink,
      toggle,
      next,
      prev,
      seek,
      setVolume,
      openVersionPicker,
      queueIndex,
      queuedEnd,
      addToQueue,
      undoEnqueue,
      removeFromQueue,
      clearQueue,
      jumpTo,
    }),
    [
      profileId,
      queue,
      current,
      isPlaying,
      loading,
      elapsed,
      duration,
      volume,
      source,
      error,
      playTracks,
      playTrack,
      local,
      registerRemoteSink,
      toggle,
      next,
      prev,
      seek,
      setVolume,
      openVersionPicker,
      queueIndex,
      queuedEnd,
      addToQueue,
      undoEnqueue,
      removeFromQueue,
      clearQueue,
      jumpTo,
    ],
  )

  return (
    <PlayerContext.Provider value={value}>
      {children}
      <VersionPicker
        track={pickerTrack}
        profileId={profileId}
        uncertain={pickerUncertain}
        onClose={closeVersionPicker}
        onChoose={applyVersionChoice}
      />
    </PlayerContext.Provider>
  )
}

export function usePlayer(): PlayerApi {
  const ctx = useContext(PlayerContext)
  if (!ctx) throw new Error('usePlayer must be used within a PlayerProvider')
  return ctx
}
