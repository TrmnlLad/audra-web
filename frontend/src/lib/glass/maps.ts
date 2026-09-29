/**
 * Rasterises the refraction model into the two images an SVG filter needs:
 * a displacement map and a specular highlight.
 *
 * The 1-D optics from `refraction.ts` are evaluated once into a curve; this
 * module walks the element's box, asks the rounded-rect SDF how far each pixel
 * is from the edge and which way that edge faces, and looks the answer up.
 */

import {
  buildDisplacementCurve,
  clamp01,
  encodeDisplacement,
  PROFILES,
  sampleCurve,
  sdRoundedRect,
  sdRoundedRectGradient,
  specularIntensity,
  type ProfileName,
} from './refraction'

export interface GlassMapOptions {
  width: number
  height: number
  /** Corner radius in CSS pixels. */
  radius: number
  /** Bezel width in CSS pixels — how far the curvature reaches inward. */
  bezel: number
  /** Glass depth. Scales how hard the backdrop bends. */
  thickness: number
  profile: ProfileName
  /** Light direction for the specular pass, in screen space. */
  lightX: number
  lightY: number
  specularPower: number
}

export const DEFAULT_GLASS_OPTIONS: Omit<GlassMapOptions, 'width' | 'height'> = {
  radius: 14,
  bezel: 18,
  thickness: 14,
  profile: 'squircle',
  // Light from above and slightly left — the same direction the CSS fallback
  // rim assumes, so the two engines agree on where the highlight sits.
  lightX: -0.42,
  lightY: -0.91,
  specularPower: 4,
}

export interface GlassMaps {
  /** data: URL of the RG displacement map. */
  displacement: string
  /** data: URL of the white-on-black specular highlight. */
  specular: string
  /** Peak displacement in pixels — becomes the filter's `scale`. */
  scale: number
  width: number
  height: number
}

function createCanvas(width: number, height: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  return canvas
}

/**
 * Build both maps for an element of the given size.
 *
 * Generated at the element's real dimensions rather than at a fixed size and
 * stretched: the bezel is a fixed number of pixels wide, so scaling a map from
 * one aspect to another smears it non-uniformly and the corners stop matching
 * the border radius.
 *
 * Returns null when there is no DOM (or the box is degenerate), and callers are
 * expected to fall back to the pure-CSS treatment.
 */
export function buildGlassMaps(options: GlassMapOptions): GlassMaps | null {
  const { width, height, radius, bezel, thickness, profile, lightX, lightY, specularPower } =
    options

  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  if (w < 4 || h < 4) return null

  const dispCanvas = createCanvas(w, h)
  const specCanvas = createCanvas(w, h)
  if (!dispCanvas || !specCanvas) return null

  const dispCtx = dispCanvas.getContext('2d', { willReadFrequently: true })
  const specCtx = specCanvas.getContext('2d', { willReadFrequently: true })
  if (!dispCtx || !specCtx) return null

  const profileFn = PROFILES[profile] ?? PROFILES.squircle
  const curve = buildDisplacementCurve(profileFn, thickness)
  const maximum = curve.maximum || 1

  const dispImage = dispCtx.createImageData(w, h)
  const specImage = specCtx.createImageData(w, h)
  const dispData = dispImage.data
  const specData = specImage.data

  const halfW = w / 2
  const halfH = h / 2
  // Clamp the radius the same way CSS does, so the map's corners line up with
  // the element's painted corners.
  const r = Math.min(radius, Math.min(halfW, halfH))
  const lightLen = Math.hypot(lightX, lightY) || 1
  const lx = lightX / lightLen
  const ly = lightY / lightLen

  for (let py = 0; py < h; py += 1) {
    for (let px = 0; px < w; px += 1) {
      const i = (py * w + px) * 4
      // Sample at pixel centres.
      const x = px + 0.5 - halfW
      const y = py + 0.5 - halfH

      const distance = sdRoundedRect(x, y, halfW, halfH, r)

      // Outside the shape, or past the bezel into the flat interior: neutral.
      if (distance > 0 || -distance > bezel) {
        dispData[i] = 128
        dispData[i + 1] = 128
        dispData[i + 2] = 128
        dispData[i + 3] = 255
        // Fully transparent, not opaque black. An opaque map painted over the
        // surface adds its own alpha to the element and occludes the backdrop
        // wash — the whole UI goes dark even under a screen blend, because
        // blending fixes the colour but not the occlusion.
        specData[i] = 255
        specData[i + 1] = 255
        specData[i + 2] = 255
        specData[i + 3] = 0
        continue
      }

      // 0 at the outer edge → 1 where the bezel flattens out.
      const t = clamp01(-distance / bezel)
      const magnitude = sampleCurve(curve, t) / maximum

      const grad = sdRoundedRectGradient(x, y, halfW, halfH, r)

      const encoded = encodeDisplacement(grad.x * magnitude, grad.y * magnitude)
      dispData[i] = encoded.r
      dispData[i + 1] = encoded.g
      dispData[i + 2] = encoded.b
      dispData[i + 3] = encoded.a

      // Key light on the lit rim, plus a weaker counter-light on the far rim:
      // light that passes through the glass catches the opposite edge, which
      // is what separates a lens from a top-lit pane (and is how Apple's
      // highlight reads — bright top-left, faint bottom-right).
      const spec =
        specularIntensity(profileFn, t, grad.x, grad.y, lx, ly, specularPower) +
        0.35 * specularIntensity(profileFn, t, grad.x, grad.y, -lx, -ly, specularPower)
      // White with alpha = intensity: compositing then only ever *adds* light.
      specData[i] = 255
      specData[i + 1] = 255
      specData[i + 2] = 255
      specData[i + 3] = Math.round(clamp01(spec) * 255)
    }
  }

  dispCtx.putImageData(dispImage, 0, 0)
  specCtx.putImageData(specImage, 0, 0)

  return {
    displacement: dispCanvas.toDataURL(),
    specular: specCanvas.toDataURL(),
    scale: maximum,
    width: w,
    height: h,
  }
}

/**
 * Whether this engine can actually run an SVG filter as a `backdrop-filter`.
 *
 * Only Chromium exposes this. Safari and Firefox parse the value but never
 * apply it — WebKit bug 245510 — so a plain `CSS.supports` check is not enough
 * on its own and would hand Safari a filter that silently erases the backdrop
 * instead of refracting it. The WebKit exclusion is therefore deliberate and
 * load-bearing, not defensive noise.
 */
export function supportsBackdropSvgFilter(): boolean {
  if (typeof window === 'undefined' || typeof CSS === 'undefined') return false
  if (!CSS.supports?.('backdrop-filter', 'url("#test")')) return false

  const ua = navigator.userAgent
  const isWebKit = /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg/.test(ua)
  return !isWebKit
}
