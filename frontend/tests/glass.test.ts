/**
 * Unit tests for the Liquid Glass refraction model.
 *
 * Run with:  npm run test:glass
 *
 * Covers the optics only — profiles, normals, Snell, the displacement curve,
 * channel encoding and the rounded-rect SDF. Rasterisation needs a canvas and
 * is verified in the browser instead.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildDisplacementCurve,
  clamp01,
  concave,
  convexCircle,
  convexSquircle,
  encodeDisplacement,
  IOR_AIR,
  IOR_GLASS,
  refractionDisplacement,
  sampleCurve,
  sdRoundedRect,
  sdRoundedRectGradient,
  smoothstep,
  specularIntensity,
  surfaceNormal,
} from '../src/lib/glass/refraction.ts'

function close(actual: number, expected: number, tolerance: number, label = ''): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label} expected ${expected} ± ${tolerance}, got ${actual}`,
  )
}

// --- Profiles ---------------------------------------------------------------

test('profiles span 0 to 1 and rise monotonically', () => {
  for (const [name, f] of [
    ['circle', convexCircle],
    ['squircle', convexSquircle],
  ] as const) {
    close(f(0), 0, 1e-9, `${name} at edge`)
    close(f(1), 1, 1e-9, `${name} at interior`)
    let previous = -Infinity
    for (let i = 0; i <= 40; i += 1) {
      const y = f(i / 40)
      assert.ok(y >= previous - 1e-9, `${name} dipped at ${i / 40}`)
      assert.ok(y >= -1e-9 && y <= 1 + 1e-9, `${name} out of range: ${y}`)
      previous = y
    }
  }
})

test('squircle stays flatter than the circle across the bezel', () => {
  // This is the whole reason Apple uses it: the fourth-power falloff keeps the
  // surface flat for longer, so the displacement gradient is gentler and the
  // edge reads as a lens rather than a hard ring.
  let squircleHigher = 0
  for (let i = 1; i < 20; i += 1) {
    const x = i / 20
    if (convexSquircle(x) > convexCircle(x)) squircleHigher += 1
  }
  assert.ok(squircleHigher >= 18, `squircle should sit above circle, won ${squircleHigher}/19`)
})

test('concave is the mirror of convex', () => {
  for (const x of [0, 0.25, 0.5, 0.75, 1]) {
    close(concave(x), 1 - convexSquircle(x), 1e-9, `at ${x}`)
  }
})

test('clamp01 and smoothstep', () => {
  assert.equal(clamp01(-1), 0)
  assert.equal(clamp01(2), 1)
  close(smoothstep(0, 1, 0.5), 0.5, 1e-9)
  assert.equal(smoothstep(0, 1, -1), 0)
  assert.equal(smoothstep(0, 1, 5), 1)
  assert.equal(smoothstep(1, 1, 0), 0, 'degenerate range is safe')
})

// --- Normals ----------------------------------------------------------------

test('surface normal points straight up in the flat interior', () => {
  const n = surfaceNormal(convexSquircle, 1)
  close(n.y, 1, 0.02, 'ny')
  close(Math.abs(n.x), 0, 0.02, 'nx')
})

test('surface normal tilts hardest at the outer edge', () => {
  const atEdge = surfaceNormal(convexSquircle, 0.02)
  const midway = surfaceNormal(convexSquircle, 0.5)
  assert.ok(
    Math.abs(atEdge.x) > Math.abs(midway.x),
    `edge tilt ${atEdge.x} should exceed midway ${midway.x}`,
  )
})

test('surface normals are unit length', () => {
  for (let i = 0; i <= 10; i += 1) {
    const n = surfaceNormal(convexSquircle, i / 10)
    close(Math.hypot(n.x, n.y), 1, 1e-9, `at ${i / 10}`)
  }
})

// --- Snell ------------------------------------------------------------------

test('no refraction where the surface is flat', () => {
  // Normal parallel to the incident ray means zero angle of incidence, so
  // Snell has nothing to bend.
  close(refractionDisplacement(convexSquircle, 1, 20), 0, 0.05, 'interior')
})

test('refraction grows toward the edge', () => {
  const near = Math.abs(refractionDisplacement(convexSquircle, 0.05, 20))
  const mid = Math.abs(refractionDisplacement(convexSquircle, 0.5, 20))
  const far = Math.abs(refractionDisplacement(convexSquircle, 0.95, 20))
  assert.ok(near > mid, `edge ${near} should exceed middle ${mid}`)
  assert.ok(mid > far, `middle ${mid} should exceed interior ${far}`)
})

test('displacement scales linearly with glass thickness', () => {
  const thin = Math.abs(refractionDisplacement(convexSquircle, 0.2, 10))
  const thick = Math.abs(refractionDisplacement(convexSquircle, 0.2, 20))
  close(thick / thin, 2, 1e-6, 'doubling thickness doubles displacement')
})

test('a denser medium bends light further', () => {
  const glass = Math.abs(
    refractionDisplacement(convexSquircle, 0.15, 20, IOR_AIR / IOR_GLASS),
  )
  const barely = Math.abs(refractionDisplacement(convexSquircle, 0.15, 20, IOR_AIR / 1.05))
  assert.ok(glass > barely, `n=1.5 (${glass}) should bend more than n=1.05 (${barely})`)

  // Matching indices means no interface, so no bend at all.
  const none = Math.abs(refractionDisplacement(convexSquircle, 0.15, 20, 1))
  close(none, 0, 1e-9, 'n1 == n2')
})

test('refraction never returns NaN across the whole bezel', () => {
  for (let i = 0; i <= 128; i += 1) {
    const d = refractionDisplacement(convexSquircle, i / 128, 16)
    assert.ok(Number.isFinite(d), `non-finite at ${i / 128}`)
  }
})

// --- Curve ------------------------------------------------------------------

test('displacement curve reports a usable maximum', () => {
  const curve = buildDisplacementCurve(convexSquircle, 18, 128)
  assert.equal(curve.samples.length, 128)
  assert.ok(curve.maximum > 0, 'maximum must be positive')
  for (const v of curve.samples) assert.ok(Math.abs(v) <= curve.maximum + 1e-9)
})

test('sampleCurve interpolates and clamps', () => {
  const curve = buildDisplacementCurve(convexSquircle, 18, 64)
  close(sampleCurve(curve, 0), curve.samples[0], 1e-9, 'at 0')
  close(sampleCurve(curve, 1), curve.samples[63], 1e-9, 'at 1')
  // Out of range must not read past the array.
  assert.ok(Number.isFinite(sampleCurve(curve, -5)))
  assert.ok(Number.isFinite(sampleCurve(curve, 5)))
  // Midpoint of two samples lands between them.
  const mid = sampleCurve(curve, 0.5)
  assert.ok(Number.isFinite(mid))
})

// --- Encoding ---------------------------------------------------------------

test('encodeDisplacement uses 128 as the neutral value', () => {
  // feDisplacementMap treats 128 as "do not move this pixel". Getting this
  // wrong shifts the entire backdrop rather than just the bezel.
  const neutral = encodeDisplacement(0, 0)
  assert.deepEqual(neutral, { r: 128, g: 128, b: 128, a: 255 })

  const right = encodeDisplacement(1, 0)
  assert.equal(right.r, 255)
  assert.equal(right.g, 128)

  const up = encodeDisplacement(0, -1)
  assert.equal(up.r, 128)
  assert.equal(up.g, 1)
})

test('encodeDisplacement clamps out-of-range vectors into the channel', () => {
  const over = encodeDisplacement(4, -4)
  assert.ok(over.r >= 0 && over.r <= 255, `r out of byte range: ${over.r}`)
  assert.ok(over.g >= 0 && over.g <= 255, `g out of byte range: ${over.g}`)
  assert.equal(over.b, 128, 'blue stays neutral — it carries no axis')
})

// --- Rounded-rect SDF -------------------------------------------------------

test('sdRoundedRect is negative inside, zero on the edge, positive outside', () => {
  const hw = 100
  const hh = 50
  const r = 14
  close(sdRoundedRect(0, 0, hw, hh, r), -50, 1e-6, 'centre')
  close(sdRoundedRect(hw, 0, hw, hh, r), 0, 1e-6, 'right edge midpoint')
  close(sdRoundedRect(0, hh, hw, hh, r), 0, 1e-6, 'bottom edge midpoint')
  assert.ok(sdRoundedRect(hw + 10, 0, hw, hh, r) > 0, 'outside')
})

test('sdRoundedRect rounds its corners', () => {
  const hw = 100
  const hh = 100
  const r = 30
  // The exact corner of the bounding box sits outside a rounded rect.
  assert.ok(sdRoundedRect(hw, hh, hw, hh, r) > 0, 'corner is outside')
  // With no radius it lands exactly on the boundary.
  close(sdRoundedRect(hw, hh, hw, hh, 0), 0, 1e-6, 'square corner')
})

test('sdRoundedRect clamps an oversized radius to a stadium', () => {
  // A radius larger than the half-height must not invert the field.
  const d = sdRoundedRect(0, 0, 100, 20, 999)
  assert.ok(Number.isFinite(d) && d < 0, `centre should stay inside: ${d}`)
})

test('SDF gradient points outward and is unit length', () => {
  const hw = 120
  const hh = 60
  const r = 16
  // On the right edge the outward direction is +x.
  const right = sdRoundedRectGradient(hw - 4, 0, hw, hh, r)
  close(right.x, 1, 0.05, 'right gradient x')
  close(right.y, 0, 0.05, 'right gradient y')

  // On the top edge it is −y.
  const top = sdRoundedRectGradient(0, -(hh - 4), hw, hh, r)
  close(top.y, -1, 0.05, 'top gradient y')

  for (const [px, py] of [[80, 20], [-90, -30], [10, 55]] as const) {
    const g = sdRoundedRectGradient(px, py, hw, hh, r)
    close(Math.hypot(g.x, g.y), 1, 0.02, `unit length at ${px},${py}`)
  }
})

// --- Specular ---------------------------------------------------------------

test('specular is brightest where the bezel faces the light', () => {
  // Light coming from above: the top edge (gradient -y) should outshine the
  // bottom edge (gradient +y).
  const lit = specularIntensity(convexSquircle, 0.15, 0, -1, 0, -1)
  const unlit = specularIntensity(convexSquircle, 0.15, 0, 1, 0, -1)
  assert.ok(lit > unlit, `lit ${lit} should exceed unlit ${unlit}`)
  assert.ok(lit > 0, 'lit edge must actually be lit')
})

test('specular vanishes in the flat interior', () => {
  // No tilt means no rim light, which is what stops the highlight becoming a
  // uniform wash across the whole surface.
  const interior = specularIntensity(convexSquircle, 1, 0, -1, 0, -1)
  close(interior, 0, 0.02, 'interior')
})

test('specular stays within 0..1', () => {
  for (let i = 0; i <= 20; i += 1) {
    for (const [gx, gy] of [[1, 0], [0, -1], [-0.7, -0.7]] as const) {
      const v = specularIntensity(convexSquircle, i / 20, gx, gy, -0.42, -0.91)
      assert.ok(v >= 0 && v <= 1, `out of range: ${v}`)
    }
  }
})
