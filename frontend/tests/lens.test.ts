/**
 * Geometry for the WebGL glass lens and the shared glass light.
 *
 * The lens is only convincing if the refracted art lines up with the real art
 * around the button, so the pixel → texture mapping is pinned here, including
 * `object-fit: cover` crops and the hover scale.
 *
 * Run with:  node --test tests/lens.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  approach,
  centreInside,
  coverMapping,
  glassDpr,
  lensGeometry,
  lensTextureUrl,
} from '../src/lib/glass/lens/mapping.ts'
import { driftedLight, lightAngleDeg, relativeLuminance, REST_LIGHT } from '../src/lib/glass/light.ts'

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`)

test('a lens over a square cover maps its pixels onto the art beneath', () => {
  // 200px art at (100,100); a 36px button 8px from its bottom-right corner, 2x DPR.
  const art = { left: 100, top: 100, width: 200, height: 200 }
  const lens = { left: 256, top: 256, width: 36, height: 36 }
  const [sx, sy, ox, oy] = coverMapping(lens, art, 640, 640, 72, 72)
  // Pixel (0,0) of the canvas is the button's top-left on screen.
  close(ox, (256 - 100) / 200)
  close(oy, (256 - 100) / 200)
  // The far edge of the canvas lands at the button's far edge.
  close(ox + 72 * sx, (292 - 100) / 200)
  close(oy + 72 * sy, (292 - 100) / 200)
})

test('object-fit: cover crops a wide image and the mapping follows the crop', () => {
  const art = { left: 0, top: 0, width: 100, height: 100 }
  const lens = { left: 0, top: 0, width: 100, height: 100 }
  // A 2:1 image covering a square box is 200 wide, cropped 50 on each side.
  const [sx, , ox] = coverMapping(lens, art, 400, 200, 100, 100)
  close(ox, 50 / 200)
  close(ox + 100 * sx, 150 / 200)
})

test('a hover-scaled button is measured, not assumed', () => {
  const art = { left: 0, top: 0, width: 100, height: 100 }
  const base = coverMapping({ left: 60, top: 60, width: 30, height: 30 }, art, 100, 100, 60, 60)
  const scaled = coverMapping({ left: 59.1, top: 59.1, width: 31.8, height: 31.8 }, art, 100, 100, 60, 60)
  assert.ok(scaled[0] > base[0], 'a larger on-screen box samples a larger patch of art')
})

test('the lens only engages when the button sits over the art', () => {
  const art = { left: 0, top: 0, width: 56, height: 56 }
  assert.equal(centreInside({ left: 30, top: 30, width: 20, height: 20 }, art), true)
  // Quick-access tile: the button is beside the art, not on it.
  assert.equal(centreInside({ left: 300, top: 10, width: 32, height: 32 }, art), false)
})

test('lens proportions scale with size and stay inside the shape', () => {
  const g = lensGeometry(108, 108, 3)
  assert.equal(g.radius, 54)
  assert.ok(g.bezel < g.radius && g.thickness < g.radius)
  assert.deepEqual(g.half, [54, 54])
  const big = lensGeometry(216, 216, 3)
  assert.ok(big.bezel > g.bezel, 'bigger glass, more pronounced lensing')
})

test('Spotify covers are fetched at the 300px rendition; others pass through', () => {
  assert.equal(
    lensTextureUrl('https://i.scdn.co/image/ab67616d0000b2734637341b9f507521afa9a778'),
    'https://i.scdn.co/image/ab67616d00001e024637341b9f507521afa9a778',
  )
  const other = 'https://image-cdn-fa.spotifycdn.com/image/ab67706c0000da84abc'
  assert.equal(lensTextureUrl(other), other)
})

test('approach converges, snaps, and never overshoots', () => {
  let v = 0
  for (let i = 0; i < 60; i++) v = approach(v, 1, 16, 70)
  assert.equal(v, 1)
  assert.ok(approach(0, 1, 16, 70) < 1)
  assert.equal(approach(0.3, 1, 16, 0), 1)
})

test('the rest light is above-left, and its conic angle points there', () => {
  const deg = lightAngleDeg(REST_LIGHT.x, REST_LIGHT.y)
  assert.ok(deg > 270 && deg < 360, `${deg} should be in the upper-left quadrant`)
  close(lightAngleDeg(0, -1), 0)
  close(lightAngleDeg(1, 0), 90)
})

test('pointer drift moves the light gently and keeps it unit length', () => {
  const centre = driftedLight(500, 400, 1000, 800)
  close(Math.hypot(centre.x, centre.y), 1)
  const right = driftedLight(1000, 400, 1000, 800)
  assert.ok(right.x > centre.x, 'pointer to the right swings the light right')
  assert.ok(right.y < 0, 'but it stays above — never a spotlight from below')
})

test('relative luminance orders colours as the eye does', () => {
  assert.ok(relativeLuminance(1, 1, 1) > 0.99)
  assert.equal(relativeLuminance(0, 0, 0), 0)
  assert.ok(relativeLuminance(0, 1, 0) > relativeLuminance(1, 0, 0))
})

test('glass canvases never exceed 2x backing scale', () => {
  assert.equal(glassDpr(3), 2)
  assert.equal(glassDpr(2), 2)
  assert.equal(glassDpr(1.5), 1.5)
  assert.equal(glassDpr(0), 1)
})

test('tile tint keeps bold white text at WCAG AA over any cover colour', async () => {
  const { legibleTint, MAX_TINT_LUMINANCE, MIN_TINT_LUMINANCE, cssTriplet } = await import('../src/lib/glass/tint.ts')
  const lum = (c: number[]) => relativeLuminance(c[0], c[1], c[2])
  for (const colour of [[1, 1, 1], [1, 0.95, 0.6], [0.2, 0.9, 1], [0.05, 0.05, 0.05], [0, 0, 0], [0.8, 0.1, 0.1]] as [number, number, number][]) {
    const t = legibleTint(colour)
    const l = lum(t)
    assert.ok(l <= MAX_TINT_LUMINANCE + 1e-4, `too light: ${colour}`)
    assert.ok(l >= MIN_TINT_LUMINANCE - 1e-4, `too dark: ${colour}`)
    assert.ok(1.05 / (l + 0.05) >= 4.5 - 1e-3, `contrast: ${colour}`)
  }
  // Hue survives: a red stays red-dominant.
  const red = legibleTint([0.9, 0.2, 0.2])
  assert.ok(red[0] > red[1] * 3)
  assert.equal(cssTriplet([1, 0.5, 0]), '255 128 0')
})
