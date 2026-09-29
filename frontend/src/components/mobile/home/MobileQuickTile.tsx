import type { Track } from '@/types'
import { Heart } from 'lucide-react'
import { CoverArt } from '@/components/ui/CoverArt'
import { PlayButton } from '@/components/ui/PlayButton'
import { TapSurface } from '@/components/ui/TapSurface'
import { TileGlass } from '@/components/ui/TileGlass'
import { cn } from '@/lib/cn'
import { trackCover } from '@/lib/trackCover'

interface MobileQuickTileProps {
  track: Track
  liked?: boolean
  active?: boolean
  isPlaying?: boolean
  onPlay: () => void
  onToggle?: () => void
}

/** Compact 2-column quick-access tile (reference mobile home style). */
export function MobileQuickTile({
  track,
  liked = false,
  active = false,
  isPlaying = false,
  onPlay,
  onToggle,
}: MobileQuickTileProps) {
  const label = active && isPlaying ? `Pause ${track.title}` : `Play ${track.title}`

  return (
    <TapSurface
      label={label}
      onTap={onPlay}
      data-glass-scope=""
      className={cn(
        'mobile-quick-tile quick-access-tile--glass group',
        active && 'mobile-quick-tile--active',
      )}
    >
      <TileGlass src={trackCover(track)} seed={track.id} />
      <div className="relative shrink-0">
        <CoverArt
          src={trackCover(track)}
          alt=""
          seed={track.id}
          className="mobile-quick-tile__art"
        />
        {liked ? (
          <span className="quick-access-tile__liked quick-access-tile__liked--mobile" aria-label="Liked song">
            <Heart size={10} fill="currentColor" strokeWidth={0} />
          </span>
        ) : null}
      </div>
      <span className="mobile-quick-tile__label">{track.title}</span>
      {active ? (
        <span
          className="mobile-quick-tile__play"
          aria-hidden
          onPointerDown={(e) => e.stopPropagation()}
        >
          <PlayButton
            variant="tile"
            compact
            label={isPlaying ? `Pause ${track.title}` : `Play ${track.title}`}
            playing={isPlaying}
            onClick={(e) => {
              e.stopPropagation()
              // `active` = this is the loaded track. Gating on isPlaying
              // restarted a paused track from 0:00 instead of resuming.
              if (active) onToggle?.()
              else onPlay()
            }}
          />
        </span>
      ) : null}
    </TapSurface>
  )
}
