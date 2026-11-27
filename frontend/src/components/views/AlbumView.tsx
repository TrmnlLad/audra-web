import { fetchAlbum } from '@/api/catalog'
import { isSoundCloudId } from '@/lib/catalogSource'
import { useAsyncData } from '@/hooks/useAsyncData'
import { CollectionHero } from './CollectionHero'
import { TrackList } from '@/components/main/TrackList'
import { Loading, ErrorState } from '@/components/ui/Status'

export function AlbumView({ id, profileId }: { id: string; profileId: number }) {
  const { data, loading, error } = useAsyncData(
    () => fetchAlbum(id, profileId),
    [id, profileId],
  )

  if (loading) return <Loading />
  if (error || !data) return <ErrorState message={error ?? 'Album not found'} />

  const artistLabel =
    data.artist && data.artist !== 'Unknown Artist'
      ? data.artist
      : data.tracks.find((t) => t.artist && t.artist !== 'Unknown Artist')?.artist ??
        'Unknown Artist'

  const meta = [`Album · ${artistLabel}`, data.year, `${data.tracks.length} songs`]
    .filter((part) => part != null && part !== '')
    .join(' · ')

  return (
    <div className="pb-8">
      <CollectionHero
        kind="album"
        typeLabel="Album"
        fromSoundCloud={isSoundCloudId(id)}
        title={data.title}
        image={data.cover_large ?? data.cover}
        meta={meta}
        tracks={data.tracks}
      />
      <TrackList tracks={data.tracks} showCover={false} prefetchSurface={`album:${data.id}`} />
    </div>
  )
}
