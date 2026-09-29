import type { Track } from '@/types'

/**
 * React keys for a list of tracks.
 *
 * Keyed by id, not by index: a row must keep its identity when the list above
 * it changes (search results refine as you type). A playlist can legitimately
 * hold the same song twice, so a repeat id gets an occurrence suffix instead
 * of colliding — the first occurrence keeps the bare id, so a duplicate that
 * should *not* be there (a dedup regression in search) still stands out as a
 * `#2` key in the tree rather than being masked by the index.
 */
export function trackKeys(tracks: readonly Pick<Track, 'id'>[]): string[] {
  const seen = new Map<string, number>()
  return tracks.map((track) => {
    const n = (seen.get(track.id) ?? 0) + 1
    seen.set(track.id, n)
    return n === 1 ? track.id : `${track.id}#${n}`
  })
}
