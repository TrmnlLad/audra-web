import { useState } from 'react'
import axios from 'axios'
import type { HomeSection, Track } from '@/types'
import type { MetadataSource } from '@/api/profiles'
import { fetchHomeSection } from '@/api/catalog'
import { fetchRecents } from '@/api/library'
import { useAsyncData } from '@/hooks/useAsyncData'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { trackMatchesMetadataSource } from '@/lib/buildQuickAccess'
import { RECENTLY_PLAYED_SECTION, sectionCountLabel, sectionItemCount } from '@/lib/homeSection'
import { cn } from '@/lib/cn'
import { SectionCards } from '@/components/main/SectionCards'
import { MobileSectionCards } from '@/components/mobile/home/MobileSectionCards'
import { EmptyState, ErrorState, Loading } from '@/components/ui/Status'

/** Everything the server keeps of a profile's recent plays. */
const RECENTS_ALL = 30

interface SectionViewProps {
  sectionId: string
  heading: string
  profileId: number
  metadataSource: MetadataSource
  isMobile?: boolean
  onPlayTrack: (track: Track, queue: Track[]) => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
  onBack: () => void
}

/** `null`: the row is gone — the home feed was rebuilt since it was opened. */
async function loadSection(
  sectionId: string,
  heading: string,
  profileId: number,
  metadataSource: MetadataSource,
): Promise<HomeSection | null> {
  if (sectionId === RECENTLY_PLAYED_SECTION) {
    const tracks = (await fetchRecents(profileId, RECENTS_ALL)).filter((t) =>
      trackMatchesMetadataSource(t.id, metadataSource),
    )
    return {
      id: sectionId,
      heading,
      kind: 'track',
      tracks,
      albums: [],
      artists: [],
      playlists: [],
      total: tracks.length,
    }
  }
  try {
    return await fetchHomeSection(sectionId, profileId)
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 404) return null
    throw err
  }
}

/** A home row's "Show all" page: the whole section as a grid of the same
 *  cards the row uses — glass carousel cards on mobile, media cards on desktop. */
export function SectionView({
  sectionId,
  heading,
  profileId,
  metadataSource,
  isMobile = false,
  onPlayTrack,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
  onBack,
}: SectionViewProps) {
  const { track: current, isPlaying, toggle } = usePlaybackSurface()
  const [attempt, setAttempt] = useState(0)
  const state = useAsyncData(
    () => loadSection(sectionId, heading, profileId, metadataSource),
    [sectionId, profileId, metadataSource, attempt],
  )
  const section = state.data

  let body: React.ReactNode
  if (state.loading) {
    body = <Loading label={`Loading ${heading}…`} />
  } else if (state.error) {
    body = (
      <ErrorState
        title="Couldn’t load this section"
        message={state.error}
        action={{ label: 'Try again', onClick: () => setAttempt((n) => n + 1) }}
      />
    )
  } else if (section === null) {
    body = (
      <ErrorState
        title="This section has changed"
        message="Your home was refreshed with what you’ve been listening to."
        action={{ label: 'Back to Home', onClick: onBack }}
      />
    )
  } else if (!section || sectionItemCount(section) === 0) {
    body = <EmptyState title="Nothing here yet" hint="Play some music and check back." />
  } else if (isMobile) {
    body = (
      <div
        className={cn(
          'mobile-section-grid',
          section.kind === 'artist' && 'mobile-section-grid--artist',
        )}
      >
        <MobileSectionCards
          section={section}
          playingTrackId={current?.id ?? null}
          isPlaying={isPlaying}
          onPlayTrack={onPlayTrack}
          onTogglePlayback={toggle}
          onOpenAlbum={onOpenAlbum}
          onOpenArtist={onOpenArtist}
          onOpenPlaylist={onOpenPlaylist}
        />
      </div>
    )
  } else {
    body = (
      <div className="grid grid-cols-2 gap-x-2 gap-y-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
        <SectionCards
          section={section}
          playingTrackId={current?.id ?? null}
          onPlayTrack={onPlayTrack}
          onOpenAlbum={onOpenAlbum}
          onOpenArtist={onOpenArtist}
          onOpenPlaylist={onOpenPlaylist}
        />
      </div>
    )
  }

  const count = section ? sectionCountLabel(section) : null

  if (isMobile) {
    // The sticky subheader already titles the page; this is the count line.
    return (
      <div className="mobile-section-page">
        {count ? <p className="mobile-section-page__meta">{count}</p> : null}
        {body}
      </div>
    )
  }

  return (
    <div className="px-3 pb-8 sm:px-4">
      <header className="px-3 pb-6 pt-4">
        <h1 className="line-clamp-2 text-3xl font-extrabold text-content sm:text-4xl md:text-5xl">
          {heading}
        </h1>
        {count ? <p className="mt-2 text-label text-subdued">{count}</p> : null}
      </header>
      {body}
    </div>
  )
}
