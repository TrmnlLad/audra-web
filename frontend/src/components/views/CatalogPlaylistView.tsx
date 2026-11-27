import { useCallback, useEffect, useState } from 'react'
import { isSoundCloudId } from '@/lib/catalogSource'
import { Check, Loader2, Plus } from 'lucide-react'
import {
  CATALOG_PLAYLIST_PAGE,
  fetchCatalogPlaylist,
  saveCatalogPlaylist,
} from '@/api/catalog'
import { useAsyncData } from '@/hooks/useAsyncData'
import { useLibrary } from '@/contexts/LibraryContext'
import { CollectionHero } from './CollectionHero'
import { TrackList } from '@/components/main/TrackList'
import { Loading, ErrorState } from '@/components/ui/Status'
import { parseApiError } from '@/lib/apiError'
import type { Track } from '@/types'

interface CatalogPlaylistViewProps {
  id: string
  profileId: number
  onOpenLibraryPlaylist: (id: number) => void
}

const followerFormat = new Intl.NumberFormat(undefined, { notation: 'compact' })

/**
 * A public Spotify playlist: editorial ("All Out 80s") or community-curated.
 *
 * Loads a page at a time — community playlists can hold thousands of songs,
 * and the first hundred are what anyone actually scrolls to. Playing from the
 * hero or a row queues whatever is loaded; "Load more" extends it.
 */
export function CatalogPlaylistView({ id, profileId, onOpenLibraryPlaylist }: CatalogPlaylistViewProps) {
  const { refreshPlaylists } = useLibrary()
  const first = useAsyncData(() => fetchCatalogPlaylist(id, profileId), [id, profileId])

  const [extra, setExtra] = useState<Track[]>([])
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [savedId, setSavedId] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveNote, setSaveNote] = useState<string | null>(null)

  // A different playlist starts from its own first page and save state.
  useEffect(() => {
    setExtra([])
    setMoreError(null)
    setSaveNote(null)
    setSavedId(null)
  }, [id])
  useEffect(() => {
    if (first.data) setSavedId(first.data.saved_playlist_id ?? null)
  }, [first.data])

  const data = first.data
  const tracks = data ? [...data.tracks, ...extra] : []
  const nextOffset = data ? data.offset + data.tracks.length + extra.length : 0
  const hasMore = data ? nextOffset < data.total : false

  const loadMore = useCallback(async () => {
    if (!data || loadingMore) return
    setLoadingMore(true)
    setMoreError(null)
    try {
      const page = await fetchCatalogPlaylist(id, profileId, nextOffset, CATALOG_PLAYLIST_PAGE)
      setExtra((prev) => [...prev, ...page.tracks])
    } catch (err) {
      setMoreError(parseApiError(err).text)
    } finally {
      setLoadingMore(false)
    }
  }, [data, id, profileId, nextOffset, loadingMore])

  const save = useCallback(async () => {
    if (saving) return
    setSaving(true)
    setSaveNote(null)
    try {
      const result = await saveCatalogPlaylist(id, profileId)
      setSavedId(result.playlist_id)
      setSaveNote(
        result.truncated
          ? `Saved the first ${result.track_count.toLocaleString()} songs to Your Library.`
          : 'Saved to Your Library.',
      )
      void refreshPlaylists()
    } catch (err) {
      setSaveNote(parseApiError(err).text)
    } finally {
      setSaving(false)
    }
  }, [id, profileId, refreshPlaylists, saving])

  if (first.loading) return <Loading />
  if (first.error || !data) {
    return <ErrorState message={first.error ?? 'Playlist not found'} />
  }

  const by = data.official ? 'Spotify' : data.owner || 'Unknown curator'
  const meta = [
    by,
    data.followers ? `${followerFormat.format(data.followers)} saves` : null,
    `${data.total.toLocaleString()} songs`,
  ]
    .filter(Boolean)
    .join(' · ')

  const saveButton = savedId != null ? (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={() => onOpenLibraryPlaylist(savedId)}
        className="inline-flex items-center gap-1.5 rounded-pill border border-content/30 px-4 py-2 text-label font-semibold text-content hover:border-content"
      >
        <Check size={16} /> In Your Library
      </button>
      <button
        type="button"
        onClick={save}
        disabled={saving}
        className="rounded-pill px-3 py-2 text-caption font-semibold text-subdued hover:text-content disabled:opacity-50"
        title="Copy the current tracklist again"
      >
        {saving ? 'Updating…' : 'Update'}
      </button>
    </div>
  ) : (
    <button
      type="button"
      onClick={save}
      disabled={saving}
      className="inline-flex items-center gap-1.5 rounded-pill border border-content/30 px-4 py-2 text-label font-semibold text-content hover:border-content disabled:opacity-50"
    >
      {saving ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
      Save to Your Library
    </button>
  )

  return (
    <div className="pb-8">
      <CollectionHero
        kind="playlist"
        typeLabel="Playlist"
        fromSoundCloud={isSoundCloudId(id)}
        badge={data.official ? 'Official' : null}
        title={data.name}
        image={data.cover_large ?? data.cover}
        description={data.description}
        meta={meta}
        tracks={tracks}
        actions={saveButton}
      />
      {saveNote ? <p className="px-6 pb-2 text-caption text-subdued">{saveNote}</p> : null}
      <TrackList tracks={tracks} prefetchSurface={`catalogPlaylist:${data.id}`} />
      {hasMore ? (
        <div className="flex flex-col items-center gap-2 py-6">
          <button
            type="button"
            onClick={() => void loadMore()}
            disabled={loadingMore}
            className="inline-flex items-center gap-2 rounded-pill bg-elevated px-5 py-2 text-label font-semibold text-content hover:bg-surface-hover disabled:opacity-60"
          >
            {loadingMore ? <Loader2 size={16} className="animate-spin" /> : null}
            Load more ({(data.total - nextOffset).toLocaleString()} left)
          </button>
          {moreError ? <p className="text-caption text-subdued">{moreError}</p> : null}
        </div>
      ) : null}
    </div>
  )
}
