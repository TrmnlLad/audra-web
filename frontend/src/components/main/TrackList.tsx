import { useEffect } from 'react'
import type { Track } from '@/types'
import { TrackRow } from './TrackRow'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { trackKeys } from '@/lib/trackKeys'
import { prefetchTracks } from '@/api/catalog'

interface TrackListProps {
  tracks: Track[]
  showCover?: boolean
  /**
   * Which list this is, for server-side prefetch ("playlist:12"). Omit to
   * skip prefetch — search does, because the server already resolves the top
   * search hits itself, seeded with a YouTube search it ran alongside.
   */
  prefetchSurface?: string
}

/** Renders a list of tracks wired to the player (click = play in context). */
export function TrackList({ tracks, showCover = true, prefetchSurface }: TrackListProps) {
  // Row highlighting has to track the music, not this device's element.
  // The surface hook deliberately excludes the timeline: a long list must not
  // re-render on every tick just to know which row is lit.
  const { track: current, isPlaying, playTracks, profileId } = usePlaybackSurface()

  // Resolve the first rows while the listener reads them. Keyed on the ids,
  // not the array, so a re-render with the same list does not re-ask.
  const head = tracks.slice(0, 5).map((t) => t.id).join('|')
  useEffect(() => {
    if (!prefetchSurface || !head) return
    prefetchTracks(tracks, profileId, prefetchSurface)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [head, prefetchSurface, profileId])

  // Reserve the plays column for the whole list when the provider supplies
  // counts (Spotify artist/album pages), so rows stay aligned even where an
  // individual track is missing one. Lists without counts render without it.
  const showPlaycount = tracks.some((track) => track.playcount != null)

  if (tracks.length === 0) {
    return (
      <p className="px-4 py-8 text-label text-muted">No tracks here yet.</p>
    )
  }

  const keys = trackKeys(tracks)

  return (
    <div className="mt-2">
      {tracks.map((track, i) => (
        <TrackRow
          key={keys[i]}
          track={track}
          index={i}
          isCurrent={current?.id === track.id}
          isPlaying={isPlaying}
          showCover={showCover}
          showPlaycount={showPlaycount}
          profileId={profileId}
          onPlay={() => playTracks(tracks, i)}
        />
      ))}
    </div>
  )
}
