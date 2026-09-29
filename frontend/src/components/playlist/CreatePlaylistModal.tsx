import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Clock, Heart, Loader2, X } from 'lucide-react'
import type { Track } from '@/types'
import { fetchLiked, fetchRecents } from '@/api/library'
import { useLibrary } from '@/contexts/LibraryContext'
import { CoverArt } from '@/components/ui/CoverArt'
import { cn } from '@/lib/cn'
import {
  DEFAULT_PLAYLIST_ACCENT,
  PLAYLIST_ACCENTS,
} from '@/lib/playlistAccents'

type SongTab = 'liked' | 'recent'

const EMPTY_TRACKS: Track[] = []

interface CreatePlaylistModalProps {
  open: boolean
  profileId: number
  onClose: () => void
  onCreated: (playlistId: number) => void
  /** Pre-select tracks when opening (e.g. from track menu). */
  initialTracks?: Track[]
}

export function CreatePlaylistModal({
  open,
  profileId,
  onClose,
  onCreated,
  initialTracks,
}: CreatePlaylistModalProps) {
  const { createPlaylist } = useLibrary()
  const panelRef = useRef<HTMLDivElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const initialTracksRef = useRef(initialTracks ?? EMPTY_TRACKS)
  initialTracksRef.current = initialTracks ?? EMPTY_TRACKS

  const [name, setName] = useState('')
  const [accent, setAccent] = useState<string>(DEFAULT_PLAYLIST_ACCENT)
  const [tab, setTab] = useState<SongTab>('liked')
  const [liked, setLiked] = useState<Track[]>([])
  const [recents, setRecents] = useState<Track[]>([])
  const [loadingSongs, setLoadingSongs] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Track[]>([])

  useEffect(() => {
    if (!open) return

    let cancelled = false

    setName('')
    setAccent(DEFAULT_PLAYLIST_ACCENT)
    setTab('liked')
    setError(null)
    setSelected([...initialTracksRef.current])
    setLiked([])
    setRecents([])
    setLoadingSongs(true)

    void Promise.all([fetchLiked(profileId), fetchRecents(profileId)])
      .then(([likedTracks, recentTracks]) => {
        if (cancelled) return
        setLiked(likedTracks)
        setRecents(recentTracks)
        if (likedTracks.length === 0 && recentTracks.length > 0) {
          setTab('recent')
        }
      })
      .catch(() => {
        if (!cancelled) setError('Could not load your songs.')
      })
      .finally(() => {
        if (!cancelled) setLoadingSongs(false)
      })

    const t = window.setTimeout(() => nameRef.current?.focus(), 120)
    return () => {
      cancelled = true
      window.clearTimeout(t)
    }
  }, [open, profileId])

  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, saving])

  const selectedIds = useMemo(() => new Set(selected.map((t) => t.id)), [selected])
  const visibleTracks = tab === 'liked' ? liked : recents

  const toggleTrack = (track: Track) => {
    setSelected((prev) => {
      if (prev.some((t) => t.id === track.id)) {
        return prev.filter((t) => t.id !== track.id)
      }
      return [...prev, track]
    })
  }

  const handleSave = async () => {
    const trimmed = name.trim()
    if (!trimmed || saving) return
    setSaving(true)
    setError(null)
    try {
      const id = await createPlaylist({
        name: trimmed,
        accent_color: accent,
        tracks: selected,
      })
      onCreated(id)
      onClose()
    } catch {
      setError('Could not create playlist. Try again.')
    } finally {
      setSaving(false)
    }
  }

  if (!open) return null

  return createPortal(
    <div
      className="create-playlist-root"
      role="presentation"
      onMouseDown={saving ? undefined : onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-playlist-title"
        className="create-playlist-dialog"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="create-playlist-header">
          <div className="min-w-0 flex-1">
            <h2 id="create-playlist-title" className="create-playlist-title">
              Create playlist
            </h2>
            <p className="create-playlist-subtitle">
              Name it, pick a color, and add songs from your library.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
            className="create-playlist-close"
          >
            <X size={20} />
          </button>
        </header>

        <div className="create-playlist-body">
          <label className="create-playlist-field">
            <span className="create-playlist-label">Playlist name</span>
            <input
              ref={nameRef}
              type="text"
              value={name}
              maxLength={120}
              placeholder="My playlist"
              onChange={(e) => setName(e.target.value)}
              className="create-playlist-input"
            />
          </label>

          <div className="create-playlist-field">
            <span className="create-playlist-label">Accent color</span>
            <div className="create-playlist-swatches">
              {PLAYLIST_ACCENTS.map((color) => (
                <button
                  key={color}
                  type="button"
                  aria-label={`Color ${color}`}
                  aria-pressed={accent === color}
                  onClick={() => setAccent(color)}
                  className={cn(
                    'create-playlist-swatch',
                    accent === color && 'create-playlist-swatch--active',
                  )}
                  style={{ backgroundColor: color }}
                >
                  {accent === color ? <Check size={14} className="text-white" /> : null}
                </button>
              ))}
            </div>
            <div
              className="create-playlist-preview"
              style={{
                backgroundImage: `linear-gradient(180deg, ${accent}55 0%, ${accent}18 55%, transparent 100%)`,
              }}
            >
              <span className="text-caption text-subdued">Playlist page preview</span>
            </div>
          </div>

          <div className="create-playlist-songs">
            <div className="create-playlist-songs-head">
              <span className="create-playlist-label">Add songs</span>
              <span className="text-caption text-muted">
                {selected.length} selected
              </span>
            </div>

            <div className="create-playlist-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'liked'}
                onClick={() => setTab('liked')}
                className={cn(
                  'create-playlist-tab',
                  tab === 'liked' && 'create-playlist-tab--active',
                )}
              >
                <Heart size={14} />
                Liked
                {liked.length > 0 ? (
                  <span className="create-playlist-tab-count">{liked.length}</span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'recent'}
                onClick={() => setTab('recent')}
                className={cn(
                  'create-playlist-tab',
                  tab === 'recent' && 'create-playlist-tab--active',
                )}
              >
                <Clock size={14} />
                Recent
                {recents.length > 0 ? (
                  <span className="create-playlist-tab-count">{recents.length}</span>
                ) : null}
              </button>
            </div>

            <div className="create-playlist-tracklist" role="tabpanel">
              {loadingSongs ? (
                <div className="create-playlist-empty">
                  <Loader2 size={20} className="animate-spin text-subdued" />
                  <span>Loading your songs…</span>
                </div>
              ) : visibleTracks.length === 0 ? (
                <div className="create-playlist-empty">
                  {tab === 'liked'
                    ? 'Like some songs to add them here.'
                    : 'Play music to see your recent tracks.'}
                </div>
              ) : (
                visibleTracks.map((track) => {
                  const picked = selectedIds.has(track.id)
                  return (
                    <button
                      key={track.id}
                      type="button"
                      onClick={() => toggleTrack(track)}
                      aria-pressed={picked}
                      className={cn(
                        'create-playlist-track',
                        picked && 'create-playlist-track--picked',
                      )}
                    >
                      <CoverArt
                        src={track.cover}
                        alt=""
                        seed={track.id}
                        className="h-11 w-11 shrink-0 rounded-tile"
                      />
                      <div className="min-w-0 flex-1 text-left">
                        <p className="line-clamp-1 text-label font-semibold text-content">
                          {track.title}
                        </p>
                        <p className="line-clamp-1 text-caption text-subdued">
                          {track.artist}
                        </p>
                      </div>
                      <span
                        className={cn(
                          'create-playlist-check',
                          picked && 'create-playlist-check--on',
                        )}
                        aria-hidden
                      >
                        {picked ? <Check size={14} /> : null}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </div>

          {error ? <p className="create-playlist-error">{error}</p> : null}
        </div>

        <footer className="create-playlist-footer">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="create-playlist-btn create-playlist-btn--ghost"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={!name.trim() || saving}
            className="create-playlist-btn create-playlist-btn--primary"
          >
            {saving ? (
              <>
                <Loader2 size={16} className="animate-spin" />
                Creating…
              </>
            ) : (
              `Save playlist${selected.length > 0 ? ` · ${selected.length}` : ''}`
            )}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
