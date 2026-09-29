import { useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { cn } from '@/lib/cn'

const MOVE_PX = 10

interface TapSurfaceProps {
  children: ReactNode
  className?: string
  label: string
  onTap: () => void
  /** Called on pointer down — use to prefetch/warm before tap completes. */
  onWarm?: () => void
}

/**
 * Tappable card that does not steal vertical scroll (native <button> on iOS PWA).
 * Fires onTap only for taps; drags scroll the parent.
 */
export function TapSurface({ children, className, label, onTap, onWarm }: TapSurfaceProps) {
  const moved = useRef(false)
  const origin = useRef({ x: 0, y: 0 })

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    onWarm?.()
    moved.current = false
    origin.current = { x: e.clientX, y: e.clientY }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const dx = Math.abs(e.clientX - origin.current.x)
    const dy = Math.abs(e.clientY - origin.current.y)
    if (dx > MOVE_PX || dy > MOVE_PX) moved.current = true
  }

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    if (!moved.current) onTap()
  }

  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    moved.current = true
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onTap()
    }
  }

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={label}
      className={cn('tap-surface', className)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>
  )
}
