import { SoundCloudBadge } from '@/components/ui/SoundCloudBadge'
import { isSoundCloudId } from '@/lib/catalogSource'
import {
  Heart,
  Laptop2,
  ListMusic,
  ListVideo,
  Loader2,
  Maximize2,
  Mic2,
  PanelRight,
  PictureInPicture2,
  Repeat,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { useRef, useState } from 'react'
import { cn } from '@/lib/cn'
import { usePlayer } from '@/contexts/PlayerContext'
import { useLibrary } from '@/contexts/LibraryContext'
import { CoverArt } from '@/components/ui/CoverArt'
import { IconButton } from '@/components/ui/IconButton'
import { PlayButton } from '@/components/ui/PlayButton'
import { Slider } from '@/components/ui/Slider'
import { useAudioPulse } from '@/lib/audio/pulse'
import { useLiquidGlass } from '@/lib/glass/useLiquidGlass'
import { useGlassSurface } from '@/lib/glass/lens/useGlassSurface'
import { formatTime } from '@/lib/time'
import { trackCover } from '@/lib/trackCover'
import { ExplicitBadge } from '@/components/ui/ExplicitBadge'
import { DevicePicker } from '@/components/player/DevicePicker'
import { RemoteBanner } from '@/components/player/RemoteBanner'
import { useDevices } from '@/contexts/DeviceContext'
import { usePlayback } from '@/hooks/usePlayback'

interface PlayerBarProps {
  onOpenArtist?: (id: string) => void
  onTogglePanel?: () => void
  panelOpen?: boolean
  showPanelToggle?: boolean
  onOpenFullscreen?: () => void
  /** Show the queue: the side panel's Queue tab, or a sheet where there is no panel. */
  onOpenQueue?: () => void
  queueOpen?: boolean
}

/** Bottom player bar: track info | transport + progress | extras + volume. */
export function PlayerBar({
  onOpenArtist,
  onTogglePanel,
  panelOpen = true,
  showPanelToggle = false,
  onOpenFullscreen,
  onOpenQueue,
  queueOpen = false,
}: PlayerBarProps) {
  const { openVersionPicker } = usePlayer()
  // Every transport control below acts on wherever the music actually is —
  // this device, or the one it was handed to.
  const {
    track: current,
    isPlaying,
    loading,
    elapsed,
    duration,
    volume,
    toggle,
    next,
    prev,
    seek,
    setVolume,
    isRemote,
    remoteName,
    remoteKind,
    remoteStale,
    remoteUnresponsive,
    playHere,
  } = usePlayback()
  const { isLiked, toggleLike } = useLibrary()
  const { others } = useDevices()
  const [devicesOpen, setDevicesOpen] = useState(false)
  // A green pip on the icon when another session is live — the only hint that
  // handoff is even possible, so it has to be visible without being loud.
  const peersOnline = others.some((d) => d.online)

  // Reactive only once a visualizer has run: this reads the shared frame bus,
  // which stays empty until the lazy engine chunk loads. No frames means the
  // custom properties are simply never set and the bar renders exactly as
  // before — restraint here is the point, it should read as polish, not decor.
  const barRef = useRef<HTMLElement>(null)
  useAudioPulse(barRef)
  // Small surface, so the extra two displacement passes for chromatic
  // aberration are affordable here in a way they are not on a full panel.
  useLiquidGlass(barRef, { radius: 14, bezel: 22, thickness: 16, blur: 7, chromatic: true })
  useGlassSurface(barRef, { bezel: 16, thickness: 12 })

  const liked = current ? isLiked(current.id) : false
  const VolumeIcon = volume === 0 ? VolumeX : volume < 50 ? Volume1 : Volume2

  return (
    <footer
      ref={barRef}
      /* Floating overlay, mirroring the top bar: the main panel runs beneath it
         so scrolling content feeds the refraction instead of it sampling a
         static backdrop. */
      className="player-bar glass glass-bar absolute inset-x-1.5 bottom-1.5 z-30 grid h-player grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 rounded-[14px] px-2 sm:inset-x-2 sm:bottom-2 sm:gap-4 sm:px-4"
    >
      {/* Left: now-playing track */}
      <div className="flex min-w-0 items-center gap-2 sm:gap-3">
        {current ? (
          <>
            <CoverArt
              src={trackCover(current)}
              alt={current.title}
              seed={current.id}
              className="h-12 w-12 sm:h-14 sm:w-14"
            />
            <div className="min-w-0">
              <p className="line-clamp-1 text-label font-medium text-content">
                {current.title}
              </p>
              <button
                type="button"
                onClick={() => current.artist_id && onOpenArtist?.(current.artist_id)}
                className="line-clamp-1 text-caption text-subdued transition-colors hover:text-content hover:underline"
              >
                {isSoundCloudId(current.id) ? <SoundCloudBadge variant="icon" className="mr-1.5" /> : null}
                <ExplicitBadge explicit={current.explicit} className="mr-1" />
                {current.artist}
              </button>
            </div>
            <IconButton
              label={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
              active={liked}
              onClick={() => void toggleLike(current)}
              className="ml-1 hidden h-8 w-8 sm:flex"
            >
              <Heart
                size={18}
                fill={liked ? 'currentColor' : 'none'}
                className={liked ? 'text-audra' : ''}
              />
            </IconButton>
          </>
        ) : (
          <p className="text-label text-muted">Select a song to play</p>
        )}
      </div>

      {/* Center: transport + progress */}
      <div className="flex w-[min(40vw,722px)] flex-col items-center gap-1 sm:gap-2">
        <div className="flex items-center gap-3 sm:gap-5">
          <IconButton label="Shuffle" className="hidden h-8 w-8 sm:flex">
            <Shuffle size={18} />
          </IconButton>
          <IconButton label="Previous" onClick={prev} className="h-8 w-8">
            <SkipBack size={18} fill="currentColor" strokeWidth={0} className="sm:size-5" />
          </IconButton>
          {loading ? (
            <div className="flex h-9 w-9 items-center justify-center rounded-pill bg-content text-base">
              <Loader2 size={18} className="animate-spin" />
            </div>
          ) : (
            <PlayButton
              label={isPlaying ? 'Pause' : 'Play'}
              playing={isPlaying}
              size={36}
              onClick={toggle}
              className="bg-content text-base hover:scale-105 hover:bg-content"
            />
          )}
          <IconButton label="Next" onClick={next} className="h-8 w-8">
            <SkipForward size={18} fill="currentColor" strokeWidth={0} className="sm:size-5" />
          </IconButton>
          <IconButton label="Repeat" className="hidden h-8 w-8 sm:flex">
            <Repeat size={18} />
          </IconButton>
        </div>
        <div className="hidden w-full items-center gap-2 sm:flex">
          <span className="w-10 text-right text-caption tabular-nums text-subdued">
            {formatTime(elapsed)}
          </span>
          <Slider
            value={Math.min(elapsed, duration || 0)}
            max={duration || current?.duration || 1}
            label="Seek"
            commitOnRelease
            tone={isRemote ? 'audra' : 'neutral'}
            onChange={seek}
            className="flex-1"
          />
          <span className="w-10 text-caption tabular-nums text-subdued">
            {formatTime(duration || current?.duration || 0)}
          </span>
        </div>
      </div>

      {/* Right: extras + volume */}
      <div className="flex items-center justify-end gap-1 sm:gap-3">
        {showPanelToggle ? (
          <IconButton
            label={panelOpen ? 'Close now playing panel' : 'Open now playing panel'}
            onClick={onTogglePanel}
            active={panelOpen}
            className="hidden h-8 w-8 lg:flex"
          >
            <PanelRight size={16} />
          </IconButton>
        ) : null}
        <IconButton
          label={queueOpen ? 'Hide queue' : 'Queue'}
          active={queueOpen}
          onClick={onOpenQueue}
          className="hidden h-8 w-8 sm:flex"
        >
          <ListMusic size={17} />
        </IconButton>
        <IconButton label="Now playing view" className="hidden h-8 w-8 xl:flex">
          <Mic2 size={16} />
        </IconButton>
        {/* Version picker sits with the other player tools, where the mobile
            Now Playing screen also keeps it (beside Lyrics). Shown from sm up,
            exactly as it was beside the title. */}
        <IconButton
          label="Wrong version? Pick another recording"
          onClick={() => current && openVersionPicker(current)}
          className="hidden h-8 w-8 sm:flex"
        >
          <ListVideo size={17} />
        </IconButton>
        <IconButton
          label={isRemote ? `Playing on ${remoteName}` : 'Connect to a device'}
          active={devicesOpen || isRemote}
          onClick={() => setDevicesOpen(true)}
          className={cn(
            'relative hidden h-8 w-8 lg:flex',
            isRemote && 'text-audra',
          )}
        >
          <Laptop2 size={16} />
          {peersOnline && !isRemote ? <span className="device-pip" aria-hidden /> : null}
        </IconButton>
        <div className="hidden items-center gap-2 md:flex [@media(pointer:coarse)]:!hidden">
          <IconButton
            label={volume === 0 ? 'Unmute' : 'Mute'}
            onClick={() => setVolume(volume === 0 ? 70 : 0)}
            className="h-8 w-8"
          >
            <VolumeIcon size={16} />
          </IconButton>
          <Slider
            value={volume}
            max={100}
            label="Volume"
        tone="audra"
            onChange={setVolume}
            className="w-24"
          />
        </div>
        <IconButton label="Open Miniplayer" className="hidden h-8 w-8 xl:flex">
          <PictureInPicture2 size={16} />
        </IconButton>
        <IconButton
          label="Full screen visualizer"
          onClick={onOpenFullscreen}
          /* Promoted from xl to lg: this button used to be inert decoration,
             and laptop widths should reach a real feature. */
          className="hidden h-8 w-8 lg:flex"
        >
          <Maximize2 size={16} />
        </IconButton>
      </div>
      {isRemote && remoteName ? (
        <RemoteBanner
          name={remoteName}
          kind={remoteKind}
          stale={remoteStale}
              unresponsive={remoteUnresponsive}
          onPlayHere={playHere}
        />
      ) : null}
      <DevicePicker open={devicesOpen} onClose={() => setDevicesOpen(false)} />
    </footer>
  )
}
