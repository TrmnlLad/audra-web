import { useEffect, useRef, type ReactNode } from 'react'
import { useLiquidGlass } from '@/lib/glass/useLiquidGlass'
import { useGlassSurface } from '@/lib/glass/lens/useGlassSurface'

interface MobileBottomChromeProps {
  children: ReactNode
}

/**
 * Mobile dock pinned to the shell bottom. Safe-area fill lives on this footer
 * so tab icons sit just above the home indicator on iOS/Android PWAs.
 */
export function MobileBottomChrome({ children }: MobileBottomChromeProps) {
  const ref = useRef<HTMLElement>(null)
  useLiquidGlass(ref, { radius: 0, bezel: 20, thickness: 14, blur: 6, chromatic: true })
  // Edge to edge over the home indicator: only the top edge meets content.
  useGlassSurface(ref, { bezel: 10, thickness: 8, strength: 0.85, open: { bottom: true, left: true, right: true } })

  // The dock overlays the scroll area so content passes behind the glass —
  // without that it would be blurring a static backdrop and read as a flat
  // panel. Its height changes when the mini player appears or disappears, so
  // publish it and let the scroll area reserve exactly that much room.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const root = document.documentElement
    const sync = () => root.style.setProperty('--dock-height', `${el.offsetHeight}px`)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => {
      observer.disconnect()
      root.style.removeProperty('--dock-height')
    }
  }, [])

  return (
    <footer ref={ref} className="mobile-bottom-chrome glass glass-dock">
      <div className="mobile-bottom-chrome__inner">{children}</div>
    </footer>
  )
}
