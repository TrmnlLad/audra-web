/**
 * The deterministic half of the palette system.
 *
 * Split out from `palette.ts` on purpose. The static fallback surface needs a
 * palette and a CSS gradient, and it is part of the always-mounted chrome —
 * whereas artwork extraction (fetch, `createImageBitmap`, colour quantisation)
 * is only ever needed by the lazy renderer. Rollup hoists any module shared
 * between an eager and a lazy chunk into the eager one, so keeping these in a
 * single file put the whole extractor in the main bundle.
 */

import type { Palette, RGB } from './types'

/** Curated fallbacks — deep, saturated, and at home against near-black chrome. */
const SEEDED: ReadonlyArray<readonly [RGB, RGB, RGB]> = [
  [[0.36, 0.22, 0.62], [0.71, 0.35, 0.85], [0.35, 0.78, 0.95]], // violet
  [[0.11, 0.62, 0.55], [0.35, 0.86, 0.72], [0.95, 0.82, 0.42]], // teal
  [[0.85, 0.42, 0.18], [0.98, 0.72, 0.32], [0.55, 0.20, 0.42]], // amber
  [[0.78, 0.18, 0.34], [0.98, 0.42, 0.48], [0.42, 0.20, 0.68]], // crimson
  [[0.18, 0.42, 0.82], [0.42, 0.72, 0.98], [0.86, 0.46, 0.82]], // cobalt
  [[0.11, 0.73, 0.33], [0.45, 0.92, 0.55], [0.20, 0.52, 0.78]], // audra green
  [[0.62, 0.24, 0.72], [0.92, 0.48, 0.72], [0.32, 0.62, 0.92]], // magenta
  [[0.92, 0.62, 0.22], [0.98, 0.88, 0.55], [0.72, 0.28, 0.22]], // ember
]

export function hashSeed(seed: string): number {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export function saturationOf(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  return max <= 0 ? 0 : (max - min) / max
}

export function scale(color: RGB, factor: number): RGB {
  return [
    Math.min(1, color[0] * factor),
    Math.min(1, color[1] * factor),
    Math.min(1, color[2] * factor),
  ]
}

export function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

/** Deterministic palette from any stable string. Always available, never fails. */
export function seededPalette(seed: string): Palette {
  const [primary, secondary, accent] = SEEDED[hashSeed(seed) % SEEDED.length]
  // Copy: the constants above are shared, and PaletteBlender writes in place.
  return {
    id: `seed:${seed}`,
    primary: [primary[0], primary[1], primary[2]],
    secondary: [secondary[0], secondary[1], secondary[2]],
    accent: [accent[0], accent[1], accent[2]],
    deep: scale(primary, 0.09),
    luminance: 0.32,
    derived: false,
  }
}

/** CSS gradient matching a palette — used by the static fallback surface. */
export function paletteGradient(palette: Palette): string {
  const css = (color: RGB, alpha: number): string =>
    `rgba(${Math.round(color[0] * 255)}, ${Math.round(color[1] * 255)}, ${Math.round(
      color[2] * 255,
    )}, ${alpha})`
  return (
    `radial-gradient(120% 90% at 22% 12%, ${css(palette.primary, 0.5)} 0%, transparent 62%), ` +
    `radial-gradient(110% 80% at 82% 78%, ${css(palette.secondary, 0.42)} 0%, transparent 60%), ` +
    `radial-gradient(90% 70% at 55% 105%, ${css(palette.accent, 0.3)} 0%, transparent 58%), ` +
    `linear-gradient(160deg, ${css(palette.deep, 1)} 0%, #050505 68%, #000000 100%)`
  )
}
