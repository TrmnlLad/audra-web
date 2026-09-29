/**
 * Playback events that cross context boundaries without a React dependency.
 *
 * `PlayerProvider` owns the audio element and `DeviceProvider` owns the
 * heartbeat; the device layer sits *inside* the player, so the player cannot
 * call it. A DOM event on `window` is the cheapest honest bridge: no ref
 * plumbing, no extra context, and a listener that can be tested with plain
 * `dispatchEvent`.
 */

export const TRACK_ENDED_EVENT = 'audra:track-ended'

export interface TrackEndedDetail {
  trackId: string
  /** Trusted length in seconds — the position the ended beat should report. */
  duration: number
}

/** Announce that the current track played to its end (or its trusted end). */
export function announceTrackEnded(detail: TrackEndedDetail): void {
  window.dispatchEvent(new CustomEvent<TrackEndedDetail>(TRACK_ENDED_EVENT, { detail }))
}

/** Subscribe to track-ended announcements. Returns the unsubscribe. */
export function onTrackEnded(handler: (detail: TrackEndedDetail) => void): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<TrackEndedDetail>).detail
    if (detail && typeof detail.trackId === 'string') handler(detail)
  }
  window.addEventListener(TRACK_ENDED_EVENT, listener)
  return () => window.removeEventListener(TRACK_ENDED_EVENT, listener)
}
