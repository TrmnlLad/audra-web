/**
 * Persisted visualizer preferences.
 *
 * A tiny external store rather than a React context: the player already nests
 * three providers, and these values change rarely and are read by components in
 * unrelated parts of the tree.
 */

import { useSyncExternalStore } from 'react'
import type { QualityPreference } from './types'

export interface VisualizerSettings {
  /** Scene for the mobile now-playing surface. */
  sceneId: string
  /** Scene for the desktop surfaces (fullscreen overlay + right panel). */
  sceneIdDesktop: string
  quality: QualityPreference
  /** Master switch. Off means every surface renders the static gradient. */
  enabled: boolean
  /** Show the frame-rate/renderer readout on the fullscreen surface. */
  showStats: boolean
  /** Run the ambient visualizer in the desktop now-playing panel. */
  panelAmbient: boolean
}

const STORAGE_KEY = 'audra.visualizer'

const DEFAULTS: VisualizerSettings = {
  sceneId: 'ribbon',
  sceneIdDesktop: 'chladni',
  quality: 'auto',
  enabled: true,
  showStats: false,
  panelAmbient: true,
}

function load(): VisualizerSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULTS
    const parsed = JSON.parse(raw) as Partial<VisualizerSettings>
    return {
      sceneId: typeof parsed.sceneId === 'string' ? parsed.sceneId : DEFAULTS.sceneId,
      sceneIdDesktop:
        typeof parsed.sceneIdDesktop === 'string'
          ? parsed.sceneIdDesktop
          : DEFAULTS.sceneIdDesktop,
      quality:
        parsed.quality === 'auto' ||
        parsed.quality === 'low' ||
        parsed.quality === 'medium' ||
        parsed.quality === 'high' ||
        parsed.quality === 'ultra'
          ? parsed.quality
          : DEFAULTS.quality,
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULTS.enabled,
      showStats: typeof parsed.showStats === 'boolean' ? parsed.showStats : DEFAULTS.showStats,
      panelAmbient:
        typeof parsed.panelAmbient === 'boolean' ? parsed.panelAmbient : DEFAULTS.panelAmbient,
    }
  } catch {
    return DEFAULTS
  }
}

let state: VisualizerSettings = load()
const listeners = new Set<() => void>()

export function getVisualizerSettings(): VisualizerSettings {
  return state
}

export function setVisualizerSettings(patch: Partial<VisualizerSettings>): void {
  state = { ...state, ...patch }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Private browsing or a full quota — the setting just will not persist.
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useVisualizerSettings(): VisualizerSettings {
  return useSyncExternalStore(subscribe, getVisualizerSettings, getVisualizerSettings)
}
