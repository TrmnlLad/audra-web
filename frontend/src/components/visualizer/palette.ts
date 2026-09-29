/**
 * Album-art palette extraction.
 *
 * ## The CORS problem, and why this uses fetch() rather than an <img>
 *
 * Cover art is cross-origin (`i.scdn.co`, `image-cdn-ak.spotifycdn.com`,
 * `cdn-images.dzcdn.net`). Reading pixels back from a canvas requires the image
 * to be CORS-clean, and there is a second trap on top of that: `public/sw.js`
 * caches cross-origin images cache-first *including opaque responses*, so on a
 * warm service-worker cache an `<img crossOrigin="anonymous">` can be served an
 * opaque response and taint the canvas even though the network response would
 * have been perfectly fine.
 *
 * The way out is that the service worker's cross-origin branch is gated on
 * `request.destination === 'image'`. A `fetch()` has an empty destination, so
 * requests made here never enter that cache at all — no opaque response can
 * reach us, warm cache or cold. We then decode the bytes ourselves with
 * `createImageBitmap`, which yields an untainted canvas by construction.
 *
 * Everything is still wrapped in a fallback: if the CDN omits
 * `Access-Control-Allow-Origin` (Spotify's is inconsistent), extraction fails
 * quietly and a deterministic per-track palette is used instead. A visualizer
 * must never depend on a colour fetch succeeding.
 */

import type { Palette, RGB } from './types'
import { mix, saturationOf, scale, seededPalette } from './paletteSeed'

export { paletteGradient, seededPalette } from './paletteSeed'

const CACHE_LIMIT = 64
const cache = new Map<string, Palette>()


/**
 * Cross-fades between palettes in place.
 *
 * Track changes would otherwise snap the whole colour field in one frame, which
 * reads as a glitch rather than a transition. Blending over ~0.9 s makes the
 * scene appear to *become* the new album instead of cutting to it. The single
 * `value` instance is mutated so the render loop allocates nothing.
 */
export class PaletteBlender {
  readonly value: Palette
  private target: Palette

  constructor(initial: Palette) {
    this.value = {
      id: initial.id,
      primary: [...initial.primary] as RGB,
      secondary: [...initial.secondary] as RGB,
      accent: [...initial.accent] as RGB,
      deep: [...initial.deep] as RGB,
      luminance: initial.luminance,
      derived: initial.derived,
    }
    this.target = initial
  }

  setTarget(palette: Palette): void {
    this.target = palette
  }

  get targetId(): string {
    return this.target.id
  }

  /** Advance the blend. `tau` is the time constant in seconds. */
  step(dt: number, tau: number): Palette {
    const t = tau <= 0 ? 1 : 1 - Math.exp(-dt / tau)
    const value = this.value
    const target = this.target

    stepChannel(value.primary, target.primary, t)
    stepChannel(value.secondary, target.secondary, t)
    stepChannel(value.accent, target.accent, t)
    stepChannel(value.deep, target.deep, t)

    value.luminance += (target.luminance - value.luminance) * t
    value.id = target.id
    value.derived = target.derived
    return value
  }
}

function stepChannel(out: RGB, target: RGB, t: number): void {
  out[0] += (target[0] - out[0]) * t
  out[1] += (target[1] - out[1]) * t
  out[2] += (target[2] - out[2]) * t
}

/** Push a washed-out or near-black extraction back toward something renderable. */
function normalisePalette(colors: RGB[], id: string, luminance: number): Palette {
  const boosted = colors.map((color) => {
    const [r, g, b] = color
    const max = Math.max(r, g, b)
    // Lift very dark swatches so a moody cover does not produce a black scene.
    const lifted: RGB = max < 0.28 ? scale(color, 0.28 / Math.max(max, 0.02)) : color
    const sat = saturationOf(lifted[0], lifted[1], lifted[2])
    if (sat >= 0.18) return lifted
    // A monochrome cover would render as grey mush; tint it toward the app's
    // purple so it still reads as deliberate rather than broken.
    return mix(lifted, [0.35, 0.23, 0.56], 0.55 - sat * 2)
  })

  const [primary, secondary, accent] = boosted
  return {
    id,
    primary,
    secondary,
    accent,
    deep: scale(primary, 0.08),
    luminance,
    derived: true,
  }
}

async function decode(url: string): Promise<ImageBitmap> {
  // No `credentials`, explicit CORS mode, and crucially not an <img>: this keeps
  // us out of the service worker's opaque image cache entirely.
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' })
  if (!response.ok) throw new Error(`palette: HTTP ${response.status}`)
  const blob = await response.blob()
  if (blob.size === 0) throw new Error('palette: empty response')
  return createImageBitmap(blob)
}

function readPixels(bitmap: ImageBitmap, size: number): Uint8ClampedArray | null {
  const canvas =
    typeof OffscreenCanvas === 'function'
      ? new OffscreenCanvas(size, size)
      : Object.assign(document.createElement('canvas'), { width: size, height: size })
  const ctx = canvas.getContext('2d', {
    willReadFrequently: true,
  }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null
  if (!ctx) return null
  ctx.drawImage(bitmap, 0, 0, size, size)
  try {
    return ctx.getImageData(0, 0, size, size).data
  } catch {
    // Tainted canvas. Should be unreachable via the fetch path, but if it ever
    // happens we degrade to the seeded palette rather than throwing.
    return null
  }
}

/**
 * Quantise into a coarse RGB histogram and pick three colours that are both
 * common and colourful.
 *
 * Weighting by saturation and mid-lightness matters more than the clustering
 * algorithm: album art is mostly dark background and near-white text, and a
 * plain "most frequent colour" pass returns black or grey almost every time.
 */
function quantise(pixels: Uint8ClampedArray): { colors: RGB[]; luminance: number } {
  const BITS = 2 // 4 levels per channel -> 64 buckets
  const SIDE = 1 << BITS
  const buckets = new Float32Array(SIDE * SIDE * SIDE)
  const sums = new Float32Array(SIDE * SIDE * SIDE * 3)
  let totalLuma = 0
  let counted = 0

  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue
    const r = pixels[i] / 255
    const g = pixels[i + 1] / 255
    const b = pixels[i + 2] / 255

    const luma = r * 0.2126 + g * 0.7152 + b * 0.0722
    totalLuma += luma
    counted += 1

    const sat = saturationOf(r, g, b)
    // Peak weight around mid lightness; near-black and near-white contribute little.
    const lightWeight = 1 - Math.abs(luma - 0.5) * 1.7
    const weight = Math.max(0.02, sat * 1.6 + 0.15) * Math.max(0.05, lightWeight)

    const index =
      ((pixels[i] >> (8 - BITS)) << (BITS * 2)) +
      ((pixels[i + 1] >> (8 - BITS)) << BITS) +
      (pixels[i + 2] >> (8 - BITS))

    buckets[index] += weight
    sums[index * 3] += r * weight
    sums[index * 3 + 1] += g * weight
    sums[index * 3 + 2] += b * weight
  }

  const order = Array.from(buckets.keys()).sort((a, b) => buckets[b] - buckets[a])
  const picked: RGB[] = []

  for (const index of order) {
    if (buckets[index] <= 0) break
    const weight = buckets[index]
    const color: RGB = [
      sums[index * 3] / weight,
      sums[index * 3 + 1] / weight,
      sums[index * 3 + 2] / weight,
    ]
    // Reject anything too close to a colour we already took, so the palette has
    // actual contrast instead of three shades of the same blue.
    const distinct = picked.every((existing) => {
      const dr = existing[0] - color[0]
      const dg = existing[1] - color[1]
      const db = existing[2] - color[2]
      return dr * dr + dg * dg + db * db > 0.045
    })
    if (distinct) picked.push(color)
    if (picked.length === 3) break
  }

  while (picked.length < 3) {
    const base = picked[picked.length - 1] ?? ([0.4, 0.3, 0.6] as RGB)
    picked.push(scale(mix(base, [0.5, 0.4, 0.9], 0.5), 1.1))
  }

  return { colors: picked, luminance: counted > 0 ? totalLuma / counted : 0.3 }
}

/**
 * Derive a palette from cover art, falling back to a deterministic one.
 *
 * `seed` should be the track id so the fallback is stable per track. Never
 * rejects — the caller always gets a usable palette.
 */
export async function extractPalette(
  url: string | null | undefined,
  seed: string,
): Promise<Palette> {
  if (!url) return seededPalette(seed)

  const cached = cache.get(url)
  if (cached) return cached

  let palette: Palette
  try {
    const bitmap = await decode(url)
    const pixels = readPixels(bitmap, 40)
    bitmap.close()
    if (!pixels) {
      palette = seededPalette(seed)
    } else {
      const { colors, luminance } = quantise(pixels)
      palette = normalisePalette(colors, url, luminance)
    }
  } catch {
    palette = seededPalette(seed)
  }

  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(url, palette)
  return palette
}

/** Flatten a palette into the flat float array the shaders take. */
export function paletteToArray(palette: Palette, out: Float32Array): Float32Array {
  out[0] = palette.primary[0]
  out[1] = palette.primary[1]
  out[2] = palette.primary[2]
  out[3] = palette.secondary[0]
  out[4] = palette.secondary[1]
  out[5] = palette.secondary[2]
  out[6] = palette.accent[0]
  out[7] = palette.accent[1]
  out[8] = palette.accent[2]
  return out
}

