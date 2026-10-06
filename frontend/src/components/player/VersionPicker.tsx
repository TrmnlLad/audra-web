import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, Check, Loader2, Sparkles, X } from 'lucide-react'
import type { Track, TrackCandidate } from '@/types'
import { fetchTrackCandidates } from '@/api/catalog'
import { cn } from '@/lib/cn'
import { useBackDismiss } from '@/lib/appHistory'

interface VersionPickerProps {
  /** Track whose recording is being chosen; null closes the dialog. */
  track: Track | null
  profileId: number
  /** True when opened automatically because the match was low-confidence. */
  uncertain?: boolean
  onClose: () => void
  onChoose: (videoId: string) => Promise<void>
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

/** How far this version's length sits from the catalog's, in seconds. */
function driftSeconds(candidate: TrackCandidate, track: Track): number | null {
  if (!track.duration || !candidate.duration) return null
  return Math.abs(candidate.duration - track.duration)
}

/**
 * "Pick the right recording" dialog.
 *
 * YouTube is not a catalog — the same song exists there as the official
 * master, live cuts, covers, karaoke and sped-up edits. The ranker resolves
 * this automatically almost every time, but when it cannot be confident the
 * honest move is to show its working and let the listener decide, rather than
 * silently play something that is not the record they asked for.
 */
export function VersionPicker({
  track,
  profileId,
  uncertain = false,
  onClose,
  onChoose,
}: VersionPickerProps) {
  useBackDismiss(track != null, onClose, 'version-picker')
  const [candidates, setCandidates] = useState<TrackCandidate[]>([])
  const [chosenId, setChosenId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  const open = track !== null
  const trackId = track?.id ?? null

  useEffect(() => {
    if (!open || !trackId) return
    let cancelled = false

    setLoading(true)
    setError(null)
    setCandidates([])
    setApplying(null)

    void fetchTrackCandidates(trackId, profileId)
      .then((data) => {
        if (cancelled) return
        setCandidates(data.candidates)
        setChosenId(data.chosen_video_id)
        if (data.candidates.length === 0) {
          setError('No versions of this track could be found on YouTube.')
        }
      })
      .catch(() => {
        if (!cancelled) setError('Could not load other versions. Try again.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [open, trackId, profileId])

  // Lock the page behind the dialog and restore on close.
  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const t = window.setTimeout(() => closeRef.current?.focus(), 120)
    return () => {
      document.body.style.overflow = prev
      window.clearTimeout(t)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !applying) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, applying])

  if (!open || !track) return null

  const pick = async (candidate: TrackCandidate) => {
    if (applying) return
    setApplying(candidate.video_id)
    setError(null)
    try {
      await onChoose(candidate.video_id)
      onClose()
    } catch {
      setError('That version could not be loaded. Try another.')
      setApplying(null)
    }
  }

  return createPortal(
    <div
      className="version-picker-root"
      role="presentation"
      onMouseDown={applying ? undefined : onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="version-picker-title"
        className="version-picker-dialog"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="version-picker-header">
          <div className="min-w-0 flex-1">
            <h2 id="version-picker-title" className="version-picker-title">
              {uncertain ? 'Which recording is this?' : 'Choose a version'}
            </h2>
            <p className="version-picker-subtitle">
              {uncertain
                ? "We couldn't be sure which version is the real one."
                : 'Pick the version you want to hear.'}{' '}
              <span className="text-content">{track.title}</span> ·{' '}
              {track.artist}
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            disabled={!!applying}
            aria-label="Close"
            className="version-picker-close"
          >
            <X size={20} />
          </button>
        </header>

        <div className="version-picker-body">
          {loading ? (
            <div className="version-picker-empty">
              <Loader2 size={20} className="animate-spin text-subdued" />
              <span>Finding versions…</span>
            </div>
          ) : candidates.length === 0 ? (
            <div className="version-picker-empty">
              <AlertCircle size={18} className="text-subdued" />
              <span>{error ?? 'No versions found.'}</span>
            </div>
          ) : (
            candidates.map((candidate) => {
              const drift = driftSeconds(candidate, track)
              const isChosen = candidate.video_id === chosenId
              const busy = applying === candidate.video_id
              return (
                <button
                  key={candidate.video_id}
                  type="button"
                  disabled={!!applying}
                  onClick={() => void pick(candidate)}
                  className={cn(
                    'version-picker-option',
                    isChosen && 'version-picker-option--current',
                  )}
                >
                  <img
                    src={candidate.thumbnail}
                    alt=""
                    loading="lazy"
                    className="version-picker-thumb"
                  />
                  <div className="min-w-0 flex-1 text-left">
                    <p className="version-picker-option-title">
                      {candidate.title}
                    </p>
                    <p className="version-picker-option-meta">
                      {candidate.uploader}
                    </p>
                    <div className="version-picker-tags">
                      <span className="version-picker-tag">
                        {formatDuration(candidate.duration)}
                      </span>
                      {drift !== null && drift <= 3 ? (
                        <span className="version-picker-tag version-picker-tag--good">
                          length matches
                        </span>
                      ) : drift !== null && drift > 20 ? (
                        <span className="version-picker-tag version-picker-tag--warn">
                          {drift}s off
                        </span>
                      ) : null}
                      {candidate.official ? (
                        <span className="version-picker-tag version-picker-tag--rec">
                          Official
                        </span>
                      ) : null}
                      {candidate.recommended ? (
                        <span className="version-picker-tag version-picker-tag--rec">
                          <Sparkles size={11} />
                          Best match
                        </span>
                      ) : null}
                      {isChosen ? (
                        <span className="version-picker-tag version-picker-tag--rec">
                          <Check size={11} />
                          Current
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {busy ? (
                    <Loader2
                      size={18}
                      className="shrink-0 animate-spin text-subdued"
                    />
                  ) : null}
                </button>
              )
            })
          )}

          {error && candidates.length > 0 ? (
            <p className="version-picker-error">{error}</p>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  )
}
