import { useMemo } from 'react'
import { cn } from '@/lib/cn'
// Import the seed module directly, not the barrel: pulling from `palette.ts`
// here would put the whole artwork extractor in the main bundle.
import { paletteGradient, seededPalette } from './paletteSeed'

interface VisualizerFallbackProps {
  /** Track id or any stable string — keeps the gradient consistent per track. */
  seed?: string | null
  className?: string
  /** Breathe slowly. Suppressed under prefers-reduced-motion by the CSS below. */
  animated?: boolean
}

/**
 * The bottom rung of the capability ladder, and the error boundary's landing
 * pad.
 *
 * This is not a "sorry, something broke" state — it is a deliberate album-tinted
 * ambient backdrop. A user whose device cannot run WebGL2, or who hit a scene
 * bug, should see something that looks intentional, not an empty black panel
 * that reads as a loading failure.
 */
export function VisualizerFallback({ seed, className, animated = true }: VisualizerFallbackProps) {
  const gradient = useMemo(() => paletteGradient(seededPalette(seed ?? 'audra')), [seed])

  return (
    <div
      aria-hidden
      className={cn('viz-fallback absolute inset-0', animated && 'viz-fallback--breathe', className)}
      style={{ backgroundImage: gradient }}
    />
  )
}
