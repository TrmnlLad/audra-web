import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Heart,
  Minimize2,
  Repeat,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { useLibrary } from '@/contexts/LibraryContext'
import { usePlayback } from '@/hooks/usePlayback'
import { CoverArt } from '@/components/ui/CoverArt'
import { IconButton } from '@/components/ui/IconButton'
import { PlayButton } from '@/components/ui/PlayButton'
import { Slider } from '@/components/ui/Slider'
import { cn } from '@/lib/cn'
import { formatTime } from '@/lib/time'
import { trackCover } from '@/lib/trackCover'
import { useAudioPulse } from '@/lib/audio/pulse'
import { Visualizer } from './Visualizer'
import { SceneSwitcher } from './SceneSwitcher'
import { VisualizerSettingsMenu } from './VisualizerSettingsMenu'
import { useVisualizerSettings } from './settings'
import type { VisualizerStats } from './VisualizerStage'

interface FullscreenVisualizerProps {
  onClose: () => void
}

/** Chrome hides after this long without pointer or keyboard activity. */
const IDLE_MS = 2800

/**
 * The desktop hero surface: a full-viewport visualizer with auto-hiding chrome.
 *
 * Composition note — the album art sits bottom-left rather than centred. Every
 * scene here is radially organised around the middle of the screen, and parking
 * a 300px square on top of the most interesting part of the simulation wastes
 * the whole thing. Bottom-left reads as a "now playing" credit and leaves the
 * centre to the physics.
 */
export function FullscreenVisualizer({ onClose }: FullscreenVisualizerProps) {
  const {
    track: current,
    isPlaying,
    elapsed,
    duration,
    volume,
    toggle,
    next,
    prev,
    seek,
    setVolume,
  } = usePlayback()
  const { isLiked, toggleLike } = useLibrary()
  const { showStats } = useVisualizerSettings()

  const [chromeVisible, setChromeVisible] = useState(true)
  const [stats, setStats] = useState<VisualizerStats | null>(null)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const artRef = useRef<HTMLDivElement>(null)

  useAudioPulse(artRef)

  const wake = useCallback(() => {
    setChromeVisible(true)
    if (idleTimer.current) clearTimeout(idleTimer.current)
    idleTimer.current = setTimeout(() => setChromeVisible(false), IDLE_MS)
  }, [])

  useEffect(() => {
    wake()
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current)
    }
  }, [wake])

  // Try for real fullscreen, but never depend on it: the overlay covers the
  // viewport either way, and requestFullscreen rejects outside a user gesture
  // or when the browser is configured to refuse it.
  useEffect(() => {
    const element = document.documentElement
    let entered = false
    if (!document.fullscreenElement) {
      void element
        .requestFullscreen?.()
        .then(() => {
          entered = true
        })
        .catch(() => undefined)
    }
    return () => {
      if (entered && document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => undefined)
      }
    }
  }, [])

  // Leaving fullscreen natively (Esc, F11, the macOS traffic lights) should
  // close the overlay too, or the user is left in a state they cannot escape.
  useEffect(() => {
    const onChange = () => {
      if (!document.fullscreenElement) onClose()
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [onClose])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === ' ' && event.target === document.body) {
        event.preventDefault()
        toggle()
      }
      wake()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, toggle, wake])

  const liked = current ? isLiked(current.id) : false
  const VolumeIcon = volume === 0 ? VolumeX : volume < 50 ? Volume1 : Volume2
  const total = duration || current?.duration || 1

  return (
    <div
      className={cn('viz-fullscreen', !chromeVisible && 'viz-fullscreen--idle')}
      onPointerMove={wake}
      onPointerDown={wake}
      role="dialog"
      aria-modal="true"
      aria-label="Fullscreen visualizer"
    >
      <Visualizer surface="fullscreen" seed={current?.id} onStats={setStats} />

      <div className={cn('viz-chrome viz-chrome--top', !chromeVisible && 'viz-chrome--hidden')}>
        <div className="flex items-center gap-2">
          <SceneSwitcher />
        </div>
        <div className="flex items-center gap-2">
          {showStats && stats ? (
            <span className="viz-stats" role="status">
              {stats.fps} fps · {stats.renderMs} ms · {stats.renderer} · {stats.tier}
              {stats.bpm > 0 ? ` · ${stats.bpm} bpm` : ''}
              {stats.measuring ? '' : ' · synth'}
            </span>
          ) : null}
          <VisualizerSettingsMenu stats={stats} />
          <button
            type="button"
            onClick={onClose}
            aria-label="Exit fullscreen"
            className="viz-icon-btn"
          >
            <Minimize2 size={18} />
          </button>
        </div>
      </div>

      <div className={cn('viz-chrome viz-chrome--bottom', !chromeVisible && 'viz-chrome--hidden')}>
        <div className="viz-nowplaying">
          {current ? (
            <>
              <div ref={artRef} className="viz-art">
                <CoverArt
                  src={trackCover(current)}
                  alt={current.title}
                  seed={current.id}
                  className="h-full w-full rounded-card"
                />
              </div>
              <div className="min-w-0">
                <p className="truncate text-title font-bold text-content">{current.title}</p>
                <p className="truncate text-label text-subdued">{current.artist}</p>
              </div>
              <IconButton
                label={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                active={liked}
                onClick={() => void toggleLike(current)}
                className="ml-1 h-9 w-9 shrink-0"
              >
                <Heart
                  size={18}
                  fill={liked ? 'currentColor' : 'none'}
                  className={liked ? 'text-audra' : ''}
                />
              </IconButton>
            </>
          ) : (
            <p className="text-label text-muted">Nothing playing</p>
          )}
        </div>

        <div className="viz-transport">
          <div className="flex items-center gap-5">
            <IconButton label="Shuffle" className="h-9 w-9">
              <Shuffle size={18} />
            </IconButton>
            <IconButton label="Previous" onClick={prev} className="h-10 w-10">
              <SkipBack size={22} fill="currentColor" strokeWidth={0} />
            </IconButton>
            <PlayButton
              label={isPlaying ? 'Pause' : 'Play'}
              playing={isPlaying}
              size={52}
              onClick={toggle}
              className="bg-content text-base hover:scale-105 hover:bg-content"
            />
            <IconButton label="Next" onClick={next} className="h-10 w-10">
              <SkipForward size={22} fill="currentColor" strokeWidth={0} />
            </IconButton>
            <IconButton label="Repeat" className="h-9 w-9">
              <Repeat size={18} />
            </IconButton>
          </div>
          <div className="flex w-full items-center gap-3">
            <span className="w-11 text-right text-caption tabular-nums text-subdued">
              {formatTime(elapsed)}
            </span>
            <Slider
              value={Math.min(elapsed, duration || 0)}
              max={total}
              label="Seek"
              commitOnRelease
              onChange={seek}
              className="flex-1"
            />
            <span className="w-11 text-caption tabular-nums text-subdued">
              {formatTime(total)}
            </span>
          </div>
        </div>

        <div className="viz-aux [@media(pointer:coarse)]:!hidden">
          <IconButton
            label={volume === 0 ? 'Unmute' : 'Mute'}
            onClick={() => setVolume(volume === 0 ? 70 : 0)}
            className="h-9 w-9"
          >
            <VolumeIcon size={18} />
          </IconButton>
          <Slider value={volume} max={100} label="Volume"
        tone="audra" onChange={setVolume} className="w-28" />
        </div>
      </div>
    </div>
  )
}
