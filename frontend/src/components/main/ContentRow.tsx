import type { HomeSection, Track } from '@/types'
import { firstRowClass } from '@/lib/homeSection'
import { SectionCards } from './SectionCards'

interface ContentRowProps {
  section: HomeSection
  playingTrackId: string | null
  onPlayTrack: (track: Track, queue: Track[]) => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
  onShowAll: (section: HomeSection) => void
}

/** A titled single line of cards (tracks, albums, artists, or playlists);
 *  the heading and "Show all" open the whole section. */
export function ContentRow({
  section,
  playingTrackId,
  onPlayTrack,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
  onShowAll,
}: ContentRowProps) {
  return (
    <section className="mt-8" aria-labelledby={`heading-${section.id}`}>
      <div className="mb-2 flex items-baseline justify-between px-3">
        <h2 id={`heading-${section.id}`} className="text-section font-bold text-content">
          <button
            type="button"
            onClick={() => onShowAll(section)}
            className="text-left transition-colors hover:underline focus-visible:underline focus-visible:outline-none"
          >
            {section.heading}
          </button>
        </h2>
        <button
          type="button"
          className="section-link"
          onClick={() => onShowAll(section)}
          aria-label={`Show all: ${section.heading}`}
        >
          Show all
        </button>
      </div>
      <div className="grid grid-cols-2 gap-x-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
        <SectionCards
          section={section}
          playingTrackId={playingTrackId}
          onPlayTrack={onPlayTrack}
          onOpenAlbum={onOpenAlbum}
          onOpenArtist={onOpenArtist}
          onOpenPlaylist={onOpenPlaylist}
          itemClassName={firstRowClass}
        />
      </div>
    </section>
  )
}
