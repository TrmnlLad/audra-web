import { createPortal } from 'react-dom'
import { Check, X } from 'lucide-react'
import { dismissToast, useToast } from '@/lib/toast'

/**
 * Renders the current toast above the player: over the dock on a phone,
 * over the player bar on desktop. Announced politely to screen readers.
 */
export function Toaster() {
  const toast = useToast()
  return createPortal(
    <div className="toast-region" role="status" aria-live="polite">
      {toast ? (
        <div key={toast.id} className="toast">
          <span className="toast__icon" aria-hidden>
            <Check size={14} strokeWidth={3} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="toast__message">{toast.message}</p>
            {toast.detail ? <p className="toast__detail">{toast.detail}</p> : null}
          </div>
          {toast.action ? (
            <button
              type="button"
              className="toast__action"
              onClick={() => {
                toast.action?.run()
                dismissToast()
              }}
            >
              {toast.action.label}
            </button>
          ) : null}
          <button type="button" className="toast__close" aria-label="Dismiss" onClick={dismissToast}>
            <X size={16} />
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  )
}
