import { useRef } from 'react'
import type { MouseEvent, CSSProperties } from 'react'
import { Play, Pause } from 'lucide-react'
import { cn } from '@/lib/cn'
import { useLiquidGlass } from '@/lib/glass/useLiquidGlass'
import { useGlassLens } from '@/lib/glass/lens/useGlassLens'
import { useGlassSurface } from '@/lib/glass/lens/useGlassSurface'

type PlayButtonVariant = 'tile' | 'hero' | 'primary'

interface PlayButtonProps {
  label: string
  playing?: boolean
  onClick?: (e: MouseEvent) => void
  /** tile = hover on cards/tiles; hero = collection header; primary = player bar. */
  variant?: PlayButtonVariant
  /** Smaller tile sizing for compact quick-access rows. */
  compact?: boolean
  /** Diameter in px for hero + primary variants. */
  size?: number
  className?: string
}

const SKY_GRADIENT: CSSProperties = {
  background: 'linear-gradient(145deg, #e0f2fe 0%, #7dd3fc 38%, #38bdf8 72%, #0284c7 100%)',
}

/** Circular play/pause control — glass sky on tiles, solid sky on hero, white on player. */
export function PlayButton({
  label,
  playing = false,
  onClick,
  variant = 'primary',
  compact = false,
  size = 48,
  className,
}: PlayButtonProps) {
  const isTile = variant === 'tile'
  const isSky = variant === 'hero'

  // Same lens the desktop home button uses, scaled to a ~32px disc: radius at
  // half the size makes the SDF a true circle, and the bezel/thickness shrink
  // with it so the curvature stays inside the shape. `disabled` keeps the hook
  // inert for the hero and player-bar variants, which are solid by design —
  // hooks cannot be called conditionally.
  const glassRef = useRef<HTMLButtonElement>(null)
  useLiquidGlass(glassRef, {
    radius: 18,
    bezel: 10,
    thickness: 9,
    blur: 5,
    chromatic: true,
    specularOpacity: 0.5,
    postFilter: 'saturate(215%) brightness(1.12)',
    disabled: !isTile,
  })
  // Over album art the tile gets a real refracting lens (every engine). The
  // CSS glass above remains the fallback and shows until the lens has drawn.
  useGlassLens(glassRef, { disabled: !isTile })
  // Where the lens cannot run (a quick-access tile puts the button beside the
  // art), the same optics are painted over the CSS glass instead.
  useGlassSurface(glassRef, { disabled: !isTile, bezel: 10, thickness: 9 })

  const tileIcon = compact
    ? 'h-2.5 w-2.5 sm:h-3 sm:w-3'
    : 'h-3 w-3 sm:h-3.5 sm:w-3.5'

  const Icon = playing ? Pause : Play

  return (
    <button
      ref={glassRef}
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      style={!isTile && isSky ? { width: size, height: size, ...SKY_GRADIENT } : !isTile ? { width: size, height: size } : undefined}
      className={cn(
        'relative z-10 inline-flex items-center justify-center rounded-full transition-all duration-200 ease-smooth',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70',
        isTile && [
          compact ? 'h-7 w-7 sm:h-8 sm:w-8' : 'h-8 w-8 sm:h-9 sm:w-9',
          'play-btn-glass',
          // Apple's glass grows under the finger; it never shrinks.
          'hover:scale-[1.06] active:scale-[1.12]',
        ],
        variant === 'hero' && ['play-btn-sky', 'hover:scale-105 active:scale-95'],
        variant === 'primary' && [
          'bg-content text-base shadow-card',
          'hover:scale-105 hover:bg-content active:scale-95',
        ],
        className,
      )}
    >
      {isTile ? (
        <Icon
          className={cn(
            'relative z-[1] shrink-0 fill-white stroke-none text-white drop-shadow-sm',
            tileIcon,
            !playing && 'translate-x-px',
          )}
        />
      ) : (
        <Icon
          size={size * 0.46}
          fill="currentColor"
          strokeWidth={0}
          className={!playing ? 'translate-x-[1px]' : undefined}
        />
      )}
    </button>
  )
}
