import { useMemo, useState } from 'react'
import { ListMusic, Plus, Search } from 'lucide-react'
import type { View } from '@/types'
import { useLibrary } from '@/contexts/LibraryContext'
import { albumLibrarySubtitle, playlistLibrarySubtitle } from '@/lib/libraryLabels'
import { buildLibrarySidebarSections } from '@/lib/librarySidebar'
import { LibraryRow } from './LibraryRow'
import { CoverArt } from '@/components/ui/CoverArt'
import { cn } from '@/lib/cn'

type SidebarVariant = 'full' | 'rail' | 'drawer'

interface SidebarProps {
  view: View
  variant?: SidebarVariant
  onSelectLiked: () => void
  onSelectAlbum: (id: string) => void
  onSelectPlaylist: (id: number) => void
  onCreatePlaylist: () => void
}

export function Sidebar({
  view,
  variant = 'full',
  onSelectLiked,
  onSelectAlbum,
  onSelectPlaylist,
  onCreatePlaylist,
}: SidebarProps) {
  const { userPlaylists, savedAlbums } = useLibrary()
  const [query, setQuery] = useState('')

  const library = useMemo(
    () => buildLibrarySidebarSections(userPlaylists, savedAlbums, query),
    [userPlaylists, savedAlbums, query],
  )

  const isRail = variant === 'rail'
  const isDrawer = variant === 'drawer'
  const hasResults =
    library.showLiked ||
    library.playlists.length > 0 ||
    library.albums.length > 0

  if (isRail) {
    return (
      <aside className="shell-panel flex h-full flex-col items-center py-2">
        <button
          type="button"
          onClick={onCreatePlaylist}
          aria-label="Create playlist"
          className="mb-2 flex h-10 w-10 items-center justify-center rounded-pill bg-elevated text-subdued transition-colors hover:bg-elevated-hover hover:text-content"
        >
          <Plus size={20} />
        </button>
        <div className="min-h-0 w-full flex-1 overflow-y-auto px-1.5">
          {library.showLiked ? (
            <button
              type="button"
              title="Liked Songs"
              onClick={onSelectLiked}
              className={cn(
                'mb-1.5 flex w-full justify-center rounded-tile p-1 transition-colors',
                view.kind === 'liked' ? 'ring-2 ring-white/50' : 'hover:bg-surface-hover',
              )}
            >
              <div className="flex h-11 w-11 items-center justify-center rounded-tile bg-liked-tile">
                <ListMusic size={17} className="text-white" />
              </div>
            </button>
          ) : null}
          {library.playlists.map((pl) => (
            <button
              key={pl.id}
              type="button"
              title={pl.name}
              onClick={() => onSelectPlaylist(pl.id)}
              className={cn(
                'mb-1.5 flex w-full justify-center rounded-tile p-1 transition-colors',
                view.kind === 'playlist' && view.id === pl.id
                  ? 'ring-2 ring-white/50'
                  : 'hover:bg-surface-hover',
              )}
            >
              <CoverArt
                src={pl.cover}
                alt={pl.name}
                seed={`pl-${pl.id}`}
                className="h-11 w-11"
              />
            </button>
          ))}
          {library.albums.map((a) => (
            <button
              key={a.id}
              type="button"
              title={`${a.title} — ${albumLibrarySubtitle(a.artist)}`}
              onClick={() => onSelectAlbum(a.id)}
              className={cn(
                'mb-1.5 flex w-full justify-center rounded-tile p-1 transition-colors',
                view.kind === 'album' && view.id === a.id
                  ? 'ring-2 ring-white/50'
                  : 'hover:bg-surface-hover',
              )}
            >
              <CoverArt
                src={a.cover}
                alt={a.title}
                kind="album"
                seed={a.id}
                className="h-11 w-11"
              />
            </button>
          ))}
        </div>
      </aside>
    )
  }

  return (
    <aside
      className={cn(
        'library-sidebar flex h-full min-w-0 flex-col',
        isDrawer ? 'bg-transparent' : 'shell-panel',
      )}
    >
      {!isDrawer ? (
        <div className="library-sidebar__head">
          <h2 className="library-sidebar__title">Your Library</h2>
          <button
            type="button"
            onClick={onCreatePlaylist}
            aria-label="Create playlist"
            className="library-sidebar__create-icon"
          >
            <Plus size={18} strokeWidth={2.5} />
          </button>
        </div>
      ) : null}

      <div className="library-sidebar__search">
        <Search size={16} className="shrink-0 text-subdued" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search library"
          aria-label="Search in Your Library"
          className="library-sidebar__search-input"
        />
      </div>

      <div className="library-sidebar__list min-h-0 flex-1 overflow-y-auto">
        {library.showLiked ? (
          <LibraryRow
            title="Liked Songs"
            subtitle="Playlist"
            kind="playlist"
            liked
            active={view.kind === 'liked'}
            onSelect={onSelectLiked}
          />
        ) : null}

        {library.playlists.map((pl) => (
          <LibraryRow
            key={pl.id}
            title={pl.name}
            subtitle={playlistLibrarySubtitle(pl.track_count)}
            image={pl.cover}
            kind="playlist"
            seed={`pl-${pl.id}`}
            active={view.kind === 'playlist' && view.id === pl.id}
            onSelect={() => onSelectPlaylist(pl.id)}
          />
        ))}

        {library.playlists.length > 0 && library.albums.length > 0 ? (
          <div className="library-sidebar__divider" role="separator" aria-hidden />
        ) : null}

        {library.albums.map((a) => (
          <LibraryRow
            key={a.id}
            title={a.title}
            subtitle={albumLibrarySubtitle(a.artist)}
            image={a.cover}
            kind="album"
            seed={a.id}
            active={view.kind === 'album' && view.id === a.id}
            onSelect={() => onSelectAlbum(a.id)}
          />
        ))}

        {!hasResults ? (
          <p className="px-3 py-6 text-center text-label text-muted">No results found.</p>
        ) : null}
      </div>
    </aside>
  )
}
