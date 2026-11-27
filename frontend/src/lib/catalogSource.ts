/**
 * Which catalog an item came from.
 *
 * Spotify is the main catalog and the default for every search. SoundCloud is
 * the one a listener switches to on the search page, for what Spotify does not
 * carry (remixes, mashups, DJ sets, covers). Its ids are `soundcloud:<id>`;
 * the backend routes them to SoundCloud for metadata, and plays them through
 * the same YouTube resolver as everything else.
 */
export type SearchCatalog = 'spotify' | 'soundcloud'

export const SOUNDCLOUD_PREFIX = 'soundcloud:'

export function isSoundCloudId(id: string | null | undefined): boolean {
  return !!id && id.startsWith(SOUNDCLOUD_PREFIX)
}
