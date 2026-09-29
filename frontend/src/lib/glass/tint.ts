/**
 * Colour for glass tinted by album art, with legibility guaranteed.
 *
 * Art colours are whatever the cover happens to be — a white sleeve yields a
 * near-white "primary", and white text on white glass is unreadable. So a tint
 * keeps its hue and saturation but has its luminance clamped into a band: dark
 * enough that bold white text clears WCAG AA (4.5:1) against the tint itself,
 * light enough that the colour still reads as colour rather than black.
 */

import { relativeLuminance } from './light.ts'

export type Rgb = [number, number, number]

/** White text on a surface of this luminance is 4.5:1: (1.05) / (L + 0.05). */
export const MAX_TINT_LUMINANCE = 1.05 / 4.5 - 0.05
/** Below this a tint stops reading as a colour. */
export const MIN_TINT_LUMINANCE = 0.02

/**
 * Scale `rgb` (0..1 sRGB) toward black or white until its luminance sits in
 * [min, max]. Hue is preserved by scaling all channels together; bisection,
 * because luminance is not linear in sRGB.
 */
export function legibleTint(
  rgb: Rgb,
  max: number = MAX_TINT_LUMINANCE,
  min: number = MIN_TINT_LUMINANCE,
): Rgb {
  const lum = (c: Rgb) => relativeLuminance(c[0], c[1], c[2])
  const current = lum(rgb)
  if (current > max) {
    let lo = 0
    let hi = 1
    for (let i = 0; i < 18; i += 1) {
      const mid = (lo + hi) / 2
      if (lum(rgb.map((c) => c * mid) as Rgb) > max) hi = mid
      else lo = mid
    }
    return rgb.map((c) => c * lo) as Rgb
  }
  if (current < min) {
    // Mix toward mid-grey rather than scale: a pure black stays black under scaling.
    let lo = 0
    let hi = 1
    for (let i = 0; i < 18; i += 1) {
      const mid = (lo + hi) / 2
      if (lum(rgb.map((c) => c + (0.5 - c) * mid) as Rgb) < min) lo = mid
      else hi = mid
    }
    return rgb.map((c) => c + (0.5 - c) * hi) as Rgb
  }
  return rgb
}

/** `r g b` in 0..255, for `rgb(var(--x) / alpha)` in CSS. */
export function cssTriplet(rgb: Rgb): string {
  return rgb.map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255)).join(' ')
}
