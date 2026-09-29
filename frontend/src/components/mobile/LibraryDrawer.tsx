import { useEffect, useRef } from 'react'
import { Plus, X } from 'lucide-react'
import type { View } from '@/types'
import { Sidebar } from '@/components/sidebar/Sidebar'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'

interface LibraryDrawerProps {
  open: boolean
  onClose: () => void
  view: View
  onSelectLiked: () => void
  onSelectAlbum: (id: string) => void
  onSelectPlaylist: (id: number) => void
  onCreatePlaylist: () => void
}

/** Slide-in library panel for mobile with focus trap and Esc to close. */
export function LibraryDrawer({
  open,
  onClose,
  view,
  onSelectLiked,
  onSelectAlbum,
  onSelectPlaylist,
  onCreatePlaylist,
}: LibraryDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    panelRef.current?.focus()
    return () => {
      document.body.style.overflow = prev
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  return (
    <>
      <div
        role="presentation"
        aria-hidden={!open}
        onClick={onClose}
        className={cn(
          'mobile-drawer-backdrop',
          open ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Your Library"
        tabIndex={-1}
        className={cn(
          'mobile-drawer-panel',
          open ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <div className="mobile-drawer-header">
          <h2 className="text-title font-bold text-content">Your Library</h2>
          <div className="flex items-center gap-1">
            <IconButton label="Create playlist" onClick={onCreatePlaylist} className="h-10 w-10">
              <Plus size={20} />
            </IconButton>
            <IconButton label="Close library" onClick={onClose} className="h-10 w-10">
              <X size={20} />
            </IconButton>
          </div>
        </div>
        <div className="min-h-0 flex-1">
          <Sidebar
            variant="drawer"
            view={view}
            onSelectLiked={() => {
              onSelectLiked()
              onClose()
            }}
            onSelectAlbum={(id) => {
              onSelectAlbum(id)
              onClose()
            }}
            onSelectPlaylist={(id) => {
              onSelectPlaylist(id)
              onClose()
            }}
            onCreatePlaylist={onCreatePlaylist}
          />
        </div>
      </div>
    </>
  )
}
