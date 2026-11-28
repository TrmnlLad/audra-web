import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, ListEnd, ListPlus, ListStart, MoreHorizontal, Plus, X } from 'lucide-react'
import type { Track } from '@/types'
import { useLibrary } from '@/contexts/LibraryContext'
import { IconButton } from '@/components/ui/IconButton'
import { CoverArt } from '@/components/ui/CoverArt'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { useBackDismiss } from '@/lib/appHistory'
import { isSoundCloudId } from '@/lib/catalogSource'
import { queueWithToast } from '@/lib/queueActions'
import { showToast, useLiftToasts } from '@/lib/toast'
import { trackCover } from '@/lib/trackCover'
import { cn } from '@/lib/cn'

export interface TrackMenuHandle {
  /** Open at a point: a right-click on the row. */
  openAt: (x: number, y: number) => void
}

interface TrackMenuProps {
  track: Track
  /** Classes for the "..." button (rows hide it until hover on desktop). */
  className?: string
  /** React 19 ref-as-prop, for `openAt`. */
  ref?: Ref<TrackMenuHandle>
}

const POPOVER_WIDTH = 248
/** Room the popover needs below its anchor before it flips upward. */
const POPOVER_ROOM = 320
const SHEET_QUERY = '(hover: none), (pointer: coarse), (max-width: 639px)'

/**
 * Phones get a bottom sheet: big targets within thumb reach, with the song
 * named at the top so it is clear what the actions apply to. A mouse gets a
 * compact popover by the "..." (or at the cursor, on right-click).
 */
function useSheetLayout(): boolean {
  const [sheet, setSheet] = useState(() => window.matchMedia(SHEET_QUERY).matches)
  useEffect(() => {
    const mql = window.matchMedia(SHEET_QUERY)
    const sync = () => setSheet(mql.matches)
    mql.addEventListener('change', sync)
    return () => mql.removeEventListener('change', sync)
  }, [])
  return sheet
}

/**
 * The "..." menu on a song: Add to queue, Play next, Add to playlist.
 *
 * Queueing comes first because it is what people reach for mid-listen, and
 * every choice confirms with a toast (with Undo for the queue).
 */
export function TrackMenu({ track, className, ref }: TrackMenuProps) {
  const sheetLayout = useSheetLayout()
  const [open, setOpen] = useState(false)
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)

  const close = useCallback(() => {
    setOpen(false)
    setPoint(null)
  }, [])

  useImperativeHandle(ref, () => ({
    openAt: (x, y) => {
      setPoint({ x, y })
      setOpen(true)
    },
  }))

  return (
    <>
      <IconButton
        ref={buttonRef}
        label={`More options for ${track.title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation()
          setPoint(null)
          setOpen((o) => !o)
        }}
        className={cn('h-8 w-8', open && 'track-menu-open bg-white/10 text-content', className)}
      >
        <MoreHorizontal size={18} />
      </IconButton>
      {open ? (
        sheetLayout ? (
          <TrackSheet track={track} onClose={close} />
        ) : (
          <TrackPopover track={track} anchor={buttonRef.current} point={point} onClose={close} />
        )
      ) : null}
    </>
  )
}

/** The actions both shells offer; each closes the shell before it runs. */
function useTrackActions(track: Track, onDone: () => void) {
  const { addToQueue, undoEnqueue, remoteName } = usePlaybackSurface()
  const { userPlaylists, addToPlaylist, createPlaylist } = useLibrary()

  const queue = (mode: 'next' | 'end') => {
    onDone()
    queueWithToast(track, mode, addToQueue, undoEnqueue, remoteName)
  }
  const toPlaylist = async (id: number, name: string) => {
    onDone()
    await addToPlaylist(id, track)
    showToast({ message: `Added to ${name}`, detail: track.title })
  }
  const toNewPlaylist = async () => {
    onDone()
    const name = `${track.title} mix`
    await createPlaylist({ name, tracks: [track] })
    showToast({ message: `Created “${name}”`, detail: track.title })
  }
  return { queue, toPlaylist, toNewPlaylist, userPlaylists }
}

function MenuItem({
  icon,
  label,
  trailing,
  onClick,
  variant,
}: {
  icon: ReactNode
  label: string
  trailing?: ReactNode
  onClick: () => void
  variant: 'popover' | 'sheet'
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className={variant === 'sheet' ? 'track-sheet__item' : 'track-popover__item'}
    >
      <span className={variant === 'sheet' ? 'track-sheet__icon' : 'track-popover__icon'}>{icon}</span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {trailing}
    </button>
  )
}

function TrackPopover({
  track,
  anchor,
  point,
  onClose,
}: {
  track: Track
  anchor: HTMLElement | null
  point: { x: number; y: number } | null
  onClose: () => void
}) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null)
  const [playlistsOpen, setPlaylistsOpen] = useState(false)
  const { queue, toPlaylist, toNewPlaylist, userPlaylists } = useTrackActions(track, onClose)

  // Fixed to the viewport (portalled), so no row, list or scroller clips it,
  // and flipped upward when the anchor sits too close to the player bar.
  // Returns false when the anchor has scrolled out of view.
  const place = useCallback((): boolean => {
    const rect = point
      ? { left: point.x, right: point.x + POPOVER_WIDTH, top: point.y, bottom: point.y }
      : anchor?.getBoundingClientRect()
    if (!rect) return false
    if (rect.bottom < 0 || rect.top > window.innerHeight) return false
    const preferred = point ? rect.left : rect.right - POPOVER_WIDTH
    const left = Math.max(8, Math.min(preferred, window.innerWidth - POPOVER_WIDTH - 8))
    if (window.innerHeight - rect.bottom < POPOVER_ROOM && rect.top > POPOVER_ROOM) {
      setPos({ left, bottom: window.innerHeight - rect.top + 6 })
    } else {
      setPos({ left, top: rect.bottom + 6 })
    }
    return true
  }, [anchor, point])

  useLayoutEffect(() => {
    place()
  }, [place])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target) || anchor?.contains(target)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    // Scrolling (a trackpad's momentum included, which can arrive just after
    // the menu opened) carries the popover along with its "…"; it closes only
    // once that button has left the screen. A right-click menu has no button
    // to follow, so it closes.
    let frame = 0
    const onScroll = (e: Event) => {
      if (panelRef.current?.contains(e.target as Node)) return
      if (point) {
        onClose()
        return
      }
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!place()) onClose()
      })
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onClose)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onClose)
    }
  }, [anchor, point, onClose, place])

  return createPortal(
    <div
      ref={panelRef}
      role="menu"
      aria-label={`Options for ${track.title}`}
      className="track-popover"
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top,
        bottom: pos?.bottom,
        width: POPOVER_WIDTH,
      }}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <MenuItem variant="popover" icon={<ListEnd size={17} />} label="Add to queue" onClick={() => queue('end')} />
      <MenuItem variant="popover" icon={<ListStart size={17} />} label="Play next" onClick={() => queue('next')} />
      <div className="track-popover__divider" />
      <MenuItem
        variant="popover"
        icon={<ListPlus size={17} />}
        label="Add to playlist"
        trailing={
          <ChevronRight
            size={15}
            className={cn('text-subdued transition-transform', playlistsOpen && 'rotate-90')}
          />
        }
        onClick={() => setPlaylistsOpen((v) => !v)}
      />
      {playlistsOpen ? (
        <div className="max-h-56 overflow-y-auto pb-1">
          <MenuItem
            variant="popover"
            icon={<Plus size={16} />}
            label="New playlist"
            onClick={() => void toNewPlaylist()}
          />
          {userPlaylists.map((pl) => (
            <button
              key={pl.id}
              type="button"
              role="menuitem"
              onClick={() => void toPlaylist(pl.id, pl.name)}
              className="track-popover__item track-popover__item--nested"
            >
              <span className="truncate">{pl.name}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>,
    document.body,
  )
}

function TrackSheet({ track, onClose }: { track: Track; onClose: () => void }) {
  useBackDismiss(true, onClose, 'track-menu')
  useLiftToasts(true)
  const [playlistsOpen, setPlaylistsOpen] = useState(false)
  const { queue, toPlaylist, toNewPlaylist, userPlaylists } = useTrackActions(track, onClose)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div
      className="track-sheet-root"
      role="presentation"
      onClick={(e) => {
        e.stopPropagation()
        onClose()
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div
        role="menu"
        aria-label={`Options for ${track.title}`}
        className="track-sheet"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="track-sheet__grabber" aria-hidden />
        <header className="track-sheet__header">
          <CoverArt
            src={trackCover(track)}
            alt={track.title}
            seed={track.id}
            className="h-12 w-12 shrink-0"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-body font-semibold text-content">{track.title}</p>
            <p className="flex items-center truncate text-caption text-subdued">
              {isSoundCloudId(track.id) ? (
                <SoundCloudBadge variant="icon" className="mr-1.5" />
              ) : null}
              {track.artist}
            </p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="track-sheet__close">
            <X size={20} />
          </button>
        </header>
        <div className="track-sheet__body">
          {playlistsOpen ? (
            <>
              <MenuItem
                variant="sheet"
                icon={<Plus size={22} />}
                label="New playlist"
                onClick={() => void toNewPlaylist()}
              />
              {userPlaylists.map((pl) => (
                <MenuItem
                  key={pl.id}
                  variant="sheet"
                  icon={<ListPlus size={20} />}
                  label={pl.name}
                  onClick={() => void toPlaylist(pl.id, pl.name)}
                />
              ))}
            </>
          ) : (
            <>
              <MenuItem
                variant="sheet"
                icon={<ListEnd size={22} />}
                label="Add to queue"
                onClick={() => queue('end')}
              />
              <MenuItem
                variant="sheet"
                icon={<ListStart size={22} />}
                label="Play next"
                onClick={() => queue('next')}
              />
              <MenuItem
                variant="sheet"
                icon={<ListPlus size={22} />}
                label="Add to playlist"
                trailing={<ChevronRight size={18} className="text-subdued" />}
                onClick={() => setPlaylistsOpen(true)}
              />
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
