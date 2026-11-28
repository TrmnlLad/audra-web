import { memo, useEffect, useLayoutEffect, useRef } from 'react'
import { ListEnd, MoreHorizontal, X } from 'lucide-react'
import type { Track } from '@/types'
import { usePlayer } from '@/contexts/PlayerContext'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { CoverArt } from '@/components/ui/CoverArt'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { ExplicitBadge } from '@/components/ui/ExplicitBadge'
import { isSoundCloudId } from '@/lib/catalogSource'
import { useUpNext, type UpNextRow } from '@/hooks/useUpNext'
import { trackCover } from '@/lib/trackCover'
import { cn } from '@/lib/cn'

/** Rows of "Next up" shown before the rest is summarised. */
const CONTEXT_LIMIT = 50

interface QueueRowProps {
  track: Track
  at: number
  playing?: boolean
  /** Just added: flashes once so the listener sees where it landed. */
  fresh?: boolean
  onPlay?: (at: number) => void
  onRemove?: (at: number) => void
}

const QueueRow = memo(function QueueRow({ track, at, playing, fresh, onPlay, onRemove }: QueueRowProps) {
  return (
    <div
      className={cn('queue-row', playing && 'queue-row--current', fresh && 'queue-row--fresh')}
      data-fresh={fresh ? '' : undefined}
    >
      <button
        type="button"
        className="queue-row__main"
        onClick={onPlay ? () => onPlay(at) : undefined}
        disabled={!onPlay}
        aria-label={
          onPlay ? `Play ${track.title} now` : playing ? `${track.title}, now playing` : track.title
        }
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

/** How long a just-queued row stays marked, to match its CSS animation. */
const FRESH_MS = 1500

/**
 * Rows that were not in the list a moment ago: the songs just queued.
 * Nothing is "new" on the first draw, so opening the queue does not flash it.
 * Marked for `FRESH_MS` by time rather than by render, because the list also
 * redraws on every playback tick and must not cut the animation short.
 */
function useFreshKeys(rows: UpNextRow[]): Set<string> {
  const seen = useRef<Set<string> | null>(null)
  const addedAt = useRef(new Map<string, number>())
  const now = performance.now()
  if (seen.current) {
    for (const r of rows) if (!seen.current.has(r.key)) addedAt.current.set(r.key, now)
  }
  const fresh = new Set<string>()
  for (const [key, at] of addedAt.current) {
    if (now - at < FRESH_MS) fresh.add(key)
    else addedAt.current.delete(key)
  }
  useEffect(() => {
    seen.current = new Set(rows.map((r) => r.key))
  })
  return fresh
}

/**
 * What is playing and what comes next: the songs the listener queued by hand
 * (removable, clearable), then the rest of the list (tap to skip ahead).
 *
 * The queue lives on the device that is playing. A screen controlling another
 * device shows that device's queue as it reports it, live, read-only: songs
 * queued from here land there and appear in this list a moment later.
 */
export function QueueList({ className }: { className?: string }) {
  const { current, removeFromQueue, clearQueue, jumpTo } = usePlayer()
  const { isRemote, remoteName, track: remoteTrack } = usePlaybackSurface()
  const { where, queued, context, total } = useUpNext()
  const rootRef = useRef<HTMLDivElement>(null)

  const fresh = useFreshKeys(queued)
  // Bring a song that was just queued into view, so adding it is visibly
  // answered even when the queue is longer than the panel.
  const freshCount = fresh.size
  useLayoutEffect(() => {
    if (!freshCount) return
    const el = rootRef.current?.querySelector<HTMLElement>('[data-fresh]')
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [freshCount, queued])

  const editable = where === 'here'
  const nowPlaying = isRemote ? remoteTrack : current
  const device = remoteName ?? 'the other device'

  if (!nowPlaying) {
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

  if (where === 'unknown') {
    return (
      <div className={cn('queue-list', className)}>
        <h3 className="queue-heading">Now playing on {device}</h3>
        <QueueRow track={nowPlaying} at={-1} playing />
        <p className="queue-hint">
          Songs you add with <MoreHorizontal size={14} className="inline align-[-2px]" /> → Add
          to queue go to {device}. Its queue shows here once it is updated to the latest Audra
          (reopen the app there).
        </p>
      </div>
    )
  }

  const shown = editable ? context.slice(0, CONTEXT_LIMIT) : context
  const hidden = Math.max(0, total - queued.length - shown.length)

  return (
    <div ref={rootRef} className={cn('queue-list', className)}>
      {!editable ? (
        <p className="queue-remote-note">
          Queue on {device}. Songs you add from here go there.
        </p>
      ) : null}
      <h3 className="queue-heading">{editable ? 'Now playing' : `Now playing on ${device}`}</h3>
      <QueueRow track={nowPlaying} at={-1} playing />

      <div className="queue-heading-row">
        <h3 className="queue-heading">
          Next in queue
          {queued.length ? (
            <span key={queued.length} className="queue-count">
              {queued.length}
            </span>
          ) : null}
        </h3>
        {editable && queued.length ? (
          <button type="button" className="queue-clear" onClick={clearQueue}>
            Clear queue
          </button>
        ) : null}
      </div>
      {queued.length ? (
        queued.map(({ track, at, key }) => (
          <QueueRow
            key={key}
            track={track}
            at={at}
            fresh={fresh.has(key)}
            onPlay={editable ? jumpTo : undefined}
            onRemove={editable ? removeFromQueue : undefined}
          />
        ))
      ) : (
        <p className="queue-hint">
          Nothing queued. Tap <MoreHorizontal size={14} className="inline align-[-2px]" /> on any
          song, then Add to queue or Play next.
        </p>
      )}

      {shown.length ? (
        <>
          <h3 className="queue-heading">Next up</h3>
          {shown.map(({ track, at, key }) => (
            <QueueRow
              key={key}
              track={track}
              at={at}
              onPlay={editable ? jumpTo : undefined}
              onRemove={editable ? removeFromQueue : undefined}
            />
          ))}
        </>
      ) : null}
      {hidden ? <p className="queue-hint">and {hidden} more</p> : null}
    </div>
  )
}
