/**
 * Art-source helpers.
 *
 * Every entity ships a small and a large URL. Small is a list-row thumbnail;
 * anything rendered larger than ~48px (cards, carousels, heroes, now-playing)
 * must use the large variant or it visibly blurs on hi-DPI screens — Spotify
 * album thumbnails are only 64px.
 */

/** Prefer large album art when the API provides both sizes. */
export function trackCover(track: {
  cover?: string | null
  cover_large?: string | null
}): string | null {
  return track.cover_large ?? track.cover ?? null
}

/** Prefer large album art. Use for album cards, grids and hero headers. */
export function albumCover(album: {
  cover?: string | null
  cover_large?: string | null
}): string | null {
  return album.cover_large ?? album.cover ?? null
}

/** Prefer the large artist portrait. Use for artist cards and hero headers. */
export function artistImage(artist: {
  picture?: string | null
  picture_large?: string | null
}): string | null {
  return artist.picture_large ?? artist.picture ?? null
}
