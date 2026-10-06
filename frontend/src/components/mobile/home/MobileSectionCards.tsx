import type { HomeSection, Track } from '@/types'
import { albumCover, artistImage, trackCover } from '@/lib/trackCover'
import { playlistSubtitle } from '@/lib/playlistSubtitle'
import { MobileCarouselCard } from './MobileCarouselCard'

interface MobileSectionCardsProps {
  section: HomeSection
  playingTrackId: string | null
  isPlaying: boolean
  onPlayTrack: (track: Track, queue: Track[]) => void
  onTogglePlayback: () => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
}

/** A home section's mobile cards — shared by the carousel row and its
 *  "Show all" grid, so both draw an item the same glass way. */
export function MobileSectionCards({
  section,
  playingTrackId,
  isPlaying,
  onPlayTrack,
  onTogglePlayback,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
}: MobileSectionCardsProps) {
  const trackActive = (id: string) => playingTrackId === id

  switch (section.kind) {
    case 'track':
      return section.tracks.map((track) => (
        <MobileCarouselCard
          key={track.id}
          title={track.title}
          subtitle={track.artist}
          image={trackCover(track)}
          kind="song"
          seed={track.id}
          active={trackActive(track.id)}
          isPlaying={trackActive(track.id) && isPlaying}
          onOpen={() => onPlayTrack(track, section.tracks)}
          onPlay={() => onPlayTrack(track, section.tracks)}
          onToggle={onTogglePlayback}
        />
      ))
    case 'album':
      return section.albums.map((album) => (
        <MobileCarouselCard
          key={album.id}
          title={album.title}
          subtitle={album.artist}
          image={albumCover(album)}
          kind="album"
          seed={album.id}
          onOpen={() => onOpenAlbum(album.id)}
        />
      ))
    case 'artist':
      return section.artists.map((artist) => (
        <MobileCarouselCard
          key={artist.id}
          title={artist.name}
          subtitle="Artist"
          image={artistImage(artist)}
          kind="artist"
          seed={artist.id}
          onOpen={() => onOpenArtist(artist.id)}
        />
      ))
    case 'playlist':
      return (section.playlists ?? []).map((playlist) => (
        <MobileCarouselCard
          key={playlist.id}
          title={playlist.name}
          subtitle={playlistSubtitle(playlist)}
          image={playlist.cover_large ?? playlist.cover ?? null}
          kind="playlist"
          seed={playlist.id}
          onOpen={() => onOpenPlaylist(playlist.id)}
        />
      ))
    default:
      return null
  }
}
