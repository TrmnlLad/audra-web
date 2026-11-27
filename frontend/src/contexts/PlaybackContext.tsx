import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { RemoteDevice } from '@/api/devices'
import { useDevices } from '@/contexts/DeviceContext'
import { usePlayer, type QueueResult } from '@/contexts/PlayerContext'
import type { EnqueueMode } from '@/lib/playQueue'
import type { Track } from '@/types'

/**
 * What is playing and how to control it — split by how often it changes.
 *
 * Almost everything in the app that cares about playback cares about *what* is
 * playing, not *where in it we are*: a track row highlights the current song, a
 * card shows a pause icon, the backdrop pulls its colour from the artwork. Only
 * a handful of surfaces render a clock.
 *
 * Those two things update at wildly different rates. Position changes several
 * times a second; the track changes every few minutes. Serving both from one
 * context meant every list row in a long library view re-rendered on every tick
 * of the timeline, which is exactly the kind of cost that shows up as a click
 * feeling sluggish rather than as anything obviously broken.
 *
 * So there are two contexts. `usePlaybackSurface` subscribes to the slow half.
 * `usePlayback` adds the clock and is for the few components that draw one.
 */
export interface PlaybackSurface {
  profileId: number
  track: Track | null
  isPlaying: boolean
  loading: boolean
  error: string | null
  volume: number
  playTracks: (tracks: Track[], startIndex?: number, startAt?: number) => void
  playTrack: (track: Track) => void
  toggle: () => void
  next: () => void
  prev: () => void
  seek: (seconds: number) => void
  setVolume: (value: number) => void
  openVersionPicker: (track?: Track | null) => void
  /** True when the transport controls act on another device. */
  isRemote: boolean
  remoteName: string | null
  remoteKind: RemoteDevice['kind'] | null
  /** The remote device has stopped reporting — commands will not land. */
  remoteStale: boolean
  /** The remote device did not act on the last command in time (asleep). */
  remoteUnresponsive: boolean
  /** Bring playback back to this device. */
  playHere: () => void
  /** "Add to queue" / "Play next", on whichever device is playing. */
  addToQueue: (track: Track, mode: EnqueueMode) => QueueResult
  undoEnqueue: (entry: Track) => void
}

export interface PlaybackClock {
  elapsed: number
  duration: number
}

const SurfaceContext = createContext<PlaybackSurface | null>(null)
const ClockContext = createContext<PlaybackClock | null>(null)

export function PlaybackProvider({ children }: { children: ReactNode }) {
  const player = usePlayer()
  const { remote, playHere } = useDevices()

  // When both sides are on the same song, the local copy is the richer one —
  // it carries the explicit flag, artist link and album. Position and duration
  // still come from whoever is playing.
  const sameTrack = !!remote?.track && remote.track.id === player.current?.id
  const track = remote ? (sameTrack ? player.current : remote.track) : player.current

  const isPlaying = remote ? remote.isPlaying : player.isPlaying
  // A device that says it is playing but has not named a track yet is still
  // spinning up the handoff.
  const loading = remote ? !remote.track && remote.device.is_playing : player.loading
  const volume = remote ? remote.volume : player.volume
  const error = remote ? null : player.error
  const elapsed = remote ? remote.position : player.elapsed
  const duration = remote
    ? remote.duration || track?.duration || 0
    : player.duration || player.current?.duration || 0

  const isRemote = !!remote
  const remoteName = remote?.device.name ?? null
  const remoteKind = remote?.device.kind ?? null
  const remoteStale = remote?.stale ?? false
  const remoteUnresponsive = remote?.unresponsive ?? false

  const {
    profileId,
    playTracks,
    playTrack,
    toggle,
    next,
    prev,
    seek,
    setVolume,
    openVersionPicker,
    addToQueue,
    undoEnqueue,
  } = player

  const surface = useMemo<PlaybackSurface>(
    () => ({
      profileId,
      track,
      isPlaying,
      loading,
      error,
      volume,
      playTracks,
      playTrack,
      toggle,
      next,
      prev,
      seek,
      setVolume,
      openVersionPicker,
      isRemote,
      remoteName,
      remoteKind,
      remoteStale,
      remoteUnresponsive,
      playHere: () => void playHere(),
      addToQueue,
      undoEnqueue,
    }),
    [
      profileId,
      track,
      isPlaying,
      loading,
      error,
      volume,
      playTracks,
      playTrack,
      toggle,
      next,
      prev,
      seek,
      setVolume,
      openVersionPicker,
      isRemote,
      remoteName,
      remoteKind,
      remoteStale,
      remoteUnresponsive,
      playHere,
      addToQueue,
      undoEnqueue,
    ],
  )

  const clock = useMemo<PlaybackClock>(() => ({ elapsed, duration }), [elapsed, duration])

  return (
    <SurfaceContext.Provider value={surface}>
      <ClockContext.Provider value={clock}>{children}</ClockContext.Provider>
    </SurfaceContext.Provider>
  )
}

/** What is playing and how to control it, without subscribing to the clock. */
export function usePlaybackSurface(): PlaybackSurface {
  const ctx = useContext(SurfaceContext)
  if (!ctx) throw new Error('usePlaybackSurface must be used within PlaybackProvider')
  return ctx
}

/** The running timeline. Only for components that actually draw one. */
export function usePlaybackClock(): PlaybackClock {
  const ctx = useContext(ClockContext)
  if (!ctx) throw new Error('usePlaybackClock must be used within PlaybackProvider')
  return ctx
}

/** Everything, clock included. */
export function usePlayback(): PlaybackSurface & PlaybackClock {
  return { ...usePlaybackSurface(), ...usePlaybackClock() }
}
