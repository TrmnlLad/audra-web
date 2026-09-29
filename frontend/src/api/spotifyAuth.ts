import { api } from './client'

export interface SpotifyAuthStatus {
  connected: boolean
  expires_at: string | null
}

export async function fetchSpotifyAuthStatus(
  profileId: number,
): Promise<SpotifyAuthStatus> {
  const { data } = await api.get<SpotifyAuthStatus>('/spotify/auth/status', {
    params: { profile_id: profileId },
  })
  return data
}

export async function fetchSpotifyLoginUrl(): Promise<string> {
  const { data } = await api.post<{ url: string }>('/spotify/auth/login-url')
  return data.url
}

export async function connectSpotify(
  profileId: number,
  spDc: string,
): Promise<SpotifyAuthStatus> {
  const { data } = await api.post<SpotifyAuthStatus>('/spotify/auth/callback', {
    profile_id: profileId,
    sp_dc: spDc.trim(),
  })
  return data
}

export type SyncState = 'idle' | 'running' | 'done' | 'error'

export interface SpotifySyncStatus {
  state: SyncState
  phase: 'idle' | 'starting' | 'liked' | 'playlists' | 'recents' | 'done'
  liked_imported: number
  playlists_imported: number
  playlist_tracks_imported: number
  recents_imported: number
  playlists_total: number
  playlists_done: number
  playlists_failed: number
  elapsed_sec: number
  error: string | null
}

/**
 * Kick off a background library import. Returns immediately with the job's
 * current progress — a full library takes minutes, so this never blocks on
 * the import itself. Safe to call twice: the backend returns the in-flight
 * job rather than starting a second one.
 */
export async function startSpotifySync(
  profileId: number,
): Promise<SpotifySyncStatus> {
  const { data } = await api.post<SpotifySyncStatus>('/spotify/auth/sync', null, {
    params: { profile_id: profileId },
  })
  return data
}

export async function fetchSpotifySyncStatus(
  profileId: number,
): Promise<SpotifySyncStatus> {
  const { data } = await api.get<SpotifySyncStatus>('/spotify/auth/sync/status', {
    params: { profile_id: profileId },
  })
  return data
}

/** Human-readable progress line for the settings panel. */
export function syncProgressLabel(s: SpotifySyncStatus): string {
  const songs = s.liked_imported.toLocaleString('en-US')
  const tracks = s.playlist_tracks_imported.toLocaleString('en-US')
  switch (s.phase) {
    case 'starting':
      return 'Connecting to Spotify…'
    case 'liked':
      return `Importing liked songs… ${songs} so far`
    case 'playlists':
      return s.playlists_total
        ? `Importing playlists… ${s.playlists_done}/${s.playlists_total} (${tracks} tracks)`
        : 'Finding your playlists…'
    case 'recents':
      return 'Importing recently played…'
    default:
      return 'Importing your Spotify library…'
  }
}

/** Final summary once the job reaches `done`. */
export function syncSummaryLabel(s: SpotifySyncStatus): string {
  const parts = [
    `${s.liked_imported.toLocaleString('en-US')} liked songs`,
    `${s.playlists_imported.toLocaleString('en-US')} playlists`,
    `${s.playlist_tracks_imported.toLocaleString('en-US')} playlist tracks`,
  ]
  const base = `Imported ${parts.join(' · ')}.`
  return s.playlists_failed
    ? `${base} ${s.playlists_failed} playlist(s) could not be read.`
    : base
}

export async function refreshSpotifySession(
  profileId: number,
): Promise<SpotifyAuthStatus> {
  const { data } = await api.post<SpotifyAuthStatus>('/spotify/auth/refresh', null, {
    params: { profile_id: profileId },
  })
  return data
}

export async function disconnectSpotify(profileId: number): Promise<void> {
  await api.post('/spotify/auth/logout', { profile_id: profileId })
}
