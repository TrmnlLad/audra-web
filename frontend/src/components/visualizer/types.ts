/** Core types shared by the renderer, the scenes and the React surfaces. */

import type { AudioFrame } from '@/lib/audio/types'

/**
 * Mutable on purpose: `PaletteBlender` cross-fades between palettes by writing
 * into a single long-lived instance, so the render loop stays allocation-free.
 * Anything holding a palette it did not construct must treat it as read-only.
 */
export type RGB = [number, number, number]

/**
 * A colour field for the simulation, normally derived from the album art so
 * every track feels distinct. Components are sRGB 0..1.
 */
export interface Palette {
  /** Stable key — the art URL or the seed it was derived from. */
  id: string
  primary: RGB
  secondary: RGB
  accent: RGB
  /** Near-black background tone, tinted toward the artwork. */
  deep: RGB
  /** Mean luminance of the source art, 0..1. */
  luminance: number
  /** True when this came from real artwork rather than the seeded fallback. */
  derived: boolean
}

export type QualityTier = 'low' | 'medium' | 'high' | 'ultra'

/** What the user picked. 'auto' re-detects and adapts under load. */
export type QualityPreference = QualityTier | 'auto'

export interface QualitySettings {
  tier: QualityTier
  /** Scales each scene's particle/grid budget. */
  density: number
  /** Multiplier applied to CSS pixels before the pixel-ratio cap. */
  resolutionScale: number
  maxPixelRatio: number
  bloom: boolean
  /** Separable blur iterations. More = wider, softer bloom. */
  bloomIterations: number
  /** Film grain strength, 0 disables. */
  grain: number
  /** Chromatic aberration strength, 0 disables. */
  chromatic: number
}

/** Where a visualizer is mounted. Scenes use it to pick composition and scale. */
export type SurfaceKind = 'fullscreen' | 'mobile' | 'panel'

export interface SceneContext {
  gl: WebGL2RenderingContext
  /** Drawing-buffer size in device pixels. */
  width: number
  height: number
  quality: QualitySettings
  surface: SurfaceKind
  /** Honour this by lowering amplitude and slowing morphing — never by freezing. */
  reducedMotion: boolean
}

/**
 * A physics simulation that draws itself.
 *
 * `update` is called once per audio frame with the scene's render target
 * already bound. Implementations own their own fixed-timestep accumulator so
 * the simulation stays stable independent of display rate.
 */
export interface Scene {
  readonly id: string
  resize(width: number, height: number): void
  setQuality(quality: QualitySettings): void
  update(frame: AudioFrame, palette: Palette): void
  dispose(): void
}

/**
 * Everything the UI needs to describe a scene, with no reference to its
 * implementation.
 *
 * Kept separate from `SceneDefinition` on purpose: the scene switcher is part
 * of the always-mounted chrome, and if it imported the registry it would drag
 * every shader and simulation into the main bundle, defeating the lazy load.
 */
export interface SceneMeta {
  id: string
  name: string
  /** One line, shown in the scene switcher. */
  description: string
  /** Lowest tier this scene is offered at. */
  minTier: QualityTier
}

export type SceneFactory = (context: SceneContext) => Scene

export interface SceneDefinition extends SceneMeta {
  create: SceneFactory
}

export const TIER_ORDER: readonly QualityTier[] = ['low', 'medium', 'high', 'ultra']

export function tierRank(tier: QualityTier): number {
  return TIER_ORDER.indexOf(tier)
}
