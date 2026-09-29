import { useEffect, useState } from 'react'
import { extractPalette } from '@/components/visualizer/palette'
import type { Palette } from '@/components/visualizer/types'

/**
 * The palette of one piece of art — not the playing track's.
 *
 * Shares the extractor (and its cache) with AmbientBackdrop, so a cover that
 * is also playing is decoded once. Null until ready; the caller renders its
 * neutral look meanwhile rather than flashing a seeded guess.
 */
export function useArtPalette(url: string | null | undefined, seed: string): Palette | null {
  const [palette, setPalette] = useState<Palette | null>(null)
  useEffect(() => {
    let cancelled = false
    setPalette(null)
    void extractPalette(url, seed).then((p) => {
      if (!cancelled) setPalette(p)
    })
    return () => {
      cancelled = true
    }
  }, [url, seed])
  return palette
}
