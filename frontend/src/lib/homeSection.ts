import type { HomeSection } from '@/types'

/** "Recently played" is built in the browser from the listener's recents, so
 *  its "Show all" page has no server section id; this stands in for one. */
export const RECENTLY_PLAYED_SECTION = 'recently-played'

/** Items the section holds in full. The home feed carries a preview of each
 *  row plus `total`; a full section (or an older server) has only the list. */
export function sectionItemCount(section: HomeSection): number {
  const shown =
    section.tracks.length ||
    section.albums.length ||
    section.artists.length ||
    (section.playlists?.length ?? 0)
  return Math.max(section.total ?? 0, shown)
}

const NOUNS: Record<HomeSection['kind'], [string, string]> = {
  track: ['song', 'songs'],
  album: ['album', 'albums'],
  artist: ['artist', 'artists'],
  playlist: ['playlist', 'playlists'],
}

/** "40 artists", "1 song". */
export function sectionCountLabel(section: HomeSection): string {
  const n = sectionItemCount(section)
  const [one, many] = NOUNS[section.kind] ?? ['item', 'items']
  return `${n} ${n === 1 ? one : many}`
}

/**
 * Classes that keep a desktop home row to a single line of cards, like
 * Spotify's: the row's grid shows 2/3/4/5/6 columns at base/sm/md/lg/xl, so
 * card `index` is displayed only from the breakpoint where it still fits on
 * the first line. `display: none` (not clipping) keeps hidden cards out of
 * the tab order; "Show all" lists the rest.
 */
export function firstRowClass(index: number): string | undefined {
  switch (index) {
    case 0:
    case 1:
      return undefined
    case 2:
      return 'hidden sm:block'
    case 3:
      return 'hidden md:block'
    case 4:
      return 'hidden lg:block'
    case 5:
      return 'hidden xl:block'
    default:
      return 'hidden'
  }
}
