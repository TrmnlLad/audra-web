import type { PlaylistSummary, SavedAlbumSummary } from '@/types'

const LIKED_SONGS_LABEL = 'liked songs'

/** Liked Songs row matches empty query or a substring search. */
export function matchesLikedSongs(query: string): boolean {
  const q = query.toLowerCase().trim()
  return !q || LIKED_SONGS_LABEL.includes(q)
}

/**
 * User-created playlists belong directly under Liked Songs.
 * Curated playlists (with tracks) float above empty shells; then newest first.
 */
export function sortUserPlaylists(playlists: PlaylistSummary[]): PlaylistSummary[] {
  return [...playlists].sort((a, b) => {
    const aCurated = a.track_count > 0
    const bCurated = b.track_count > 0
    if (aCurated !== bCurated) return aCurated ? -1 : 1
    return Date.parse(b.created_at) - Date.parse(a.created_at)
  })
}

export function sortSavedAlbums(albums: SavedAlbumSummary[]): SavedAlbumSummary[] {
  return [...albums].sort(
    (a, b) => Date.parse(b.saved_at) - Date.parse(a.saved_at),
  )
}

export function filterUserPlaylists(
  playlists: PlaylistSummary[],
  query: string,
): PlaylistSummary[] {
  const sorted = sortUserPlaylists(playlists)
  const q = query.toLowerCase().trim()
  if (!q) return sorted
  return sorted.filter((p) => p.name.toLowerCase().includes(q))
}

export function filterSavedAlbums(
  albums: SavedAlbumSummary[],
  query: string,
): SavedAlbumSummary[] {
  const sorted = sortSavedAlbums(albums)
  const q = query.toLowerCase().trim()
  if (!q) return sorted
  return sorted.filter(
    (a) =>
      a.title.toLowerCase().includes(q) ||
      a.artist.toLowerCase().includes(q),
  )
}

export interface LibrarySidebarSections {
  showLiked: boolean
  playlists: PlaylistSummary[]
  albums: SavedAlbumSummary[]
}

/** Fixed library sidebar order: Liked → user playlists → saved albums. */
export function buildLibrarySidebarSections(
  playlists: PlaylistSummary[],
  albums: SavedAlbumSummary[],
  query: string,
): LibrarySidebarSections {
  return {
    showLiked: matchesLikedSongs(query),
    playlists: filterUserPlaylists(playlists, query),
    albums: filterSavedAlbums(albums, query),
  }
}
