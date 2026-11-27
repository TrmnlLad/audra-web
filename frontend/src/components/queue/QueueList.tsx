import { memo, useMemo } from 'react'
import { ListEnd, MoreHorizontal, X } from 'lucide-react'
import type { Track } from '@/types'
import { usePlayer } from '@/contexts/PlayerContext'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { CoverArt } from '@/components/ui/CoverArt'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { ExplicitBadge } from '@/components/ui/ExplicitBadge'
import { isSoundCloudId } from '@/lib/catalogSource'
import { upNext } from '@/lib/playQueue'
import { trackCover } from '@/lib/trackCover'
import { trackKeys } from '@/lib/trackKeys'
import { cn } from '@/lib/cn'

/** Rows of "Next up" shown before the rest is summarised. */
const CONTEXT_LIMIT = 50

interface QueueRowProps {
  track: Track
  at: number
  playing?: boolean
  onPlay?: (at: number) => void
  onRemove?: (at: number) => void
}

const QueueRow = memo(function QueueRow({ track, at, playing, onPlay, onRemove }: QueueRowProps) {
  return (
    <div className={cn('queue-row', playing && 'queue-row--current')}>
      <button
        type="button"
        className="queue-row__main"
        onClick={onPlay ? () => onPlay(at) : undefined}
        disabled={!onPlay}
        aria-label={onPlay ? `Play ${track.title} now` : `${track.title}, now playing`}
      >
        <CoverArt src={trackCover(track)} alt="" seed={track.id} className="h-10 w-10 shrink-0" />
        <span className="min-w-0 flex-1 text-left">
          <span className={cn('block truncate text-label font-medium', playing ? 'text-accent' : 'text-content')}>
            {track.title}
          </span>
          <span className="flex items-center truncate text-caption text-subdued">
            {isSoundCloudId(track.id) ? <SoundCloudBadge variant="icon" className="mr-1.5" /> : null}
            <ExplicitBadge explicit={track.explicit} className="mr-1" />
            <span className="truncate">{track.artist}</span>
          </span>
        </span>
      </button>
      {onRemove ? (
        <button
          type="button"
          className="queue-row__remove"
          aria-label={`Remove ${track.title} from the queue`}
          title="Remove from queue"
          onClick={() => onRemove(at)}
        >
          <X size={16} />
        </button>
      ) : null}
    </div>
  )
})

/**
 * What is playing and what comes next: the songs the listener queued by hand
 * (removable, clearable), then the rest of the list (tap to skip ahead).
 *
 * The queue lives on the device that is playing. A session controlling
 * another device does not know that device's queue, so it says where the
 * queue is instead of showing a stale one; queueing from it still works.
 */
export function QueueList({ className }: { className?: string }) {
  const { queue, queueIndex, queuedEnd, current, removeFromQueue, clearQueue, jumpTo } = usePlayer()
  const { isRemote, remoteName, track: remoteTrack } = usePlaybackSurface()

  const { queued, context } = useMemo(
    () => upNext({ tracks: queue, index: queueIndex, queuedEnd }),
    [queue, queueIndex, queuedEnd],
  )
  const keys = useMemo(() => trackKeys(queue), [queue])

  if (isRemote) {
    return (
      <div className={cn('queue-list', className)}>
        {remoteTrack ? (
          <>
            <h3 className="queue-heading">Now playing on {remoteName}</h3>
            <QueueRow track={remoteTrack} at={-1} playing />
          </>
        ) : null}
        <p className="queue-hint">
          The queue is on {remoteName ?? 'the other device'}. Songs you add with{' '}
          <MoreHorizontal size={14} className="inline align-[-2px]" /> → Add to queue go there.
        </p>
      </div>
    )
  }

  if (!current) {
    return (
      <div className={cn('queue-list queue-list--empty', className)}>
        <ListEnd size={28} className="text-muted" />
        <p className="text-label font-semibold text-content">Your queue is empty</p>
        <p className="queue-hint">
          Tap <MoreHorizontal size={14} className="inline align-[-2px]" /> on any song, then
          Add to queue.
        </p>
      </div>
    )
  }

  const hidden = Math.max(0, context.length - CONTEXT_LIMIT)

  return (
    <div className={cn('queue-list', className)}>
      <h3 className="queue-heading">Now playing</h3>
      <QueueRow track={current} at={queueIndex} playing />

      <div className="queue-heading-row">
        <h3 className="queue-heading">
          Next in queue{queued.length ? <span className="queue-count">{queued.length}</span> : null}
        </h3>
        {queued.length ? (
          <button type="button" className="queue-clear" onClick={clearQueue}>
            Clear queue
          </button>
        ) : null}
      </div>
      {queued.length ? (
        queued.map(({ track, at }) => (
          <QueueRow key={keys[at]} track={track} at={at} onPlay={jumpTo} onRemove={removeFromQueue} />
        ))
      ) : (
        <p className="queue-hint">
          Nothing queued. Tap <MoreHorizontal size={14} className="inline align-[-2px]" /> on any
          song, then Add to queue or Play next.
        </p>
      )}

      {context.length ? (
        <>
          <h3 className="queue-heading">Next up</h3>
          {context.slice(0, CONTEXT_LIMIT).map(({ track, at }) => (
            <QueueRow key={keys[at]} track={track} at={at} onPlay={jumpTo} onRemove={removeFromQueue} />
          ))}
          {hidden ? <p className="queue-hint">and {hidden} more</p> : null}
        </>
      ) : null}
    </div>
  )
}
