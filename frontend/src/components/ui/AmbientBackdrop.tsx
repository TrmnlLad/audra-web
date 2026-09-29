import { useEffect, useMemo, useState } from 'react'
import { extractPalette, seededPalette } from '@/components/visualizer/palette'
import type { Palette, RGB } from '@/components/visualizer/types'
import { trackCover } from '@/lib/trackCover'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { relativeLuminance, setGlassEnv } from '@/lib/glass/light'

/**
 * Colour pools built from the *extracted* artwork palette.
 *
 * This layer is what carries the song's colour on small screens. The blurred
 * artwork above it does that job on desktop, but blur strength is relative to
 * viewport — the same image that leaves distinct colour pools on a 1500px
 * display averages to a single flat tone on a 390px phone, and a light cover
 * averages to white. The extracted palette has already had its saturation
 * boosted and its darks lifted, so these pools stay vivid no matter what the
 * blur does to the picture itself.
 */
function ambientGradient(palette: Palette): string {
  const css = (c: RGB, a: number): string =>
    `rgba(${Math.round(c[0] * 255)}, ${Math.round(c[1] * 255)}, ${Math.round(c[2] * 255)}, ${a})`
  return [
    `radial-gradient(95% 75% at 18% 10%, ${css(palette.primary, 0.85)} 0%, transparent 64%)`,
    `radial-gradient(85% 65% at 84% 26%, ${css(palette.accent, 0.6)} 0%, transparent 62%)`,
    `radial-gradient(110% 85% at 55% 96%, ${css(palette.secondary, 0.72)} 0%, transparent 66%)`,
  ].join(', ')
}

/**
 * Album-derived ambient wash behind the entire app.
 *
 * This exists to make the glass chrome mean something. `backdrop-filter` blurs
 * whatever is *behind* an element, and the shell's bars and panels are flex
 * siblings of the content rather than overlaying it — so without this they
 * would be blurring flat black, and the whole effect would read as "slightly
 * transparent" rather than as glass.
 *
 * Two layers carry the colour: the artwork itself, blurred and dimmed, and a
 * palette-derived gradient beneath it (see above for why both are needed).
 * A seeded gradient stands in before extraction resolves or when nothing is
 * playing, so there is always colour.
 *
 * Cost is near zero at rest: the expensive blur is recomputed only when the
 * track changes, and the idle drift animates `transform` alone, which the
 * compositor handles without re-filtering.
 */
export function AmbientBackdrop() {
  const { track: current } = usePlaybackSurface()
  const cover = current ? trackCover(current) : null
  const seed = current?.id ?? 'audra'

  const [extracted, setExtracted] = useState<Palette | null>(null)
  useEffect(() => {
    let cancelled = false
    setExtracted(null)
    if (!cover) return
    // Cached per URL inside extractPalette, so track changes back and forth
    // do not refetch.
    void extractPalette(cover, seed).then((palette) => {
      if (!cancelled) setExtracted(palette)
    })
    return () => {
      cancelled = true
    }
  }, [cover, seed])

  const palette = useMemo(() => extracted ?? seededPalette(seed), [extracted, seed])
  const gradient = useMemo(() => ambientGradient(palette), [palette])

  // Adaptive tone. Apple's glass reads what is behind it and dims more over
  // bright content; the wash is what sits behind every bar and panel, so its
  // brightness is published once and each surface's tint scales with it.
  // Weighted like the wash itself: primary dominates, accent is a highlight.
  useEffect(() => {
    const lum = (c: RGB) => relativeLuminance(c[0], c[1], c[2])
    const luma = lum(palette.primary) * 0.5 + lum(palette.secondary) * 0.3 + lum(palette.accent) * 0.2
    document.documentElement.style.setProperty(
      '--ambient-luma',
      Math.min(1, Math.max(0, luma)).toFixed(3),
    )
    // The shader glass reflects the wash at grazing angles.
    const mix = (i: number) => palette.primary[i] * 0.6 + palette.accent[i] * 0.4
    setGlassEnv(mix(0), mix(1), mix(2))
  }, [palette])

  return (
    <div className="ambient" aria-hidden>
      <div className="ambient__wash" style={{ backgroundImage: gradient }} />
      {cover ? (
        // Keyed on the URL so each track's art gets its own fade-in rather than
        // swapping abruptly under the blur.
        <img key={cover} src={cover} alt="" className="ambient__art" />
      ) : null}
      <div className="ambient__scrim" />
    </div>
  )
}
