import { useCallback, useEffect, useRef, useState } from 'react'
import axios from 'axios'
import type { MetadataSource, Profile } from '@/api/profiles'
import type { SpotifySyncStatus } from '@/api/spotifyAuth'
import {
  connectSpotify,
  disconnectSpotify,
  fetchSpotifyLoginUrl,
  fetchSpotifySyncStatus,
  startSpotifySync,
  syncProgressLabel,
  syncSummaryLabel,
} from '@/api/spotifyAuth'
import { setMetadataSource } from '@/api/profiles'
import { clearSpotifySessionError } from '@/lib/spotifySessionBus'
import { cn } from '@/lib/cn'

interface MetadataSourceSelectorProps {
  profile: Profile
  onProfileUpdate: (profile: Profile) => void
  onLibrarySynced?: () => void
}

function apiErrorMessage(e: unknown, fallback: string): string {
  if (axios.isAxiosError(e)) {
    const detail = e.response?.data?.detail
    if (typeof detail === 'string' && detail) return detail
  }
  if (e instanceof Error && e.message) return e.message
  return fallback
}

function normalizeSpDcInput(raw: string): string {
  const s = raw.trim().replace(/^["']|["']$/g, '')
  const m = s.match(/sp_dc=([^;\s]+)/i)
  return (m ? m[1] : s).trim()
}

export function MetadataSourceSelector({
  profile,
  onProfileUpdate,
  onLibrarySynced,
}: MetadataSourceSelectorProps) {
  const [busy, setBusy] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [syncNote, setSyncNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [spDcInput, setSpDcInput] = useState('')
  const [showConnect, setShowConnect] = useState(false)
  const pollRef = useRef<number | null>(null)

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])

  /**
   * Follow a running import to completion.
   *
   * The job lives on the server, so this is resumable: reloading the page or
   * reopening Profile re-attaches to the same sync rather than restarting it.
   */
  const trackSync = useCallback(
    (initial?: SpotifySyncStatus) => {
      const apply = (s: SpotifySyncStatus) => {
        if (s.state === 'running') {
          setSyncing(true)
          setSyncNote(syncProgressLabel(s))
          return
        }
        stopPolling()
        setSyncing(false)
        if (s.state === 'error') {
          setSyncNote(s.error ?? 'Library sync failed.')
        } else if (s.state === 'done') {
          setSyncNote(syncSummaryLabel(s))
          onLibrarySynced?.()
        }
      }

      if (initial) apply(initial)
      stopPolling()
      pollRef.current = window.setInterval(() => {
        void fetchSpotifySyncStatus(profile.id)
          .then(apply)
          .catch(() => {
            // A transient poll failure shouldn't kill the import view; the
            // next tick retries. The job keeps running server-side regardless.
          })
      }, 1200)
    },
    [profile.id, onLibrarySynced, stopPolling],
  )

  // Re-attach to an import already in flight (e.g. started at connect time,
  // then the user navigated away and came back).
  useEffect(() => {
    if (!profile.spotify_connected) return
    let cancelled = false
    void fetchSpotifySyncStatus(profile.id)
      .then((s) => {
        if (!cancelled && s.state === 'running') trackSync(s)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [profile.id, profile.spotify_connected, trackSync])

  useEffect(() => stopPolling, [stopPolling])

  const current = profile.metadata_source ?? 'spotify_guest'
  const connected = profile.spotify_connected
  const isGuest = current === 'spotify_guest'
  const isConnectedMode = current === 'spotify'

  async function pickSource(next: MetadataSource) {
    if (next === current || busy) return
    if (next === 'spotify' && !connected) {
      setShowConnect(true)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await setMetadataSource(profile.id, next)
      onProfileUpdate({
        ...profile,
        metadata_source: next,
      })
      setShowConnect(false)
      setSyncNote(null)
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not update metadata source'))
    } finally {
      setBusy(false)
    }
  }

  async function handleConnect() {
    const cookie = normalizeSpDcInput(spDcInput)
    if (!cookie) {
      setError('Paste your sp_dc cookie value')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await connectSpotify(profile.id, cookie)
      clearSpotifySessionError()
      if (current !== 'spotify') {
        await setMetadataSource(profile.id, 'spotify')
      }
      onProfileUpdate({
        ...profile,
        metadata_source: 'spotify',
        spotify_connected: true,
      })
      setShowConnect(false)
      setSpDcInput('')
      // Connecting already kicks the import off server-side; just follow it.
      setSyncing(true)
      setSyncNote('Importing your Spotify library…')
      try {
        trackSync(await startSpotifySync(profile.id))
      } catch {
        // The import is running regardless — fall back to polling for it.
        trackSync()
      }
    } catch (e) {
      setError(apiErrorMessage(e, 'Spotify connection failed'))
    } finally {
      setBusy(false)
    }
  }

  async function handleDisconnect() {
    setBusy(true)
    setError(null)
    try {
      await disconnectSpotify(profile.id)
      // The server moves a disconnected profile onto the shared pool.
      onProfileUpdate({
        ...profile,
        metadata_source: 'spotify_guest',
        spotify_connected: false,
      })
      setShowConnect(false)
      setSyncNote(null)
    } catch (e) {
      setError(apiErrorMessage(e, 'Disconnect failed'))
    } finally {
      setBusy(false)
    }
  }

  async function openSpotifyLogin() {
    try {
      const url = await fetchSpotifyLoginUrl()
      window.open(url, 'spotify-login', 'width=520,height=720')
      setShowConnect(true)
    } catch {
      setShowConnect(true)
    }
  }

  return (
    <section className="mx-auto mt-6 w-full max-w-md rounded-xl border border-border bg-elevated/40 p-3 text-left sm:mt-8 sm:p-4">
      <h3 className="text-label font-semibold text-content">Metadata source</h3>
      <p className="mt-1 text-caption text-subdued">
        Where browse and search come from.
      </p>

      <div className="mt-4 space-y-2">
        <SourceOption
          active={isGuest}
          title="Spotify (no account)"
          hint="Full Spotify catalog · YouTube playback · no login"
          disabled={busy}
          onSelect={() => void pickSource('spotify_guest')}
        />
        <SourceOption
          active={isConnectedMode}
          title="Spotify (connected)"
          hint={
            connected
              ? 'Your library · YouTube playback'
              : 'Requires sp_dc cookie'
          }
          disabled={busy}
          onSelect={() => void pickSource('spotify')}
        />
      </div>

      {isGuest ? (
        <p className="mt-3 rounded-lg border border-border/60 bg-panel/40 px-3 py-2 text-caption text-subdued">
          Browse Spotify's full catalog without signing in — nothing to connect
          here. Audio is streamed from YouTube.
        </p>
      ) : null}

      {isConnectedMode && connected ? (
        <div className="mt-3 space-y-2">
          <button
            type="button"
            disabled={busy || syncing}
            onClick={() => {
              setSyncing(true)
              setSyncNote('Starting import…')
              void startSpotifySync(profile.id)
                .then((s) => trackSync(s))
                .catch((e) => {
                  setSyncing(false)
                  setSyncNote(apiErrorMessage(e, 'Sync failed'))
                })
            }}
            className="w-full rounded-lg border border-border bg-panel/60 px-3 py-2 text-label font-medium text-content hover:bg-surface-hover disabled:opacity-50"
          >
            {syncing ? 'Syncing library…' : 'Sync library from Spotify'}
          </button>
          <button
            type="button"
            disabled={busy || syncing}
            onClick={() => void handleDisconnect()}
            className="w-full rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-label font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-50"
          >
            Disconnect Spotify
          </button>
        </div>
      ) : null}

      {syncNote ? <p className="mt-2 text-caption text-subdued">{syncNote}</p> : null}

      {showConnect || (isConnectedMode && !connected) ? (
        <div className="mt-4 space-y-3 rounded-lg border border-border bg-panel/60 p-3">
          <p className="text-caption text-subdued">
            Log in at Spotify, then copy the <code className="text-content">sp_dc</code>{' '}
            cookie from DevTools → Application → Cookies → accounts.spotify.com
          </p>
          <button
            type="button"
            onClick={() => void openSpotifyLogin()}
            className="w-full rounded-lg bg-[#1db954] px-3 py-2 text-label font-semibold text-black hover:brightness-110"
          >
            Open Spotify login
          </button>
          <input
            type="password"
            value={spDcInput}
            onChange={(e) => setSpDcInput(e.target.value)}
            placeholder="Paste sp_dc cookie value"
            className="w-full rounded-lg border border-border bg-elevated px-3 py-2 text-label text-content outline-none focus:border-accent"
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleConnect()}
            className="w-full rounded-lg bg-accent px-3 py-2 text-label font-semibold text-black hover:brightness-110 disabled:opacity-50"
          >
            {busy ? 'Connecting…' : 'Connect Spotify'}
          </button>
        </div>
      ) : null}

      {error ? <p className="mt-3 text-caption text-red-400">{error}</p> : null}
    </section>
  )
}

function SourceOption({
  active,
  title,
  hint,
  disabled,
  onSelect,
}: {
  active: boolean
  title: string
  hint: string
  disabled?: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors sm:gap-3 sm:py-3',
        active
          ? 'border-accent bg-accent/10'
          : 'border-border bg-panel/40 hover:border-subdued',
        disabled && 'opacity-60',
      )}
    >
      <span
        className={cn(
          'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
          active ? 'border-accent' : 'border-subdued',
        )}
      >
        {active ? <span className="h-2 w-2 rounded-full bg-accent" /> : null}
      </span>
      <span>
        <span className="block text-label font-medium text-content">{title}</span>
        <span className="block text-caption text-subdued">{hint}</span>
      </span>
    </button>
  )
}
