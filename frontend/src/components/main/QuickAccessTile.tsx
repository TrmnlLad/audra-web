import type { Track } from '@/types'
import { Heart } from 'lucide-react'
import { warmTrack } from '@/api/catalog'
import { useWarmOnPress } from '@/hooks/useWarmOnPress'
import { CoverArt } from '@/components/ui/CoverArt'
import { PlayButton } from '@/components/ui/PlayButton'
import { TileGlass } from '@/components/ui/TileGlass'
import { trackCover } from '@/lib/trackCover'
import { cn } from '@/lib/cn'
import { usePlaybackSurface } from '@/hooks/usePlayback'

interface QuickAccessTileProps {
  track: Track
  /**
   * This tile's track is the one loaded in the transport — *not* whether it is
   * currently sounding. Named explicitly because calling it `playing` is what
   * produced the bug this replaced: it was passed straight through to
   * PlayButton, whose `playing` means "show the pause glyph", so a paused
   * track kept showing Pause.
   */
  isCurrent?: boolean
  liked?: boolean
  onPlay: () => void
}

/** Compact horizontal tile in the top quick-access grid. */
export function QuickAccessTile({
  track,
  isCurrent = false,
  liked = false,
  onPlay,
}: QuickAccessTileProps) {
  const { profileId, isPlaying, toggle } = usePlaybackSurface()
  // Pause glyph only when this track is both loaded *and* actually sounding.
  const isThisPlaying = isCurrent && isPlaying

  // Gate on isCurrent, not isThisPlaying: a paused current track must resume
  // from its position, and only a *different* track should load from the top.
  const activate = () => {
    if (isCurrent) toggle()
    else onPlay()
  }

  const warm = useWarmOnPress(() => warmTrack(track.id, profileId))

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={activate}
      {...warm}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          activate()
        }
      }}
      data-glass-scope=""
      className={cn(
        'quick-access-tile quick-access-tile--glass group',
        isCurrent && 'quick-access-tile--current',
      )}
    >
      <TileGlass src={trackCover(track)} seed={track.id} />
      <div className="relative h-14 w-14 shrink-0">
        <CoverArt
          src={trackCover(track)}
          alt={track.title}
          seed={track.id}
          className="h-14 w-14 rounded-l-card rounded-r-none"
        />
        {liked ? (
          <span className="quick-access-tile__liked" aria-label="Liked song">
            <Heart size={11} fill="currentColor" strokeWidth={0} />
          </span>
        ) : null}
      </div>
      <span className="line-clamp-2 flex-1 px-3 text-label font-bold text-content">
        {track.title}
      </span>
      <div className="play-reveal shrink-0 pr-1 sm:pr-1.5">
        <PlayButton
          variant="tile"
          compact
          label={isThisPlaying ? `Pause ${track.title}` : `Play ${track.title}`}
          playing={isThisPlaying}
          onClick={(e) => {
            e.stopPropagation()
            activate()
          }}
        />
      </div>
    </div>
  )
}
