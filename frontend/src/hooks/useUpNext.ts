import { useMemo } from 'react'
import type { Track } from '@/types'
import { usePlayer } from '@/contexts/PlayerContext'
import { useDevices } from '@/contexts/DeviceContext'
import { reportedTrack, upNext } from '@/lib/playQueue'
import { trackKeys } from '@/lib/trackKeys'

export interface UpNextRow {
  track: Track
  /** Position in this device's queue; -1 for a song on another device. */
  at: number
  key: string
}

export interface UpNextView {
  /**
   * `here`: this device is playing and the rows can be changed.
   * `remote`: another device is playing and reports its queue (read-only).
   * `unknown`: another device is playing but runs a build that does not say.
   */
  where: 'here' | 'remote' | 'unknown'
  queued: UpNextRow[]
  context: UpNextRow[]
  /** Everything coming up, including what a remote did not send. */
  total: number
}

/**
 * What plays next, wherever the music is. A screen controlling another
 * device shows that device's queue as it reports it, so songs queued from
 * here (or anywhere else) appear on every screen as soon as they land.
 */
export function useUpNext(): UpNextView {
  const { queue, queueIndex, queuedEnd } = usePlayer()
  const { remote } = useDevices()
  const reported = remote?.device.up_next
  const reportedTotal = remote?.device.up_next_total ?? 0
  const isRemote = !!remote

  const local = useMemo(() => {
    const keys = trackKeys(queue)
    const { queued, context } = upNext({ tracks: queue, index: queueIndex, queuedEnd })
    const row = ({ track, at }: { track: Track; at: number }) => ({ track, at, key: keys[at] })
    return { queued: queued.map(row), context: context.map(row) }
  }, [queue, queueIndex, queuedEnd])

  const fromRemote = useMemo(() => {
    if (!reported) return null
    const keys = trackKeys(reported)
    const queued: UpNextRow[] = []
    const context: UpNextRow[] = []
    reported.forEach((item, i) => {
      ;(item.queued ? queued : context).push({ track: reportedTrack(item), at: -1, key: keys[i] })
    })
    return { queued, context }
  }, [reported])

  if (!isRemote) {
    return { where: 'here', ...local, total: local.queued.length + local.context.length }
  }
  if (!fromRemote) return { where: 'unknown', queued: [], context: [], total: 0 }
  return {
    where: 'remote',
    ...fromRemote,
    total: Math.max(reportedTotal, fromRemote.queued.length + fromRemote.context.length),
  }
}
