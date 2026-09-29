import { useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, Mic2, Minus, Plus } from 'lucide-react'
import type { Lyrics, Track } from '@/types'
import { fetchLyrics, setLyricsOffset } from '@/api/catalog'
import { usePlayback } from '@/hooks/usePlayback'
import { cn } from '@/lib/cn'

/** One nudge step. Small enough to fine-tune, big enough to feel. */
const NUDGE_MS = 250

interface LyricsViewProps {
  track: Track | null
  profileId: number
  /** Compact spacing for the desktop side panel; roomier on the mobile screen. */
  variant?: 'panel' | 'screen'
  className?: string
}

/** Binary-search the active line index for `elapsed` (ms). */
function activeIndex(lines: { t: number }[], ms: number): number {
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].t <= ms) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

/**
 * Time-synced lyrics that follow playback.
 *
 * Reads `elapsed` from the playback surface — the same clock the transport
 * shows, already made trustworthy by `trustedDuration`, so the highlight tracks
 * the audio the listener actually hears rather than a provider's idea of the
 * song. Crucially that clock follows the music onto another device: reading the
 * local element instead would leave the lyrics frozen on whatever this session
 * last played while the song runs in the next room.
 * Falls back to plain text when only unsynced lyrics exist, and shows an honest
 * empty state rather than pretending, since not every track has lyrics.
 */
export function LyricsView({
  track,
  profileId,
  variant = 'panel',
  className,
}: LyricsViewProps) {
  const { elapsed, seek } = usePlayback()
  const [lyrics, setLyrics] = useState<Lyrics | null>(null)
  const [loading, setLoading] = useState(false)
  const trackId = track?.id ?? null

  const containerRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!trackId) {
      setLyrics(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setLyrics(null)
    void fetchLyrics(trackId, profileId)
      .then((data) => {
        if (!cancelled) setLyrics(data)
      })
      .catch(() => {
        if (!cancelled) setLyrics({ track_id: trackId, kind: 'none', lines: [], plain: '' })
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [trackId, profileId])

  // Manual nudge, applied optimistically over the server's corrected lines so
  // dragging feels instant; the server persists it and returns the truth.
  const [nudge, setNudge] = useState(0)
  useEffect(() => {
    setNudge(0)
  }, [trackId])

  const applyNudge = (deltaMs: number) => {
    if (!trackId || !lyrics || lyrics.kind !== 'synced') return
    const next = (lyrics.offset_ms ?? 0) + nudge + deltaMs
    setNudge((n) => n + deltaMs)
    void setLyricsOffset(trackId, next, profileId)
      .then((data) => {
        setLyrics(data)
        setNudge(0)
      })
      .catch(() => undefined)
  }

  const lines = useMemo(() => {
    if (lyrics?.kind !== 'synced') return []
    return nudge
      ? lyrics.lines.map((l) => ({ ...l, t: Math.max(0, l.t + nudge) }))
      : lyrics.lines
  }, [lyrics, nudge])
  const current = useMemo(
    () => (lines.length ? activeIndex(lines, elapsed * 1000) : -1),
    [lines, elapsed],
  )

  // Keep the active line centred, smoothly, without hijacking a manual scroll.
  //
  // Coalesced on a short trailing delay: a smooth scroll takes a few hundred
  // milliseconds, so two line changes in quick succession would start a second
  // animation on top of an unfinished one and the panel visibly rocks. Waiting
  // for the line to settle costs nothing perceptible and guarantees one
  // animation per destination however jumpy the clock driving it.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const el = activeRef.current
      const box = containerRef.current
      if (!el || !box) return
      const target = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2
      box.scrollTo({ top: target, behavior: 'smooth' })
    }, 120)
    return () => window.clearTimeout(timer)
  }, [current])

  if (loading) {
    return (
      <div className={cn('lyrics-empty', className)}>
        <Loader2 size={18} className="animate-spin text-subdued" />
        <span>Finding lyrics…</span>
      </div>
    )
  }

  if (!lyrics || lyrics.kind === 'none') {
    return (
      <div className={cn('lyrics-empty', className)}>
        <Mic2 size={18} className="text-subdued" />
        <span>No lyrics for this track.</span>
      </div>
    )
  }

  if (lyrics.kind === 'plain') {
    return (
      <div className={cn('lyrics-plain', variant === 'screen' && 'lyrics-plain--screen', className)}>
        {lyrics.plain.split('\n').map((line, i) => (
          <p key={i} className={line.trim() ? undefined : 'h-3'}>
            {line}
          </p>
        ))}
      </div>
    )
  }

  const totalOffset = (lyrics.offset_ms ?? 0) + nudge

  return (
    <div className={cn('lyrics-wrap', className)}>
      <div className="lyrics-sync-bar">
        <span className="lyrics-sync-label">
          {lyrics.source === 'lrclib' ? 'Synced lyrics' : 'Lyrics'}
        </span>
        <div className="lyrics-nudge">
          <button
            type="button"
            aria-label="Lyrics earlier"
            title="Lyrics too slow? Nudge earlier"
            onClick={() => applyNudge(-NUDGE_MS)}
            className="lyrics-nudge-btn"
          >
            <Minus size={14} />
          </button>
          <span className="lyrics-nudge-val" title="Timing offset">
            {totalOffset === 0
              ? 'Sync'
              : `${totalOffset > 0 ? '+' : ''}${(totalOffset / 1000).toFixed(2)}s`}
          </span>
          <button
            type="button"
            aria-label="Lyrics later"
            title="Lyrics too fast? Nudge later"
            onClick={() => applyNudge(NUDGE_MS)}
            className="lyrics-nudge-btn"
          >
            <Plus size={14} />
          </button>
        </div>
      </div>
      <div
        ref={containerRef}
        className={cn(
          'lyrics-synced',
          variant === 'screen' && 'lyrics-synced--screen',
        )}
      >
        {lines.map((line, i) => {
          const isActive = i === current
          const isPast = i < current
          return (
            <button
              key={`${line.t}-${i}`}
              ref={isActive ? activeRef : undefined}
              type="button"
              onClick={() => seek(line.t / 1000)}
              className={cn(
                'lyrics-line',
                isActive && 'lyrics-line--active',
                isPast && 'lyrics-line--past',
              )}
            >
              {line.text || '♪'}
            </button>
          )
        })}
      </div>
    </div>
  )
}
