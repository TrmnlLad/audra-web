/**
 * Scene registry — where descriptions meet implementations.
 *
 * Adding a scene:
 *   1. Add an entry to `meta.ts`.
 *   2. Implement a `SceneFactory` in a file beside this one.
 *   3. Add it to `FACTORIES` below.
 *
 * Everything else — the switcher UI, persistence, tier gating — follows.
 */

import { tierRank, type QualityTier, type SceneDefinition, type SceneFactory } from '../types'
import { createChladniScene } from './chladni'
import { createOrbScene } from './orb'
import { createRibbonScene } from './ribbon'
import { SCENE_META } from './meta'

const FACTORIES: Record<string, SceneFactory> = {
  ribbon: createRibbonScene,
  orb: createOrbScene,
  chladni: createChladniScene,
}

export const SCENES: readonly SceneDefinition[] = SCENE_META.filter(
  (meta) => FACTORIES[meta.id] !== undefined,
).map((meta) => ({ ...meta, create: FACTORIES[meta.id] }))

export { DEFAULT_SCENE_ID } from './meta'

export function getSceneDefinition(id: string): SceneDefinition {
  return SCENES.find((scene) => scene.id === id) ?? SCENES[0]
}

/** Scenes offered at a given tier. */
export function scenesForTier(tier: QualityTier): readonly SceneDefinition[] {
  const rank = tierRank(tier)
  const available = SCENES.filter((scene) => tierRank(scene.minTier) <= rank)
  return available.length > 0 ? available : [SCENES[0]]
}
