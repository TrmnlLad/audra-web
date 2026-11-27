/**
 * Queue a song and say so: the one path every "Add to queue" / "Play next"
 * button goes through, so the confirmation reads the same everywhere.
 */
import type { QueueResult } from '@/contexts/PlayerContext'
import type { EnqueueMode } from '@/lib/playQueue'
import { showToast } from '@/lib/toast'
import type { Track } from '@/types'

export function queueWithToast(
  track: Track,
  mode: EnqueueMode,
  addToQueue: (track: Track, mode: EnqueueMode) => QueueResult,
  undoEnqueue: (entry: Track) => void,
  remoteName?: string | null,
): void {
  const result = addToQueue(track, mode)
  const detail = `${track.title} · ${track.artist}`
  if (result.kind === 'playing') {
    showToast({ message: 'Playing now', detail })
    return
  }
  const verb = mode === 'next' ? 'Playing next' : 'Added to queue'
  if (result.kind === 'remote') {
    showToast({ message: remoteName ? `${verb} on ${remoteName}` : verb, detail })
    return
  }
  showToast({
    message: verb,
    detail,
    action: { label: 'Undo', run: () => undoEnqueue(result.entry) },
  })
}
