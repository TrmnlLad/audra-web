import { Trash2 } from 'lucide-react'
import { fetchPlaylist } from '@/api/library'
import { useAsyncData } from '@/hooks/useAsyncData'
import { useLibrary } from '@/contexts/LibraryContext'
import { CollectionHero } from './CollectionHero'
import { TrackList } from '@/components/main/TrackList'
import { Loading, ErrorState, EmptyState } from '@/components/ui/Status'

interface PlaylistViewProps {
  id: number
  onDeleted: () => void
}

export function PlaylistView({ id, onDeleted }: PlaylistViewProps) {
  const { removePlaylist } = useLibrary()
  const { data, loading, error } = useAsyncData(() => fetchPlaylist(id), [id])

  if (loading) return <Loading />
  if (error || !data) return <ErrorState message={error ?? 'Playlist not found'} />

  const tracks = data.tracks

  const handleDelete = async () => {
    await removePlaylist(id)
    onDeleted()
  }

  return (
    <div className="pb-8">
      <CollectionHero
        kind="playlist"
        typeLabel="Playlist"
        title={data.name}
        image={data.cover}
        meta={data.description || `${tracks.length} songs`}
        tracks={tracks}
        accentColor={data.accent_color}
      />
      <div className="px-6">
        <button
          type="button"
          onClick={handleDelete}
          className="inline-flex items-center gap-2 rounded-pill px-3 py-1.5 text-label font-medium text-subdued transition-colors hover:bg-white/10 hover:text-content"
        >
          <Trash2 size={16} /> Delete playlist
        </button>
      </div>
      {tracks.length === 0 ? (
        <EmptyState
          title="This playlist is empty"
          hint="Use the ··· menu on any track to add songs."
        />
      ) : (
        <TrackList tracks={tracks} prefetchSurface={`playlist:${id}`} />
      )}
    </div>
  )
}
