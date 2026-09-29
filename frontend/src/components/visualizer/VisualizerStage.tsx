/**
 * The visualizer's heavy component and the entry point of the lazy chunk.
 *
 * Importing this file pulls in the DSP stack, the WebGL renderer and every
 * scene. Nothing in the app shell may import it directly — go through
 * `Visualizer.tsx`, which wraps it in `React.lazy`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { usePlayer } from '@/contexts/PlayerContext'
import { useAudioEngine, useAudioFrames } from '@/lib/audio/react'
import { cn } from '@/lib/cn'
import { trackCover } from '@/lib/trackCover'
import { extractPalette, PaletteBlender, seededPalette } from './palette'
import { AdaptiveQuality, prefersReducedMotion, qualitySettings, resolveTier } from './quality'
import { createRenderer, type VisualizerRenderer } from './renderer'
import { VisualizerFallback } from './VisualizerFallback'
import type { QualityPreference, QualityTier, SurfaceKind } from './types'

export interface VisualizerStats {
  fps: number
  renderMs: number
  renderer: string
  tier: QualityTier
  /** False when the engine is synthesising because the analyser gave nothing. */
  measuring: boolean
  bpm: number
}

export interface VisualizerStageProps {
  surface: SurfaceKind
  sceneId: string
  quality: QualityPreference
  className?: string
  /** Extra dimming applied over the canvas so UI text stays legible. */
  scrim?: boolean
  onStats?: (stats: VisualizerStats) => void
}

/** How many consecutive render throws before we give up and show the gradient. */
const FAILURE_LIMIT = 3

export default function VisualizerStage({
  surface,
  sceneId,
  quality,
  className,
  scrim = false,
  onStats,
}: VisualizerStageProps) {
  const { audioElementRef, current } = usePlayer()

  const containerRef = useRef<HTMLDivElement>(null)
  const rendererRef = useRef<VisualizerRenderer | null>(null)
  const blenderRef = useRef<PaletteBlender | null>(null)
  const adaptiveRef = useRef<AdaptiveQuality | null>(null)

  const visibleRef = useRef(true)
  const failuresRef = useRef(0)
  const failedRef = useRef(false)
  const fpsRef = useRef(60)
  const statsClockRef = useRef(0)

  const [failed, setFailed] = useState(false)
  const [tier, setTier] = useState<QualityTier>(() => resolveTier(quality))
  const tierRef = useRef(tier)
  const sceneIdRef = useRef(sceneId)
  const surfaceRef = useRef(surface)
  surfaceRef.current = surface

  const trackId = current?.id ?? null
  const artUrl = current ? trackCover(current) : null

  // The audio element is created in a PlayerProvider effect. Every visualizer
  // surface opens from a user gesture long after that, so it is normally
  // already there — but poll briefly rather than assuming, and rather than
  // pushing the element into React state and re-rendering the whole player tree.
  const [audioElement, setAudioElement] = useState<HTMLAudioElement | null>(
    () => audioElementRef.current,
  )
  useEffect(() => {
    if (audioElement) return
    let raf = 0
    const check = () => {
      if (audioElementRef.current) setAudioElement(audioElementRef.current)
      else raf = requestAnimationFrame(check)
    }
    check()
    return () => {
      if (raf) cancelAnimationFrame(raf)
    }
  }, [audioElement, audioElementRef])

  const engine = useAudioEngine(audioElement)

  if (!blenderRef.current) {
    blenderRef.current = new PaletteBlender(seededPalette(trackId ?? 'audra'))
  }
  if (!adaptiveRef.current) {
    adaptiveRef.current = new AdaptiveQuality(resolveTier(quality))
  }

  // --- Renderer lifecycle ---------------------------------------------------
  const handleContextLost = useCallback(() => {
    console.warn('[audra/visualizer] WebGL context lost')
    failedRef.current = true
    setFailed(true)
  }, [])

  useEffect(() => {
    const container = containerRef.current
    if (!container || failedRef.current) return

    // The effect owns the canvas element, deliberately. A canvas is married to
    // its first context for the life of the node: once dispose() has called
    // loseContext(), any re-run of this effect against the same node (React
    // StrictMode re-mounts effects on the same DOM in dev) gets that same dead
    // context back, every shader compile fails, and the stage silently falls
    // back to the gradient. A fresh node per mount makes that impossible — and
    // it is also what lets the Canvas2D retry below work at all, since a canvas
    // that has ever held a WebGL context can never hand out a 2D one.
    const makeCanvas = (): HTMLCanvasElement => {
      const node = document.createElement('canvas')
      node.setAttribute('aria-hidden', 'true')
      node.className = 'absolute inset-0 block h-full w-full'
      // Behind the scrim, which is rendered as a later sibling.
      container.prepend(node)
      return node
    }

    const reducedMotion = prefersReducedMotion()
    const rendererOptions = {
      quality: qualitySettings(tierRef.current),
      surface: surfaceRef.current,
      reducedMotion,
      sceneId: sceneIdRef.current,
      onContextLost: handleContextLost,
    }

    let canvas = makeCanvas()
    let renderer: VisualizerRenderer | null = null
    try {
      renderer = createRenderer(canvas, rendererOptions)
    } catch (error) {
      console.error('[audra/visualizer] renderer creation failed', error)
    }

    if (!renderer) {
      // WebGL2 initialised and then failed — that canvas is poisoned. Walk the
      // ladder down on a fresh node.
      canvas.remove()
      canvas = makeCanvas()
      try {
        renderer = createRenderer(canvas, { ...rendererOptions, forceCanvas2D: true })
      } catch (error) {
        console.error('[audra/visualizer] canvas2d fallback failed', error)
      }
    }

    if (!renderer) {
      canvas.remove()
      setFailed(true)
      return
    }
    rendererRef.current = renderer

    const applySize = () => {
      const rect = container.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) renderer.resize(rect.width, rect.height)
    }
    applySize()

    const resizeObserver = new ResizeObserver(applySize)
    resizeObserver.observe(container)

    // Stop rendering when scrolled out of view. Surfaces that unmount (the
    // mobile now-playing screen) are covered by cleanup; this covers the ones
    // that stay mounted, like the desktop panel.
    const intersectionObserver = new IntersectionObserver(
      ([entry]) => {
        visibleRef.current = entry.isIntersecting
      },
      { threshold: 0.01 },
    )
    intersectionObserver.observe(container)

    return () => {
      resizeObserver.disconnect()
      intersectionObserver.disconnect()
      rendererRef.current = null
      renderer.dispose()
      canvas.remove()
    }
    // Surface is captured through a ref so switching it does not rebuild the
    // GPU context; scene and quality have their own effects below.
  }, [handleContextLost])

  useEffect(() => {
    sceneIdRef.current = sceneId
    rendererRef.current?.setScene(sceneId)
  }, [sceneId])

  useEffect(() => {
    const ceiling = resolveTier(quality)
    adaptiveRef.current?.setCeiling(ceiling)
    setTier(ceiling)
  }, [quality])

  useEffect(() => {
    tierRef.current = tier
    rendererRef.current?.setQuality(qualitySettings(tier))
  }, [tier])

  // --- Palette --------------------------------------------------------------
  useEffect(() => {
    const blender = blenderRef.current
    if (!blender) return
    let cancelled = false

    // Set the seeded palette first so the colour field starts moving toward the
    // new track immediately, then refine once the artwork resolves. The blender
    // makes both transitions a fade rather than a cut.
    blender.setTarget(seededPalette(trackId ?? 'audra'))
    if (!artUrl) return

    void extractPalette(artUrl, trackId ?? 'audra').then((palette) => {
      if (!cancelled) blender.setTarget(palette)
    })

    return () => {
      cancelled = true
    }
  }, [artUrl, trackId])

  useEffect(() => {
    engine?.notifyTrackChange()
  }, [engine, trackId])

  // --- Render loop ----------------------------------------------------------
  useAudioFrames(engine, (frame) => {
    const renderer = rendererRef.current
    const blender = blenderRef.current
    if (!renderer || !blender || failedRef.current || !visibleRef.current) return

    const palette = blender.step(frame.dt, 0.9)

    try {
      renderer.render(frame, palette)
      failuresRef.current = 0
    } catch (error) {
      failuresRef.current += 1
      if (failuresRef.current >= FAILURE_LIMIT) {
        // A throw inside requestAnimationFrame never reaches a React error
        // boundary, so the fallback has to be triggered from here.
        console.error('[audra/visualizer] render loop failing, falling back', error)
        failedRef.current = true
        setFailed(true)
      }
      return
    }

    // Achieved frame interval is the honest health metric: if the GPU cannot
    // keep up, rAF callbacks space out regardless of how little CPU we used.
    fpsRef.current += (1 / Math.max(frame.dt, 1e-4) - fpsRef.current) * 0.05

    const adaptive = adaptiveRef.current
    if (adaptive && quality === 'auto') {
      const next = adaptive.sample(frame.dt * 1000, frame.dt)
      if (next !== tierRef.current) {
        tierRef.current = next
        setTier(next)
      }
    }

    if (onStats) {
      statsClockRef.current += frame.dt
      if (statsClockRef.current >= 0.5) {
        statsClockRef.current = 0
        onStats({
          fps: Math.round(fpsRef.current),
          renderMs: Math.round(renderer.lastRenderMs * 100) / 100,
          renderer: renderer.kind,
          tier: tierRef.current,
          measuring: !frame.synthetic,
          bpm: Math.round(frame.bpm),
        })
      }
    }
  })

  if (failed) {
    return <VisualizerFallback seed={trackId} className={className} />
  }

  return (
    <div ref={containerRef} className={cn('absolute inset-0 overflow-hidden', className)}>
      {scrim ? <div aria-hidden className="viz-scrim absolute inset-0" /> : null}
    </div>
  )
}
