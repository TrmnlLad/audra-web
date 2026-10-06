import type { HomeSection, Track } from '@/types'
import { MobileCarouselRow } from './MobileCarouselRow'
import { MobileSectionCards } from './MobileSectionCards'

interface MobileHomeSectionProps {
  section: HomeSection
  playingTrackId: string | null
  isPlaying: boolean
  onPlayTrack: (track: Track, queue: Track[]) => void
  onTogglePlayback: () => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
  onShowAll: (section: HomeSection) => void
}

export function MobileHomeSection({ section, onShowAll, ...cards }: MobileHomeSectionProps) {
  return (
    <MobileCarouselRow
      id={section.id}
      title={section.heading}
      onShowAll={() => onShowAll(section)}
    >
      <MobileSectionCards section={section} {...cards} />
    </MobileCarouselRow>
  )
}
