import { useEffect } from 'react'

/**
 * Pin layout to the *visual* viewport on iOS/Android PWAs so taps, scroll,
 * and fixed layers stay aligned (no “zoomed out” hit targets).
 */
export function useMobileViewport(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return

    const root = document.documentElement
    root.classList.add('mobile-viewport-lock')

    const vv = () => window.visualViewport

    const sync = () => {
      const viewport = vv()
      const height = viewport?.height ?? window.innerHeight
      const width = viewport?.width ?? window.innerWidth
      const offsetTop = viewport?.offsetTop ?? 0
      const offsetLeft = viewport?.offsetLeft ?? 0

      root.style.setProperty('--vh', `${height * 0.01}px`)
      root.style.setProperty('--vw', `${width * 0.01}px`)
      root.style.setProperty('--vvh', `${height}px`)
      root.style.setProperty('--vvw', `${width}px`)
      root.style.setProperty('--vv-offset-top', `${offsetTop}px`)
      root.style.setProperty('--vv-offset-left', `${offsetLeft}px`)
    }

    sync()

    /*
     * iOS reports the *pre-rotation* viewport metrics while `orientationchange`
     * is dispatching, so syncing straight from that handler pins --vvh/--vvw to
     * the orientation being left behind. The shell is sized from those
     * variables, so it kept the landscape geometry after rotating back to
     * portrait. Re-measure once the metrics have actually settled.
     */
    let raf = 0
    let timers: number[] = []
    const settle = () => {
      sync()
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(sync)
      timers.forEach(clearTimeout)
      timers = [window.setTimeout(sync, 150), window.setTimeout(sync, 500)]
    }

    window.addEventListener('resize', sync)
    window.addEventListener('orientationchange', settle)
    vv()?.addEventListener('resize', sync)
    vv()?.addEventListener('scroll', sync)

    return () => {
      cancelAnimationFrame(raf)
      timers.forEach(clearTimeout)
      window.removeEventListener('resize', sync)
      window.removeEventListener('orientationchange', settle)
      vv()?.removeEventListener('resize', sync)
      vv()?.removeEventListener('scroll', sync)
      root.classList.remove('mobile-viewport-lock')
      root.style.removeProperty('--vh')
      root.style.removeProperty('--vw')
      root.style.removeProperty('--vvh')
      root.style.removeProperty('--vvw')
      root.style.removeProperty('--vv-offset-top')
      root.style.removeProperty('--vv-offset-left')
    }
  }, [enabled])
}
