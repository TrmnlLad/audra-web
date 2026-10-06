import { useEffect, useRef } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Home,
  Menu,
  PanelRight,
  Search,
} from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { AudraLogo } from '@/components/ui/AudraLogo'
import { cn } from '@/lib/cn'
import { useLiquidGlass } from '@/lib/glass/useLiquidGlass'
import { useGlassSurface } from '@/lib/glass/lens/useGlassSurface'

interface TopBarProps {
  userInitial: string
  userName: string
  query: string
  isMobile?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  panelOpen?: boolean
  showPanelToggle?: boolean
  onHome: () => void
  onBack?: () => void
  onForward?: () => void
  onSearch: (query: string) => void
  onOpenLibrary?: () => void
  onOpenProfile?: () => void
  onTogglePanel?: () => void
}

/** Global top bar: brand mark, nav arrows, home + search, profile cluster. */
/**
 * The keyboard's Search key means "show me the results", which the keyboard
 * is covering. Results are already live as you type, so just put it away.
 */
function dismissKeyboardOnEnter(e: React.KeyboardEvent<HTMLInputElement>) {
  if (e.key === 'Enter' && window.matchMedia('(pointer: coarse)').matches) {
    e.currentTarget.blur()
  }
}

export function TopBar({
  userInitial,
  userName,
  query,
  isMobile = false,
  canGoBack = false,
  canGoForward = false,
  panelOpen = true,
  showPanelToggle = false,
  onHome,
  onBack,
  onForward,
  onSearch,
  onOpenLibrary,
  onOpenProfile,
  onTogglePanel,
}: TopBarProps) {
  const mobileBarRef = useRef<HTMLElement>(null)
  const desktopBarRef = useRef<HTMLDivElement>(null)
  const homeRef = useRef<HTMLButtonElement>(null)
  const mobileFieldRef = useRef<HTMLDivElement>(null)
  const desktopFieldRef = useRef<HTMLDivElement>(null)
  // The lens's optics on every bar surface (see useGlassSurface). The mobile bar
  // runs edge to edge under the status bar, so only its bottom edge is a rim.
  useGlassSurface(mobileBarRef, { bezel: 10, thickness: 8, strength: 0.85, open: { top: true, left: true, right: true } })
  useGlassSurface(desktopBarRef, { bezel: 16, thickness: 12 })
  useGlassSurface(homeRef, { bezel: 14, thickness: 12 })
  useGlassSurface(mobileFieldRef, { bezel: 12, thickness: 9, strength: 0.8 })
  useGlassSurface(desktopFieldRef, { bezel: 14, thickness: 10, strength: 0.85 })
  useLiquidGlass(mobileBarRef, { radius: 0, bezel: 18, thickness: 13, blur: 6, chromatic: true })
  useLiquidGlass(desktopBarRef, { radius: 14, bezel: 22, thickness: 16, blur: 7, chromatic: true })
  // A 48px disc: radius = half size makes the SDF a true circle, and the
  // tighter bezel keeps the lens curvature inside such a small shape.
  useLiquidGlass(homeRef, {
    radius: 24,
    bezel: 14,
    thickness: 12,
    blur: 5,
    chromatic: true,
    specularOpacity: 0.5,
    postFilter: 'saturate(215%) brightness(1.1)',
  })

  // Mirrors the bottom dock: the bar floats over the scroll area, so it has to
  // tell that area how much headroom to reserve.
  useEffect(() => {
    const el = mobileBarRef.current
    const root = document.documentElement
    if (!el || !isMobile) {
      root.style.removeProperty('--topbar-height')
      return
    }
    const sync = () => root.style.setProperty('--topbar-height', `${el.offsetHeight}px`)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => {
      observer.disconnect()
      root.style.removeProperty('--topbar-height')
    }
  }, [isMobile])

  if (isMobile) {
    return (
      <header ref={mobileBarRef} className="mobile-topbar glass glass-bar">
        <div className="mobile-topbar-inner">
          <IconButton
            label="Open library"
            onClick={onOpenLibrary}
            className="h-10 w-10 shrink-0 bg-elevated hover:bg-elevated-hover"
          >
            <Menu size={20} />
          </IconButton>

          <div ref={mobileFieldRef} className="glass-field flex h-10 min-w-0 flex-1 items-center gap-2 rounded-pill px-3">
            <Search size={18} className="shrink-0 text-subdued" />
            <input
              type="search"
              value={query}
              onChange={(e) => onSearch(e.target.value)}
              placeholder="Search"
              aria-label="Search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onKeyDown={dismissKeyboardOnEnter}
              className="h-full w-full min-w-0 bg-transparent text-body text-content placeholder:text-subdued focus:outline-none"
            />
          </div>

          <button
            type="button"
            onClick={onOpenProfile}
            aria-label={`Open profile: ${userName}`}
            title={userName}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-pill bg-tint text-label font-bold text-content active:opacity-80"
          >
            {userInitial}
          </button>
        </div>
      </header>
    )
  }

  return (
    <header
      /* Floating overlay, not a flow row: the main panel extends up behind it
         so scrolling content feeds the glass, exactly like the mobile bar.

         The glass itself lives on the sibling layer below rather than on this
         element. An ancestor carrying `backdrop-filter` becomes a *backdrop
         root*: any nested `backdrop-filter` can then only sample what is
         painted inside that ancestor, never the page behind it. With the bar
         filtered, the home lens and the search well were faithfully refracting
         this bar's own flat gradient — which is why the lens read as a dead
         grey disc no matter how far its brightness was pushed. Leaving the
         header unfiltered keeps them on the real backdrop. */
      className="absolute inset-x-1.5 top-1.5 z-30 flex h-topbar items-center justify-between gap-2 rounded-[14px] px-2 sm:inset-x-2 sm:top-2 sm:gap-4 sm:px-4"
    >
      <div
        ref={desktopBarRef}
        aria-hidden
        className="glass glass-bar pointer-events-none absolute inset-0 -z-10 rounded-[14px]"
      />

      <div className="flex items-center gap-1 sm:gap-2">
        <button
          type="button"
          onClick={onHome}
          aria-label="Audra home"
          className="flex h-8 w-8 items-center justify-center rounded-pill transition-transform hover:scale-105"
        >
          <AudraLogo size={32} />
        </button>
        <div className="ml-1 hidden items-center gap-1 md:flex">
          <IconButton
            label="Go back"
            onClick={onBack}
            disabled={!canGoBack}
            className={cn(
              'h-8 w-8 bg-black/60 hover:bg-black',
              !canGoBack && 'opacity-40',
            )}
          >
            <ChevronLeft size={20} />
          </IconButton>
          <IconButton
            label="Go forward"
            onClick={onForward}
            disabled={!canGoForward}
            className={cn(
              'h-8 w-8 bg-black/60 hover:bg-black',
              !canGoForward && 'opacity-40',
            )}
          >
            <ChevronRight size={20} />
          </IconButton>
        </div>
      </div>

      <div className="flex flex-1 items-center justify-center gap-2">
        <IconButton
          ref={homeRef}
          label="Home"
          onClick={onHome}
          className="glass glass-button hidden h-12 w-12 rounded-full text-content hover:scale-105 hover:brightness-110 sm:flex"
        >
          <Home size={24} fill="currentColor" strokeWidth={0} />
        </IconButton>
        <div ref={desktopFieldRef} className="glass-field flex h-11 w-full max-w-[474px] items-center gap-2 rounded-pill px-3 sm:h-12 sm:gap-3 sm:px-4">
          <Search size={20} className="shrink-0 text-subdued sm:size-[22px]" />
          <input
            type="search"
            value={query}
            onChange={(e) => onSearch(e.target.value)}
            placeholder="What do you want to play?"
            aria-label="Search"
            enterKeyHint="search"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onKeyDown={dismissKeyboardOnEnter}
            className="h-full w-full min-w-0 bg-transparent text-body text-content placeholder:text-subdued focus:outline-none"
          />
          <span className="hidden h-6 w-px bg-line sm:block" />
          <button
            type="button"
            aria-label="Browse"
            className="hidden text-subdued transition-colors hover:text-content sm:block"
          >
            <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden>
              <path d="M15 15.5V19h-2v-3.5a4 4 0 1 1 2 0ZM4 3h7v2H6v5H4V3Zm16 0v7h-2V5h-5V3h7ZM4 14h2v5h5v2H4v-7Z" />
            </svg>
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1 sm:gap-3">
        {showPanelToggle ? (
          <IconButton
            label={panelOpen ? 'Close now playing panel' : 'Open now playing panel'}
            onClick={onTogglePanel}
            active={panelOpen}
            className="hidden h-9 w-9 bg-black/40 hover:bg-elevated lg:flex"
          >
            <PanelRight size={18} />
          </IconButton>
        ) : null}
        <button
          type="button"
          onClick={onOpenProfile}
          aria-label={`Open profile: ${userName}`}
          title={userName}
          className="flex h-9 w-9 items-center justify-center rounded-pill bg-tint text-label font-bold text-content transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
        >
          {userInitial}
        </button>
      </div>
    </header>
  )
}
