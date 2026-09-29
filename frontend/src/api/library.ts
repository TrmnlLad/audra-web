import { api } from './client'
import type { Album, CreatePlaylistPayload, PlaylistDetail, PlaylistSummary, SavedAlbumSummary, Track } from '@/types'

// --- Liked songs --------------------------------------------------------- //
export async function fetchLiked(profileId: number): Promise<Track[]> {
  const { data } = await api.get<Track[]>(`/profiles/${profileId}/liked`)
  return data
}

export async function fetchLikedIds(profileId: number): Promise<string[]> {
  const { data } = await api.get<string[]>(`/profiles/${profileId}/liked/ids`)
  return data
}

export async function likeTrack(profileId: number, track: Track): Promise<void> {
  await api.put(`/profiles/${profileId}/liked`, track)
}

export async function unlikeTrack(
  profileId: number,
  trackId: string,
): Promise<void> {
  await api.delete(`/profiles/${profileId}/liked/${trackId}`)
}

// --- Playlists ----------------------------------------------------------- //
export async function fetchPlaylists(
  profileId: number,
): Promise<PlaylistSummary[]> {
  const { data } = await api.get<PlaylistSummary[]>(
    `/profiles/${profileId}/playlists`,
  )
  return data
}

export async function createPlaylist(
  profileId: number,
  payload: CreatePlaylistPayload,
): Promise<PlaylistDetail> {
  const { data } = await api.post<PlaylistDetail>(
    `/profiles/${profileId}/playlists`,
    payload,
  )
  return data
}

export async function fetchPlaylist(id: number): Promise<PlaylistDetail> {
  const { data } = await api.get<PlaylistDetail>(`/playlists/${id}`)
  return data
}

export async function deletePlaylist(id: number): Promise<void> {
  await api.delete(`/playlists/${id}`)
}

export async function addToPlaylist(id: number, track: Track): Promise<void> {
  await api.post(`/playlists/${id}/tracks`, track)
}

export async function removeFromPlaylist(
  id: number,
  trackId: string,
): Promise<void> {
  await api.delete(`/playlists/${id}/tracks/${trackId}`)
}

// --- Recently played ----------------------------------------------------- //
export async function fetchRecents(profileId: number): Promise<Track[]> {
  const { data } = await api.get<Track[]>(
    `/profiles/${profileId}/recently-played`,
  )
  return data
}

export async function addRecent(profileId: number, track: Track): Promise<void> {
  await api.post(`/profiles/${profileId}/recently-played`, track)
}

// --- Saved albums -------------------------------------------------------- //
export async function fetchSavedAlbums(
  profileId: number,
): Promise<SavedAlbumSummary[]> {
  const { data } = await api.get<SavedAlbumSummary[]>(
    `/profiles/${profileId}/albums`,
  )
  return data
}

export async function fetchSavedAlbumIds(profileId: number): Promise<string[]> {
  const { data } = await api.get<string[]>(`/profiles/${profileId}/albums/ids`)
  return data
}

export async function saveAlbum(profileId: number, album: Album): Promise<void> {
  await api.put(`/profiles/${profileId}/albums`, {
    id: album.id,
    title: album.title,
    artist: album.artist,
    artist_id: album.artist_id,
    cover: album.cover,
    cover_large: album.cover_large,
    year: album.year,
    track_count: album.track_count,
  })
}

export async function unsaveAlbum(
  profileId: number,
  albumId: string,
): Promise<void> {
  await api.delete(`/profiles/${profileId}/albums/${albumId}`)
}
