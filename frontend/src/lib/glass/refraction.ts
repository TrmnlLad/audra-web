/**
 * Refraction model for Liquid Glass.
 *
 * Implements the approach described in https://kube.io/blog/liquid-glass-css-svg/
 * — a bezel height profile, surface normals by numerical differentiation, and
 * Snell's law to work out how far the backdrop is displaced at each point
 * across the bezel.
 *
 * ## The model, and its deliberate simplifications
 *
 * A ray arrives orthogonal to the background, strikes the curved bezel, and
 * refracts. We take the same shortcuts the article does, because each one buys
 * a lot of simplicity for very little visual cost:
 *
 *  - **One refraction event.** Real glass refracts on entry *and* exit. Modelling
 *    only the entry roughly halves the bend, which is absorbed by the thickness
 *    parameter being a tunable rather than a physical measurement.
 *  - **Orthogonal incident rays.** No perspective; the backdrop is treated as
 *    parallel to the element and directly behind it.
 *  - **Radially symmetric bezel.** The profile depends only on distance from the
 *    edge, so the expensive part is a 1-D problem solved once and reused around
 *    the whole perimeter.
 *
 * Everything here is pure and framework-free so the optics can be unit tested
 * without a canvas or a browser.
 */

/** Refractive index of air. */
export const IOR_AIR = 1.0
/** Refractive index of typical glass. */
export const IOR_GLASS = 1.5

/**
 * Bezel height profiles.
 *
 * `x` is the normalised distance in from the outer edge: 0 at the very edge,
 * 1 where the surface has flattened out into the interior. The return value is
 * the surface height, 0 → 1.
 */
export type BezelProfile = (x: number) => number

/** Spherical dome. Physically simple, but the edge transition is harsh. */
export const convexCircle: BezelProfile = (x) => {
  const t = 1 - clamp01(x)
  return Math.sqrt(Math.max(0, 1 - t * t))
}

/**
 * Squircle — Apple's curve, and the one worth defaulting to.
 *
 * The fourth-power falloff keeps the surface flatter for longer and then turns
 * more sharply, which produces a gentler displacement gradient. That matters
 * because the gradient is what you actually see: a circle's abrupt transition
 * reads as a hard ring, the squircle's reads as a lens.
 */
export const convexSquircle: BezelProfile = (x) => {
  const t = 1 - clamp01(x)
  return Math.pow(Math.max(0, 1 - t * t * t * t), 0.25)
}

/** Bowl. Diverges rays outward — included for completeness, rarely wanted. */
export const concave: BezelProfile = (x) => 1 - convexSquircle(x)

/**
 * Rim with a dip behind it: convex at the very edge easing into concave.
 * Produces the pronounced "lip" seen on thicker glass.
 */
export const lip: BezelProfile = (x) => {
  const t = clamp01(x)
  const blend = smoothstep(0, 1, t)
  return convexSquircle(t) * (1 - blend) + concave(t) * blend * 0.65 + blend * 0.35
}

export const PROFILES = {
  circle: convexCircle,
  squircle: convexSquircle,
  concave,
  lip,
} as const

export type ProfileName = keyof typeof PROFILES

export function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x < edge0 ? 0 : 1
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

/**
 * Surface normal at `x`, by central difference on the profile.
 *
 * For a curve y = f(x) the tangent is (1, f′) and the normal is (−f′, 1),
 * normalised. At the flat interior f′ → 0 and the normal points straight up,
 * which is exactly where refraction should vanish.
 */
export function surfaceNormal(
  profile: BezelProfile,
  x: number,
  delta = 0.001,
): { x: number; y: number } {
  const y1 = profile(x - delta)
  const y2 = profile(x + delta)
  const derivative = (y2 - y1) / (2 * delta)
  const nx = -derivative
  const ny = 1
  const length = Math.hypot(nx, ny)
  return { x: nx / length, y: ny / length }
}

/**
 * Lateral displacement of the backdrop at a point on the bezel, in units of
 * `thickness`.
 *
 * The incident ray runs straight down (0, −1). The angle of incidence is the
 * angle between that ray and the surface normal; Snell gives the refracted
 * angle; the *deflection from vertical* is the difference between them. Over a
 * glass depth of `thickness`, that deflection walks the sampled point sideways
 * by `thickness · tan(deflection)`.
 *
 * Returns a signed magnitude. Positive means the backdrop is pulled inward,
 * which is what a convex bezel does and why glass edges magnify.
 */
export function refractionDisplacement(
  profile: BezelProfile,
  x: number,
  thickness: number,
  iorRatio: number = IOR_AIR / IOR_GLASS,
): number {
  const normal = surfaceNormal(profile, x)

  // cos θ₁ between the upward vertical and the normal.
  const cosIncident = clamp01(normal.y)
  const incident = Math.acos(cosIncident)

  // Snell: sin θ₂ = (n₁/n₂)·sin θ₁. With n₁ < n₂ this can never exceed 1, so no
  // total internal reflection to guard against on the way in.
  const sinRefracted = Math.sin(incident) * iorRatio
  const refracted = Math.asin(Math.min(1, sinRefracted))

  const deflection = incident - refracted
  // Sign follows the normal's horizontal tilt: which way the surface leans is
  // which way the ray is pushed.
  const direction = Math.sign(normal.x) || 1
  return direction * thickness * Math.tan(deflection)
}

export interface DisplacementCurve {
  /** Signed displacement per sample, index 0 = outer edge. */
  readonly samples: Float64Array
  /** Largest absolute displacement — becomes the SVG filter's `scale`. */
  readonly maximum: number
}

/**
 * Precompute the whole bezel as a 1-D curve.
 *
 * This is the key move: because the profile is radially symmetric, the optics
 * only ever need solving along a single radius. Every pixel of the 2-D map then
 * becomes a lookup rather than a Snell evaluation.
 *
 * `samples` defaults to 128 — the article uses 127, bounded by the resolution
 * an 8-bit displacement map can actually represent.
 */
export function buildDisplacementCurve(
  profile: BezelProfile,
  thickness: number,
  samples = 128,
): DisplacementCurve {
  const out = new Float64Array(samples)
  let maximum = 0
  for (let i = 0; i < samples; i += 1) {
    const x = i / (samples - 1)
    const d = refractionDisplacement(profile, x, thickness)
    out[i] = d
    const abs = Math.abs(d)
    if (abs > maximum) maximum = abs
  }
  return { samples: out, maximum }
}

/** Sample a precomputed curve at normalised bezel position `x`, interpolated. */
export function sampleCurve(curve: DisplacementCurve, x: number): number {
  const n = curve.samples.length
  const t = clamp01(x) * (n - 1)
  const i = Math.floor(t)
  const f = t - i
  const a = curve.samples[i]
  const b = curve.samples[Math.min(n - 1, i + 1)]
  return a + (b - a) * f
}

/**
 * Encode a normalised displacement vector into an RGBA pixel.
 *
 * `feDisplacementMap` reads one channel per axis and treats 128 as "no
 * displacement", mapping [0,255] onto [−scale, +scale]. Red carries X, green
 * carries Y, blue is unused and parked at neutral.
 */
export function encodeDisplacement(
  x: number,
  y: number,
): { r: number; g: number; b: number; a: number } {
  return {
    r: Math.round(128 + clampSigned(x) * 127),
    g: Math.round(128 + clampSigned(y) * 127),
    b: 128,
    a: 255,
  }
}

function clampSigned(v: number): number {
  return v < -1 ? -1 : v > 1 ? 1 : v
}

/**
 * Signed distance to a rounded rectangle centred at the origin.
 *
 * Negative inside, zero on the boundary, positive outside. The article solves
 * circles only and notes other shapes "require preliminary calculations" — this
 * is that calculation, and it is what lets the same optics wrap a panel, a bar
 * or a pill instead of just a disc.
 */
export function sdRoundedRect(
  px: number,
  py: number,
  halfWidth: number,
  halfHeight: number,
  radius: number,
): number {
  const r = Math.min(radius, Math.min(halfWidth, halfHeight))
  const qx = Math.abs(px) - halfWidth + r
  const qy = Math.abs(py) - halfHeight + r
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0))
  const inside = Math.min(Math.max(qx, qy), 0)
  return outside + inside - r
}

/**
 * Outward-pointing gradient of the rounded-rect SDF, by central difference.
 * This is the direction the backdrop gets pushed at that pixel.
 */
export function sdRoundedRectGradient(
  px: number,
  py: number,
  halfWidth: number,
  halfHeight: number,
  radius: number,
  delta = 0.5,
): { x: number; y: number } {
  const dx =
    sdRoundedRect(px + delta, py, halfWidth, halfHeight, radius) -
    sdRoundedRect(px - delta, py, halfWidth, halfHeight, radius)
  const dy =
    sdRoundedRect(px, py + delta, halfWidth, halfHeight, radius) -
    sdRoundedRect(px, py - delta, halfWidth, halfHeight, radius)
  const length = Math.hypot(dx, dy)
  if (length < 1e-9) return { x: 0, y: 0 }
  return { x: dx / length, y: dy / length }
}

/**
 * Rim-light intensity at a bezel position, 0..1.
 *
 * The bezel's tilt at `x` gives a 3-D normal of (tilt·gx, tilt·gy, 1); dotting
 * that against a light direction and raising it to a power gives a highlight
 * that wraps the shape and concentrates where the surface faces the light —
 * rather than the uniform hairline you get from drawing a border.
 */
export function specularIntensity(
  profile: BezelProfile,
  x: number,
  gradX: number,
  gradY: number,
  lightX: number,
  lightY: number,
  power = 3,
): number {
  const normal = surfaceNormal(profile, x)
  // How far the surface leans at this point, 0 in the flat interior.
  const tilt = Math.abs(normal.x)
  const nx = gradX * tilt
  const ny = gradY * tilt
  const dot = nx * lightX + ny * lightY
  return Math.pow(clamp01(dot), power) * clamp01(tilt * 2.2)
}
