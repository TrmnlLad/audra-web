import { useCallback, useEffect, useRef, type PointerEvent } from 'react'

/** A finger must rest this long, without moving, before a row is warmed. */
export const WARM_HOLD_MS = 60
/** Movement that turns a touch into a scroll for warming purposes. */
const WARM_MOVE_PX = 10

/**
 * Pointer handlers that warm a track when a press is probably a tap.
 *
 * A mouse press is deliberate, so it warms at once. A touch is usually the
 * start of a scroll: the finger lands on a row and moves within a few frames.
 * Warming on every touch-down sent the server a resolve for every row a
 * scrolling thumb brushed (an Android listener scrolling search results
 * triggered five in two minutes). So a touch warms only after resting still
 * for `WARM_HOLD_MS`. A quick tap that lifts first needs no warm: the tap
 * itself starts the track.
 */
export function useWarmOnPress(warm?: () => void) {
  const timer = useRef<number | null>(null)
  const origin = useRef({ x: 0, y: 0 })

  const cancel = useCallback(() => {
    if (timer.current != null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  useEffect(() => cancel, [cancel])

  const onPointerDown = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (!warm) return
      if (e.pointerType === 'mouse') {
        if (e.button === 0) warm()
        return
      }
      cancel()
      origin.current = { x: e.clientX, y: e.clientY }
      timer.current = window.setTimeout(() => {
        timer.current = null
        warm()
      }, WARM_HOLD_MS)
    },
    [warm, cancel],
  )

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (timer.current == null) return
      const dx = Math.abs(e.clientX - origin.current.x)
      const dy = Math.abs(e.clientY - origin.current.y)
      if (dx > WARM_MOVE_PX || dy > WARM_MOVE_PX) cancel()
    },
    [cancel],
  )

  return { onPointerDown, onPointerMove, onPointerUp: cancel, onPointerCancel: cancel }
}
