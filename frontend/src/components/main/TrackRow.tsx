import { useRef, type SyntheticEvent } from 'react'
import { Heart, Loader2, Pause, Play, Volume2 } from 'lucide-react'
import type { Track } from '@/types'
import { warmTrack } from '@/api/catalog'
import { CoverArt } from '@/components/ui/CoverArt'
import { IconButton } from '@/components/ui/IconButton'
import { TapSurface } from '@/components/ui/TapSurface'
import { TrackMenu, type TrackMenuHandle } from './TrackMenu'
import { useLibrary } from '@/contexts/LibraryContext'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { formatTime } from '@/lib/time'
import { formatPlaycount, formatPlaycountCompact } from '@/lib/formatCount'
import { cn } from '@/lib/cn'
import { ExplicitBadge } from '@/components/ui/ExplicitBadge'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { isSoundCloudId } from '@/lib/catalogSource'

interface TrackRowProps {
  track: Track
  index: number
  isCurrent: boolean
  isPlaying: boolean
  showCover?: boolean
  /** Reserve a lifetime-plays column (Spotify artist/album lists). */
  showPlaycount?: boolean
  profileId?: number
  onPlay: () => void
}

/** A single track line in a list (Liked, Playlist, Album, Artist, Search). */
export function TrackRow({
  track,
  index,
  isCurrent,
  isPlaying,
  showCover = true,
  showPlaycount = false,
  profileId,
  onPlay,
}: TrackRowProps) {
  const { isLiked, toggleLike } = useLibrary()
  const { loading: playerLoading } = usePlaybackSurface()
  const liked = isLiked(track.id)
  const showLoading = isCurrent && playerLoading && !isPlaying
  const menuRef = useRef<TrackMenuHandle>(null)

  const stopBubble = (e: SyntheticEvent) => {
    e.stopPropagation()
  }

  return (
    <TapSurface
      label={`Play ${track.title}`}
      onTap={onPlay}
      onWarm={() => warmTrack(track.id, profileId)}
      onContextMenu={(e) => menuRef.current?.openAt(e.clientX, e.clientY)}
      className={cn(
        'track-row group grid grid-cols-[16px_1fr_auto] items-center gap-3 rounded-card px-4 py-2',
        showPlaycount
          ? 'sm:grid-cols-[16px_1fr_minmax(0,1fr)_auto_auto]'
          : 'sm:grid-cols-[16px_1fr_minmax(0,1fr)_auto]',
        'hover:bg-white/10 active:bg-white/10',
        isCurrent && 'bg-white/5',
      )}
    >
      {/* Index / play affordance — always visible on touch; hover swap on desktop */}
      <div className="flex w-4 items-center justify-center">
        <span
          className={cn(
            'track-row-index text-label tabular-nums text-subdued group-hover:hidden',
            isCurrent && 'hidden',
          )}
        >
          {isCurrent && isPlaying ? (
            <Volume2 size={14} className="text-accent" />
          ) : (
            index + 1
          )}
        </span>
        <span
          className={cn(
            'track-row-play hidden text-content group-hover:block',
            isCurrent && 'block',
          )}
          aria-hidden
        >
          {showLoading ? (
            <Loader2 size={14} className="animate-spin text-accent" />
          ) : isCurrent && isPlaying ? (
            <Pause size={14} fill="currentColor" strokeWidth={0} />
          ) : (
            <Play size={14} fill="currentColor" strokeWidth={0} />
          )}
        </span>
      </div>

      {/* Title + artist (+cover) */}
      <div className="flex min-w-0 items-center gap-3">
        {showCover ? (
          <CoverArt
            src={track.cover}
            alt={track.title}
            seed={track.id}
            className="h-10 w-10"
          />
        ) : null}
        <div className="min-w-0">
          <p
            className={cn(
              'line-clamp-1 text-body font-medium',
              isCurrent ? 'text-accent' : 'text-content',
            )}
          >
            {track.title}
          </p>
          <p className="line-clamp-1 text-label text-subdued">
            {isSoundCloudId(track.id) ? <SoundCloudBadge variant="icon" className="mr-1.5" /> : null}
            <ExplicitBadge explicit={track.explicit} className="mr-1" />
            {track.artist}
            {/* Compact plays inline on mobile; desktop uses the dedicated column */}
            {showPlaycount && track.playcount != null ? (
              <span className="sm:hidden">
                <span aria-hidden> · </span>
                {formatPlaycountCompact(track.playcount)} plays
              </span>
            ) : null}
          </p>
        </div>
      </div>

      {/* Album (desktop only) */}
      <p className="hidden min-w-0 sm:line-clamp-1 sm:block text-label text-subdued">
        {track.album ?? ''}
      </p>

      {/* Lifetime plays (Spotify only, desktop only — matches Spotify's layout) */}
      {showPlaycount ? (
        <span
          className="hidden w-28 text-right text-label tabular-nums text-subdued sm:block"
          title={
            track.playcount != null
              ? `${formatPlaycount(track.playcount)} plays`
              : undefined
          }
        >
          {formatPlaycount(track.playcount)}
        </span>
      ) : null}

      {/* Like + duration + menu */}
      <div
        className="flex items-center gap-3"
        onPointerDown={stopBubble}
        onClick={stopBubble}
      >
        <IconButton
          label={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
          active={liked}
          onClick={() => {
            void toggleLike(track)
          }}
          className={cn(
            'h-8 w-8',
            liked ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 track-row-action',
          )}
        >
          <Heart size={16} fill={liked ? 'currentColor' : 'none'} className={liked ? 'text-audra' : ''} />
        </IconButton>
        <span className="w-10 text-right text-label tabular-nums text-subdued">
          {formatTime(track.duration)}
        </span>
        <div className="opacity-0 group-hover:opacity-100 track-row-action [&:has(.track-menu-open)]:opacity-100">
          <TrackMenu ref={menuRef} track={track} />
        </div>
      </div>
    </TapSurface>
  )
}
