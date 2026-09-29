import { useEffect, useRef, useState } from 'react'
import { ListPlus, MoreHorizontal, Plus } from 'lucide-react'
import type { Track } from '@/types'
import { useLibrary } from '@/contexts/LibraryContext'
import { IconButton } from '@/components/ui/IconButton'

interface TrackMenuProps {
  track: Track
}

/** A "..." menu offering add-to-playlist (and quick new-playlist). */
export function TrackMenu({ track }: TrackMenuProps) {
  const { userPlaylists, addToPlaylist, createPlaylist } = useLibrary()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [open])

  const handleNew = async () => {
    await createPlaylist({
      name: `${track.title} mix`,
      tracks: [track],
    })
    setOpen(false)
  }

  return (
    <div ref={ref} className="relative">
      <IconButton
        label="More options"
        onClick={(e) => {
          e.stopPropagation()
          setOpen((o) => !o)
        }}
        className="h-8 w-8"
      >
        <MoreHorizontal size={18} />
      </IconButton>
      {open ? (
        <div
          className="absolute right-0 z-30 mt-1 w-56 overflow-hidden rounded-card bg-elevated py-1 shadow-card"
          onClick={(e) => e.stopPropagation()}
        >
          <p className="flex items-center gap-2 px-3 py-2 text-caption font-semibold uppercase tracking-wide text-muted">
            <ListPlus size={14} /> Add to playlist
          </p>
          <button
            type="button"
            onClick={handleNew}
            className="flex w-full items-center gap-2 px-3 py-2 text-label text-content hover:bg-white/10"
          >
            <Plus size={16} /> New playlist
          </button>
          <div className="max-h-56 overflow-y-auto">
            {userPlaylists.map((pl) => (
              <button
                key={pl.id}
                type="button"
                onClick={async () => {
                  await addToPlaylist(pl.id, track)
                  setOpen(false)
                }}
                className="line-clamp-1 block w-full px-3 py-2 text-left text-label text-content hover:bg-white/10"
              >
                {pl.name}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
