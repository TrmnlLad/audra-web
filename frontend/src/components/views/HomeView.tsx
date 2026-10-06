import type { ContentFilter, HomeResponse, HomeSection, Track } from '@/types'
import { fetchHome } from '@/api/catalog'
import { fetchLiked, fetchRecents } from '@/api/library'
import { useAsyncData } from '@/hooks/useAsyncData'
import { buildQuickAccess, quickAccessTracks, trackMatchesMetadataSource } from '@/lib/buildQuickAccess'
import { trackCover } from '@/lib/trackCover'
import { firstRowClass, RECENTLY_PLAYED_SECTION } from '@/lib/homeSection'
import { MobileHomeView } from '@/components/mobile/home/MobileHomeView'
import { QuickAccessTile } from '@/components/main/QuickAccessTile'
import { ContentRow } from '@/components/main/ContentRow'
import { MediaCard } from '@/components/main/MediaCard'
import { Loading, ErrorState } from '@/components/ui/Status'
import { useSpotifySession } from '@/contexts/SpotifySessionContext'
import { usePlaybackSurface } from '@/hooks/usePlayback'

// v2: home feeds are per-profile now. Anything cached under v1 may be the
// old shared feed (other profiles' listening) and must never be shown again.
function homeCacheKey(profileId: number) {
  return `audra:home:v2:${profileId}`
}

function readHomeCache(profileId: number): HomeResponse | null {
  try {
    const raw = sessionStorage.getItem(homeCacheKey(profileId))
    return raw ? (JSON.parse(raw) as HomeResponse) : null
  } catch {
    return null
  }
}

function writeHomeCache(profileId: number, data: HomeResponse) {
  try {
    sessionStorage.setItem(homeCacheKey(profileId), JSON.stringify(data))
  } catch {
    // quota / private mode
  }
}

/*
 * The last recents and liked songs per profile, kept for this page session.
 * Home unmounts whenever another view opens; without these, coming back
 * rendered without the "Recently played" row and the quick-access tiles until
 * they refetched, and when they arrived they pushed the whole page down past
 * the scroll position just restored. Rendering the last copy straight away
 * keeps the layout identical; the refetch still runs and replaces it.
 */
const lastRecents = new Map<number, Track[]>()
const lastLiked = new Map<number, Track[]>()

interface HomeViewProps {
  profileId: number
  metadataSource: 'spotify' | 'spotify_guest'
  greeting: string
  filter: ContentFilter
  isMobile?: boolean
  onFilterChange?: (filter: ContentFilter) => void
  onPlayTrack: (track: Track, queue: Track[]) => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
  onShowAll: (section: Pick<HomeSection, 'id' | 'heading'>) => void
  onOpenProfile?: () => void
}

const FILTER_KIND: Record<ContentFilter, 'track' | 'album' | 'artist' | null> = {
  All: null,
  Music: 'track',
  Albums: 'album',
  Artists: 'artist',
}

export function HomeView({
  profileId,
  metadataSource,
  greeting,
  filter,
  isMobile = false,
  onFilterChange,
  onPlayTrack,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
  onShowAll,
  onOpenProfile,
}: HomeViewProps) {
  const { track: current, isPlaying, toggle } = usePlaybackSurface()
  const spotifySession = useSpotifySession()
  const home = useAsyncData(() => fetchHome(profileId), [profileId], {
    keepPreviousData: true,
    readCache: () => readHomeCache(profileId),
    writeCache: (data) => writeHomeCache(profileId, data),
  })
  const recents = useAsyncData(() => fetchRecents(profileId), [profileId], {
    keepPreviousData: true,
    readCache: () => lastRecents.get(profileId) ?? null,
    writeCache: (data) => lastRecents.set(profileId, data),
  })
  const liked = useAsyncData(() => fetchLiked(profileId), [profileId], {
    keepPreviousData: true,
    readCache: () => lastLiked.get(profileId) ?? null,
    writeCache: (data) => lastLiked.set(profileId, data),
  })

  if (home.loading && !home.data) {
    return <Loading label="Loading your music…" />
  }
  if ((home.error && !home.data) || !home.data) {
    const spotifyExpired =
      metadataSource === 'spotify' &&
      (spotifySession.needsReconnect || home.error?.toLowerCase().includes('spotify'))
    return (
      <ErrorState
        title={spotifyExpired ? 'Spotify session expired' : 'Something went wrong'}
        message={
          spotifyExpired
            ? 'Paste a fresh sp_dc cookie in Profile → Metadata to restore Spotify browsing.'
            : (home.error ?? 'No data')
        }
        action={
          spotifyExpired && onOpenProfile
            ? { label: 'Open Profile', onClick: onOpenProfile }
            : undefined
        }
      />
    )
  }

  const recentTracks = recents.data ?? []
  const likedTracks = liked.data ?? []
  const quickAccess = buildQuickAccess(
    likedTracks,
    recentTracks,
    home.data.quick_access,
    undefined,
    metadataSource,
  )
  const quickQueue = quickAccessTracks(quickAccess)
  const quickIds = new Set(quickQueue.map((t) => t.id))
  const carouselRecents = recentTracks.filter(
    (t) => !quickIds.has(t.id) && trackMatchesMetadataSource(t.id, metadataSource),
  )

  if (isMobile && onFilterChange) {
    return (
      <MobileHomeView
        greeting={greeting}
        data={home.data}
        quickAccess={quickAccess}
        recentTracks={carouselRecents}
        filter={filter}
        playingTrackId={current?.id ?? null}
        isPlaying={isPlaying}
        onFilterChange={onFilterChange}
        onPlayTrack={onPlayTrack}
        onTogglePlayback={toggle}
        onOpenAlbum={onOpenAlbum}
        onOpenArtist={onOpenArtist}
        onOpenPlaylist={onOpenPlaylist}
        onShowAll={onShowAll}
      />
    )
  }

  const showAllRecents = () =>
    onShowAll({ id: RECENTLY_PLAYED_SECTION, heading: 'Recently played' })

  const kind = FILTER_KIND[filter]
  const sections = kind
    ? home.data.sections.filter((s) => s.kind === kind)
    : home.data.sections
  const showQuick = filter === 'All' || filter === 'Music'

  return (
    <div className="px-3 pb-8 sm:px-4">
      <h1 className="sr-only">{greeting}</h1>

      {showQuick && quickAccess.length > 0 ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {quickAccess.map(({ track, source }) => (
            <QuickAccessTile
              key={track.id}
              track={track}
              liked={source === 'liked'}
              isCurrent={current?.id === track.id}
              onPlay={() => onPlayTrack(track, quickQueue)}
            />
          ))}
        </div>
      ) : null}

      {showQuick && carouselRecents.length > 0 ? (
        <section className="mt-8">
          <div className="mb-2 flex items-baseline justify-between px-3">
            <h2 className="text-section font-bold text-content">
              <button
                type="button"
                onClick={showAllRecents}
                className="text-left transition-colors hover:underline focus-visible:underline focus-visible:outline-none"
              >
                Recently played
              </button>
            </h2>
            <button
              type="button"
              className="section-link"
              onClick={showAllRecents}
              aria-label="Show all: Recently played"
            >
              Show all
            </button>
          </div>
          <div className="grid grid-cols-2 gap-x-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {carouselRecents.map((t, i) => (
              <MediaCard
                key={t.id}
                className={firstRowClass(i)}
                title={t.title}
                subtitle={t.artist}
                image={trackCover(t)}
                kind="song"
                playing={current?.id === t.id}
                onOpen={() => onPlayTrack(t, carouselRecents)}
                onPlay={() => onPlayTrack(t, carouselRecents)}
              />
            ))}
          </div>
        </section>
      ) : null}

      {sections.map((section) => (
        <ContentRow
          key={section.id}
          section={section}
          playingTrackId={current?.id ?? null}
          onPlayTrack={onPlayTrack}
          onOpenAlbum={onOpenAlbum}
          onOpenArtist={onOpenArtist}
          onOpenPlaylist={onOpenPlaylist}
          onShowAll={onShowAll}
        />
      ))}
    </div>
  )
}
