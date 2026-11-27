import type { SearchCatalog } from '@/lib/catalogSource'
/** Shared domain types for Audra. Field names mirror the backend API 1:1. */

export type MediaKind = 'playlist' | 'album' | 'artist' | 'song'

export type ContentFilter = 'All' | 'Music' | 'Albums' | 'Artists'

export interface Track {
  id: string
  title: string
  artist: string
  artist_id?: string | null
  album?: string | null
  album_id?: string | null
  cover?: string | null
  cover_large?: string | null
  duration: number
  isrc?: string | null
  /**
   * Spotify's content rating. Renders the "E" badge, and on the backend it
   * keeps an explicit track from resolving to the censored radio edit.
   * Undefined/null means the source did not say (e.g. legacy library rows).
   */
  explicit?: boolean | null
  preview?: string | null
  /** Spotify lifetime stream count. Null in search results and library rows. */
  playcount?: number | null
}

export interface Album {
  id: string
  title: string
  artist: string
  artist_id?: string | null
  cover?: string | null
  cover_large?: string | null
  year?: number | null
  track_count?: number | null
  tracks: Track[]
}

export interface Artist {
  id: string
  name: string
  picture?: string | null
  picture_large?: string | null
  fans?: number | null
  top_tracks: Track[]
  albums: Album[]
}

/**
 * A public Spotify playlist — editorial (`official`, owned by Spotify) or
 * community-curated. Not the listener's own library playlists, which are
 * `PlaylistSummary` with an integer id.
 */
export interface CatalogPlaylist {
  id: string
  name: string
  /** Plain text; the server strips Spotify's HTML. */
  description?: string | null
  owner?: string | null
  owner_id?: string | null
  official: boolean
  cover?: string | null
  cover_large?: string | null
  track_count?: number | null
  followers?: number | null
}

/** A catalog playlist and one page of its tracks. */
export interface CatalogPlaylistPage extends CatalogPlaylist {
  tracks: Track[]
  offset: number
  total: number
  /** This profile's library copy, if it saved one. */
  saved_playlist_id?: number | null
}

export interface CatalogPlaylistSaved {
  playlist_id: number
  track_count: number
  truncated: boolean
}

/** The search sections the UI renders — the only ones `degraded` can name. */
export type SearchSection = 'tracks' | 'albums' | 'artists' | 'playlists'

/** Spotify's top-result entity type: which section answers the query best. */
export type SearchTopKind = 'track' | 'artist' | 'album' | 'playlist'

export interface SearchResults {
  tracks: Track[]
  albums: Album[]
  artists: Artist[]
  playlists: CatalogPlaylist[]
  /** Lead with this section ("80s songs" → playlists, "drake" → artists). */
  top_kind?: SearchTopKind | null
  /**
   * Sections upstream failed to resolve. Empty on a clean response. A named
   * section is rendered as a notice with Retry rather than as "no results".
   */
  degraded: SearchSection[]
  /** Served from the server's stale grace after a live failure, not fetched now. */
  stale: boolean
}

export interface HomeSection {
  id: string
  heading: string
  kind: 'track' | 'album' | 'artist' | 'playlist'
  tracks: Track[]
  albums: Album[]
  artists: Artist[]
  playlists: CatalogPlaylist[]
  /** Items in the full section; the home feed carries a preview of each row. */
  total?: number
}

export interface HomeResponse {
  quick_access: Track[]
  sections: HomeSection[]
}

export type StreamSource = 'youtube' | 'preview' | 'spotify'

export interface StreamInfo {
  track_id: string
  source: StreamSource
  container: string
  codec?: string | null
  bitrate: number
  duration: number
  stream_path: string
  /**
   * The resolver could not confidently identify the recording — the match may
   * be a cover, a live cut, or the wrong song. The stream is still playable
   * (it is the best guess); the client offers the shortlist instead.
   */
  needs_choice?: boolean
  /**
   * The YouTube video these bytes come from. It goes into the stream URL
   * (`?v=`), so each version of a song has its own URL — see `streamUrl`.
   */
  video_id?: string | null
}

/** One YouTube version offered in the "pick the right recording" list. */
export interface TrackCandidate {
  video_id: string
  title: string
  uploader: string
  duration: number
  thumbnail: string
  score: number
  recommended: boolean
  /** Uploaded by the artist's own/Topic channel (the label-delivered master). */
  official?: boolean
}

export interface LyricLine {
  /** Milliseconds from track start. */
  t: number
  text: string
}

export interface Lyrics {
  track_id: string
  /** "synced" = timestamped/karaoke, "plain" = text only, "none". */
  kind: 'synced' | 'plain' | 'none'
  source?: string | null
  lines: LyricLine[]
  plain: string
  /** Auto duration-scale applied to timestamps (1.0 = none). */
  scale?: number
  /** Manual timing nudge in ms, on top of the scale. */
  offset_ms?: number
}

export interface TrackCandidates {
  track_id: string
  candidates: TrackCandidate[]
  chosen_video_id: string | null
}

export interface PlaylistSummary {
  id: number
  name: string
  description?: string | null
  accent_color?: string
  created_at: string
  track_count: number
  cover?: string | null
}

export interface PlaylistDetail extends PlaylistSummary {
  tracks: Track[]
}

export interface CreatePlaylistPayload {
  name: string
  description?: string
  accent_color?: string
  tracks?: Track[]
}

export interface SavedAlbumSummary {
  id: string
  title: string
  artist: string
  artist_id?: string | null
  cover?: string | null
  cover_large?: string | null
  year?: number | null
  track_count?: number | null
  saved_at: string
}

/** A view the main panel can render. */
export type View =
  | { kind: 'home' }
  /** `catalog` is SoundCloud only when the listener switched to it; Spotify otherwise. */
  | { kind: 'search'; query: string; catalog?: SearchCatalog }
  | { kind: 'liked' }
  | { kind: 'album'; id: string }
  | { kind: 'artist'; id: string }
  | { kind: 'playlist'; id: number }
  /** A public Spotify playlist, by catalog id ("spotify:…"). */
  | { kind: 'catalogPlaylist'; id: string }
  /** A home row's "Show all" page. `heading` titles it before it loads. */
  | { kind: 'homeSection'; id: string; heading: string }
  | { kind: 'profile' }
