/**
 * Scene descriptions, with no link to the implementations.
 *
 * Kept free of imports so anything in the always-mounted chrome can name and
 * select a scene without pulling a shader into the main bundle.
 *
 * Order here is the order in the switcher, and the first entry is the default.
 *
 * When adding a scene: add an entry here, add a factory in `index.ts`.
 */

import type { SceneMeta } from '../types'

export const SCENE_META: readonly SceneMeta[] = [
  {
    id: 'ribbon',
    name: 'Ribbon',
    description: 'A liquid plasma waveform with particles flowing through it',
    minTier: 'low',
  },
  {
    id: 'chladni',
    name: 'Cymatics',
    description: 'Sand on a vibrating plate, gathering along the nodal lines',
    minTier: 'low',
  },
  {
    id: 'orb',
    name: 'Orb',
    description: 'A spectrum-displaced sphere that pulses with the low end',
    minTier: 'low',
  },
]

export const DEFAULT_SCENE_ID = SCENE_META[0].id

export function sceneMetaFor(id: string): SceneMeta {
  return SCENE_META.find((scene) => scene.id === id) ?? SCENE_META[0]
}
