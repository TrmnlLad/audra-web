import { Check, Plus } from 'lucide-react'
import type { MediaKind } from '@/types'
import { warmTrack } from '@/api/catalog'
import { useWarmOnPress } from '@/hooks/useWarmOnPress'
import { CoverArt } from '@/components/ui/CoverArt'
import { PlayButton } from '@/components/ui/PlayButton'
import { cn } from '@/lib/cn'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { isSoundCloudId } from '@/lib/catalogSource'

interface MediaCardProps {
  title: string
  subtitle: string
  image?: string | null
  kind: MediaKind
  /** This item is the current queue item (tracks only). */
  playing?: boolean
  saved?: boolean
  showAddToLibrary?: boolean
  onOpen?: () => void
  onPlay?: () => void
  onAddToLibrary?: () => void
  /** When set on a track card, warms the stream cache on pointer down. */
  trackId?: string
  /** Mark the card as a SoundCloud item (implied by a SoundCloud `trackId`). */
  fromSoundCloud?: boolean
  className?: string
}

/** Vertical card used across home/search/browse rows. */
export function MediaCard({
  title,
  subtitle,
  image,
  kind,
  playing = false,
  saved = false,
  showAddToLibrary = false,
  onOpen,
  onPlay,
  onAddToLibrary,
  trackId,
  fromSoundCloud = false,
  className,
}: MediaCardProps) {
  const soundCloud = fromSoundCloud || isSoundCloudId(trackId)
  /*
   * Transport state comes from context, not from props.
   *
   * `isPlaying` and `onToggle` used to be props — and not one of the nine call
   * sites passed either. So `playing && isPlaying` was permanently
   * `playing && false`: the pause glyph was unreachable on every home, search
   * and browse card, and the toggle handler was a no-op. Reading the transport
   * directly means a caller cannot forget it, which is the only way this stays
   * fixed.
   */
  const { profileId, isPlaying, toggle } = usePlaybackSurface()
  const isThisPlaying = playing && isPlaying

  const warm = useWarmOnPress(trackId ? () => warmTrack(trackId, profileId) : undefined)

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      {...warm}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen?.()
        }
      }}
      data-glass-scope=""
      className={cn(
        'group relative w-full cursor-pointer rounded-card bg-transparent p-2 text-left transition-all duration-200 hover:bg-surface/80 focus-visible:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/20 sm:p-3',
        className,
      )}
    >
      <div className="relative mb-3">
        <CoverArt
          src={image}
          alt={title}
          kind={kind}
          seed={`${title}-${subtitle}`}
          className="aspect-square w-full shadow-card transition-shadow duration-200 group-hover:shadow-card-lift"
        />
        {soundCloud ? <SoundCloudBadge variant="overlay" className="absolute left-2 top-2" /> : null}
        {showAddToLibrary && onAddToLibrary ? (
          <div className="play-reveal absolute right-2 top-2">
            <button
              type="button"
              aria-label={
                saved ? `Remove ${title} from Your Library` : `Save ${title} to Your Library`
              }
              title={saved ? 'Remove from Your Library' : 'Save to Your Library'}
              onClick={(e) => {
                e.stopPropagation()
                onAddToLibrary()
              }}
              className={cn(
                'flex h-9 w-9 items-center justify-center rounded-pill shadow-card transition-all duration-200',
                'hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60',
                saved
                  ? 'bg-accent text-base hover:bg-accent-hover'
                  : 'bg-black/70 text-content hover:bg-black',
              )}
            >
              {saved ? (
                <Check size={18} strokeWidth={3} />
              ) : (
                <Plus size={20} strokeWidth={2.5} />
              )}
            </button>
          </div>
        ) : null}
        {onPlay ? (
          <div
            className={cn(
              'play-reveal absolute bottom-1.5 right-1.5 sm:bottom-2 sm:right-2',
              playing && 'play-reveal--active',
            )}
          >
            <PlayButton
              variant="tile"
              label={isThisPlaying ? `Pause ${title}` : `Play ${title}`}
              playing={isThisPlaying}
              onClick={(e) => {
                e.stopPropagation()
                // Gate on `playing` (this card is the loaded track), NOT on
                // isThisPlaying (it is currently sounding). Gating on the
                // latter sent a *paused* current track down onPlay(), which
                // reloads the queue and restarts it from 0:00 instead of
                // resuming where the listener left off.
                if (playing) toggle()
                else onPlay()
              }}
            />
          </div>
        ) : null}
      </div>
      <p className="line-clamp-1 text-body font-bold text-content">{title}</p>
      {subtitle ? (
        <p className="mt-1 line-clamp-2 text-label text-subdued">{subtitle}</p>
      ) : null}
    </div>
  )
}
