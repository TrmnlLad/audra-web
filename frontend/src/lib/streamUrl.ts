/**
 * Version-addressed stream URLs. No imports, so it is unit-testable in Node.
 */

/**
 * The version (YouTube video) each track currently plays, as last reported by
 * the server. Session memory only: the server is the source of truth, and an
 * entry that goes stale is answered with a 409 that clears it.
 */
const streamVersions = new Map<string, string>()

export function rememberStreamVersion(trackId: string, videoId?: string | null): void {
  if (videoId) streamVersions.set(trackId, videoId)
}

export function forgetStreamVersion(trackId: string): void {
  streamVersions.delete(trackId)
}

/**
 * Where the audio element loads a track from. Version-addressed.
 *
 * A media element caches by URL and reads a file piecewise. When every version
 * of a song shared one URL, choosing another version in the picker changed the
 * file behind a URL the element had half-read: it stitched two files together,
 * asked for ranges past the end of the shorter one, and looped on 416s forever.
 * With `?v=<video id>` a new version is a new URL — and the server refuses
 * (409) to serve any other version under it.
 *
 * `version` defaults to the last version the server reported for this track;
 * pass `null` for the unversioned URL (first play, before anything is known).
 */
export function streamUrl(
  trackId: string,
  profileId?: number,
  version?: string | null,
): string {
  const base = `/api/stream/${encodeURIComponent(trackId)}`
  const params = new URLSearchParams()
  if (profileId != null) params.set('profile_id', String(profileId))
  const v = version === undefined ? streamVersions.get(trackId) : version
  if (v) params.set('v', v)
  const query = params.toString()
  return query ? `${base}?${query}` : base
}
