import type { MediaKind } from '@/types'
import { CoverArt } from '@/components/ui/CoverArt'
import { PlayButton } from '@/components/ui/PlayButton'
import { TapSurface } from '@/components/ui/TapSurface'
import { cn } from '@/lib/cn'

interface MobileCarouselCardProps {
  title: string
  subtitle?: string
  image?: string | null
  kind: MediaKind
  seed?: string
  active?: boolean
  isPlaying?: boolean
  onOpen: () => void
  onPlay?: () => void
  onToggle?: () => void
}

/** Fixed-width square card for mobile horizontal carousels. */
export function MobileCarouselCard({
  title,
  subtitle,
  image,
  kind,
  seed,
  active = false,
  isPlaying = false,
  onOpen,
  onPlay,
  onToggle,
}: MobileCarouselCardProps) {
  const playable = Boolean(onPlay)
  const label = subtitle ? `${title} — ${subtitle}` : title

  const isArtist = kind === 'artist'

  return (
    <TapSurface
      label={label}
      onTap={onOpen}
      className={cn(
        'mobile-carousel-card',
        isArtist && 'mobile-carousel-card--artist',
        active && 'mobile-carousel-card--active',
      )}
    >
      <div
        data-glass-scope=""
        className={cn(
          'mobile-carousel-card__art-wrap',
          isArtist && 'mobile-carousel-card__art-wrap--artist',
        )}
      >
        <CoverArt
          src={image}
          alt=""
          kind={kind}
          seed={seed ?? title}
          className={cn(
            'mobile-carousel-card__art',
            isArtist && 'mobile-carousel-card__art--artist',
          )}
        />
        {playable && active ? (
          <span
            className="mobile-carousel-card__play"
            aria-hidden
            onPointerDown={(e) => e.stopPropagation()}
          >
            <PlayButton
              variant="tile"
              compact
              label={isPlaying ? `Pause ${title}` : `Play ${title}`}
              playing={isPlaying}
              onClick={(e) => {
                e.stopPropagation()
                // `active` = this is the loaded track. Gating on isPlaying
                // restarted a paused track from 0:00 instead of resuming.
                if (active) onToggle?.()
                else onPlay?.()
              }}
            />
          </span>
        ) : null}
      </div>
      <span className="mobile-carousel-card__title">{title}</span>
      {subtitle ? <span className="mobile-carousel-card__subtitle">{subtitle}</span> : null}
    </TapSurface>
  )
}
