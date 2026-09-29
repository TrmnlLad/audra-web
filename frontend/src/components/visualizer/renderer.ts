/**
 * Renderer hosts and the capability ladder.
 *
 *     WebGPU (probed, not implemented) → WebGL2 → Canvas2D → static gradient
 *
 * `createRenderer` walks down the ladder and returns the first backend that
 * initialises. If none do, it returns null and the React layer renders the
 * static gradient — which is also what the error boundary falls back to.
 *
 * See VISUALIZER.md for why the WebGL2 rung is the top one today.
 */

import type { AudioFrame } from '@/lib/audio/types'
import { clamp, clamp01 } from '@/lib/audio/dsp'
import { createGLContext, type GLContext } from './gl/core'
import { PostChain } from './gl/post'
import { getSceneDefinition } from './scenes'
import type { Palette, QualitySettings, Scene, SurfaceKind } from './types'

export type RendererKind = 'webgl2' | 'canvas2d'

export interface RendererOptions {
  quality: QualitySettings
  surface: SurfaceKind
  reducedMotion: boolean
  sceneId: string
  /** Called if the backing context is lost so React can degrade gracefully. */
  onContextLost?: () => void
  /**
   * Skip the WebGL2 rung entirely.
   *
   * Needed for the retry path: a canvas can only ever hold one context type, so
   * once `getContext('webgl2')` has succeeded on an element, `getContext('2d')`
   * on that same element returns null forever. A caller that wants the Canvas2D
   * rung after a WebGL2 failure must hand over a *fresh* canvas and set this.
   */
  forceCanvas2D?: boolean
}

export interface VisualizerRenderer {
  readonly kind: RendererKind
  readonly sceneId: string
  setScene(id: string): void
  setQuality(quality: QualitySettings): void
  /** CSS pixel size; the renderer applies the pixel-ratio cap itself. */
  resize(cssWidth: number, cssHeight: number): void
  render(frame: AudioFrame, palette: Palette): void
  /** CPU milliseconds spent in the last render call. */
  readonly lastRenderMs: number
  dispose(): void
}

// --- WebGL2 -----------------------------------------------------------------

class WebGL2Renderer implements VisualizerRenderer {
  readonly kind = 'webgl2' as const

  private context: GLContext
  private canvas: HTMLCanvasElement
  private post: PostChain
  private scene: Scene | null = null
  private options: RendererOptions
  private width = 1
  private height = 1
  private time = 0
  private contextLost = false
  private onLost: (event: Event) => void

  lastRenderMs = 0
  sceneId: string

  constructor(canvas: HTMLCanvasElement, context: GLContext, options: RendererOptions) {
    this.canvas = canvas
    this.context = context
    this.options = options
    this.sceneId = options.sceneId
    this.post = new PostChain(context.gl, context.caps)

    this.onLost = (event: Event) => {
      // Preventing the default is what makes restoration possible at all, but
      // we do not attempt to rebuild in place — React remounts us instead.
      event.preventDefault()
      this.contextLost = true
      options.onContextLost?.()
    }
    canvas.addEventListener('webglcontextlost', this.onLost)

    this.buildScene(options.sceneId)
  }

  private buildScene(id: string): void {
    const previous = this.scene
    this.scene = null
    previous?.dispose()

    const definition = getSceneDefinition(id)
    this.sceneId = definition.id
    this.scene = definition.create({
      gl: this.context.gl,
      width: this.width,
      height: this.height,
      quality: this.options.quality,
      surface: this.options.surface,
      reducedMotion: this.options.reducedMotion,
    })
    this.scene.resize(this.width, this.height)
  }

  setScene(id: string): void {
    if (id === this.sceneId || this.contextLost) return
    this.buildScene(id)
  }

  setQuality(quality: QualitySettings): void {
    this.options = { ...this.options, quality }
    this.scene?.setQuality(quality)
    // Resolution scale is part of the tier, so re-derive the drawing buffer.
    this.resize(this.cssWidth, this.cssHeight)
  }

  private cssWidth = 1
  private cssHeight = 1

  resize(cssWidth: number, cssHeight: number): void {
    if (this.contextLost) return
    this.cssWidth = cssWidth
    this.cssHeight = cssHeight

    const { quality } = this.options
    const ratio = Math.min(window.devicePixelRatio || 1, quality.maxPixelRatio)
    const max = this.context.caps.maxTextureSize
    const width = clamp(Math.round(cssWidth * ratio * quality.resolutionScale), 1, max)
    const height = clamp(Math.round(cssHeight * ratio * quality.resolutionScale), 1, max)

    if (width === this.width && height === this.height) return
    this.width = width
    this.height = height
    this.canvas.width = width
    this.canvas.height = height
    this.post.resize(width, height)
    this.scene?.resize(width, height)
  }

  render(frame: AudioFrame, palette: Palette): void {
    if (this.contextLost || !this.scene) return
    const started = performance.now()
    this.time += frame.dt

    this.post.begin(palette)
    this.scene.update(frame, palette)
    this.post.end(this.options.quality, palette, this.time)

    this.lastRenderMs = performance.now() - started
  }

  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.scene?.dispose()
    this.scene = null
    this.post.dispose()
    // Explicitly drop the GPU context. Without this, opening and closing the
    // visualizer repeatedly walks into the browser's per-page context limit and
    // every later attempt silently fails.
    this.context.gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}

// --- Canvas2D fallback ------------------------------------------------------

/**
 * The Canvas2D rung. One scene, no physics engine — a radial spectrum with a
 * feedback trail. Deliberately restrained: this only runs where WebGL2 is
 * unavailable, and on that hardware ambition costs frames.
 */
class Canvas2DRenderer implements VisualizerRenderer {
  readonly kind = 'canvas2d' as const
  readonly sceneId = 'radial'

  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D
  private options: RendererOptions
  private width = 1
  private height = 1
  private cssWidth = 1
  private cssHeight = 1
  private rotation = 0
  private time = 0

  lastRenderMs = 0

  constructor(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, options: RendererOptions) {
    this.canvas = canvas
    this.ctx = ctx
    this.options = options
  }

  setScene(): void {
    // Single scene at this tier.
  }

  setQuality(quality: QualitySettings): void {
    this.options = { ...this.options, quality }
    this.resize(this.cssWidth, this.cssHeight)
  }

  resize(cssWidth: number, cssHeight: number): void {
    this.cssWidth = cssWidth
    this.cssHeight = cssHeight
    const { quality } = this.options
    const ratio = Math.min(window.devicePixelRatio || 1, quality.maxPixelRatio)
    this.width = Math.max(1, Math.round(cssWidth * ratio * quality.resolutionScale))
    this.height = Math.max(1, Math.round(cssHeight * ratio * quality.resolutionScale))
    this.canvas.width = this.width
    this.canvas.height = this.height
  }

  render(frame: AudioFrame, palette: Palette): void {
    const started = performance.now()
    const ctx = this.ctx
    const { width, height } = this
    const calm = this.options.reducedMotion ? 0.4 : 1
    this.time += frame.dt

    const rgb = (color: readonly [number, number, number], alpha: number): string =>
      `rgba(${Math.round(color[0] * 255)},${Math.round(color[1] * 255)},${Math.round(
        color[2] * 255,
      )},${alpha})`

    // Feedback trail: fade rather than clear.
    ctx.globalCompositeOperation = 'source-over'
    ctx.fillStyle = rgb(palette.deep, 1 - Math.exp(-frame.dt / 0.30))
    ctx.fillRect(0, 0, width, height)

    const cx = width / 2
    const cy = height / 2
    const radius = Math.min(width, height) * 0.30
    const bands = frame.bands
    const count = bands.length

    this.rotation += frame.dt * (0.06 + frame.energy * 0.22) * calm

    ctx.globalCompositeOperation = 'lighter'
    ctx.lineCap = 'round'

    // Radial spectrum. Mirrored across the vertical axis so it reads as a form
    // rather than a chart.
    for (let i = 0; i < count; i += 1) {
      const value = clamp01(bands[i])
      const t = i / (count - 1)
      const extent = radius * (0.28 + value * 1.25 * calm)
      const thickness = Math.max(1, (Math.min(width, height) / 260) * (0.6 + value * 1.6))

      const color = t < 0.5
        ? mixColor(palette.primary, palette.accent, t * 2)
        : mixColor(palette.accent, palette.secondary, (t - 0.5) * 2)

      ctx.strokeStyle = rgb(color, 0.12 + value * 0.6)
      ctx.lineWidth = thickness

      for (const side of [1, -1]) {
        const angle = this.rotation + side * (t * Math.PI * 0.94 + 0.03)
        const sin = Math.sin(angle)
        const cos = Math.cos(angle)
        ctx.beginPath()
        ctx.moveTo(cx + sin * radius * 0.42, cy - cos * radius * 0.42)
        ctx.lineTo(cx + sin * (radius * 0.42 + extent), cy - cos * (radius * 0.42 + extent))
        ctx.stroke()
      }
    }

    // Beat-locked ring: expands across the beat, brightest right as it lands.
    const ringPhase = frame.tempoConfidence > 0.1 ? frame.beatPhase : (this.time * 0.5) % 1
    const ringRadius = radius * (0.5 + ringPhase * 1.7)
    ctx.strokeStyle = rgb(palette.accent, (1 - ringPhase) * 0.32 * (0.3 + frame.energy))
    ctx.lineWidth = Math.max(1, (1 - ringPhase) * 5)
    ctx.beginPath()
    ctx.arc(cx, cy, ringRadius, 0, Math.PI * 2)
    ctx.stroke()

    // Core glow, driven by the low end.
    const core = radius * (0.34 + frame.groups.bass * 0.5 * calm)
    const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, core)
    gradient.addColorStop(0, rgb(palette.primary, 0.42 + frame.energy * 0.3))
    gradient.addColorStop(0.55, rgb(palette.primary, 0.10))
    gradient.addColorStop(1, rgb(palette.primary, 0))
    ctx.fillStyle = gradient
    ctx.beginPath()
    ctx.arc(cx, cy, core, 0, Math.PI * 2)
    ctx.fill()

    ctx.globalCompositeOperation = 'source-over'
    this.lastRenderMs = performance.now() - started
  }

  dispose(): void {
    this.ctx.clearRect(0, 0, this.width, this.height)
  }
}

function mixColor(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

// --- Ladder -----------------------------------------------------------------

/**
 * Walk the capability ladder. Returns null when nothing works, which the caller
 * must treat as "render the static gradient" rather than as an error.
 */
export function createRenderer(
  canvas: HTMLCanvasElement,
  options: RendererOptions,
): VisualizerRenderer | null {
  const gl = createGLContext(canvas)
  if (gl) {
    try {
      return new WebGL2Renderer(canvas, gl, options)
    } catch (error) {
      // Shader compilation or buffer allocation failed. Fall through to 2D
      // rather than propagating — a throw here would reach the error boundary
      // and, with no boundary above PlayerProvider, could take out playback.
      console.warn('[audra/visualizer] WebGL2 init failed, falling back', error)
      gl.gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }

  const ctx = canvas.getContext('2d', { alpha: false })
  if (ctx) return new Canvas2DRenderer(canvas, ctx, options)

  return null
}
