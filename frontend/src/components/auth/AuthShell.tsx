import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'

interface AuthShellProps {
  children: ReactNode
  /** Optional profile accent — subtle wash at top of the glass card. */
  accent?: string
  maxWidth?: 'md' | 'lg'
}

/** Full-screen auth backdrop: sky ambient glow + frosted glass card. */
export function AuthShell({ children, accent, maxWidth = 'md' }: AuthShellProps) {
  return (
    <div className="auth-scene relative min-h-dvh overflow-x-hidden overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch]">
      <div className="auth-orb auth-orb-a" aria-hidden />
      <div className="auth-orb auth-orb-b" aria-hidden />
      <div className="auth-orb auth-orb-c" aria-hidden />

      <div className="relative z-10 flex min-h-dvh flex-col items-center justify-center px-4 py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))]">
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
  )
}
