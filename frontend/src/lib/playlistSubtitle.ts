import type { CatalogPlaylist } from '@/types'

/** Card subtitle for a catalog playlist: Spotify's own blurb when it has one
 *  ("With Morgan Wallen, Zach Bryan and more"), else who made it. */
export function playlistSubtitle(p: CatalogPlaylist): string {
  if (p.description) return p.description
  return p.official ? 'By Spotify' : `By ${p.owner || 'a curator'}`
}
