/**
 * Pure geometry for the WebGL glass lens — no DOM, so it is unit-testable.
 *
 * The lens draws a small canvas over album art and needs to know, for every
 * device pixel of that canvas, which texel of the art sits beneath it. That
 * mapping is linear, so it is shipped to the shader as one vec4:
 *
 *     uv = p * scale + offset        (p = canvas pixel, top-left origin)
 */

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

/**
 * The linear pixel → texture-uv mapping, `object-fit: cover` included.
 *
 * `lens` and `art` are *transformed* on-screen boxes (getBoundingClientRect):
 * the button scales on hover and slides in on reveal, and measuring the real
 * boxes each frame is what keeps the refracted art registered with the art
 * around it through those animations. Both boxes scroll together, so the
 * result does not change on scroll.
 */
export function coverMapping(
  lens: Box,
  art: Box,
  naturalWidth: number,
  naturalHeight: number,
  backingWidth: number,
  backingHeight: number,
): [number, number, number, number] {
  const natW = naturalWidth > 0 ? naturalWidth : art.width
  const natH = naturalHeight > 0 ? naturalHeight : art.height
  // `cover`: the image is scaled up until it fills the box, then centred.
  const s = Math.max(art.width / natW, art.height / natH)
  const drawnW = natW * s || 1
  const drawnH = natH * s || 1
  const cropX = (art.width - drawnW) / 2
  const cropY = (art.height - drawnH) / 2
  const pxX = lens.width / Math.max(1, backingWidth)
  const pxY = lens.height / Math.max(1, backingHeight)
  return [
    pxX / drawnW,
    pxY / drawnH,
    (lens.left - art.left - cropX) / drawnW,
    (lens.top - art.top - cropY) / drawnH,
  ]
}

/** Whether the lens sits over the art (its centre inside the art's box). */
export function centreInside(lens: Box, art: Box): boolean {
  const cx = lens.left + lens.width / 2
  const cy = lens.top + lens.height / 2
  return cx >= art.left && cx <= art.left + art.width && cy >= art.top && cy <= art.top + art.height
}

export interface LensGeometry {
  /** Half extents of the shape, device px. */
  half: [number, number]
  radius: number
  /** Width of the curved rim band, device px. */
  bezel: number
  /** Glass height, device px — how hard the rim bends the art. */
  thickness: number
  /** Frost radius, device px. */
  frost: number
}

/**
 * Lens proportions for a capsule/circle of the given backing size.
 *
 * Apple scales refraction with size ("bigger glass, more pronounced lensing").
 * The rim band is ~55% of the radius and the height ~50%: on a 36px button at
 * 3x that is a ~30px band, matching the reference rebuilds' 12px band on a
 * 48pt capsule once pixel density is accounted for. Frost stays light — heavy
 * blur is the tell of web "glassmorphism"; Apple's clear glass is barely
 * frosted, and legibility comes from the dimming layer instead.
 */
export function lensGeometry(backingWidth: number, backingHeight: number, dpr: number): LensGeometry {
  const hw = backingWidth / 2
  const hh = backingHeight / 2
  const radius = Math.min(hw, hh)
  return {
    half: [hw, hh],
    radius,
    bezel: radius * 0.55,
    thickness: radius * 0.5,
    frost: 0.5 * dpr,
  }
}

/**
 * The smallest Spotify rendition that is still sharp inside a lens.
 *
 * Spotify encodes the size in the image id; the 300px variant is plenty for a
 * 36px lens (the lens texture is 512², sampled across the whole card) and a fifth of the 640px download.
 * Anything that is not a recognised Spotify cover passes through unchanged.
 */
export function lensTextureUrl(url: string): string {
  if (!url.includes('i.scdn.co/image/ab67616d')) return url
  return url.replace(/ab67616d(0000b273|00004851)/, 'ab67616d00001e02')
}

/**
 * Backing-store scale for glass canvases. Capped at 2: on a 3x iPhone the
 * optics are indistinguishable at 2x, while 3x costs 2.25x the pixels — and in
 * landscape that pushed the bars' canvases to ~2500px wide, enough memory
 * pressure for iOS to reclaim the GPU context.
 */
export function glassDpr(deviceRatio: number): number {
  return Math.min(deviceRatio || 1, 2)
}

/** Frame-rate-independent exponential approach toward `target`. */
export function approach(current: number, target: number, dtMs: number, tauMs: number): number {
  if (tauMs <= 0) return target
  const k = 1 - Math.exp(-Math.max(0, dtMs) / tauMs)
  const next = current + (target - current) * k
  return Math.abs(next - target) < 1e-3 ? target : next
}
