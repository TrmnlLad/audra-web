import type { SearchSection, SearchTopKind } from '../types/index.ts'

/** The page order when Spotify gives no top result. */
const DEFAULT_ORDER: SearchSection[] = ['tracks', 'artists', 'albums', 'playlists']

const TOP_KIND_SECTION: Record<SearchTopKind, SearchSection> = {
  track: 'tracks',
  artist: 'artists',
  album: 'albums',
  playlist: 'playlists',
}

/**
 * Lead with the section Spotify ranked as the best answer. "80s songs" and
 * "chill vibes" are playlist questions and open on playlists; "drake" opens
 * on the artist; "hotel california" on songs. The rest keep their usual order.
 */
export function sectionOrder(topKind: SearchTopKind | null | undefined): SearchSection[] {
  const lead = topKind ? TOP_KIND_SECTION[topKind] : undefined
  if (!lead) return DEFAULT_ORDER
  return [lead, ...DEFAULT_ORDER.filter((s) => s !== lead)]
}
