import { useState } from 'react'
import { Music } from 'lucide-react'
import type { MediaKind } from '@/types'
import { cn } from '@/lib/cn'

interface CoverArtProps {
  src?: string | null
  alt?: string
  kind?: MediaKind
  className?: string
  /** Seed used to pick a deterministic gradient when there is no image. */
  seed?: string
}

const GRADIENTS: ReadonlyArray<readonly [string, string]> = [
  ['#5038a0', '#2e2456'],
  ['#1f6f5f', '#0d2a24'],
  ['#c98a3a', '#3a2410'],
  ['#b04a3a', '#3a1410'],
  ['#3a5a7a', '#14202a'],
  ['#7b4b8a', '#2a2356'],
  ['#2e6f6f', '#0f2a2a'],
  ['#8a3a6a', '#2a1420'],
]

function gradientFor(seed: string): readonly [string, string] {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  }
  return GRADIENTS[hash % GRADIENTS.length]
}

/**
 * Album/playlist/artist art. Renders the real image when available, otherwise a
 * deterministic gradient placeholder. Artists render as circles.
 */
export function CoverArt({
  src,
  alt = '',
  kind = 'playlist',
  className,
  seed = alt,
}: CoverArtProps) {
  const [failed, setFailed] = useState(false)
  const round = kind === 'artist' ? 'rounded-full' : 'rounded-tile'
  const showImage = src && !failed

  if (showImage) {
    return (
      <img
        src={src}
        alt={alt}
        loading="lazy"
        // A glass lens on this card can refract this exact image (see
        // lib/glass/lens/useGlassLens.ts).
        data-glass-backdrop=""
        onError={() => setFailed(true)}
        className={cn('shrink-0 bg-surface object-cover', round, className)}
      />
    )
  }

  const [from, to] = gradientFor(seed || 'audra')
  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center overflow-hidden',
        round,
        className,
      )}
      style={{ backgroundImage: `linear-gradient(135deg, ${from} 0%, ${to} 100%)` }}
      aria-hidden
    >
      <Music className="h-1/3 w-1/3 text-white/70" />
    </div>
  )
}
