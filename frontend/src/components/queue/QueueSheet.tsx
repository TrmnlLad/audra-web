import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useBackDismiss } from '@/lib/appHistory'
import { useLiftToasts } from '@/lib/toast'
import { QueueList } from './QueueList'

/** The queue as a sheet: phones (from Now Playing) and tablets (no side panel). */
export function QueueSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  useBackDismiss(open, onClose, 'queue-sheet')
  useLiftToasts(open)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  return createPortal(
    <div className="track-sheet-root queue-sheet-root" role="presentation" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="queue-sheet-title"
        className="track-sheet queue-sheet"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="track-sheet__grabber" aria-hidden />
        <header className="track-sheet__header">
          <h2 id="queue-sheet-title" className="flex-1 text-title font-bold text-content">
            Queue
          </h2>
          <button type="button" aria-label="Close queue" onClick={onClose} className="track-sheet__close">
            <X size={20} />
          </button>
        </header>
        <QueueList className="min-h-0 flex-1 overflow-y-auto px-2 pb-4" />
      </div>
    </div>,
    document.body,
  )
}
