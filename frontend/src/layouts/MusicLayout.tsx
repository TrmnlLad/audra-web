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
import {
  currentView,
  goBack,
  goForward,
  initAppHistory,
  pushView,
  replaceView,
  useAppHistory,
  useBackDismiss,
} from '@/lib/appHistory'
import { Sidebar } from '@/components/sidebar/Sidebar'
import { TopBar } from '@/components/topbar/TopBar'
import { MainView } from '@/components/main/MainView'
import { RightPanel, type PanelTab } from '@/components/rightpanel/RightPanel'
import { QueueSheet } from '@/components/queue/QueueSheet'
import { Toaster } from '@/components/ui/Toaster'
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

  // Browser history is the navigation stack, so Android's back gesture (and
  // the browser's) walks back through pages and closes overlays first. See
  // lib/appHistory. Initialised before the first read of it below.
  const [initialEntry] = useState(() => initAppHistory(profile.id))
  const { entry, maxIdx } = useAppHistory()
  const view = entry.view
  const canGoBack = entry.idx > 0
  const canGoForward = entry.idx < maxIdx
  const [createPlaylistOpen, setCreatePlaylistOpen] = useState(false)
  const [query, setQuery] = useState(() =>
    initialEntry.view.kind === 'search' ? initialEntry.view.query : '',
  )
  const [panelOpen, setPanelOpen] = useState(true)
  const [panelTab, setPanelTab] = useState<PanelTab>('about')
  const [queueSheetOpen, setQueueSheetOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false)
  const [fullscreenVizOpen, setFullscreenVizOpen] = useState(false)
  const mobileTab: MobileTab = drawerOpen ? 'library' : view.kind === 'search' ? 'search' : 'home'

  useBackDismiss(drawerOpen, () => setDrawerOpen(false), 'library-drawer')
  useBackDismiss(nowPlayingOpen, () => setNowPlayingOpen(false), 'now-playing')
  useBackDismiss(createPlaylistOpen, () => setCreatePlaylistOpen(false), 'create-playlist')
  useBackDismiss(fullscreenVizOpen, () => setFullscreenVizOpen(false), 'fullscreen-visualizer')

  // Back/forward onto a search page brings its query back into the field.
  useEffect(() => {
    if (view.kind === 'search') setQuery(view.query)
  }, [view])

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
    pushView(next)
  }, [])

  const back = useCallback(() => goBack(), [])
  const forward = useCallback(() => goForward(), [])

  const goHome = useCallback(() => {
    setQuery('')
    if (currentView().kind !== 'home') pushView({ kind: 'home' })
  }, [])

  const onSearch = useCallback((q: string) => {
    setQuery(q)
    const onSearchPage = currentView().kind === 'search'
    if (!q.trim()) {
      // Clearing the field leaves search in place of the search page, so
      // back still returns to wherever the listener searched from.
      if (onSearchPage) replaceView({ kind: 'home' })
      return
    }
    // Each keystroke refines the same page; back leaves search in one step.
    // The catalog the listener switched to stays switched while they type.
    if (onSearchPage) {
      const was = currentView()
      replaceView({ kind: 'search', query: q, catalog: was.kind === 'search' ? was.catalog : undefined })
    }
    else pushView({ kind: 'search', query: q })
  }, [])

  const handleMobileTab = useCallback(
    (tab: MobileTab) => {
      if (tab === 'home') {
        goHome()
      } else if (tab === 'search') {
        if (currentView().kind !== 'search') pushView({ kind: 'search', query })
      } else if (tab === 'library') {
        setDrawerOpen(true)
      }
    },
    [goHome, query],
  )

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
  const hasSidePanel = isLaptop || isDesktop
  const queueOpen = hasSidePanel ? panelOpen && panelTab === 'queue' : queueSheetOpen
  // The player's Queue button: the side panel's Queue tab where there is a
  // panel (pressing it again closes it), a sheet everywhere else.
  const toggleQueue = () => {
    if (!hasSidePanel) {
      setQueueSheetOpen((o) => !o)
      return
    }
    if (queueOpen) {
      setPanelOpen(false)
      return
    }
    setPanelTab('queue')
    setPanelOpen(true)
  }
  const spotifySession = useSpotifySession()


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
        canGoBack={canGoBack}
        canGoForward={canGoForward}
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
          view={view}
          profile={profile}
          canGoBack={canGoBack}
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
              tab={panelTab}
              onTabChange={setPanelTab}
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
              tab={panelTab}
              onTabChange={setPanelTab}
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
            onOpenQueue={toggleQueue}
            queueOpen={queueOpen}
          />
        </div>
      )}

      <QueueSheet open={queueSheetOpen} onClose={() => setQueueSheetOpen(false)} />
      <Toaster />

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
