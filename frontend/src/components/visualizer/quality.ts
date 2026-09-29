/**
 * Quality tiers: detection, presets, and adaptive downgrade under load.
 *
 * The hard requirement is thermal rather than visual. An installed iOS PWA that
 * cooks the phone is a failed feature no matter how good it looks, so the
 * renderer starts conservative on touch hardware and gives back resolution and
 * particle count the moment frame times slip.
 */

import { tierRank, type QualityPreference, type QualitySettings, type QualityTier } from './types'

interface NavigatorWithMemory extends Navigator {
  deviceMemory?: number
}

const PRESETS: Record<QualityTier, Omit<QualitySettings, 'tier'>> = {
  low: {
    density: 0.22,
    resolutionScale: 0.72,
    maxPixelRatio: 1.5,
    bloom: false,
    bloomIterations: 1,
    grain: 0.02,
    chromatic: 0,
  },
  medium: {
    density: 0.45,
    resolutionScale: 0.85,
    maxPixelRatio: 2,
    bloom: true,
    bloomIterations: 1,
    grain: 0.03,
    chromatic: 0.15,
  },
  high: {
    density: 1,
    resolutionScale: 1,
    maxPixelRatio: 2,
    bloom: true,
    bloomIterations: 2,
    grain: 0.035,
    chromatic: 0.3,
  },
  ultra: {
    density: 1.85,
    resolutionScale: 1,
    maxPixelRatio: 2,
    bloom: true,
    bloomIterations: 3,
    grain: 0.04,
    chromatic: 0.42,
  },
}

export function qualitySettings(tier: QualityTier): QualitySettings {
  return { tier, ...PRESETS[tier] }
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Best-effort hardware guess. Deliberately pessimistic on touch devices: it is
 * far better to start at medium and climb than to melt an iPhone for the first
 * ten seconds before the adaptive controller notices.
 */
export function detectQualityTier(): QualityTier {
  if (typeof navigator === 'undefined') return 'medium'

  const cores = navigator.hardwareConcurrency ?? 4
  const memory = (navigator as NavigatorWithMemory).deviceMemory ?? 4
  const touch =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches

  let tier: QualityTier
  if (touch) {
    tier = cores >= 6 && memory >= 4 ? 'medium' : 'low'
  } else if (cores >= 12 && memory >= 8) {
    tier = 'ultra'
  } else if (cores >= 8) {
    tier = 'high'
  } else if (cores >= 4) {
    tier = 'medium'
  } else {
    tier = 'low'
  }

  // Reduced motion means calmer, not just slower — cap the particle budget too
  // so the scene reads as restrained rather than merely dimmed.
  if (prefersReducedMotion() && tierRank(tier) > tierRank('medium')) tier = 'medium'

  return tier
}

export function resolveTier(preference: QualityPreference): QualityTier {
  return preference === 'auto' ? detectQualityTier() : preference
}

const DOWNGRADE_MS = 20.5 // sustained frame cost that means we are below ~50 fps
const UPGRADE_MS = 12.5 // comfortably inside a 60 fps budget
const DOWNGRADE_AFTER = 1.8 // seconds of sustained overrun before acting
const UPGRADE_AFTER = 12 // long, so quality does not oscillate

/**
 * Watches frame cost and recommends a tier change.
 *
 * Only active when the user leaves quality on 'auto'. Downgrades quickly and
 * upgrades reluctantly — a visualizer that flickers between tiers is more
 * annoying than one that simply runs a notch lower than it could.
 */
export class AdaptiveQuality {
  private ceiling: QualityTier
  private current: QualityTier
  private averageMs = 16
  private overrunFor = 0
  private headroomFor = 0
  /** Tiers we already demoted from — never auto-climb back above a proven loss. */
  private demoted = false

  constructor(ceiling: QualityTier) {
    this.ceiling = ceiling
    this.current = ceiling
  }

  get tier(): QualityTier {
    return this.current
  }

  setCeiling(ceiling: QualityTier): void {
    this.ceiling = ceiling
    this.current = ceiling
    this.demoted = false
    this.overrunFor = 0
    this.headroomFor = 0
    this.averageMs = 16
  }

  /**
   * Feed the measured cost of one frame. Returns the tier to use now; compare
   * against the previous value to detect a change.
   */
  sample(frameMs: number, dt: number): QualityTier {
    // Exponential average so a single hitch (a GC pause, a track change) cannot
    // trigger a downgrade on its own.
    this.averageMs += (frameMs - this.averageMs) * 0.06

    if (this.averageMs > DOWNGRADE_MS) {
      this.overrunFor += dt
      this.headroomFor = 0
    } else if (this.averageMs < UPGRADE_MS) {
      this.headroomFor += dt
      this.overrunFor = 0
    } else {
      this.overrunFor = 0
      this.headroomFor = 0
    }

    if (this.overrunFor >= DOWNGRADE_AFTER) {
      this.overrunFor = 0
      const rank = tierRank(this.current)
      if (rank > 0) {
        this.current = (['low', 'medium', 'high', 'ultra'] as const)[rank - 1]
        this.demoted = true
        this.averageMs = 16
      }
    } else if (this.headroomFor >= UPGRADE_AFTER && !this.demoted) {
      this.headroomFor = 0
      const rank = tierRank(this.current)
      if (rank < tierRank(this.ceiling)) {
        this.current = (['low', 'medium', 'high', 'ultra'] as const)[rank + 1]
        this.averageMs = 16
      }
    }

    return this.current
  }
}
