/**
 * One WebGL context for every glass lens on the page.
 *
 * Browsers cap live WebGL contexts (WebKit: 16 per page, and it forcibly loses
 * the oldest past that), and a grid of album cards would blow through a
 * per-component budget. So the lens renders in a single detached canvas and
 * the result is copied into each lens's own small 2D canvas with `drawImage`
 * — 2D canvases do not count toward the limit. The copy happens in the same
 * task as the draw, which is what makes it valid with
 * `preserveDrawingBuffer: false`.
 *
 * Nothing draws at rest. Lenses ask for frames only while something is moving
 * (reveal, hover light, press), and a lens's canvas scrolls with its card on
 * the compositor, so scrolling never costs a draw.
 */

import { LENS_FRAGMENT, LENS_VERTEX, SURFACE_FRAGMENT } from './shader'
import { lensTextureUrl } from './mapping'

type GL = WebGLRenderingContext | WebGL2RenderingContext

/**
 * Texture edge. Power of two so WebGL1 can mipmap it. 512 because the lens
 * samples the *whole card's* art at the card's resolution: at 256 the refracted
 * centre came out visibly softer than the real art around it, which reads as
 * frost — and Apple's clear glass keeps its centre sharp.
 */
const TEX_SIZE = 512
/** ~1.4 MB each on the GPU plus the source canvas: ~22 MB at the cap. */
const TEX_CACHE_MAX = 16

export interface LensUniforms {
  res: [number, number]
  half: [number, number]
  radius: number
  bezel: number
  thickness: number
  ior: number
  dispersion: number
  uv: [number, number, number, number]
  frost: number
  lodBias: number
  light: [number, number, number]
  tint: [number, number, number, number]
  saturation: number
  brightness: number
  dim: number
  dpr: number
  progress: number
  touch: [number, number]
  press: number
}

interface Source {
  /** The texture-sized image, kept so a lost context can re-upload without refetching. */
  canvas: HTMLCanvasElement
  /** Average colour, for the Fresnel reflection. */
  env: [number, number, number]
  tex: WebGLTexture | null
  lastUsed: number
}

/** A glass surface over live content: optics only, no texture. */
export interface SurfaceUniforms {
  res: [number, number]
  center: [number, number]
  half: [number, number]
  radius: number
  bezel: number
  thickness: number
  light: [number, number, number]
  env: [number, number, number]
  strength: number
  dpr: number
  progress: number
  touch: [number, number]
  press: number
}

const SURFACE_UNIFORMS = [
  'uRes', 'uCenter', 'uHalf', 'uRadius', 'uBezel', 'uThickness', 'uLight', 'uEnv',
  'uStrength', 'uDpr', 'uProgress', 'uTouch', 'uPress',
] as const
type SurfaceUniformName = (typeof SURFACE_UNIFORMS)[number]

/** A lens the compositor drives. `frame` returns true while it wants more frames. */
export interface LensClient {
  frame: (now: number) => boolean
  /** Context was restored: the next frame must re-render even if nothing moved. */
  invalidate: () => void
}

const UNIFORM_NAMES = [
  'uTex', 'uRes', 'uHalf', 'uRadius', 'uBezel', 'uThickness', 'uIor', 'uDispersion',
  'uUv', 'uFrost', 'uLodBias', 'uLight', 'uEnv', 'uTint', 'uSaturation', 'uBrightness',
  'uDim', 'uDpr', 'uProgress', 'uTouch', 'uPress',
] as const
type UniformName = (typeof UNIFORM_NAMES)[number]

class LensCompositor {
  private canvas: HTMLCanvasElement | null = null
  private gl: GL | null = null
  private program: WebGLProgram | null = null
  private loc: Partial<Record<UniformName, WebGLUniformLocation | null>> = {}
  private surface: WebGLProgram | null = null
  private sloc: Partial<Record<SurfaceUniformName, WebGLUniformLocation | null>> = {}
  private broken = false
  private lost = false

  private sources = new Map<string, Source>()
  private loading = new Map<string, Promise<Source | null>>()

  private clients = new Set<LensClient>()
  private active = new Set<LensClient>()
  private raf = 0

  /** Whether lenses can run here at all. Cheap after the first call. */
  get available(): boolean {
    return this.ensure()
  }

  private ensure(): boolean {
    if (this.broken) return false
    if (this.gl && this.program && !this.lost) return true
    if (this.lost) return false
    if (typeof document === 'undefined') return false

    const canvas = this.canvas ?? document.createElement('canvas')
    canvas.width = 64
    canvas.height = 64
    const attrs: WebGLContextAttributes = {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'low-power',
    }
    const gl =
      (canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null) ??
      (canvas.getContext('webgl', attrs) as WebGLRenderingContext | null)
    if (!gl) {
      this.broken = true
      return false
    }
    if (!this.canvas) {
      canvas.addEventListener('webglcontextlost', this.onLost, false)
      canvas.addEventListener('webglcontextrestored', this.onRestored, false)
    }
    this.canvas = canvas
    this.gl = gl
    if (!this.buildProgram(gl)) {
      this.broken = true
      return false
    }
    return true
  }

  private buildProgram(gl: GL): boolean {
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)
      if (!sh) return null
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) {
        console.warn('[glass] lens shader failed', gl.getShaderInfoLog(sh))
        gl.deleteShader(sh)
        return null
      }
      return sh
    }
    const link = (frag: string): WebGLProgram | null => {
      const vs = compile(gl.VERTEX_SHADER, LENS_VERTEX)
      const fs = compile(gl.FRAGMENT_SHADER, frag)
      if (!vs || !fs) return null
      const prog = gl.createProgram()
      if (!prog) return null
      gl.attachShader(prog, vs)
      gl.attachShader(prog, fs)
      gl.bindAttribLocation(prog, 0, 'aPos')
      gl.linkProgram(prog)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) {
        console.warn('[glass] program failed', gl.getProgramInfoLog(prog))
        return null
      }
      return prog
    }
    const program = link(LENS_FRAGMENT)
    if (!program) return false
    // The surface pass is optional: if it fails to build, lenses still run.
    const surface = link(SURFACE_FRAGMENT)
    this.sloc = {}
    if (surface) for (const name of SURFACE_UNIFORMS) this.sloc[name] = gl.getUniformLocation(surface, name)
    this.surface = surface
    gl.useProgram(program)

    // One oversized triangle covers the viewport.
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

    this.loc = {}
    for (const name of UNIFORM_NAMES) this.loc[name] = gl.getUniformLocation(program, name)
    gl.uniform1i(this.loc.uTex ?? null, 0)
    gl.disable(gl.BLEND)
    this.program = program
    return true
  }

  private onLost = (event: Event) => {
    // Keep what every lens last showed (their 2D canvases hold the pixels) and
    // wait for the context to come back rather than blanking the UI.
    event.preventDefault()
    this.lost = true
    this.program = null
    this.surface = null
    for (const s of this.sources.values()) s.tex = null
    // iOS frequently never fires `webglcontextrestored` (rotation, returning
    // from the background, memory pressure). Don't wait forever: start over on
    // a fresh canvas. Until then every draw fails and surfaces show CSS glass.
    clearTimeout(this.rebuildTimer)
    this.rebuildTimer = setTimeout(() => {
      if (!this.lost) return
      this.canvas?.removeEventListener('webglcontextlost', this.onLost, false)
      this.canvas?.removeEventListener('webglcontextrestored', this.onRestored, false)
      this.canvas = null
      this.gl = null
      this.lost = false
      if (this.ensure()) this.repaintAll()
    }, 1000)
  }

  private onRestored = () => {
    clearTimeout(this.rebuildTimer)
    this.lost = false
    this.gl = null
    if (this.ensure()) this.repaintAll()
  }

  private rebuildTimer: ReturnType<typeof setTimeout> | undefined

  /** Every lens and surface redraws on its next frame. */
  repaintAll(): void {
    for (const c of this.clients) {
      c.invalidate()
      this.schedule(c)
    }
  }

  private lifecycleBound = false

  /**
   * iOS can discard canvas backing stores while the PWA is in the background
   * or mid-rotation, and nothing else would ask for a redraw: the light has
   * not moved and nothing resized. Repaint on the way back.
   */
  private bindLifecycle(): void {
    if (this.lifecycleBound || typeof window === 'undefined') return
    this.lifecycleBound = true
    const repaint = () => {
      if (document.visibilityState === 'visible') this.repaintAll()
    }
    document.addEventListener('visibilitychange', repaint)
    window.addEventListener('pageshow', repaint)
    window.addEventListener('orientationchange', () => setTimeout(repaint, 250))
  }

  register(client: LensClient): () => void {
    this.bindLifecycle()
    this.clients.add(client)
    return () => {
      this.clients.delete(client)
      this.active.delete(client)
    }
  }

  /** Ask for frames for this lens until its `frame` returns false. */
  schedule(client: LensClient): void {
    this.active.add(client)
    if (!this.raf && typeof requestAnimationFrame !== 'undefined') {
      this.raf = requestAnimationFrame(this.tick)
    }
  }

  private tick = (now: number) => {
    this.raf = 0
    for (const client of [...this.active]) {
      let more = false
      try {
        more = client.frame(now)
      } catch (err) {
        console.warn('[glass] lens frame failed', err)
      }
      if (!more) this.active.delete(client)
    }
    if (this.active.size && !this.raf) this.raf = requestAnimationFrame(this.tick)
  }

  /** The texture for an art URL if it is ready; starts loading it otherwise. */
  source(url: string): Source | null {
    const key = lensTextureUrl(url)
    const found = this.sources.get(key)
    if (found) {
      found.lastUsed = performance.now()
      return found
    }
    return null
  }

  load(url: string): Promise<Source | null> {
    const key = lensTextureUrl(url)
    const ready = this.sources.get(key)
    if (ready) return Promise.resolve(ready)
    const pending = this.loading.get(key)
    if (pending) return pending
    const job = loadSource(key)
      .then((source) => {
        if (source) {
          this.sources.set(key, source)
          this.evict()
        }
        return source
      })
      .catch(() => null)
      .finally(() => this.loading.delete(key))
    this.loading.set(key, job)
    return job
  }

  private evict(): void {
    if (this.sources.size <= TEX_CACHE_MAX) return
    const oldest = [...this.sources.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [key, s] of oldest.slice(0, this.sources.size - TEX_CACHE_MAX)) {
      if (s.tex && this.gl) this.gl.deleteTexture(s.tex)
      this.sources.delete(key)
    }
  }

  private upload(gl: GL, source: Source): WebGLTexture | null {
    if (source.tex) return source.tex
    const tex = gl.createTexture()
    if (!tex) return null
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source.canvas)
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    source.tex = tex
    return tex
  }

  /**
   * Render one lens and copy it into `target`. Returns false when nothing was
   * drawn (no context, or the context is lost), so the caller can keep its CSS
   * fallback visible.
   */
  draw(target: CanvasRenderingContext2D, source: Source, u: LensUniforms): boolean {
    if (!this.ensure() || !this.gl || !this.canvas) return false
    const gl = this.gl
    if (gl.isContextLost()) return false
    const [w, h] = u.res
    if (w < 2 || h < 2) return false

    this.fit(w, h)
    const tex = this.upload(gl, source)
    if (!tex) return false

    gl.useProgram(this.program)
    gl.viewport(0, 0, w, h)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    const l = this.loc
    gl.uniform2f(l.uRes ?? null, w, h)
    gl.uniform2f(l.uHalf ?? null, u.half[0], u.half[1])
    gl.uniform1f(l.uRadius ?? null, u.radius)
    gl.uniform1f(l.uBezel ?? null, u.bezel)
    gl.uniform1f(l.uThickness ?? null, u.thickness)
    gl.uniform1f(l.uIor ?? null, u.ior)
    gl.uniform1f(l.uDispersion ?? null, u.dispersion)
    gl.uniform4f(l.uUv ?? null, u.uv[0], u.uv[1], u.uv[2], u.uv[3])
    gl.uniform1f(l.uFrost ?? null, u.frost)
    gl.uniform1f(l.uLodBias ?? null, u.lodBias)
    gl.uniform3f(l.uLight ?? null, u.light[0], u.light[1], u.light[2])
    gl.uniform3f(l.uEnv ?? null, source.env[0], source.env[1], source.env[2])
    gl.uniform4f(l.uTint ?? null, u.tint[0], u.tint[1], u.tint[2], u.tint[3])
    gl.uniform1f(l.uSaturation ?? null, u.saturation)
    gl.uniform1f(l.uBrightness ?? null, u.brightness)
    gl.uniform1f(l.uDim ?? null, u.dim)
    gl.uniform1f(l.uDpr ?? null, u.dpr)
    gl.uniform1f(l.uProgress ?? null, u.progress)
    gl.uniform2f(l.uTouch ?? null, u.touch[0], u.touch[1])
    gl.uniform1f(l.uPress ?? null, u.press)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    this.copy(target, w, h)
    return true
  }

  /** Whether the optics-only surface pass is available. */
  get surfaceAvailable(): boolean {
    return this.ensure() && !!this.surface
  }

  /** Render a surface's optics and copy them into `target`. */
  drawSurface(target: CanvasRenderingContext2D, u: SurfaceUniforms): boolean {
    if (!this.ensure() || !this.gl || !this.canvas || !this.surface) return false
    const gl = this.gl
    if (gl.isContextLost()) return false
    const [w, h] = u.res
    if (w < 2 || h < 2) return false
    this.fit(w, h)

    gl.useProgram(this.surface)
    gl.viewport(0, 0, w, h)
    const l = this.sloc
    gl.uniform2f(l.uRes ?? null, w, h)
    gl.uniform2f(l.uCenter ?? null, u.center[0], u.center[1])
    gl.uniform2f(l.uHalf ?? null, u.half[0], u.half[1])
    gl.uniform1f(l.uRadius ?? null, u.radius)
    gl.uniform1f(l.uBezel ?? null, u.bezel)
    gl.uniform1f(l.uThickness ?? null, u.thickness)
    gl.uniform3f(l.uLight ?? null, u.light[0], u.light[1], u.light[2])
    gl.uniform3f(l.uEnv ?? null, u.env[0], u.env[1], u.env[2])
    gl.uniform1f(l.uStrength ?? null, u.strength)
    gl.uniform1f(l.uDpr ?? null, u.dpr)
    gl.uniform1f(l.uProgress ?? null, u.progress)
    gl.uniform2f(l.uTouch ?? null, u.touch[0], u.touch[1])
    gl.uniform1f(l.uPress ?? null, u.press)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    this.copy(target, w, h)
    return true
  }

  /** Grow only, in 64px steps: resizing a WebGL canvas reallocates it. */
  private fit(w: number, h: number): void {
    if (!this.canvas) return
    if (this.canvas.width < w || this.canvas.height < h) {
      this.canvas.width = Math.max(this.canvas.width, Math.ceil(w / 64) * 64)
      this.canvas.height = Math.max(this.canvas.height, Math.ceil(h / 64) * 64)
    }
  }

  /** WebGL's origin is bottom-left: the frame occupies the bottom `h` rows. */
  private copy(target: CanvasRenderingContext2D, w: number, h: number): void {
    if (!this.canvas) return
    target.clearRect(0, 0, w, h)
    target.drawImage(this.canvas, 0, this.canvas.height - h, w, h, 0, 0, w, h)
  }
}

/**
 * Fetch art as an untainted texture-sized canvas.
 *
 * `fetch()` rather than `<img crossOrigin>`: the service worker caches image
 * requests cache-first *including opaque responses*, and uploading an opaque
 * image to WebGL throws. A fetch has an empty `destination` and bypasses that
 * cache branch (the same reason `visualizer/palette.ts` does this).
 */
async function loadSource(url: string): Promise<Source | null> {
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' })
  if (!response.ok) return null
  const bitmap = await createImageBitmap(await response.blob())
  const canvas = document.createElement('canvas')
  canvas.width = TEX_SIZE
  canvas.height = TEX_SIZE
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, 0, 0, TEX_SIZE, TEX_SIZE)
  bitmap.close?.()

  const probe = document.createElement('canvas')
  probe.width = 1
  probe.height = 1
  const pctx = probe.getContext('2d', { willReadFrequently: true })
  let env: [number, number, number] = [0.5, 0.5, 0.5]
  if (pctx) {
    pctx.drawImage(canvas, 0, 0, 1, 1)
    const [r, g, b] = pctx.getImageData(0, 0, 1, 1).data
    // A slight lift: grazing reflections are brighter than the average, but a
    // heavy lift turned the rim milky grey instead of showing bent colour.
    env = [0.15 + (r / 255) * 0.85, 0.15 + (g / 255) * 0.85, 0.15 + (b / 255) * 0.85]
  }
  return { canvas, env, tex: null, lastUsed: performance.now() }
}

export const lensCompositor = new LensCompositor()
