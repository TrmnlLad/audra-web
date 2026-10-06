import { useEffect, useRef, type ReactNode } from 'react'
import { useMobileViewport } from '@/hooks/useMobileViewport'
import { cn } from '@/lib/cn'

interface AuthShellProps {
  children: ReactNode
  /** Optional profile accent — subtle wash at top of the glass card. */
  accent?: string
  maxWidth?: 'md' | 'lg'
}

/**
 * Full-screen auth backdrop: sky ambient glow + frosted glass card.
 *
 * html/body/#root are `overflow: hidden` (the app shell owns scrolling), so
 * this screen must bring its own bounded scroller. `.auth-viewport` is pinned
 * to the visual viewport like `.mobile-shell`, which keeps the bottom of a
 * long form (sign up) reachable above the on-screen keyboard.
 */
export function AuthShell({ children, accent, maxWidth = 'md' }: AuthShellProps) {
  useMobileViewport(true)
  const scrollRef = useRef<HTMLDivElement>(null)

  /*
   * The on-screen keyboard shrinks the visual viewport *after* focus lands,
   * so the browser's own scroll-into-view can leave the focused field under
   * the keyboard. Re-reveal it once the viewport has settled.
   */
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    let raf = 0
    const reveal = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const el = document.activeElement
        if (el instanceof HTMLElement && scrollRef.current?.contains(el)) {
          el.scrollIntoView({ block: 'nearest' })
        }
      })
    }
    vv.addEventListener('resize', reveal)
    return () => {
      cancelAnimationFrame(raf)
      vv.removeEventListener('resize', reveal)
    }
  }, [])

  return (
    <div className="auth-viewport">
      <div className="auth-scene pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
        <div className="auth-orb auth-orb-a" />
        <div className="auth-orb auth-orb-b" />
        <div className="auth-orb auth-orb-c" />
      </div>

      <div ref={scrollRef} className="auth-scroll">
        <div className="flex min-h-full flex-col items-center justify-center px-4 py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))]">
          <div
            className={cn(
              'auth-glass-card w-full rounded-2xl p-6 sm:p-8',
              maxWidth === 'lg' ? 'max-w-lg' : 'max-w-md',
            )}
            style={
              accent
                ? {
                    backgroundImage: `linear-gradient(180deg, ${accent}20 0%, transparent 200px), linear-gradient(145deg, rgba(186,230,253,0.1) 0%, rgba(18,18,18,0.82) 55%, rgba(12,12,12,0.9) 100%)`,
                  }
                : undefined
            }
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  )
}
