import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import type { Album, CreatePlaylistPayload, PlaylistSummary, SavedAlbumSummary, Track } from '@/types'
import { sortSavedAlbums, sortUserPlaylists } from '@/lib/librarySidebar'
import * as libraryApi from '@/api/library'

interface LibraryApi {
  likedIds: Set<string>
  playlists: PlaylistSummary[]
  userPlaylists: PlaylistSummary[]
  savedAlbumIds: Set<string>
  savedAlbums: SavedAlbumSummary[]
  isLiked: (trackId: string) => boolean
  isAlbumSaved: (albumId: string) => boolean
  toggleLike: (track: Track) => Promise<void>
  toggleSaveAlbum: (album: Album) => Promise<void>
  refreshPlaylists: () => Promise<void>
  refreshLiked: () => Promise<void>
  refreshSavedAlbums: () => Promise<void>
  createPlaylist: (payload: CreatePlaylistPayload) => Promise<number>
  addToPlaylist: (playlistId: number, track: Track) => Promise<void>
  removePlaylist: (playlistId: number) => Promise<void>
}

const LibraryContext = createContext<LibraryApi | null>(null)

interface LibraryProviderProps {
  profileId: number
  children: ReactNode
}

export function LibraryProvider({ profileId, children }: LibraryProviderProps) {
  const [likedIds, setLikedIds] = useState<Set<string>>(new Set())
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([])
  const [savedAlbumIds, setSavedAlbumIds] = useState<Set<string>>(new Set())
  const [savedAlbums, setSavedAlbums] = useState<SavedAlbumSummary[]>([])

  const refreshLiked = useCallback(async () => {
    const ids = await libraryApi.fetchLikedIds(profileId)
    setLikedIds(new Set(ids))
  }, [profileId])

  const refreshPlaylists = useCallback(async () => {
    const pls = await libraryApi.fetchPlaylists(profileId)
    setPlaylists(sortUserPlaylists(pls))
  }, [profileId])

  const refreshSavedAlbums = useCallback(async () => {
    const albums = await libraryApi.fetchSavedAlbums(profileId)
    setSavedAlbums(sortSavedAlbums(albums))
    setSavedAlbumIds(new Set(albums.map((a) => a.id)))
  }, [profileId])

  const userPlaylists = useMemo(() => sortUserPlaylists(playlists), [playlists])

  useEffect(() => {
    let cancelled = false
    void libraryApi.fetchLikedIds(profileId).then((ids) => {
      if (!cancelled) setLikedIds(new Set(ids))
    })
    void refreshPlaylists()
    void refreshSavedAlbums()
    return () => {
      cancelled = true
    }
  }, [profileId, refreshPlaylists, refreshSavedAlbums])

  const isLiked = useCallback((id: string) => likedIds.has(id), [likedIds])
  const isAlbumSaved = useCallback(
    (id: string) => savedAlbumIds.has(id),
    [savedAlbumIds],
  )

  const toggleLike = useCallback(
    async (track: Track) => {
      const liked = likedIds.has(track.id)
      setLikedIds((prev) => {
        const nextSet = new Set(prev)
        if (liked) nextSet.delete(track.id)
        else nextSet.add(track.id)
        return nextSet
      })
      try {
        if (liked) await libraryApi.unlikeTrack(profileId, track.id)
        else await libraryApi.likeTrack(profileId, track)
      } catch {
        setLikedIds((prev) => {
          const nextSet = new Set(prev)
          if (liked) nextSet.add(track.id)
          else nextSet.delete(track.id)
          return nextSet
        })
      }
    },
    [likedIds, profileId],
  )

  const toggleSaveAlbum = useCallback(
    async (album: Album) => {
      const saved = savedAlbumIds.has(album.id)
      setSavedAlbumIds((prev) => {
        const next = new Set(prev)
        if (saved) next.delete(album.id)
        else next.add(album.id)
        return next
      })
      setSavedAlbums((prev) => {
        if (saved) return prev.filter((a) => a.id !== album.id)
        const entry: SavedAlbumSummary = {
          id: album.id,
          title: album.title,
          artist: album.artist,
          artist_id: album.artist_id,
          cover: album.cover,
          cover_large: album.cover_large,
          year: album.year,
          track_count: album.track_count,
          saved_at: new Date().toISOString(),
        }
        return [entry, ...prev]
      })
      try {
        if (saved) await libraryApi.unsaveAlbum(profileId, album.id)
        else await libraryApi.saveAlbum(profileId, album)
        await refreshSavedAlbums()
      } catch (err) {
        console.error('Failed to save album to library:', err)
        await refreshSavedAlbums()
      }
    },
    [profileId, refreshSavedAlbums, savedAlbumIds],
  )

  const createPlaylist = useCallback(
    async (payload: CreatePlaylistPayload) => {
      const pl = await libraryApi.createPlaylist(profileId, payload)
      await refreshPlaylists()
      return pl.id
    },
    [profileId, refreshPlaylists],
  )

  const addToPlaylist = useCallback(
    async (playlistId: number, track: Track) => {
      await libraryApi.addToPlaylist(playlistId, track)
      await refreshPlaylists()
    },
    [refreshPlaylists],
  )

  const removePlaylist = useCallback(
    async (playlistId: number) => {
      await libraryApi.deletePlaylist(playlistId)
      await refreshPlaylists()
    },
    [refreshPlaylists],
  )

  const value = useMemo<LibraryApi>(
    () => ({
      likedIds,
      playlists,
      userPlaylists,
      savedAlbumIds,
      savedAlbums,
      isLiked,
      isAlbumSaved,
      toggleLike,
      toggleSaveAlbum,
      refreshPlaylists,
      refreshLiked,
      refreshSavedAlbums,
      createPlaylist,
      addToPlaylist,
      removePlaylist,
    }),
    [
      likedIds,
      playlists,
      userPlaylists,
      savedAlbumIds,
      savedAlbums,
      isLiked,
      isAlbumSaved,
      toggleLike,
      toggleSaveAlbum,
      refreshPlaylists,
      refreshLiked,
      refreshSavedAlbums,
      createPlaylist,
      addToPlaylist,
      removePlaylist,
    ],
  )

  return (
    <LibraryContext.Provider value={value}>{children}</LibraryContext.Provider>
  )
}

export function useLibrary(): LibraryApi {
  const ctx = useContext(LibraryContext)
  if (!ctx) throw new Error('useLibrary must be used within a LibraryProvider')
  return ctx
}
