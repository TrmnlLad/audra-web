/**
 * Public entry point for every visualizer surface.
 *
 * Two things happen here and both matter:
 *
 *  1. **Lazy loading.** The renderer, the scenes and the whole DSP stack sit
 *     behind `React.lazy`, so a session that never opens a visualizer downloads
 *     none of it. The app ships one un-split chunk otherwise, and this feature
 *     must not grow it.
 *
 *  2. **Containment.** Everything is wrapped in the error boundary before it is
 *     wrapped in anything else. See VisualizerBoundary for why that is a
 *     playback-correctness requirement rather than a nicety.
 */

import { lazy, Suspense } from 'react'
import { VisualizerBoundary } from './VisualizerBoundary'
import { VisualizerFallback } from './VisualizerFallback'
import { useVisualizerSettings } from './settings'
import type { VisualizerStats } from './VisualizerStage'
import type { SurfaceKind } from './types'

const VisualizerStage = lazy(() => import('./VisualizerStage'))

export interface VisualizerProps {
  surface: SurfaceKind
  /** Stable per-track string — keeps the fallback gradient consistent. */
  seed?: string | null
  className?: string
  /** Dim the canvas so overlaid controls stay legible. */
  scrim?: boolean
  /** Must be stable (useCallback) — it is called from the render loop. */
  onStats?: (stats: VisualizerStats) => void
}

export function Visualizer({ surface, seed, className, scrim, onStats }: VisualizerProps) {
  const settings = useVisualizerSettings()
  // Desktop and mobile keep independent scene choices: the panel/fullscreen
  // surfaces suit the plate, the phone's tall canvas suits the ribbon.
  const sceneId = surface === 'mobile' ? settings.sceneId : settings.sceneIdDesktop

  if (!settings.enabled) {
    return <VisualizerFallback seed={seed} className={className} />
  }

  return (
    <VisualizerBoundary seed={seed} className={className}>
      <Suspense fallback={<VisualizerFallback seed={seed} className={className} />}>
        <VisualizerStage
          surface={surface}
          sceneId={sceneId}
          quality={settings.quality}
          className={className}
          scrim={scrim}
          onStats={onStats}
        />
      </Suspense>
    </VisualizerBoundary>
  )
}

export type { VisualizerStats }
