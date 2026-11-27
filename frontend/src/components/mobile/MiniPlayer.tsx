import { Heart, Loader2, Pause, Play } from 'lucide-react'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { isSoundCloudId } from '@/lib/catalogSource'
import { useLibrary } from '@/contexts/LibraryContext'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { CoverArt } from '@/components/ui/CoverArt'
import { IconButton } from '@/components/ui/IconButton'
import { trackCover } from '@/lib/trackCover'

interface MiniPlayerProps {
  onExpand: () => void
}

/** Compact bottom player strip for mobile — sits above the tab bar. */
export function MiniPlayer({ onExpand }: MiniPlayerProps) {
  const { track: current, isPlaying, loading, error, toggle, isRemote, remoteName } =
    usePlaybackSurface()
  const { isLiked, toggleLike } = useLibrary()

  if (!current) return null

  const liked = isLiked(current.id)

  return (
    <div className="mobile-mini-player">
      <button
        type="button"
        onClick={onExpand}
        className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 text-left"
        aria-label="Open now playing"
      >
        <CoverArt
          src={trackCover(current)}
          alt={current.title}
          seed={current.id}
          className="h-10 w-10 shrink-0"
        />
        <div className="min-w-0 flex-1">
          <p className="line-clamp-1 text-label font-semibold text-content">
            {current.title}
          </p>
          <p className="line-clamp-1 text-caption text-subdued">
            {isRemote ? (
              <span className="text-audra">Playing on {remoteName}</span>
            ) : (
              (error ??
                (loading && !isPlaying ? (
                  'Loading…'
                ) : (
                  <>
                    {isSoundCloudId(current.id) ? <SoundCloudBadge variant="icon" className="mr-1.5" /> : null}
                    {current.artist}
                  </>
                )))
            )}
          </p>
        </div>
      </button>

      <IconButton
        label={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
        active={liked}
        onClick={() => void toggleLike(current)}
        className="h-10 w-10 shrink-0"
      >
        <Heart
          size={18}
          fill={liked ? 'currentColor' : 'none'}
          className={liked ? 'text-audra' : ''}
        />
      </IconButton>

      <button
        type="button"
        aria-label={isPlaying ? 'Pause' : 'Play'}
        onClick={toggle}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-pill bg-content text-base transition-transform active:scale-95"
      >
        {loading && !isPlaying ? (
          <Loader2 size={18} className="animate-spin text-base" />
        ) : isPlaying ? (
          <Pause size={18} fill="currentColor" strokeWidth={0} />
        ) : (
          <Play size={18} fill="currentColor" strokeWidth={0} className="translate-x-px" />
        )}
      </button>
    </div>
  )
}
