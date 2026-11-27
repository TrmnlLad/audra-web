import { fetchArtist } from '@/api/catalog'
import { isSoundCloudId } from '@/lib/catalogSource'
import { useAsyncData } from '@/hooks/useAsyncData'
import { useLibrary } from '@/contexts/LibraryContext'
import { CollectionHero } from './CollectionHero'
import { TrackList } from '@/components/main/TrackList'
import { MediaCard } from '@/components/main/MediaCard'
import { Loading, ErrorState } from '@/components/ui/Status'
import { albumCover } from '@/lib/trackCover'

interface ArtistViewProps {
  id: string
  profileId: number
  onOpenAlbum: (id: string) => void
}

export function ArtistView({ id, profileId, onOpenAlbum }: ArtistViewProps) {
  const { isAlbumSaved, toggleSaveAlbum } = useLibrary()
  const { data, loading, error } = useAsyncData(
    () => fetchArtist(id, profileId),
    [id, profileId],
  )

  if (loading) return <Loading />
  if (error || !data) return <ErrorState message={error ?? 'Artist not found'} />

  const meta = data.fans
    ? `${data.fans.toLocaleString()} fans`
    : `${data.top_tracks.length} popular tracks`

  return (
    <div className="pb-8">
      <CollectionHero
        kind="artist"
        typeLabel="Artist"
        fromSoundCloud={isSoundCloudId(id)}
        title={data.name}
        image={data.picture_large ?? data.picture}
        meta={meta}
        tracks={data.top_tracks}
      />

      {data.top_tracks.length > 0 ? (
        <section className="px-2 sm:px-4">
          <h2 className="px-2 text-section font-bold text-content">Popular</h2>
          <TrackList tracks={data.top_tracks.slice(0, 10)} prefetchSurface={`artist:${data.id}`} />
        </section>
      ) : null}

      {data.albums.length > 0 ? (
        <section className="mt-6 px-2 sm:px-4">
          <h2 className="px-3 text-section font-bold text-content">Discography</h2>
          <div className="grid grid-cols-2 gap-x-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {data.albums.map((a) => (
              <MediaCard
                key={a.id}
                title={a.title}
                subtitle={a.year ? String(a.year) : 'Album'}
                image={albumCover(a)}
                kind="album"
                showAddToLibrary
                saved={isAlbumSaved(a.id)}
                onOpen={() => onOpenAlbum(a.id)}
                onAddToLibrary={() => void toggleSaveAlbum(a)}
              />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  )
}
