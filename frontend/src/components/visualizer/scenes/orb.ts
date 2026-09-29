/**
 * Orb — an audio-reactive 3D sphere.
 *
 * A subdivided icosahedron whose vertices are pushed along their normals by two
 * things: fractal noise for organic, continuous motion, and the spectrum itself
 * mapped onto latitude so the low end swells the equator and the highs ripple
 * toward the poles. Bass drives an overall scale pulse; onsets briefly spike the
 * displacement.
 *
 * Rendered in three passes — a radial background glow, the solid shaded surface
 * with a fresnel rim, and a wireframe over the top — then bloomed. No depth
 * buffer: the shape stays close enough to convex that back-face culling sorts
 * the solid correctly, and letting the wireframe's far edges show through is the
 * intended x-ray look rather than an artifact.
 */

import { approach, clamp, clamp01 } from '@/lib/audio/dsp'
import type { AudioFrame } from '@/lib/audio/types'
import { drawFullscreen, FULLSCREEN_VS, GLProgram } from '../gl/core'
import type { Palette, Scene, SceneContext, SceneFactory } from '../types'

// --- Geometry ---------------------------------------------------------------

interface Icosphere {
  positions: Float32Array
  triangles: Uint16Array
  edges: Uint16Array
}

/** Subdivided icosahedron. Even vertex distribution, no polar pinching. */
function buildIcosphere(subdivisions: number): Icosphere {
  const t = (1 + Math.sqrt(5)) / 2
  const verts: number[][] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ]
  let faces: number[][] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ]

  for (const v of verts) {
    const length = Math.hypot(v[0], v[1], v[2])
    v[0] /= length
    v[1] /= length
    v[2] /= length
  }

  const midpoints = new Map<number, number>()
  const midpoint = (a: number, b: number): number => {
    const key = a < b ? a * 100000 + b : b * 100000 + a
    const existing = midpoints.get(key)
    if (existing !== undefined) return existing
    const va = verts[a]
    const vb = verts[b]
    const m = [(va[0] + vb[0]) / 2, (va[1] + vb[1]) / 2, (va[2] + vb[2]) / 2]
    const length = Math.hypot(m[0], m[1], m[2])
    m[0] /= length
    m[1] /= length
    m[2] /= length
    const index = verts.push(m) - 1
    midpoints.set(key, index)
    return index
  }

  for (let level = 0; level < subdivisions; level += 1) {
    const next: number[][] = []
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b)
      const bc = midpoint(b, c)
      const ca = midpoint(c, a)
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca])
    }
    faces = next
  }

  const positions = new Float32Array(verts.length * 3)
  for (let i = 0; i < verts.length; i += 1) {
    positions[i * 3] = verts[i][0]
    positions[i * 3 + 1] = verts[i][1]
    positions[i * 3 + 2] = verts[i][2]
  }

  const triangles = new Uint16Array(faces.length * 3)
  faces.forEach((face, i) => {
    triangles[i * 3] = face[0]
    triangles[i * 3 + 1] = face[1]
    triangles[i * 3 + 2] = face[2]
  })

  // Deduplicated edge list for the wireframe pass.
  const seen = new Set<number>()
  const edgeList: number[] = []
  for (const [a, b, c] of faces) {
    for (const [p, q] of [[a, b], [b, c], [c, a]]) {
      const key = p < q ? p * 100000 + q : q * 100000 + p
      if (seen.has(key)) continue
      seen.add(key)
      edgeList.push(p, q)
    }
  }

  return { positions, triangles, edges: Uint16Array.from(edgeList) }
}

// --- Matrices ---------------------------------------------------------------
// Just enough 4x4 to place a camera. Column-major, matching GLSL.

function perspective(out: Float32Array, fovY: number, aspect: number, near: number, far: number) {
  const f = 1 / Math.tan(fovY / 2)
  out.fill(0)
  out[0] = f / aspect
  out[5] = f
  out[10] = (far + near) / (near - far)
  out[11] = -1
  out[14] = (2 * far * near) / (near - far)
}

function modelView(out: Float32Array, yaw: number, pitch: number, distance: number) {
  const cy = Math.cos(yaw)
  const sy = Math.sin(yaw)
  const cx = Math.cos(pitch)
  const sx = Math.sin(pitch)
  // rotateX(pitch) * rotateY(yaw), then translate back along -Z.
  out[0] = cy
  out[1] = sx * sy
  out[2] = -cx * sy
  out[3] = 0
  out[4] = 0
  out[5] = cx
  out[6] = sx
  out[7] = 0
  out[8] = sy
  out[9] = -sx * cy
  out[10] = cx * cy
  out[11] = 0
  out[12] = 0
  out[13] = 0
  out[14] = -distance
  out[15] = 1
}

function multiply(out: Float32Array, a: Float32Array, b: Float32Array) {
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[col * 4 + k]
      out[col * 4 + row] = sum
    }
  }
}

// --- Shaders ----------------------------------------------------------------

const NOISE_GLSL = `
float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = hash13(i + vec3(0.0, 0.0, 0.0));
  float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
    mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
    f.z);
}

float fbm3(vec3 p) {
  float total = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    total += noise3(p) * amplitude;
    p = p * 2.02 + vec3(11.3, 7.7, 3.1);
    amplitude *= 0.5;
  }
  return total;
}
`

const ORB_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 a_position;

out vec3 v_world;
out float v_disp;
out vec3 v_dir;

uniform mat4 u_mvp;
uniform mat4 u_mv;
uniform float u_time;
uniform float u_noiseAmp;
uniform float u_noiseFreq;
uniform float u_audioAmp;
uniform float u_scale;
uniform float u_inflate;
uniform sampler2D u_spectrum;

${NOISE_GLSL}

// Spectrum wrapped onto latitude: bass at the equator (the widest, most
// visible band of the silhouette), air toward the poles.
float spectrumAt(vec3 dir) {
  float lat = acos(clamp(dir.y, -1.0, 1.0)) / 3.14159265;
  float u = abs(lat * 2.0 - 1.0);
  return texture(u_spectrum, vec2(u, 0.5)).r;
}

void main() {
  vec3 dir = normalize(a_position);

  float organic = (fbm3(dir * u_noiseFreq + u_time * 0.22) - 0.5) * 2.0;

  // Gamma the spectrum hard. Auto-gain deliberately pushes most bands near the
  // top of their range, so the raw values differ by only a few percent across
  // the sphere — displacing by them directly gives a featureless ball that is
  // uniformly lit. Cubing restores the contrast between loud and quiet bands.
  float audio = pow(spectrumAt(dir), 3.0);

  float disp = organic * u_noiseAmp + audio * u_audioAmp;
  float radius = u_scale * (1.0 + u_inflate) + disp;

  vec3 displaced = dir * radius;

  v_world = (u_mv * vec4(displaced, 1.0)).xyz;
  v_disp = clamp(audio * 1.1 + organic * 0.25, 0.0, 1.0);
  v_dir = dir;

  gl_Position = u_mvp * vec4(displaced, 1.0);
  gl_PointSize = 2.0;
}
`

const ORB_FS = `#version 300 es
precision highp float;

in vec3 v_world;
in float v_disp;
in vec3 v_dir;
out vec4 outColor;

uniform vec3 u_primary;
uniform vec3 u_secondary;
uniform vec3 u_accent;
uniform float u_energy;
uniform float u_alpha;
uniform float u_rim;

void main() {
  // Screen-space derivatives give a correct normal for the displaced surface
  // without re-deriving it analytically or uploading one per vertex. Because
  // v_world interpolates linearly, the derivative is constant across each
  // triangle — so this is flat shading, and the faceting is intentional.
  vec3 N = normalize(cross(dFdx(v_world), dFdy(v_world)));
  vec3 V = normalize(-v_world);
  if (dot(N, V) < 0.0) N = -N;

  // Tight exponent: a broad fresnel washes the whole silhouette, a tight one
  // leaves a thin bright edge with darkness behind it.
  float fresnel = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 4.5);
  float lambert = max(0.0, dot(N, normalize(vec3(0.45, 0.72, 0.55))));

  vec3 base = mix(u_secondary, u_primary, clamp(v_disp * 1.35, 0.0, 1.0));

  // Low ambient so the unlit side falls to near black. Without this the sphere
  // reads as a flat disc of colour rather than a lit volume — and a large,
  // uniformly bright object feeds the bloom chain until the whole frame washes
  // out in its colour.
  vec3 color = base * (0.035 + lambert * lambert * 0.50 + u_energy * 0.05);

  // The audio-displaced ridges glow, so the spectrum is legible as light rather
  // than only as geometry.
  color += base * pow(clamp(v_disp, 0.0, 1.0), 1.5) * (0.45 + u_energy * 0.7);
  color += u_accent * fresnel * u_rim * (0.5 + u_energy * 0.8);

  outColor = vec4(color * u_alpha, u_alpha);
}
`

const GLOW_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform vec2 u_resolution;
uniform vec3 u_primary;
uniform vec3 u_secondary;
uniform float u_radius;
uniform float u_intensity;

void main() {
  // Aspect-corrected so the halo stays circular on a wide screen.
  vec2 p = (v_uv - 0.5) * vec2(u_resolution.x / u_resolution.y, 1.0);
  float d = length(p);

  // Halo, not a wash: the core term is subtracted back out so the glow peaks in
  // a ring just outside the orb's silhouette instead of lighting the middle,
  // which the orb covers anyway.
  float ring = exp(-pow((d - u_radius) / max(u_radius * 0.55, 0.001), 2.0));
  float wide = exp(-pow(d / max(u_radius * 2.6, 0.001), 2.0) * 1.6);

  vec3 color = mix(u_secondary, u_primary, ring) * (ring * 0.42 + wide * 0.16);
  outColor = vec4(color * u_intensity, 1.0);
}
`

// --- Scene ------------------------------------------------------------------

const SPECTRUM_WIDTH = 48

function subdivisionsFor(context: SceneContext): number {
  const density = context.quality.density
  if (context.surface === 'panel') return density > 0.8 ? 4 : 3
  if (density >= 1.5) return 5
  if (density >= 0.9) return 4
  if (density >= 0.4) return 4
  return 3
}

class OrbScene implements Scene {
  readonly id = 'orb'

  private gl: WebGL2RenderingContext
  private context: SceneContext
  private orbProgram: GLProgram
  private glowProgram: GLProgram

  private vao: WebGLVertexArrayObject
  private quadVao: WebGLVertexArrayObject
  private positionBuffer: WebGLBuffer
  private triangleBuffer: WebGLBuffer
  private edgeBuffer: WebGLBuffer
  private spectrumTexture: WebGLTexture

  private triangleCount = 0
  private edgeCount = 0
  private subdivisions = -1

  private spectrumData = new Uint8Array(SPECTRUM_WIDTH)
  private proj = new Float32Array(16)
  private mv = new Float32Array(16)
  private mvp = new Float32Array(16)

  private width: number
  private height: number
  private time = 0
  private yaw = 0
  private pitch = 0.18
  private inflate = 0
  private spike = 0

  constructor(context: SceneContext) {
    this.context = context
    this.gl = context.gl
    this.width = context.width
    this.height = context.height

    const gl = this.gl
    this.orbProgram = new GLProgram(gl, ORB_VS, ORB_FS)
    this.glowProgram = new GLProgram(gl, FULLSCREEN_VS, GLOW_FS)

    const vao = gl.createVertexArray()
    const quadVao = gl.createVertexArray()
    const positionBuffer = gl.createBuffer()
    const triangleBuffer = gl.createBuffer()
    const edgeBuffer = gl.createBuffer()
    const spectrumTexture = gl.createTexture()
    if (!vao || !quadVao || !positionBuffer || !triangleBuffer || !edgeBuffer || !spectrumTexture) {
      throw new Error('gl: could not allocate orb resources')
    }
    this.vao = vao
    this.quadVao = quadVao
    this.positionBuffer = positionBuffer
    this.triangleBuffer = triangleBuffer
    this.edgeBuffer = edgeBuffer
    this.spectrumTexture = spectrumTexture

    gl.bindTexture(gl.TEXTURE_2D, spectrumTexture)
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.R8, SPECTRUM_WIDTH, 1, 0, gl.RED, gl.UNSIGNED_BYTE, null,
    )
    // Linear filtering interpolates between bands, so the surface reads as a
    // continuous spectrum rather than 48 visible steps.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindTexture(gl.TEXTURE_2D, null)

    this.buildGeometry(subdivisionsFor(context))
  }

  private buildGeometry(subdivisions: number): void {
    if (subdivisions === this.subdivisions) return
    this.subdivisions = subdivisions
    const gl = this.gl
    const mesh = buildIcosphere(subdivisions)
    this.triangleCount = mesh.triangles.length
    this.edgeCount = mesh.edges.length

    gl.bindVertexArray(this.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.triangleBuffer)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.triangles, gl.STATIC_DRAW)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.edgeBuffer)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.edges, gl.STATIC_DRAW)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
  }

  resize(width: number, height: number): void {
    this.width = width
    this.height = height
  }

  setQuality(quality: SceneContext['quality']): void {
    this.context = { ...this.context, quality }
    this.buildGeometry(subdivisionsFor(this.context))
  }

  update(frame: AudioFrame, palette: Palette): void {
    const gl = this.gl
    const { reducedMotion, surface } = this.context
    const calm = reducedMotion ? 0.4 : 1

    this.time += frame.dt

    // --- Motion -----------------------------------------------------------
    // Rotation speeds up with energy but never stops, so the orb keeps moving
    // between beats instead of only twitching on transients.
    this.yaw += frame.dt * (0.09 + frame.energy * 0.30) * calm
    this.pitch = 0.16 + Math.sin(this.time * 0.13) * 0.16 * calm

    const bass = clamp01(frame.groups.bass * 0.75 + frame.groups.sub * 0.45)
    this.inflate = approach(this.inflate, bass * 0.20 * calm, frame.dt, 0.075)
    this.spike = Math.max(this.spike * Math.exp(-frame.dt / 0.16), frame.onset * calm)

    // --- Spectrum texture -------------------------------------------------
    const bands = frame.bands
    const count = Math.min(SPECTRUM_WIDTH, bands.length)
    for (let i = 0; i < SPECTRUM_WIDTH; i += 1) {
      const value = i < count ? bands[i] : 0
      this.spectrumData[i] = Math.round(clamp01(value) * 255)
    }
    gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture)
    gl.texSubImage2D(
      gl.TEXTURE_2D, 0, 0, 0, SPECTRUM_WIDTH, 1, gl.RED, gl.UNSIGNED_BYTE, this.spectrumData,
    )

    // --- Camera -----------------------------------------------------------
    // Distance is derived rather than fixed, so the orb occupies the same
    // fraction of the *smaller* viewport dimension everywhere: a fixed value
    // that frames well on a desktop overflows a portrait phone completely.
    const aspect = this.width / Math.max(1, this.height)
    const fov = 0.85
    const focal = 1 / Math.tan(fov / 2)
    // Worst-case silhouette: base radius, bass inflation and peak displacement.
    const maxRadius = 1 + 0.2 + 0.32
    const fill = surface === 'panel' ? 0.74 : 0.62
    const distance = (maxRadius * focal) / (fill * Math.min(1, aspect))

    perspective(this.proj, fov, aspect, 0.1, 100)
    modelView(this.mv, this.yaw, this.pitch, distance)
    multiply(this.mvp, this.proj, this.mv)

    // --- Background glow --------------------------------------------------
    gl.bindVertexArray(this.quadVao)
    gl.disable(gl.BLEND)
    const glow = this.glowProgram
    glow.use()
    gl.uniform2f(glow.loc('u_resolution'), this.width, this.height)
    gl.uniform3fv(glow.loc('u_primary'), palette.primary as unknown as Float32List)
    gl.uniform3fv(glow.loc('u_secondary'), palette.secondary as unknown as Float32List)
    gl.uniform1f(glow.loc('u_radius'), 0.24 + bass * 0.09 + this.spike * 0.05)
    gl.uniform1f(glow.loc('u_intensity'), 0.55 + frame.energy * 0.85)
    drawFullscreen(gl)
    gl.bindVertexArray(null)

    // --- Orb --------------------------------------------------------------
    const noiseAmp = (0.055 + frame.energy * 0.10 + this.spike * 0.09) * calm
    const audioAmp = (0.16 + frame.energy * 0.14) * calm

    const orb = this.orbProgram
    orb.use()
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture)
    gl.uniform1i(orb.loc('u_spectrum'), 0)
    gl.uniformMatrix4fv(orb.loc('u_mvp'), false, this.mvp)
    gl.uniformMatrix4fv(orb.loc('u_mv'), false, this.mv)
    gl.uniform1f(orb.loc('u_time'), this.time)
    gl.uniform1f(orb.loc('u_noiseAmp'), noiseAmp)
    gl.uniform1f(orb.loc('u_noiseFreq'), 1.5 + frame.centroid * 2.6)
    gl.uniform1f(orb.loc('u_audioAmp'), audioAmp)
    gl.uniform1f(orb.loc('u_scale'), 1)
    gl.uniform1f(orb.loc('u_inflate'), this.inflate)
    gl.uniform3fv(orb.loc('u_primary'), palette.primary as unknown as Float32List)
    gl.uniform3fv(orb.loc('u_secondary'), palette.secondary as unknown as Float32List)
    gl.uniform3fv(orb.loc('u_accent'), palette.accent as unknown as Float32List)
    gl.uniform1f(orb.loc('u_energy'), clamp01(frame.energy + this.spike * 0.3))

    gl.bindVertexArray(this.vao)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.triangleBuffer)

    // Solid shell. Back-face culling stands in for a depth buffer — valid
    // because the displaced sphere stays close to convex at these amplitudes.
    gl.enable(gl.CULL_FACE)
    gl.cullFace(gl.BACK)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.uniform1f(orb.loc('u_alpha'), 0.92)
    gl.uniform1f(orb.loc('u_rim'), 1.5)
    gl.drawElements(gl.TRIANGLES, this.triangleCount, gl.UNSIGNED_SHORT, 0)
    gl.disable(gl.CULL_FACE)

    // Wireframe over the top, additive. Far edges showing through is the point.
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.edgeBuffer)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
    gl.uniform1f(orb.loc('u_alpha'), 0.085 + frame.energy * 0.10 + this.spike * 0.10)
    gl.uniform1f(orb.loc('u_rim'), 2.6)
    gl.drawElements(gl.LINES, this.edgeCount, gl.UNSIGNED_SHORT, 0)

    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null)
  }

  dispose(): void {
    const gl = this.gl
    this.orbProgram.dispose()
    this.glowProgram.dispose()
    gl.deleteVertexArray(this.vao)
    gl.deleteVertexArray(this.quadVao)
    gl.deleteBuffer(this.positionBuffer)
    gl.deleteBuffer(this.triangleBuffer)
    gl.deleteBuffer(this.edgeBuffer)
    gl.deleteTexture(this.spectrumTexture)
  }
}

export const createOrbScene: SceneFactory = (context) => new OrbScene(context)

/** Exported for the geometry unit test. */
export const __testing = { buildIcosphere, clamp }
