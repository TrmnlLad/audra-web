import { isSoundCloudId } from '@/lib/catalogSource'
import type { MetadataSource } from '@/api/profiles'
import type { Track } from '@/types'

export const QUICK_ACCESS_LIMIT = 8

export type QuickAccessSource = 'liked' | 'recent' | 'chart'

export interface QuickAccessItem {
  track: Track
  source: QuickAccessSource
}

/** True when a library/catalog track id belongs to the active metadata provider. */
export function trackMatchesMetadataSource(
  trackId: string,
  _source: MetadataSource,
): boolean {
  // Both access modes read the same Spotify catalog, and SoundCloud tracks
  // open and play the same way. Legacy (pre-removal Deezer) library rows are
  // left out of quick access: they still play from the library, but their
  // album/artist links no longer open.
  return trackId.startsWith('spotify:') || isSoundCloudId(trackId)
}

function filterForSource(tracks: Track[], source: MetadataSource): Track[] {
  return tracks.filter((t) => trackMatchesMetadataSource(t.id, source))
}

/**
 * Build up to 8 quick-access tiles: liked first, then recents, then chart filler.
 * Only includes tracks that match the profile's active metadata source.
 */
export function buildQuickAccess(
  liked: Track[],
  recents: Track[],
  chartTracks: Track[],
  limit = QUICK_ACCESS_LIMIT,
  metadataSource: MetadataSource = 'spotify_guest',
): QuickAccessItem[] {
  const seen = new Set<string>()
  const items: QuickAccessItem[] = []

  const push = (track: Track, source: QuickAccessSource) => {
    if (items.length >= limit || seen.has(track.id)) return
    if (!trackMatchesMetadataSource(track.id, metadataSource)) return
    seen.add(track.id)
    items.push({ track, source })
  }

  for (const track of filterForSource(liked, metadataSource)) push(track, 'liked')
  for (const track of filterForSource(recents, metadataSource)) push(track, 'recent')
  for (const track of filterForSource(chartTracks, metadataSource)) push(track, 'chart')

  return items
}

export function quickAccessTracks(items: QuickAccessItem[]): Track[] {
  return items.map((item) => item.track)
}
