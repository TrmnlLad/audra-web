import { useEffect } from 'react'

/** Visible height this far below the tallest seen means a keyboard is up. */
const KEYBOARD_RATIO = 0.78

function isTextEntry(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  if (el.isContentEditable || el instanceof HTMLTextAreaElement) return true
  if (!(el instanceof HTMLInputElement)) return false
  return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color'].includes(el.type)
}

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
    /*
     * The on-screen keyboard. Android Chrome resizes the layout to the space
     * above it (`interactive-widget=resizes-content`), and iOS shrinks the
     * visual viewport, which the shell follows. Either way the bottom dock
     * (mini player + tabs) rode up on top of the keyboard and took a third of
     * what was left while searching. `data-keyboard` lets CSS put it away.
     *
     * Open = a text field has focus AND the visible height is well under the
     * tallest seen at this width. Keyed by width, so rotating is not mistaken
     * for a keyboard.
     */
    const tallest = new Map<number, number>()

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

      const key = Math.round(width)
      const max = Math.max(tallest.get(key) ?? 0, height)
      tallest.set(key, max)
      const keyboard = isTextEntry(document.activeElement) && height < max * KEYBOARD_RATIO
      root.dataset.keyboard = keyboard ? 'open' : 'closed'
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
    // Focus moves before the keyboard animates; re-check on both ends.
    document.addEventListener('focusin', sync)
    document.addEventListener('focusout', sync)

    return () => {
      cancelAnimationFrame(raf)
      timers.forEach(clearTimeout)
      window.removeEventListener('resize', sync)
      window.removeEventListener('orientationchange', settle)
      vv()?.removeEventListener('resize', sync)
      vv()?.removeEventListener('scroll', sync)
      document.removeEventListener('focusin', sync)
      document.removeEventListener('focusout', sync)
      root.classList.remove('mobile-viewport-lock')
      delete root.dataset.keyboard
      root.style.removeProperty('--vh')
      root.style.removeProperty('--vw')
      root.style.removeProperty('--vvh')
      root.style.removeProperty('--vvw')
      root.style.removeProperty('--vv-offset-top')
      root.style.removeProperty('--vv-offset-left')
    }
  }, [enabled])
}
