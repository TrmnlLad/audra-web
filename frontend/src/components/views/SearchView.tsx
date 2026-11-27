import { useCallback, useEffect, useState } from 'react'
import { Loader2, Search } from 'lucide-react'
import { search } from '@/api/catalog'
import { useAsyncData } from '@/hooks/useAsyncData'
import { TrackList } from '@/components/main/TrackList'
import { MediaCard } from '@/components/main/MediaCard'
import { Loading, ErrorState, EmptyState } from '@/components/ui/Status'
import { albumCover, artistImage } from '@/lib/trackCover'
import type { SearchSection } from '@/types'
import { sectionOrder } from '@/lib/searchOrder'
import type { SearchCatalog } from '@/lib/catalogSource'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { cn } from '@/lib/cn'

/**
 * How long the query must sit still before it is sent upstream.
 *
 * The TopBar reports every keystroke so the view and history update at once;
 * the *request* waits here. Long enough that a 12-character query is one
 * upstream call rather than twelve, short enough that results feel attached
 * to the typing.
 */
const SEARCH_DEBOUNCE_MS = 250

/** Playlist cards shown before "Show all": two rows of the widest grid. */
const PLAYLIST_PREVIEW = 12

interface SearchViewProps {
  query: string
  /** Spotify unless the listener switched this search to SoundCloud. */
  catalog: SearchCatalog
  onCatalogChange: (catalog: SearchCatalog) => void
  profileId: number
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
}

const SECTION_LABEL: Record<SearchSection, string> = {
  tracks: 'songs',
  albums: 'albums',
  artists: 'artists',
  playlists: 'playlists',
}

const CATALOG_NAME: Record<SearchCatalog, string> = {
  spotify: 'Spotify',
  soundcloud: 'SoundCloud',
}

/**
 * Where this search looks: Spotify (always first, always the default) or
 * SoundCloud. Shown once there is a query, at the top of the results, so the
 * switch sits right where a listener notices Spotify did not have it.
 */
function CatalogToggle({
  catalog,
  onChange,
}: {
  catalog: SearchCatalog
  onChange: (catalog: SearchCatalog) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-2 pt-3" role="radiogroup" aria-label="Search in">
      {(['spotify', 'soundcloud'] as const).map((c) => {
        const active = catalog === c
        return (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => {
              if (!active) onChange(c)
            }}
            className={cn(
              'chip',
              active && (c === 'soundcloud' ? 'chip-soundcloud-active' : 'chip-active'),
            )}
          >
            {c === 'soundcloud' && !active ? 'Switch to SoundCloud' : CATALOG_NAME[c]}
          </button>
        )
      })}
    </div>
  )
}

/** One line under a section heading when upstream failed to return it. */
function DegradedNotice({ section, onRetry }: { section: SearchSection; onRetry: () => void }) {
  return (
    <div className="mx-2 mt-2 flex items-center justify-between gap-3 rounded-pill bg-elevated px-4 py-2 text-label text-subdued">
      <span>Couldn’t load {SECTION_LABEL[section]} right now.</span>
      <button
        type="button"
        onClick={onRetry}
        className="shrink-0 rounded-pill bg-content px-3 py-1 text-caption font-semibold text-base"
      >
        Retry
      </button>
    </div>
  )
}

export function SearchView({
  query,
  catalog,
  onCatalogChange,
  profileId,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
}: SearchViewProps) {
  const trimmed = query.trim()
  // The query that has actually been sent. Lags `trimmed` by the debounce —
  // from the first keystroke too: the view mounts on that keystroke, and
  // seeding this with it would send a one-letter query upstream every time.
  const [debounced, setDebounced] = useState('')
  // Bumped by Retry to refetch the same query without waiting for a change.
  const [attempt, setAttempt] = useState(0)
  // Playlist results come twenty at a time; two rows is a page, not a wall.
  const [allPlaylists, setAllPlaylists] = useState(false)
  useEffect(() => setAllPlaylists(false), [debounced])

  useEffect(() => {
    if (debounced === trimmed) return
    const timer = window.setTimeout(() => setDebounced(trimmed), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [trimmed, debounced])

  const results = useAsyncData(
    () => (debounced ? search(debounced, profileId, catalog) : Promise.resolve(null)),
    [debounced, profileId, catalog, attempt],
    // Results stay on screen between keystrokes instead of flashing to a
    // spinner; the inline "Searching…" line below says a refetch is running.
    { keepPreviousData: true },
  )

  const retry = useCallback(() => {
    // Bypass the debounce: the listener asked for it now. The server's short
    // TTL on a degraded answer is what makes this reach upstream.
    setDebounced(trimmed)
    setAttempt((n) => n + 1)
  }, [trimmed])

  if (!trimmed) {
    return (
      <div className="flex flex-col items-center justify-center px-6 py-20 text-center">
        <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-elevated">
          <Search size={28} className="text-subdued" />
        </div>
        <h2 className="text-title font-bold text-content">Search Audra</h2>
        <p className="mt-2 max-w-sm text-label text-subdued">
          Find songs, artists, and albums — type in the search bar above.
        </p>
      </div>
    )
  }

  const searching = trimmed !== debounced || results.fetching
  const onSoundCloud = catalog === 'soundcloud'
  const catalogName = CATALOG_NAME[catalog]
  const toggle = <CatalogToggle catalog={catalog} onChange={onCatalogChange} />

  if (results.error && !results.fetching) {
    return (
      <div>
        {toggle}
        <ErrorState
          message={results.error}
          action={{ label: 'Retry', onClick: retry }}
        />
      </div>
    )
  }
  if (!results.data) {
    return (
      <div>
        {toggle}
        <Loading label={`Searching ${catalogName} for “${trimmed}”…`} />
      </div>
    )
  }

  const { tracks, albums, artists } = results.data
  const playlists = results.data.playlists ?? []
  const degraded = results.data.degraded ?? []
  const stale = results.data.stale ?? false
  const isDegraded = (section: SearchSection) => degraded.includes(section)
  const allEmpty = !tracks.length && !albums.length && !artists.length && !playlists.length

  if (allEmpty && degraded.length > 0) {
    // Upstream failed to answer; saying "no results" here would be a lie.
    return (
      <div>
        {toggle}
        <ErrorState
          title="Search is having trouble"
          message={`${catalogName} didn’t return results for “${debounced}”. This is usually brief.`}
          action={{ label: 'Retry', onClick: retry }}
        />
      </div>
    )
  }
  if (allEmpty && !searching) {
    return (
      <div>
        {toggle}
        <EmptyState
          title={`No ${onSoundCloud ? 'SoundCloud ' : ''}results for “${trimmed}”`}
          hint={onSoundCloud ? 'Try a different search, or switch back to Spotify.' : 'Try a different search.'}
        />
      </div>
    )
  }

  return (
    <div className="px-3 pb-8 sm:px-4">
      {toggle}
      {onSoundCloud ? (
        <p className="flex items-center gap-2 px-2 pt-3 text-caption text-subdued">
          <SoundCloudBadge />
          <span>Uploads from SoundCloud. They play from the matching YouTube upload.</span>
        </p>
      ) : null}
      {searching ? (
        <div
          className="flex items-center gap-2 px-2 pt-3 text-caption text-subdued"
          role="status"
          aria-live="polite"
        >
          <Loader2 className="animate-spin" size={14} />
          <span>Searching…</span>
        </div>
      ) : null}

      {stale ? (
        <p className="px-2 pt-3 text-caption text-subdued">
          Showing recent results — Spotify is slow right now.
        </p>
      ) : null}

      {sectionOrder(results.data.top_kind).map((section, i) => {
        const spacing = i === 0 ? 'mt-4' : 'mt-6'
        if (section === 'tracks' && (tracks.length > 0 || isDegraded('tracks'))) {
          return (
            <section key="tracks" className={spacing}>
              <h2 className="px-2 text-section font-bold text-content">Songs</h2>
              {tracks.length > 0 ? (
                <TrackList tracks={tracks} />
              ) : (
                <DegradedNotice section="tracks" onRetry={retry} />
              )}
            </section>
          )
        }
        if (section === 'artists' && (artists.length > 0 || isDegraded('artists'))) {
          return (
            <section key="artists" className={spacing}>
              <h2 className="px-3 text-section font-bold text-content">Artists</h2>
              {artists.length > 0 ? (
                <div className="grid grid-cols-2 gap-x-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                  {artists.map((a) => (
                    <MediaCard
                      key={a.id}
                      title={a.name}
                      subtitle={onSoundCloud ? 'SoundCloud artist' : 'Artist'}
                      fromSoundCloud={onSoundCloud}
                      image={artistImage(a)}
                      kind="artist"
                      onOpen={() => onOpenArtist(a.id)}
                    />
                  ))}
                </div>
              ) : (
                <DegradedNotice section="artists" onRetry={retry} />
              )}
            </section>
          )
        }
        if (section === 'albums' && (albums.length > 0 || isDegraded('albums'))) {
          return (
            <section key="albums" className={spacing}>
              <h2 className="px-3 text-section font-bold text-content">Albums</h2>
              {albums.length > 0 ? (
                <div className="grid grid-cols-2 gap-x-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                  {albums.map((a) => (
                    <MediaCard
                      key={a.id}
                      title={a.title}
                      subtitle={a.artist}
                      fromSoundCloud={onSoundCloud}
                      image={albumCover(a)}
                      kind="album"
                      onOpen={() => onOpenAlbum(a.id)}
                    />
                  ))}
                </div>
              ) : (
                <DegradedNotice section="albums" onRetry={retry} />
              )}
            </section>
          )
        }
        if (section === 'playlists' && (playlists.length > 0 || isDegraded('playlists'))) {
          return (
            <section key="playlists" className={spacing}>
              <h2 className="px-3 text-section font-bold text-content">Playlists</h2>
              {playlists.length > 0 ? (
                <div className="grid grid-cols-2 gap-x-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                  {(allPlaylists ? playlists : playlists.slice(0, PLAYLIST_PREVIEW)).map((p) => (
                    <MediaCard
                      key={p.id}
                      title={p.name}
                      subtitle={p.official ? 'By Spotify' : `By ${p.owner || 'a curator'}`}
                      fromSoundCloud={onSoundCloud}
                      image={p.cover_large ?? p.cover}
                      kind="playlist"
                      onOpen={() => onOpenPlaylist(p.id)}
                    />
                  ))}
                </div>
              ) : (
                <DegradedNotice section="playlists" onRetry={retry} />
              )}
              {playlists.length > PLAYLIST_PREVIEW ? (
                <button
                  type="button"
                  onClick={() => setAllPlaylists((v) => !v)}
                  className="section-link mt-1 px-3"
                >
                  {allPlaylists ? 'Show less' : `Show all ${playlists.length}`}
                </button>
              ) : null}
            </section>
          )
        }
        return null
      })}
    </div>
  )
}
