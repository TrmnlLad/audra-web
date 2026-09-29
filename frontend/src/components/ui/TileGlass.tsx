import { useMemo, useRef, type CSSProperties } from 'react'
import { useArtPalette } from '@/hooks/useArtPalette'
import { useGlassSurface } from '@/lib/glass/lens/useGlassSurface'
import { cssTriplet, legibleTint } from '@/lib/glass/tint'

interface TileGlassProps {
  /** The tile's own art — its colours, not the playing track's. */
  src: string | null | undefined
  seed: string
}

/**
 * Liquid glass behind a tile's text, tinted by that tile's own cover.
 *
 * Three layers inside one isolated box, bottom to top:
 *  1. The tint: the art's primary colour bleeding out of the cover's edge into
 *     its secondary, over a blurred, saturated backdrop. Clamped by
 *     `legibleTint` so bold white text always clears 4.5:1.
 *  2. The liquid: a soft blob of the art's accent that drifts through the glass
 *     while the tile is hovered or playing — transform-only, so it costs the
 *     compositor, not the main thread.
 *  3. The optics: the WebGL surface pass (bevel, rim, specular, Fresnel), its
 *     reflections tinted by this cover rather than the ambient wash.
 *
 * Absolutely positioned at z-index -1 inside the tile's own stacking context,
 * so it sits under the art and the title without changing the tile's layout.
 */
export function TileGlass({ src, seed }: TileGlassProps) {
  const ref = useRef<HTMLSpanElement>(null)
  const palette = useArtPalette(src, seed)

  const tint = useMemo(() => {
    if (!palette) return null
    return {
      a: legibleTint(palette.primary),
      b: legibleTint(palette.secondary),
      c: legibleTint(palette.accent, 0.42),
      env: palette.primary,
    }
  }, [palette])

  useGlassSurface(ref, {
    bezel: 12,
    thickness: 9,
    strength: 0.9,
    env: tint?.env ?? null,
    disabled: !tint,
  })

  const style = tint
    ? ({
        '--tg-a': cssTriplet(tint.a),
        '--tg-b': cssTriplet(tint.b),
        '--tg-c': cssTriplet(tint.c),
      } as CSSProperties)
    : undefined

  return (
    <span
      ref={ref}
      aria-hidden
      className={tint ? 'tile-glass tile-glass--ready' : 'tile-glass'}
      style={style}
    >
      <span className="tile-glass__tint" />
      <span className="tile-glass__liquid" />
    </span>
  )
}
