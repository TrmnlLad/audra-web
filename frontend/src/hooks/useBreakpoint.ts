import { useEffect, useState } from 'react'

export type Breakpoint = 'mobile' | 'tablet' | 'laptop' | 'desktop'

const ORDER: Breakpoint[] = ['mobile', 'tablet', 'laptop', 'desktop']

function resolveBreakpoint(): Breakpoint {
  if (typeof window === 'undefined') return 'desktop'
  /*
   * The *layout* viewport, deliberately — not visualViewport.
   *
   * A breakpoint is a layout decision, and it has to agree with Tailwind's
   * media queries, which key off the layout viewport. visualViewport shrinks
   * during pinch-zoom and while the iOS keyboard is up, so reading it here let
   * a zoom or a focused search field flip the whole shell to another
   * breakpoint mid-interaction — and leave it there.
   */
  const w = window.innerWidth
  if (w < 768) return 'mobile'
  if (w < 1024) return 'tablet'
  if (w < 1280) return 'laptop'
  return 'desktop'
}

/** Returns the active layout breakpoint (mobile < md, tablet md–lg, laptop lg–xl, desktop xl+). */
export function useBreakpoint(): Breakpoint {
  const [bp, setBp] = useState<Breakpoint>(resolveBreakpoint)

  useEffect(() => {
    const apply = () => setBp(resolveBreakpoint())

    /*
     * iOS fires `orientationchange` *before* it updates the viewport metrics,
     * so reading synchronously in that handler returns the pre-rotation width
     * and the app settles on the breakpoint it just left. That is why rotating
     * back to portrait kept the landscape layout: the last value this hook saw
     * was the stale one, and nothing forced a re-read afterwards.
     *
     * Re-read on the next frame and again once the rotation animation has
     * finished, so the final value is always measured against settled metrics.
     */
    let raf = 0
    let timers: number[] = []
    const settle = () => {
      apply()
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(apply)
      timers.forEach(clearTimeout)
      timers = [window.setTimeout(apply, 150), window.setTimeout(apply, 500)]
    }

    window.addEventListener('resize', apply)
    window.addEventListener('orientationchange', settle)
    window.visualViewport?.addEventListener('resize', apply)
    return () => {
      cancelAnimationFrame(raf)
      timers.forEach(clearTimeout)
      window.removeEventListener('resize', apply)
      window.removeEventListener('orientationchange', settle)
      window.visualViewport?.removeEventListener('resize', apply)
    }
  }, [])

  return bp
}

export function isAtLeast(current: Breakpoint, target: Breakpoint): boolean {
  return ORDER.indexOf(current) >= ORDER.indexOf(target)
}
