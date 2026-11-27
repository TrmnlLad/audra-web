import { isSoundCloudId, type SearchCatalog } from '@/lib/catalogSource'
import axios from 'axios'
import { rememberStreamVersion, streamUrl } from '@/lib/streamUrl'
import { api } from './client'
import type {
  Lyrics,
  TrackCandidates,
  Album,
  Artist,
  CatalogPlaylistPage,
  CatalogPlaylistSaved,
  HomeResponse,
  HomeSection,
  SearchResults,
  StreamInfo,
  Track,
} from '@/types'

export interface CatalogParams {
  profileId?: number
}

function catalogParams(profileId?: number) {
  return profileId != null ? { profile_id: profileId } : undefined
}

export async function fetchHome(profileId?: number): Promise<HomeResponse> {
  const { data } = await api.get<HomeResponse>('/home', {
    params: catalogParams(profileId),
  })
  return data
}

/** One home row in full — what its "Show all" opens. */
export async function fetchHomeSection(
  sectionId: string,
  profileId?: number,
): Promise<HomeSection> {
  const { data } = await api.get<HomeSection>(
    `/home/sections/${encodeURIComponent(sectionId)}`,
    { params: catalogParams(profileId) },
  )
  return data
}

export async function search(
  query: string,
  profileId?: number,
  catalog: SearchCatalog = 'spotify',
): Promise<SearchResults> {
  const { data } = await api.get<SearchResults>('/search', {
    params: {
      q: query,
      limit: 20,
      ...catalogParams(profileId),
      // Spotify is the default and is never named, so its requests (and
      // cache keys) are exactly what they were before SoundCloud existed.
      ...(catalog === 'soundcloud' ? { catalog } : {}),
    },
  })
  return data
}

export async function fetchAlbum(
  id: string,
  profileId?: number,
): Promise<Album> {
  const { data } = await api.get<Album>(`/albums/${encodeURIComponent(id)}`, {
    params: catalogParams(profileId),
  })
  return data
}

export async function fetchArtist(
  id: string,
  profileId?: number,
): Promise<Artist> {
  const { data } = await api.get<Artist>(`/artists/${encodeURIComponent(id)}`, {
    params: catalogParams(profileId),
  })
  return data
}

/** Tracks per page on a catalog playlist page ("Load more" fetches the next). */
export const CATALOG_PLAYLIST_PAGE = 100

/**
 * A public Spotify playlist and one page of its tracks. Separate from
 * `fetchPlaylist` in `library.ts`, which reads the listener's own playlists.
 */
export async function fetchCatalogPlaylist(
  id: string,
  profileId?: number,
  offset = 0,
  limit = CATALOG_PLAYLIST_PAGE,
): Promise<CatalogPlaylistPage> {
  const { data } = await api.get<CatalogPlaylistPage>(
    `/catalog/playlists/${encodeURIComponent(id)}`,
    { params: { offset, limit, ...catalogParams(profileId) } },
  )
  return data
}

/**
 * Copy a public playlist into the listener's library. Saving again refreshes
 * the same library playlist rather than creating a second one.
 */
export async function saveCatalogPlaylist(
  id: string,
  profileId: number,
): Promise<CatalogPlaylistSaved> {
  const { data } = await api.post<CatalogPlaylistSaved>(
    `/profiles/${profileId}/catalog-playlists/${encodeURIComponent(id)}`,
    null,
    // Up to five 200-track pages from Spotify before it answers.
    { timeout: 60_000 },
  )
  return data
}

export async function fetchTrack(
  id: string,
  profileId?: number,
): Promise<Track> {
  const { data } = await api.get<Track>(`/tracks/${encodeURIComponent(id)}`, {
    params: catalogParams(profileId),
  })
  return data
}

export async function fetchStreamInfo(
  id: string,
  profileId?: number,
): Promise<StreamInfo> {
  const { data } = await api.get<StreamInfo>(
    `/tracks/${encodeURIComponent(id)}/stream-info`,
    { params: catalogParams(profileId) },
  )
  return data
}

/**
 * The shortlist of YouTube versions for a track, best match first.
 *
 * Served from the ranking the last resolve already computed, so opening the
 * picker normally costs no extra YouTube requests.
 */
export async function fetchTrackCandidates(
  trackId: string,
  profileId?: number,
): Promise<TrackCandidates> {
  const { data } = await api.get<TrackCandidates>(
    `/tracks/${encodeURIComponent(trackId)}/candidates`,
    { params: catalogParams(profileId), timeout: 60_000 },
  )
  return data
}

/**
 * Pin a specific version for a track and get it back ready to play.
 *
 * The pin is permanent server-side and outranks the ranker on every later
 * play, so a correction never has to be made twice.
 */
export async function chooseTrackVideo(
  trackId: string,
  videoId: string,
  profileId?: number,
): Promise<StreamInfo> {
  const { data } = await api.post<StreamInfo>(
    `/tracks/${encodeURIComponent(trackId)}/choose`,
    null,
    {
      params: { video_id: videoId, ...catalogParams(profileId) },
      timeout: 60_000,
    },
  )
  // The pinned version replaces whatever was cached for this track — and gets
  // its own stream URL, so no element can mix it with the old file.
  invalidateStreamWarm(trackId, profileId)
  rememberStreamVersion(trackId, data.video_id)
  return data
}

/**
 * Time-synced lyrics for a track. Cached forever server-side, so this is a
 * cheap call after the first fetch. `kind` distinguishes karaoke-capable
 * synced lyrics from plain text and the genuine "no lyrics" answer.
 */
export async function fetchLyrics(
  trackId: string,
  profileId?: number,
): Promise<Lyrics> {
  const { data } = await api.get<Lyrics>(
    `/tracks/${encodeURIComponent(trackId)}/lyrics`,
    { params: catalogParams(profileId), timeout: 20_000 },
  )
  return data
}

/**
 * Persist a manual lyric timing nudge (ms) and get the re-corrected lyrics.
 * Stacks on top of the automatic duration-scale.
 */
export async function setLyricsOffset(
  trackId: string,
  offsetMs: number,
  profileId?: number,
): Promise<Lyrics> {
  const { data } = await api.post<Lyrics>(
    `/tracks/${encodeURIComponent(trackId)}/lyrics/offset`,
    null,
    { params: { offset_ms: offsetMs, ...catalogParams(profileId) }, timeout: 15_000 },
  )
  return data
}

/** Backend may return ms for Spotify librespot metadata — normalize to seconds. */
export function normalizeStreamDuration(secondsOrMs: number): number {
  if (!Number.isFinite(secondsOrMs) || secondsOrMs <= 0) return 0
  if (secondsOrMs > 10_000) return Math.round(secondsOrMs / 1000)
  return secondsOrMs
}

/** Absolute (proxied) URL the <audio> element loads. */
export { forgetStreamVersion, rememberStreamVersion, streamUrl } from '@/lib/streamUrl'

/**
 * HLS media-playlist URL for a Spotify track — progressive playback.
 *
 * A single media playlist, NOT the ABR master: Safari thrashed on the audio-only
 * master (re-reading master + both variants ~100× per segment) and never settled
 * into steady playback. `auto` makes the BACKEND pick the variant instead — it
 * measures its own CDN throughput, so the same client works when the Mac mini
 * is on wifi (320k) and when it's on a throttled hotspot (160k, where the
 * shared uplink can't sustain 320k without stalling).
 */
export function hlsUrl(trackId: string, profileId?: number): string {
  const base62 = trackId.split(':').pop() ?? trackId
  const base = `/api/hls/${encodeURIComponent(base62)}/auto.m3u8`
  if (profileId == null) return base
  return `${base}?profile_id=${profileId}`
}

/**
 * Playback-mode refresh — retained as a no-op-safe hook.
 *
 * The HLS pipeline existed solely to segment Spotify's OGG (via librespot) into
 * iOS-playable ADTS. Playback is now YouTube-only: `/api/stream/{id}` proxies a
 * YouTube AAC/m4a URL with byte-Range support, which every browser — Safari
 * included — streams progressively on its own. There is nothing left for HLS to
 * do, so the mode probe is no longer consulted for routing.
 */
export function refreshPlaybackMode(): void {
  /* intentionally inert — see canUseHls */
}

/**
 * Always false: playback is YouTube-only.
 *
 * Kept as a named export (rather than deleting the call sites) so the player's
 * branch structure stays intact and re-enabling a future progressive path is a
 * one-function change. Every track now takes the /stream Range-proxy path.
 */
export function canUseHls(_trackId: string, _audio: HTMLMediaElement): boolean {
  return false
}

/**
 * Same-origin URL for a provider preview clip.
 *
 * Preview MP3s live on Spotify's CDN. Loading them cross-origin taints
 * the media element, and a tainted element makes Web Audio's AnalyserNode
 * return silence — so frequency analysis is dead for the opening seconds of
 * every track, because the preview is what plays first. Routing through
 * `/api/preview` keeps the entire playback path same-origin and analysable.
 *
 * Pass-through for anything already same-origin.
 */
export function previewUrl(preview: string | null | undefined): string | null {
  if (!preview) return null
  if (preview.startsWith('/api/')) return preview
  return `/api/preview?url=${encodeURIComponent(preview)}`
}

/** Cold YouTube resolution can take ~30s. */
const STREAM_WARM_RETRIES = 3

function warmKey(trackId: string, profileId?: number): string {
  return `${trackId}:${profileId ?? ''}`
}

function warmDelay(attempt: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 350 * (attempt + 1))
  })
}

export function isStreamWarmAbort(error: unknown): boolean {
  if (axios.isCancel(error)) return true
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (axios.isAxiosError(error) && error.code === 'ERR_CANCELED') return true
  return false
}

/** One in-flight warm per track — pointerdown prefetch + play share the same promise. */
const inflightWarm = new Map<string, Promise<StreamInfo>>()

function warmTimeoutMs(trackId: string, override?: number): number {
  if (override != null) return override
  // Both catalogs resolve through YouTube; only legacy ids are quicker to give up on.
  return trackId.startsWith('spotify:') || isSoundCloudId(trackId) ? 90_000 : 45_000
}

async function warmStreamWithRetries(
  trackId: string,
  profileId?: number,
  timeoutOverride?: number,
): Promise<StreamInfo> {
  const timeoutMs = warmTimeoutMs(trackId, timeoutOverride)
  let lastError: unknown
  for (let attempt = 0; attempt < STREAM_WARM_RETRIES; attempt++) {
    try {
      const { data } = await api.get<StreamInfo>(
        `/tracks/${encodeURIComponent(trackId)}/stream-info`,
        {
          params: catalogParams(profileId),
          timeout: timeoutMs,
        },
      )
      rememberStreamVersion(trackId, data.video_id)
      return data
    } catch (error) {
      if (isStreamWarmAbort(error)) throw error
      lastError = error
      if (attempt < STREAM_WARM_RETRIES - 1) {
        await warmDelay(attempt)
      }
    }
  }
  throw lastError ?? new Error('Stream warm failed')
}

/** Drop a cached warm so the next play always starts fresh (e.g. after errors). */
export function invalidateStreamWarm(trackId: string, profileId?: number): void {
  inflightWarm.delete(warmKey(trackId, profileId))
}

export function waitForStream(
  trackId: string,
  profileId?: number,
  options?: { timeoutMs?: number },
): Promise<StreamInfo> {
  const key = warmKey(trackId, profileId)
  const existing = inflightWarm.get(key)
  if (existing) return existing

  const promise = warmStreamWithRetries(
    trackId,
    profileId,
    options?.timeoutMs,
  ).finally(() => {
    inflightWarm.delete(key)
  })
  inflightWarm.set(key, promise)
  return promise
}

const warming = new Set<string>()

/**
 * Warm the backend stream cache before the user taps play.
 *
 * One path for every track now that playback is YouTube-only: `stream-info`
 * drives the yt-dlp search + resolve (the slow part — several seconds cold),
 * and the tiny Range request primes the audio proxy. Firing both on pointer-down
 * means the resolve is usually finished by the time the tap lands.
 */
export function prefetchStream(trackId: string, profileId?: number): void {
  const key = warmKey(trackId, profileId)

  void waitForStream(trackId, profileId).catch(() => undefined)

  if (warming.has(key)) return
  warming.add(key)
  void fetch(streamUrl(trackId, profileId), {
    headers: { Range: 'bytes=0-65535' },
    credentials: 'same-origin',
  }).finally(() => {
    warming.delete(key)
  })
}

/** Touch warms sent recently, so a resting finger asks once, not per frame. */
const touchWarmed = new Map<string, number>()
const TOUCH_WARM_TTL_MS = 15_000

/**
 * A finger is resting on a track's row: ask the server to start resolving it
 * as a *guess*.
 *
 * Unlike `prefetchStream` (the tap path), this never tells the server that
 * the listener is now waiting on this track. The server runs it at prefetch
 * priority, a newer touch supersedes it, and the song actually tapped keeps
 * its place. When the tap does come, `stream-info` upgrades this same job.
 */
export function warmTrack(trackId: string, profileId?: number): void {
  const key = warmKey(trackId, profileId)
  const now = Date.now()
  const last = touchWarmed.get(key)
  if (last != null && now - last < TOUCH_WARM_TTL_MS) return
  if (inflightWarm.has(key)) return // already being played: nothing to warm
  touchWarmed.set(key, now)
  void api
    .post(`/playback/warm/${encodeURIComponent(trackId)}`, null, {
      params: catalogParams(profileId),
    })
    .catch(() => undefined)
}

/** Rows a prefetch request carries — the first few a list shows. */
const PREFETCH_ROWS = 5

/**
 * Ask the server to resolve the first rows of a list the listener is looking
 * at, so the tap that follows starts from cache instead of from YouTube.
 *
 * Fire-and-forget: it is a hint, never an error. `surface` names the list
 * ("playlist:12", "album:…") so a newer list of the same kind supersedes the
 * older one's queued guesses on the server.
 */
export function prefetchTracks(tracks: Track[], profileId: number | undefined, surface: string): void {
  const rows = tracks.slice(0, PREFETCH_ROWS)
  if (!rows.length) return
  void api
    .post('/playback/prefetch', {
      profile_id: profileId ?? null,
      surface,
      tracks: rows,
    })
    .catch(() => undefined)
}

/** Wait until the backend has a playable stream (used before <audio> load). */
export async function ensureStreamReady(
  trackId: string,
  profileId?: number,
): Promise<StreamInfo> {
  return waitForStream(trackId, profileId)
}
