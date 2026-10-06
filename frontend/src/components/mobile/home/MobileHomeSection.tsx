import type { HomeSection, Track } from '@/types'
import { albumCover, artistImage, trackCover } from '@/lib/trackCover'
import { playlistSubtitle } from '@/lib/playlistSubtitle'
import { MobileCarouselCard } from './MobileCarouselCard'
import { MobileCarouselRow } from './MobileCarouselRow'

interface MobileHomeSectionProps {
  section: HomeSection
  playingTrackId: string | null
  isPlaying: boolean
  onPlayTrack: (track: Track, queue: Track[]) => void
  onTogglePlayback: () => void
  onOpenAlbum: (id: string) => void
  onOpenArtist: (id: string) => void
  onOpenPlaylist: (id: string) => void
}

export function MobileHomeSection({
  section,
  playingTrackId,
  isPlaying,
  onPlayTrack,
  onTogglePlayback,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
}: MobileHomeSectionProps) {
  const trackActive = (id: string) => playingTrackId === id

  return (
    <MobileCarouselRow id={section.id} title={section.heading}>
      {section.kind === 'track'
        ? section.tracks.map((track) => (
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
        : null}
      {section.kind === 'album'
        ? section.albums.map((album) => (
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
        : null}
      {section.kind === 'artist'
        ? section.artists.map((artist) => (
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
        : null}
      {section.kind === 'playlist'
        ? section.playlists.map((playlist) => (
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
        : null}
    </MobileCarouselRow>
  )
}
