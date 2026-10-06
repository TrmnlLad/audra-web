import type { ContentFilter, HomeResponse, HomeSection, Track } from '@/types'
import type { QuickAccessItem } from '@/lib/buildQuickAccess'
import { quickAccessTracks } from '@/lib/buildQuickAccess'
import { dedupeHomeSections } from '@/lib/dedupeHomeSections'
import { RECENTLY_PLAYED_SECTION } from '@/lib/homeSection'
import { trackCover } from '@/lib/trackCover'
import { MobileCarouselCard } from './MobileCarouselCard'
import { MobileCarouselRow } from './MobileCarouselRow'
import { MobileFilterStrip } from './MobileFilterStrip'
import { MobileHomeSection } from './MobileHomeSection'
import { MobileQuickTile } from './MobileQuickTile'

const FILTER_KIND: Record<ContentFilter, 'track' | 'album' | 'artist' | null> = {
  All: null,
  Music: 'track',
  Albums: 'album',
  Artists: 'artist',
}

interface MobileHomeViewProps {
  greeting: string
  data: HomeResponse
  quickAccess: QuickAccessItem[]
  recentTracks: Track[]
  filter: ContentFilter
  playingTrackId: string | null
  isPlaying: boolean
  onFilterChange: (filter: ContentFilter) => void
  onPlayTrack: (track: Track, queue: Track[]) => void
  onTogglePlayback: () => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
  onShowAll: (section: Pick<HomeSection, 'id' | 'heading'>) => void
}

/** Spotify-style mobile home: filter chips, 2-col quick tiles, horizontal rows. */
export function MobileHomeView({
  greeting,
  data,
  quickAccess,
  recentTracks,
  filter,
  playingTrackId,
  isPlaying,
  onFilterChange,
  onPlayTrack,
  onTogglePlayback,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
  onShowAll,
}: MobileHomeViewProps) {
  const kind = FILTER_KIND[filter]
  const filtered = kind ? data.sections.filter((s) => s.kind === kind) : data.sections
  const sections = filter === 'All' ? dedupeHomeSections(filtered) : filtered
  const showQuick = filter === 'All' || filter === 'Music'
  const quickQueue = quickAccessTracks(quickAccess)

  const trackActive = (id: string) => playingTrackId === id

  return (
    <div className="mobile-home">
      <h1 className="sr-only">{greeting}</h1>

      <MobileFilterStrip value={filter} onChange={onFilterChange} />

      {showQuick && quickAccess.length > 0 ? (
        <div className="mobile-quick-grid">
          {quickAccess.map(({ track, source }) => (
            <MobileQuickTile
              key={track.id}
              track={track}
              liked={source === 'liked'}
              active={trackActive(track.id)}
              isPlaying={trackActive(track.id) && isPlaying}
              onPlay={() => onPlayTrack(track, quickQueue)}
              onToggle={onTogglePlayback}
            />
          ))}
        </div>
      ) : null}

      {showQuick && recentTracks.length > 0 ? (
        <MobileCarouselRow
          id={RECENTLY_PLAYED_SECTION}
          title="Recently played"
          onShowAll={() => onShowAll({ id: RECENTLY_PLAYED_SECTION, heading: 'Recently played' })}
        >
          {recentTracks.map((track) => (
            <MobileCarouselCard
              key={track.id}
              title={track.title}
              subtitle={track.artist}
              image={trackCover(track)}
              kind="song"
              seed={track.id}
              active={trackActive(track.id)}
              isPlaying={trackActive(track.id) && isPlaying}
              onOpen={() => onPlayTrack(track, recentTracks)}
              onPlay={() => onPlayTrack(track, recentTracks)}
              onToggle={onTogglePlayback}
            />
          ))}
        </MobileCarouselRow>
      ) : null}

      {sections.map((section) => (
        <MobileHomeSection
          key={section.id}
          section={section}
          playingTrackId={playingTrackId}
          isPlaying={isPlaying}
          onPlayTrack={onPlayTrack}
          onTogglePlayback={onTogglePlayback}
          onOpenAlbum={onOpenAlbum}
          onOpenArtist={onOpenArtist}
          onOpenPlaylist={onOpenPlaylist}
          onShowAll={onShowAll}
        />
      ))}
    </div>
  )
}
