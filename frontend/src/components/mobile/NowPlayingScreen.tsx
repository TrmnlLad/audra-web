import { useCallback, useEffect, useRef, useState } from 'react'
import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { isSoundCloudId } from '@/lib/catalogSource'
import {
  ChevronDown,
  ChevronUp,
  Heart,
  Laptop2,
  ListMusic,
  ListVideo,
  Mic2,
  Repeat,
  Shuffle,
  SkipBack,
  SkipForward,
} from 'lucide-react'
import { usePlayer } from '@/contexts/PlayerContext'
import { useLibrary } from '@/contexts/LibraryContext'
import { CoverArt } from '@/components/ui/CoverArt'
import { IconButton } from '@/components/ui/IconButton'
import { PlayButton } from '@/components/ui/PlayButton'
import { Slider } from '@/components/ui/Slider'
import { LyricsView } from '@/components/player/LyricsView'
import { DevicePicker } from '@/components/player/DevicePicker'
import { QueueSheet } from '@/components/queue/QueueSheet'
import { RemoteBanner } from '@/components/player/RemoteBanner'
import { useDevices } from '@/contexts/DeviceContext'
import { usePlayback } from '@/hooks/usePlayback'
import { Visualizer } from '@/components/visualizer/Visualizer'
import { useAudioPulse } from '@/lib/audio/pulse'
import { cn } from '@/lib/cn'
import { formatTime } from '@/lib/time'
import { trackCover } from '@/lib/trackCover'
import { ExplicitBadge } from '@/components/ui/ExplicitBadge'
import { useBackDismiss } from '@/lib/appHistory'

interface NowPlayingScreenProps {
  onClose: () => void
  onOpenArtist?: (id: string) => void
}

/**
 * Full-screen now playing view for mobile — the hero visualizer surface.
 *
 * The simulation runs full-bleed behind everything with a scrim for legibility,
 * and the artwork floats over it inside a glow that tracks the low end. Tapping
 * the artwork drops into an immersive mode that fades the chrome away and hands
 * the whole screen to the physics.
 *
 * Touch handling is deliberately conservative: the canvas is `pointer-events:
 * none` and every interactive element stays a real button, so the mobile shell's
 * scroll and tap behaviour (see `.mobile-shell` and `useMobileViewport`) is
 * untouched.
 */
export function NowPlayingScreen({ onClose, onOpenArtist }: NowPlayingScreenProps) {
  const { openVersionPicker, profileId } = usePlayer()
  // Transport follows the music: if it was handed to another device, these
  // controls drive that one and the clock below tracks it live.
  const {
    track: current,
    isPlaying,
    elapsed,
    duration,
    toggle,
    next,
    prev,
    seek,
    isRemote,
    remoteName,
    remoteKind,
    remoteStale,
    remoteUnresponsive,
    playHere,
  } = usePlayback()
  const { isLiked, toggleLike } = useLibrary()

  const [immersive, setImmersive] = useState(false)
  const artRef = useRef<HTMLDivElement>(null)
  useAudioPulse(artRef)

  const toggleImmersive = useCallback(() => setImmersive((value) => !value), [])
  const [showLyrics, setShowLyrics] = useState(false)
  // Back closes lyrics before it closes the screen.
  useBackDismiss(showLyrics, () => setShowLyrics(false), 'lyrics')
  const [devicesOpen, setDevicesOpen] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  // Tells the toast to sit over the artwork while this screen is up: its
  // usual spot above the dock would cover these controls.
  useEffect(() => {
    const root = document.documentElement
    root.dataset.nowPlaying = 'open'
    return () => {
      delete root.dataset.nowPlaying
    }
  }, [])
  const { others } = useDevices()
  const peersOnline = others.some((d) => d.online)

  if (!current) return null

  const liked = isLiked(current.id)
  const total = duration || current.duration || 1

  return (
    <div className={cn('viz-np mobile-fullscreen', immersive && 'viz-np--immersive')}>
      <Visualizer surface="mobile" seed={current.id} scrim className="viz-np__canvas" />

      <header className="viz-np__header">
        <IconButton label="Close now playing" onClick={onClose} className="h-11 w-11">
          <ChevronDown size={28} />
        </IconButton>
        <div className="min-w-0 text-center">
          <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-subdued">
            Now playing
          </p>
          {current.album ? (
            <p className="line-clamp-1 text-caption text-muted">{current.album}</p>
          ) : null}
        </div>
        {/* Mirrors the close button so the title stays centred. */}
        <span aria-hidden className="h-11 w-11 shrink-0" />
      </header>

      <div className="viz-np__body">
        {showLyrics ? (
          <LyricsView
            track={current}
            profileId={profileId}
            variant="screen"
            className="viz-np__lyrics"
          />
        ) : (
          <button
            type="button"
            onClick={toggleImmersive}
            aria-label={immersive ? 'Show controls' : 'Hide controls'}
            className="viz-np__art-btn"
          >
            <div ref={artRef} className="viz-art viz-np__art">
              <CoverArt
                src={trackCover(current)}
                alt={current.title}
                seed={current.id}
                className="h-full w-full rounded-card"
              />
            </div>
          </button>
        )}

        <div className="viz-np__meta">
          <p className="line-clamp-2 text-xl font-extrabold leading-tight text-content">
            {current.title}
          </p>
          <button
            type="button"
            onClick={() => current.artist_id && onOpenArtist?.(current.artist_id)}
            className="mt-1 text-body text-subdued active:text-content"
          >
            {isSoundCloudId(current.id) ? <SoundCloudBadge className="mr-1.5" /> : null}
            <ExplicitBadge explicit={current.explicit} className="mr-1" />
            {current.artist}
          </button>
        </div>

        <div className="viz-np__controls">
          {isRemote && remoteName ? (
            <RemoteBanner
              name={remoteName}
              kind={remoteKind}
              stale={remoteStale}
              unresponsive={remoteUnresponsive}
              onPlayHere={playHere}
              variant="inline"
              className="w-full"
            />
          ) : null}
          <div className="w-full space-y-1.5">
            <Slider
              value={Math.min(elapsed, duration || 0)}
              max={total}
              label="Seek"
              commitOnRelease
              tone={isRemote ? 'audra' : 'neutral'}
              onChange={seek}
            />
            <div className="flex justify-between text-caption tabular-nums text-subdued">
              <span>{formatTime(elapsed)}</span>
              <span>{formatTime(total)}</span>
            </div>
          </div>

          <div className="flex w-full items-center justify-between">
            <IconButton label="Shuffle" className="h-11 w-11">
              <Shuffle size={22} />
            </IconButton>
            <IconButton label="Previous" onClick={prev} className="h-11 w-11">
              <SkipBack size={28} fill="currentColor" strokeWidth={0} />
            </IconButton>
            <PlayButton
              label={isPlaying ? 'Pause' : 'Play'}
              playing={isPlaying}
              size={64}
              onClick={toggle}
            />
            <IconButton label="Next" onClick={next} className="h-11 w-11">
              <SkipForward size={28} fill="currentColor" strokeWidth={0} />
            </IconButton>
            <IconButton label="Repeat" className="h-11 w-11">
              <Repeat size={22} />
            </IconButton>
          </div>

          <div className="flex w-full items-center justify-between gap-4">
            <IconButton
              label={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
              active={liked}
              onClick={() => void toggleLike(current)}
              className="h-11 w-11"
            >
              <Heart
                size={24}
                fill={liked ? 'currentColor' : 'none'}
                className={liked ? 'text-audra' : ''}
              />
            </IconButton>
            <IconButton
              label={isRemote ? `Playing on ${remoteName}` : 'Connect to a device'}
              active={devicesOpen || isRemote}
              onClick={() => setDevicesOpen(true)}
              className={cn('relative h-11 w-11', isRemote && 'text-audra')}
            >
              <Laptop2 size={22} />
              {peersOnline && !isRemote ? <span className="device-pip" aria-hidden /> : null}
            </IconButton>
            <IconButton
              label={showLyrics ? 'Hide lyrics' : 'Show lyrics'}
              active={showLyrics}
              onClick={() => setShowLyrics((v) => !v)}
              className="h-11 w-11"
            >
              <Mic2 size={22} />
            </IconButton>
            <IconButton
              label="Wrong version? Pick another recording"
              onClick={() => openVersionPicker(current)}
              className="h-11 w-11"
            >
              <ListVideo size={22} />
            </IconButton>
            <IconButton
              label="Queue"
              active={queueOpen}
              onClick={() => setQueueOpen(true)}
              className="h-11 w-11"
            >
              <ListMusic size={22} />
            </IconButton>
          </div>
        </div>
      </div>

      {/* Immersive escape hatch: a clear, thumb-reachable affordance back to the
          player. The faded thumbnail alone wasn't discoverable — users tapped
          the art by accident and couldn't tell how to return to the controls.
          Only interactive while immersive; CSS fades it with the rest. */}
      <button
        type="button"
        onClick={toggleImmersive}
        aria-hidden={!immersive}
        tabIndex={immersive ? 0 : -1}
        className="viz-np__resume"
      >
        <ChevronUp size={18} strokeWidth={2.5} />
        Back to player
      </button>

      <DevicePicker open={devicesOpen} onClose={() => setDevicesOpen(false)} />
      <QueueSheet open={queueOpen} onClose={() => setQueueOpen(false)} />
    </div>
  )
}
