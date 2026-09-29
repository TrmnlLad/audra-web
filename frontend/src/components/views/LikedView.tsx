import { fetchLiked } from '@/api/library'
import { useAsyncData } from '@/hooks/useAsyncData'
import { useLibrary } from '@/contexts/LibraryContext'
import { CollectionHero } from './CollectionHero'
import { TrackList } from '@/components/main/TrackList'
import { Loading, ErrorState, EmptyState } from '@/components/ui/Status'

export function LikedView({
  profileId,
  displayName,
}: {
  profileId: number
  displayName: string
}) {
  const { likedIds } = useLibrary()
  // Re-fetch whenever the set of liked ids changes (like/unlike elsewhere).
  const { data, loading, error } = useAsyncData(
    () => fetchLiked(profileId),
    [profileId, likedIds.size],
  )

  if (loading) return <Loading />
  if (error) return <ErrorState message={error} />

  const tracks = data ?? []

  return (
    <div className="pb-8">
      <CollectionHero
        kind="playlist"
        typeLabel="Playlist"
        title="Liked Songs"
        image={null}
        seed="liked-songs"
        meta={`${displayName} · ${tracks.length} songs`}
        tracks={tracks}
      />
      {tracks.length === 0 ? (
        <EmptyState
          title="Songs you like will appear here"
          hint="Tap the heart on any track to save it."
        />
      ) : (
        <TrackList tracks={tracks} prefetchSurface="liked" />
      )}
    </div>
  )
}
