import { useState } from 'react'
import { ChevronLeft } from 'lucide-react'
import type { ContentFilter, Track, View } from '@/types'
import type { Profile } from '@/api/profiles'
import { HomeView } from '@/components/views/HomeView'
import { SearchView } from '@/components/views/SearchView'
import { AlbumView } from '@/components/views/AlbumView'
import { ArtistView } from '@/components/views/ArtistView'
import { LikedView } from '@/components/views/LikedView'
import { PlaylistView } from '@/components/views/PlaylistView'
import { CatalogPlaylistView } from '@/components/views/CatalogPlaylistView'
import { ProfileView } from '@/components/views/ProfileView'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { usePlaybackSurface } from '@/hooks/usePlayback'

const FILTERS: ContentFilter[] = ['All', 'Music', 'Albums', 'Artists']

interface MainViewProps {
  view: View
  profile: Profile
  canGoBack: boolean
  onBack: () => void
  navigate: (view: View) => void
  onLogout: () => void
  onProfileUpdate: (profile: Profile) => void
  isMobile?: boolean
}

export function MainView({
  view,
  profile,
  canGoBack,
  onBack,
  navigate,
  onLogout,
  onProfileUpdate,
  isMobile = false,
}: MainViewProps) {
  const profileId = profile.id
  const displayName = profile.display_name
  const { playTracks } = usePlaybackSurface()
  const [filter, setFilter] = useState<ContentFilter>('All')

  const playTrack = (track: Track, queue: Track[]) => {
    const idx = Math.max(0, queue.findIndex((t) => t.id === track.id))
    playTracks(queue, idx)
  }
  const openAlbum = (id: string) => navigate({ kind: 'album', id })
  const openArtist = (id: string) => navigate({ kind: 'artist', id })
  const openCatalogPlaylist = (id: string) => navigate({ kind: 'catalogPlaylist', id })

  const showFilters = view.kind === 'home' && !isMobile
  const showMobileSubheader = isMobile && view.kind !== 'home'

  return (
    <main
      className={cn(
        'relative min-h-0 glass glass-content',
        isMobile
          ? 'mobile-scroll rounded-none'
          : cn(
              'h-full overflow-y-auto overscroll-y-contain rounded-[14px]',
              // 90px bar + 8px gutter.
              'pb-[98px]',
              !showFilters && 'pt-[72px]',
            ),
      )}
    >
      {(showFilters || showMobileSubheader) ? (
      <div
        className={cn(
          // --sticky-lead must equal exactly how far the floating top bar
          // overlaps this band, which is h-topbar (64px): the bar sits at
          // top-2 and this band's top is the panel top, also at 2. Any less
          // and the band's dark base ramps in *underneath* the bar, so the
          // overlap carries two tints and draws the very seam the lead exists
          // to prevent.
          'glass-sticky sticky top-0 z-10 flex items-center gap-2 px-3 py-3 sm:px-4 sm:py-4 md:pt-[83px] md:pb-7 md:[--sticky-lead:64px]',
        )}
      >
        {canGoBack ? (
          <IconButton
            label="Go back"
            onClick={onBack}
            className="h-10 w-10 shrink-0 bg-black/40 hover:bg-black"
          >
            <ChevronLeft size={20} />
          </IconButton>
        ) : null}
        {showFilters
          ? FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={cn('chip', filter === f && 'chip-active')}
              >
                {f}
              </button>
            ))
          : null}
        {isMobile && view.kind === 'search' ? (
          <h1 className="text-title font-bold text-content">Search</h1>
        ) : isMobile && view.kind === 'artist' ? (
          <h1 className="line-clamp-1 text-title font-bold text-content">Artist</h1>
        ) : isMobile && view.kind === 'album' ? (
          <h1 className="line-clamp-1 text-title font-bold text-content">Album</h1>
        ) : isMobile && view.kind === 'catalogPlaylist' ? (
          <h1 className="line-clamp-1 text-title font-bold text-content">Playlist</h1>
        ) : null}
      </div>
      ) : null}

      {view.kind === 'home' && (
        <HomeView
          profileId={profileId}
          metadataSource={profile.metadata_source ?? 'spotify_guest'}
          greeting={`Welcome back, ${displayName}`}
          filter={filter}
          isMobile={isMobile}
          onFilterChange={setFilter}
          onPlayTrack={playTrack}
          onOpenAlbum={openAlbum}
          onOpenArtist={openArtist}
          onOpenPlaylist={openCatalogPlaylist}
          onOpenProfile={() => navigate({ kind: 'profile' })}
        />
      )}
      {view.kind === 'search' && (
        <SearchView
          query={view.query}
          profileId={profileId}
          onOpenAlbum={openAlbum}
          onOpenArtist={openArtist}
          onOpenPlaylist={openCatalogPlaylist}
        />
      )}
      {view.kind === 'catalogPlaylist' && (
        <CatalogPlaylistView
          id={view.id}
          profileId={profileId}
          onOpenLibraryPlaylist={(id) => navigate({ kind: 'playlist', id })}
        />
      )}
      {view.kind === 'album' && (
        <AlbumView id={view.id} profileId={profileId} />
      )}
      {view.kind === 'artist' && (
        <ArtistView id={view.id} profileId={profileId} onOpenAlbum={openAlbum} />
      )}
      {view.kind === 'liked' && (
        <LikedView profileId={profileId} displayName={displayName} />
      )}
      {view.kind === 'playlist' && (
        <PlaylistView id={view.id} onDeleted={() => navigate({ kind: 'home' })} />
      )}
      {view.kind === 'profile' && (
        <ProfileView
          profile={profile}
          onOpenLiked={() => navigate({ kind: 'liked' })}
          onOpenAlbum={openAlbum}
          onOpenPlaylist={(id) => navigate({ kind: 'playlist', id })}
          onLogout={onLogout}
          onProfileUpdate={onProfileUpdate}
        />
      )}
    </main>
  )
}
