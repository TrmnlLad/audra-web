import { ChevronRight, MoreHorizontal } from 'lucide-react'
import { CoverArt } from '@/components/ui/CoverArt'
import { ExplicitBadge } from '@/components/ui/ExplicitBadge'
import { useUpNext } from '@/hooks/useUpNext'
import { trackCover } from '@/lib/trackCover'

/** Songs shown before "Open queue" takes over. */
const PREVIEW = 3

/**
 * The next few songs, live, under the track details in the side panel, with
 * a way into the full queue. Hand-queued songs come first, as they play.
 */
export function QueuePreview({ onOpenQueue }: { onOpenQueue: () => void }) {
  const { where, queued, context, total } = useUpNext()
  // Hand-queued songs when there are any (they play first), else the list.
  const source = queued.length ? queued : context
  const rows = source.slice(0, PREVIEW)
  const heading = queued.length ? 'Next in queue' : 'Next up'
  const more = queued.length ? queued.length - rows.length : total - rows.length

  return (
    <section className="queue-preview" aria-label="Up next">
      <div className="queue-preview__head">
        <h3 className="text-title font-bold text-content">{heading}</h3>
        <button type="button" className="queue-preview__open" onClick={onOpenQueue}>
          Open queue
          <ChevronRight size={14} className="ml-0.5 inline align-[-2px]" />
        </button>
      </div>
      {where === 'unknown' ? (
        <p className="text-label text-muted">The queue is on the other device.</p>
      ) : rows.length ? (
        <div className="space-y-0.5">
          {rows.map(({ track, key }) => (
            <button
              key={key}
              type="button"
              onClick={onOpenQueue}
              className="flex w-full items-center gap-3 rounded-card p-2 text-left card-hover"
            >
              <CoverArt src={trackCover(track)} alt="" seed={track.id} className="h-10 w-10" />
              <span className="min-w-0 flex-1">
                <span className="line-clamp-1 text-label font-medium text-content">{track.title}</span>
                <span className="flex items-center text-caption text-subdued">
                  <ExplicitBadge explicit={track.explicit} className="mr-1" />
                  <span className="line-clamp-1">{track.artist}</span>
                </span>
              </span>
            </button>
          ))}
          {more > 0 ? (
            <button type="button" onClick={onOpenQueue} className="queue-preview__open mt-1">
              {more} more{queued.length ? ' in queue' : ''}
            </button>
          ) : null}
        </div>
      ) : (
        <p className="text-label text-muted">
          Nothing next. Tap <MoreHorizontal size={14} className="inline align-[-2px]" /> on any
          song, then Add to queue.
        </p>
      )}
    </section>
  )
}
