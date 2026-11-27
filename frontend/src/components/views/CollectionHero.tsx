import type { ReactNode } from 'react'
import type { MediaKind, Track } from '@/types'
import { CoverArt } from '@/components/ui/CoverArt'
import { PlayButton } from '@/components/ui/PlayButton'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'

interface CollectionHeroProps {
  kind: MediaKind
  typeLabel: string
  title: string
  image?: string | null
  meta: string
  tracks: Track[]
  /** Override the gradient seed (used by Liked Songs). */
  seed?: string
  /** Custom playlist accent for the header gradient. */
  accentColor?: string | null
  /** A line under the title (a playlist's own description). */
  description?: string | null
  /** A small label beside the type line, e.g. "Official" for Spotify's own playlists. */
  badge?: string | null
  /** Extra controls beside the play button (e.g. "Save to Your Library"). */
  actions?: ReactNode
  /** The page is a SoundCloud album, playlist or artist, not Spotify's. */
  fromSoundCloud?: boolean
}

/** Large header for Liked/Playlist/Album/Artist detail views. */
export function CollectionHero({
  kind,
  typeLabel,
  title,
  image,
  meta,
  tracks,
  seed,
  accentColor,
  description,
  badge,
  actions,
  fromSoundCloud = false,
}: CollectionHeroProps) {
  const { track: current, isPlaying, toggle, playTracks } = usePlaybackSurface()
  const isThisPlaying =
    isPlaying && current != null && tracks.some((t) => t.id === current.id)

  const heroStyle = accentColor
    ? {
        backgroundImage: `linear-gradient(180deg, ${accentColor}66 0%, ${accentColor}22 40%, transparent 100%)`,
      }
    : undefined

  return (
    <>
      <div
        className={
          accentColor
            ? 'flex flex-col items-center gap-4 px-4 pb-6 pt-12 sm:flex-row sm:items-end sm:gap-6 sm:px-6 sm:pt-16'
            : 'flex flex-col items-center gap-4 bg-gradient-to-b from-tint/60 to-transparent px-4 pb-6 pt-12 sm:flex-row sm:items-end sm:gap-6 sm:px-6 sm:pt-16'
        }
        style={heroStyle}
      >
        <CoverArt
          src={image}
          alt={title}
          kind={kind}
          seed={seed ?? title}
          className="h-40 w-40 shadow-card sm:h-44 sm:w-44 md:h-52 md:w-52"
        />
        <div className="min-w-0 pb-2 text-center sm:text-left">
          <p className="flex items-center justify-center gap-2 text-label font-semibold text-content sm:justify-start">
            {typeLabel}
            {fromSoundCloud ? <SoundCloudBadge /> : null}
            {badge ? (
              <span className="rounded-pill bg-content/15 px-2 py-0.5 text-caption font-semibold text-content">
                {badge}
              </span>
            ) : null}
          </p>
          <h1 className="mt-2 line-clamp-2 text-3xl font-extrabold text-content sm:text-4xl md:text-6xl">
            {title}
          </h1>
          {description ? (
            <p className="mt-3 line-clamp-2 max-w-2xl text-label text-subdued sm:mt-4">
              {description}
            </p>
          ) : null}
          <p className={description ? 'mt-2 text-label text-subdued' : 'mt-3 text-label text-subdued sm:mt-4'}>
            {meta}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-6 px-4 py-4 sm:px-6">
        <PlayButton
          variant="hero"
          label={isThisPlaying ? 'Pause' : 'Play'}
          playing={isThisPlaying}
          size={52}
          className="h-[52px] w-[52px] sm:h-14 sm:w-14"
          onClick={() => {
            if (current && tracks.some((t) => t.id === current.id)) toggle()
            else if (tracks.length) playTracks(tracks, 0)
          }}
        />
        {actions}
      </div>
    </>
  )
}
