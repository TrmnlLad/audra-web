/**
 * Scene descriptions, with no link to the implementations.
 *
 * Kept free of imports so anything in the always-mounted chrome can name and
 * select a scene without pulling a shader into the main bundle.
 *
 * Audra ships one visualizer for everyone: Cymatics, the particle plate. The
 * Ribbon and Orb scenes and the scene picker were removed on purpose; the
 * first entry here is what every surface renders.
 *
 * Adding a scene back: add an entry here, add a factory in `index.ts`, and
 * decide how listeners choose it.
 */

import type { SceneMeta } from '../types'

export const SCENE_META: readonly SceneMeta[] = [
  {
    id: 'chladni',
    name: 'Cymatics',
    description: 'Sand on a vibrating plate, gathering along the nodal lines',
    minTier: 'low',
  },
]

export const DEFAULT_SCENE_ID = SCENE_META[0].id

export function sceneMetaFor(id: string): SceneMeta {
  return SCENE_META.find((scene) => scene.id === id) ?? SCENE_META[0]
}
