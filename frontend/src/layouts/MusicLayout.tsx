import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import type { Profile } from '@/api/profiles'
import type { View } from '@/types'
import { PlayerProvider } from '@/contexts/PlayerContext'
import { DeviceProvider } from '@/contexts/DeviceContext'
import { PlaybackProvider } from '@/contexts/PlaybackContext'
import { LibraryProvider } from '@/contexts/LibraryContext'
import { SpotifySessionProvider } from '@/contexts/SpotifySessionContext'
import { useBreakpoint } from '@/hooks/useBreakpoint'
import { useMobileViewport } from '@/hooks/useMobileViewport'
import { Sidebar } from '@/components/sidebar/Sidebar'
import { TopBar } from '@/components/topbar/TopBar'
import { MainView } from '@/components/main/MainView'
import { RightPanel } from '@/components/rightpanel/RightPanel'
import { PlayerBar } from '@/components/player/PlayerBar'
import { LibraryDrawer } from '@/components/mobile/LibraryDrawer'
import { MobileBottomChrome } from '@/components/mobile/MobileBottomChrome'
import { MiniPlayer } from '@/components/mobile/MiniPlayer'
import { MobileTabBar, type MobileTab } from '@/components/mobile/MobileTabBar'
import { NowPlayingScreen } from '@/components/mobile/NowPlayingScreen'
import { CreatePlaylistModal } from '@/components/playlist/CreatePlaylistModal'
import { SpotifyReconnectBanner } from '@/components/ui/SpotifyReconnectBanner'
import { AmbientBackdrop } from '@/components/ui/AmbientBackdrop'
import { useSpotifySession } from '@/contexts/SpotifySessionContext'
import { cn } from '@/lib/cn'

// Lazy so the overlay's chrome does not sit in the main chunk either — it is
// only ever reachable from the player bar's fullscreen button.
const FullscreenVisualizer = lazy(() =>
  import('@/components/visualizer/FullscreenVisualizer').then((module) => ({
    default: module.FullscreenVisualizer,
  })),
)

interface MusicLayoutProps {
  profile: Profile
  onLogout: () => void
  onProfileUpdate: (profile: Profile) => void
}

export function MusicLayout({ profile, onLogout, onProfileUpdate }: MusicLayoutProps) {
  return (
    <LibraryProvider profileId={profile.id}>
      <PlayerProvider profileId={profile.id}>
        <DeviceProvider profileId={profile.id}>
          <PlaybackProvider>
            <SpotifySessionProvider profile={profile}>
              <Shell
                profile={profile}
                onLogout={onLogout}
                onProfileUpdate={onProfileUpdate}
              />
            </SpotifySessionProvider>
          </PlaybackProvider>
        </DeviceProvider>
      </PlayerProvider>
    </LibraryProvider>
  )
}

function Shell({
  profile,
  onLogout,
  onProfileUpdate,
}: {
  profile: Profile
  onLogout: () => void
  onProfileUpdate: (profile: Profile) => void
}) {
  const bp = useBreakpoint()
  const isMobile = bp === 'mobile'
  const isTablet = bp === 'tablet'
  const isLaptop = bp === 'laptop'
  const isDesktop = bp === 'desktop'
  useMobileViewport(isMobile)

  const [view, setView] = useState<View>({ kind: 'home' })
  const [createPlaylistOpen, setCreatePlaylistOpen] = useState(false)
  const [history, setHistory] = useState<View[]>([])
  const [forwardStack, setForwardStack] = useState<View[]>([])
  const [query, setQuery] = useState('')
  const [panelOpen, setPanelOpen] = useState(true)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false)
  const [fullscreenVizOpen, setFullscreenVizOpen] = useState(false)
  const [mobileTab, setMobileTab] = useState<MobileTab>('home')

  useEffect(() => {
    if (isLaptop) setPanelOpen(false)
    if (isDesktop) setPanelOpen(true)
    if (!isMobile) {
      setDrawerOpen(false)
      setNowPlayingOpen(false)
    } else {
      // The fullscreen overlay is a desktop surface; mobile has the
      // now-playing screen instead.
      setFullscreenVizOpen(false)
    }
  }, [isLaptop, isDesktop, isMobile])

  const navigate = useCallback((next: View) => {
    setView((current) => {
      setHistory((h) => [...h, current])
      return next
    })
    setForwardStack([])
  }, [])

  const back = useCallback(() => {
    setHistory((h) => {
      if (h.length === 0) return h
      setForwardStack((f) => [view, ...f])
      setView(h[h.length - 1])
      return h.slice(0, -1)
    })
  }, [view])

  const forward = useCallback(() => {
    setForwardStack((f) => {
      if (f.length === 0) return f
      setHistory((h) => [...h, view])
      setView(f[0])
      return f.slice(1)
    })
  }, [view])

  const goHome = useCallback(() => {
    setHistory([])
    setForwardStack([])
    setView({ kind: 'home' })
    setQuery('')
    setMobileTab('home')
  }, [])

  const onSearch = useCallback((q: string) => {
    setQuery(q)
    if (!q.trim()) {
      setView((v) => (v.kind === 'search' ? { kind: 'home' } : v))
      if (isMobile) setMobileTab('home')
      return
    }
    if (isMobile) setMobileTab('search')
    setView((v) => {
      if (v.kind === 'search') return { kind: 'search', query: q }
      setHistory((h) => [...h, v])
      return { kind: 'search', query: q }
    })
  }, [isMobile])

  const handleMobileTab = useCallback((tab: MobileTab) => {
    setMobileTab(tab)
    if (tab === 'home') {
      setView({ kind: 'home' })
      setQuery('')
    } else if (tab === 'search') {
      setView({ kind: 'search', query })
    } else if (tab === 'library') {
      setDrawerOpen(true)
    }
  }, [query])

  const handleCreatePlaylist = useCallback(() => {
    setCreatePlaylistOpen(true)
  }, [])

  const handlePlaylistCreated = useCallback(
    (id: number) => {
      setDrawerOpen(false)
      navigate({ kind: 'playlist', id })
    },
    [navigate],
  )

  const userInitial = profile.display_name.trim().charAt(0).toUpperCase() || 'A'
  const showRightPanel = isDesktop && panelOpen
  const showRightOverlay = isLaptop && panelOpen
  const spotifySession = useSpotifySession()

  const displayView: View =
    isMobile && mobileTab === 'home' && view.kind === 'search'
      ? { kind: 'home' }
      : view

  return (
    <>
      <AmbientBackdrop />
      <div
        className={cn(
          // Transparent: the ambient backdrop sits behind, and every bar and
          // panel below is glass over it.
          'relative z-10 flex flex-col overflow-hidden',
          // .app-shell carries the gutter *and* the landscape safe-area insets;
          // an iPhone in landscape lands on this branch, not the mobile one.
          isMobile ? 'mobile-shell' : 'h-dvh app-shell',
        )}
      >
      <TopBar
        userInitial={userInitial}
        userName={profile.display_name}
        query={query}
        isMobile={isMobile}
        canGoBack={history.length > 0}
        canGoForward={forwardStack.length > 0}
        onHome={goHome}
        onBack={back}
        onForward={forward}
        onSearch={onSearch}
        onOpenLibrary={() => setDrawerOpen(true)}
        onOpenProfile={() => navigate({ kind: 'profile' })}
        onTogglePanel={() => setPanelOpen((o) => !o)}
        panelOpen={panelOpen}
        showPanelToggle={isLaptop || isDesktop}
      />

      {profile.metadata_source === 'spotify' &&
      spotifySession.needsReconnect &&
      spotifySession.message ? (
        <div className="pt-[calc(var(--topbar-height,64px)+8px)]">
          <SpotifyReconnectBanner
            message={spotifySession.message}
            onOpenProfile={() => navigate({ kind: 'profile' })}
          />
        </div>
      ) : null}

      <div
        className={cn(
          'grid',
          isMobile ? 'mobile-main grid-cols-1' : 'min-h-0 flex-1 gap-1.5 sm:gap-2',
          isTablet && 'grid-cols-[72px_minmax(0,1fr)]',
          (isLaptop || isDesktop) && !showRightPanel && 'grid-cols-app-no-right',
          isDesktop && showRightPanel && 'grid-cols-app',
        )}
      >
        {!isMobile ? (
          /* Side columns start below the floating bar; only the main column
             tucks under it, because only the main column scrolls. */
          <div className="mt-[72px] mb-[98px] min-h-0">
            <Sidebar
              variant={isTablet ? 'rail' : 'full'}
              view={view}
              onSelectLiked={() => navigate({ kind: 'liked' })}
              onSelectAlbum={(id) => navigate({ kind: 'album', id })}
              onSelectPlaylist={(id) => navigate({ kind: 'playlist', id })}
              onCreatePlaylist={handleCreatePlaylist}
            />
          </div>
        ) : null}

        <MainView
          view={displayView}
          profile={profile}
          canGoBack={history.length > 0}
          onBack={back}
          navigate={navigate}
          onLogout={onLogout}
          onProfileUpdate={onProfileUpdate}
          isMobile={isMobile}
        />

        {showRightPanel ? (
          <div className="mt-[72px] mb-[98px] min-h-0">
            <RightPanel
              profileId={profile.id}
              onClose={() => setPanelOpen(false)}
              onOpenArtist={(id) => navigate({ kind: 'artist', id })}
              onOpenAlbum={(id) => navigate({ kind: 'album', id })}
            />
          </div>
        ) : null}
      </div>

      {showRightOverlay ? (
        <>
          <div
            role="presentation"
            className="fixed inset-0 z-30 bg-black/50"
            onClick={() => setPanelOpen(false)}
          />
          <div className="fixed inset-y-2 right-2 z-40 w-[360px] animate-slide-up">
            <RightPanel
              profileId={profile.id}
              onClose={() => setPanelOpen(false)}
              onOpenArtist={(id) => navigate({ kind: 'artist', id })}
              onOpenAlbum={(id) => navigate({ kind: 'album', id })}
            />
          </div>
        </>
      ) : null}

      {isMobile ? (
        <>
          <MobileBottomChrome>
            <MiniPlayer onExpand={() => setNowPlayingOpen(true)} />
            <MobileTabBar active={mobileTab} onChange={handleMobileTab} />
          </MobileBottomChrome>
          {nowPlayingOpen ? (
            <NowPlayingScreen
              onClose={() => setNowPlayingOpen(false)}
              onOpenArtist={(id) => {
                setNowPlayingOpen(false)
                navigate({ kind: 'artist', id })
              }}
            />
          ) : null}
          <LibraryDrawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            view={view}
            onSelectLiked={() => navigate({ kind: 'liked' })}
            onSelectAlbum={(id) => navigate({ kind: 'album', id })}
            onSelectPlaylist={(id) => navigate({ kind: 'playlist', id })}
            onCreatePlaylist={handleCreatePlaylist}
          />
        </>
      ) : (
        <div>
          <PlayerBar
            onOpenArtist={(id) => navigate({ kind: 'artist', id })}
            onTogglePanel={() => setPanelOpen((o) => !o)}
            panelOpen={panelOpen}
            showPanelToggle={isLaptop}
            onOpenFullscreen={() => setFullscreenVizOpen(true)}
          />
        </div>
      )}

      {fullscreenVizOpen ? (
        <Suspense fallback={null}>
          <FullscreenVisualizer onClose={() => setFullscreenVizOpen(false)} />
        </Suspense>
      ) : null}
        <CreatePlaylistModal
          open={createPlaylistOpen}
          profileId={profile.id}
          onClose={() => setCreatePlaylistOpen(false)}
          onCreated={handlePlaylistCreated}
        />
      </div>
    </>
  )
}
