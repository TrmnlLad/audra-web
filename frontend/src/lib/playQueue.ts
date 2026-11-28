/**
 * The play queue, Spotify's way.
 *
 * One array holds everything: what has played, the current song at `index`,
 * and what comes after. Songs a listener queues by hand sit right after the
 * current song, in the order they were added, ahead of the rest of the album
 * or playlist. `queuedEnd` is the position of the last of them, so the
 * hand-queued stretch is `(index, queuedEnd]` and it empties itself as
 * playback moves past it.
 *
 * - "Add to queue" goes to the end of that stretch: first added, first played.
 * - "Play next" goes straight after the current song.
 * - Starting a new album or playlist keeps the hand-queued songs: they play
 *   after the song that was tapped, then the new list continues. Queueing
 *   three songs and then picking an album should not throw the three away.
 *
 * Pure functions over plain data, so every rule here is tested directly.
 */
import type { Track } from '@/types'
import type { QueueItem } from '@/api/devices'

export interface QueueState {
  tracks: Track[]
  index: number
  /** Position of the last hand-queued song; at or below `index` when none. */
  queuedEnd: number
}

export type EnqueueMode = 'next' | 'end'

export interface QueueEntry {
  track: Track
  /** Position in `tracks`, for jumping to it or removing it. */
  at: number
}

/** How many hand-queued songs are still ahead of the current one. */
export function queuedCount(state: QueueState): number {
  return Math.max(0, state.queuedEnd - state.index)
}

/** What plays after the current song: the hand-queued part, then the rest. */
export function upNext(state: QueueState): { queued: QueueEntry[]; context: QueueEntry[] } {
  const split = state.index + queuedCount(state)
  const queued: QueueEntry[] = []
  const context: QueueEntry[] = []
  for (let at = state.index + 1; at < state.tracks.length; at++) {
    ;(at <= split ? queued : context).push({ track: state.tracks[at], at })
  }
  return { queued, context }
}

/**
 * Queue a song. The track is copied, so the same song queued twice is two
 * entries that can be removed (or undone) one at a time.
 */
export function enqueue(
  state: QueueState,
  track: Track,
  mode: EnqueueMode,
): { state: QueueState; entry: Track; at: number } {
  const entry = { ...track }
  const end = state.index + queuedCount(state)
  const at = mode === 'next' ? state.index + 1 : end + 1
  const tracks = [...state.tracks.slice(0, at), entry, ...state.tracks.slice(at)]
  return { state: { tracks, index: state.index, queuedEnd: end + 1 }, entry, at }
}

/** Take a song out of what is coming up. The current song cannot be removed. */
export function removeAt(state: QueueState, at: number): QueueState {
  if (at <= state.index || at >= state.tracks.length) return state
  const tracks = [...state.tracks.slice(0, at), ...state.tracks.slice(at + 1)]
  const queuedEnd = at <= state.queuedEnd ? state.queuedEnd - 1 : state.queuedEnd
  return { tracks, index: state.index, queuedEnd }
}

/** Undo an enqueue: remove that exact entry, wherever it has moved to. */
export function removeEntry(state: QueueState, entry: Track): QueueState {
  const at = state.tracks.indexOf(entry)
  return at > state.index ? removeAt(state, at) : state
}

/** Drop every hand-queued song still ahead. */
export function clearQueued(state: QueueState): QueueState {
  const n = queuedCount(state)
  if (n === 0) return state
  const tracks = [
    ...state.tracks.slice(0, state.index + 1),
    ...state.tracks.slice(state.index + 1 + n),
  ]
  return { tracks, index: state.index, queuedEnd: state.index }
}

/**
 * Start a new list at `startIndex`. With `keepQueued`, the hand-queued songs
 * still ahead in the old queue follow the tapped song.
 */
export function startList(
  state: QueueState,
  tracks: Track[],
  startIndex: number,
  keepQueued: boolean,
): QueueState {
  const idx = Math.max(0, Math.min(startIndex, tracks.length - 1))
  const pending = keepQueued
    ? state.tracks.slice(state.index + 1, state.index + 1 + queuedCount(state))
    : []
  if (pending.length === 0) return { tracks, index: idx, queuedEnd: idx }
  return {
    tracks: [...tracks.slice(0, idx + 1), ...pending, ...tracks.slice(idx + 1)],
    index: idx,
    queuedEnd: idx + pending.length,
  }
}

/** Upcoming songs a device reports to the screens controlling it. */
export const REPORTED_UP_NEXT = 30

/**
 * What a device tells its controllers is coming up: the first
 * `REPORTED_UP_NEXT` songs (hand-queued ones flagged) and the full count.
 * Nothing is coming up when nothing is playing.
 */
export function reportUpNext(
  state: QueueState,
  hasCurrent: boolean,
  limit = REPORTED_UP_NEXT,
): { items: QueueItem[]; total: number } {
  if (!hasCurrent) return { items: [], total: 0 }
  const { queued, context } = upNext(state)
  const all = [
    ...queued.map((e) => ({ e, queued: true })),
    ...context.map((e) => ({ e, queued: false })),
  ]
  return {
    total: all.length,
    items: all.slice(0, limit).map(({ e: { track }, queued: q }) => ({
      id: track.id,
      title: track.title,
      artist: track.artist || null,
      cover: track.cover ?? track.cover_large ?? null,
      explicit: !!track.explicit,
      queued: q,
    })),
  }
}

/** A reported song as a track, for drawing it in a list. */
export function reportedTrack(item: QueueItem): Track {
  return {
    id: item.id,
    title: item.title,
    artist: item.artist ?? '',
    cover: item.cover ?? null,
    cover_large: item.cover ?? null,
    duration: 0,
    explicit: item.explicit ?? null,
  }
}

/** A cheap signature of a report, to send a beat only when it changed. */
export function upNextSignature(report: { items: QueueItem[]; total: number }): string {
  return `${report.total}|${report.items.map((i) => `${i.queued ? '+' : ''}${i.id}`).join(',')}`
}
