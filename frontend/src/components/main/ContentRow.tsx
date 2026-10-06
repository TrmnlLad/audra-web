import type { HomeSection, Track } from '@/types'
import { albumCover, artistImage, trackCover } from '@/lib/trackCover'
import { playlistSubtitle } from '@/lib/playlistSubtitle'
import { MediaCard } from './MediaCard'

interface ContentRowProps {
  section: HomeSection
  playingTrackId: string | null
  onPlayTrack: (track: Track, queue: Track[]) => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
}

/** A titled horizontal section of cards (tracks, albums, artists, or playlists). */
export function ContentRow({
  section,
  playingTrackId,
  onPlayTrack,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
}: ContentRowProps) {
  return (
    <section className="mt-8" aria-labelledby={`heading-${section.id}`}>
      <div className="mb-2 flex items-baseline justify-between px-3">
        <h2
          id={`heading-${section.id}`}
          className="text-section font-bold text-content transition-colors hover:underline"
        >
          {section.heading}
        </h2>
        <button type="button" className="section-link">
          Show all
        </button>
      </div>
      <div className="grid grid-cols-2 gap-x-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
        {section.kind === 'track' &&
          section.tracks.map((t) => (
            <MediaCard
              key={t.id}
              title={t.title}
              subtitle={t.artist}
              image={trackCover(t)}
              kind="song"
              trackId={t.id}
              playing={playingTrackId === t.id}
              onOpen={() => onPlayTrack(t, section.tracks)}
              onPlay={() => onPlayTrack(t, section.tracks)}
            />
          ))}
        {section.kind === 'album' &&
          section.albums.map((a) => (
            <MediaCard
              key={a.id}
              title={a.title}
              subtitle={a.artist}
              image={albumCover(a)}
              kind="album"
              onOpen={() => onOpenAlbum(a.id)}
            />
          ))}
        {section.kind === 'artist' &&
          section.artists.map((a) => (
            <MediaCard
              key={a.id}
              title={a.name}
              subtitle="Artist"
              image={artistImage(a)}
              kind="artist"
              onOpen={() => onOpenArtist(a.id)}
            />
          ))}
        {section.kind === 'playlist' &&
          section.playlists.map((p) => (
            <MediaCard
              key={p.id}
              title={p.name}
              subtitle={playlistSubtitle(p)}
              image={p.cover_large ?? p.cover}
              kind="playlist"
              onOpen={() => onOpenPlaylist(p.id)}
            />
          ))}
      </div>
    </section>
  )
}
