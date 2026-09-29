import { Component, type ErrorInfo, type ReactNode } from 'react'
import { VisualizerFallback } from './VisualizerFallback'

interface VisualizerBoundaryProps {
  children: ReactNode
  seed?: string | null
  className?: string
}

interface VisualizerBoundaryState {
  failed: boolean
}

/**
 * Mandatory containment for the visualizer.
 *
 * This app has no other error boundary anywhere, and the single
 * `HTMLAudioElement` lives inside `PlayerProvider`. An unhandled render error
 * anywhere below the provider unmounts it, destroys the element, and stops
 * playback — so a bug in a shader wrapper or a scene component would not just
 * break the visuals, it would cut the music off mid-track.
 *
 * Everything visual is therefore wrapped here and fails closed to a static
 * gradient. Errors thrown from inside the render loop are a separate path:
 * those happen in a requestAnimationFrame callback, which React boundaries
 * cannot see, so `VisualizerStage` catches them itself and unmounts the canvas.
 */
export class VisualizerBoundary extends Component<
  VisualizerBoundaryProps,
  VisualizerBoundaryState
> {
  state: VisualizerBoundaryState = { failed: false }

  static getDerivedStateFromError(): VisualizerBoundaryState {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[audra/visualizer] scene crashed, falling back to gradient', error, info)
  }

  render(): ReactNode {
    if (this.state.failed) {
      return <VisualizerFallback seed={this.props.seed} className={this.props.className} />
    }
    return this.props.children
  }
}
