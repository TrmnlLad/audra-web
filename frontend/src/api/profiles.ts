import { api } from './client'

/** Spotify is the only catalog: the profile's own account, or the server's shared pool. */
export type MetadataSource = 'spotify' | 'spotify_guest'

export interface Profile {
  id: number
  username: string
  display_name: string
  bio: string | null
  favorite_genre: string | null
  accent_color: string
  created_at: string
  metadata_source: MetadataSource
  spotify_connected: boolean
}

export interface CreateProfileInput {
  username: string
  display_name: string
  pin: string
  bio?: string
  favorite_genre?: string
  accent_color?: string
}

export async function createProfile(
  input: CreateProfileInput,
): Promise<Profile> {
  const { data } = await api.post<Profile>('/profiles', input)
  return data
}

export async function getProfile(id: number): Promise<Profile> {
  const { data } = await api.get<Profile>(`/profiles/${id}`)
  return data
}

export async function listProfiles(): Promise<Profile[]> {
  const { data } = await api.get<Profile[]>('/profiles')
  return data
}

export async function getMetadataSource(
  profileId: number,
): Promise<MetadataSource> {
  const { data } = await api.get<{ source: MetadataSource }>(
    `/profiles/${profileId}/metadata-source`,
  )
  return data.source
}

export async function setMetadataSource(
  profileId: number,
  source: MetadataSource,
): Promise<MetadataSource> {
  const { data } = await api.put<{ source: MetadataSource }>(
    `/profiles/${profileId}/metadata-source`,
    { source },
  )
  return data.source
}
