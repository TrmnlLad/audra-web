import { useRef, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { cn } from '@/lib/cn'
import { useWarmOnPress } from '@/hooks/useWarmOnPress'

const MOVE_PX = 10
/** A `click` this soon after a tap we already handled is that same tap. */
const CLICK_DEDUPE_MS = 700

interface TapSurfaceProps {
  children: ReactNode
  className?: string
  label: string
  onTap: () => void
  /** Warm the target before the tap completes (see `useWarmOnPress`). */
  onWarm?: () => void
  /** Right-click with a mouse (touch long-press is left alone: see touchPolish). */
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void
}

/**
 * Tappable card that does not steal vertical scroll (native <button> on iOS PWA).
 * Fires onTap only for taps; drags scroll the parent.
 *
 * Two recognisers, one tap:
 * - `pointerup` without movement is the fast path. It also covers iOS, which
 *   withholds `click` on a first tap that changes hover state.
 * - The browser's own `click` is the backstop. A finger that wobbles a few
 *   pixels on lift (common on Android) fails the 10px check above, but the
 *   platform still calls it a tap, so it still plays. A real scroll never
 *   produces a click: the browser cancels the pointer instead.
 */
export function TapSurface({
  children,
  className,
  label,
  onTap,
  onWarm,
  onContextMenu,
}: TapSurfaceProps) {
  const moved = useRef(false)
  /** This gesture began on the surface. A child control that stops its own
   *  pointerdown (a like or menu button inside a row) still lets pointerup
   *  bubble here, and that release must not also play the row. */
  const pressed = useRef(false)
  const origin = useRef({ x: 0, y: 0 })
  const tappedAt = useRef(-Infinity)
  const warm = useWarmOnPress(onWarm)

  const fireTap = () => {
    tappedAt.current = performance.now()
    onTap()
  }

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    warm.onPointerDown(e)
    pressed.current = true
    moved.current = false
    origin.current = { x: e.clientX, y: e.clientY }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    warm.onPointerMove(e)
    const dx = Math.abs(e.clientX - origin.current.x)
    const dy = Math.abs(e.clientY - origin.current.y)
    if (dx > MOVE_PX || dy > MOVE_PX) moved.current = true
  }

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    warm.onPointerUp()
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const wasPressed = pressed.current
    pressed.current = false
    if (wasPressed && !moved.current) fireTap()
  }

  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    warm.onPointerCancel()
    pressed.current = false
    moved.current = true
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }

  const onClick = () => {
    if (performance.now() - tappedAt.current < CLICK_DEDUPE_MS) return
    fireTap()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      fireTap()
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
      onClick={onClick}
      onKeyDown={onKeyDown}
      onContextMenu={
        onContextMenu
          ? (e) => {
              // Mouse only: a touch long-press would also end in a tap and
              // play the row underneath the menu it opened.
              if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return
              e.preventDefault()
              onContextMenu(e)
            }
          : undefined
      }
    >
      {children}
    </div>
  )
}
