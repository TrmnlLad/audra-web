import type { HomeSection, Track } from '@/types'
import { albumCover, artistImage, trackCover } from '@/lib/trackCover'
import { playlistSubtitle } from '@/lib/playlistSubtitle'
import { MediaCard } from './MediaCard'

interface SectionCardsProps {
  section: HomeSection
  playingTrackId: string | null
  onPlayTrack: (track: Track, queue: Track[]) => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
  /** Per-card classes, e.g. the home row's one-line clamp. */
  itemClassName?: (index: number) => string | undefined
}

/** A home section's cards — shared by the home row and its "Show all" page,
 *  so both always draw an item the same way. Renders into the caller's grid. */
export function SectionCards({
  section,
  playingTrackId,
  onPlayTrack,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
  itemClassName,
}: SectionCardsProps) {
  switch (section.kind) {
    case 'track':
      return section.tracks.map((t, i) => (
        <MediaCard
          key={t.id}
          className={itemClassName?.(i)}
          title={t.title}
          subtitle={t.artist}
          image={trackCover(t)}
          kind="song"
          trackId={t.id}
          playing={playingTrackId === t.id}
          onOpen={() => onPlayTrack(t, section.tracks)}
          onPlay={() => onPlayTrack(t, section.tracks)}
        />
      ))
    case 'album':
      return section.albums.map((a, i) => (
        <MediaCard
          key={a.id}
          className={itemClassName?.(i)}
          title={a.title}
          subtitle={a.artist}
          image={albumCover(a)}
          kind="album"
          onOpen={() => onOpenAlbum(a.id)}
        />
      ))
    case 'artist':
      return section.artists.map((a, i) => (
        <MediaCard
          key={a.id}
          className={itemClassName?.(i)}
          title={a.name}
          subtitle="Artist"
          image={artistImage(a)}
          kind="artist"
          onOpen={() => onOpenArtist(a.id)}
        />
      ))
    case 'playlist':
      return (section.playlists ?? []).map((p, i) => (
        <MediaCard
          key={p.id}
          className={itemClassName?.(i)}
          title={p.name}
          subtitle={playlistSubtitle(p)}
          image={p.cover_large ?? p.cover}
          kind="playlist"
          onOpen={() => onOpenPlaylist(p.id)}
        />
      ))
    default:
      return null
  }
}
