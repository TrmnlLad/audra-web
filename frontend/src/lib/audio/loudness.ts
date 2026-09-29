/**
 * Loudness measurement and automatic gain.
 *
 * A quiet master must not produce a dead visualizer, and a loud one must not
 * peg every band at 1.0. This tracks a slowly-decaying loudness ceiling and
 * normalises against it, with a long release so the gain does not audibly
 * "breathe" between a verse and a chorus — a fast AGC looks far worse than no
 * AGC at all, because the picture stops responding to dynamics entirely.
 */

import { clamp, clamp01, smoothingFactor } from './dsp.ts'

export interface AutoGainOptions {
  /** Time constant for the ceiling rising to meet a louder signal. */
  attackSec: number
  /** Time constant for the ceiling falling toward a quieter signal. Long. */
  releaseSec: number
  /** Ceiling floor — prevents division blow-up on near-silence. */
  floor: number
  minGain: number
  maxGain: number
}

export const DEFAULT_AUTO_GAIN_OPTIONS: AutoGainOptions = {
  attackSec: 0.35,
  releaseSec: 9,
  floor: 0.035,
  minGain: 0.7,
  // Generous ceiling on purpose. A genuinely quiet master sits around -28 dBFS
  // (RMS ~0.04); anything less than ~8x leaves it rendering as a dim, barely
  // moving scene, which is the exact failure the brief calls out. The `floor`
  // above is what actually stops this from amplifying a noise floor.
  maxGain: 8,
}

/**
 * Per-band rolling-maximum normalisation.
 *
 * A single global gain cannot fix the fact that recorded music has ~40 dB less
 * energy at 12 kHz than at 80 Hz. Normalise the whole spectrum together and the
 * top third of the display never moves, no matter how bright the track is —
 * which is why so many spectrum visualizers look dead above the mids.
 *
 * Each band therefore tracks its own ceiling and is scaled against it. The
 * result is blended back toward the raw value rather than used outright: full
 * per-band normalisation makes every band reach the top on every track and
 * throws away the real spectral shape along with the problem.
 */
export class BandNormalizer {
  readonly ceilings: Float32Array
  private attackTau: number
  private releaseTau: number
  private floor: number
  private blend: number
  private compand: number

  constructor(
    size: number,
    options: {
      attackSec?: number
      releaseSec?: number
      floor?: number
      /** 0 = raw, 1 = fully normalised. */
      blend?: number
      /** Exponent applied after normalising. Below 1 lifts quiet detail. */
      compand?: number
    } = {},
  ) {
    this.ceilings = new Float32Array(size)
    this.attackTau = options.attackSec ?? 0.22
    this.releaseTau = options.releaseSec ?? 7
    this.floor = options.floor ?? 0.05
    this.blend = options.blend ?? 0.68
    this.compand = options.compand ?? 0.72
    this.ceilings.fill(this.floor)
  }

  /** Normalise `input` into `out`. May be called with the same array for both. */
  process(input: Float32Array, dt: number, out: Float32Array): void {
    const attack = smoothingFactor(dt, this.attackTau)
    const release = smoothingFactor(dt, this.releaseTau)
    const { ceilings, floor, blend, compand } = this

    for (let i = 0; i < ceilings.length; i += 1) {
      const value = input[i]
      let ceiling = ceilings[i]
      ceiling += (value - ceiling) * (value > ceiling ? attack : release)
      if (ceiling < floor) ceiling = floor
      ceilings[i] = ceiling

      const normalised = clamp01(value / ceiling)
      const mixed = value + (normalised - value) * blend
      out[i] = clamp01(Math.pow(mixed, compand))
    }
  }

  reset(): void {
    this.ceilings.fill(this.floor)
  }
}

/** RMS of a float time-domain buffer in -1..1, returned in 0..1. */
export function rmsOf(samples: Float32Array): number {
  const n = samples.length
  if (n === 0) return 0
  let sum = 0
  for (let i = 0; i < n; i += 1) {
    const v = samples[i]
    sum += v * v
  }
  return Math.sqrt(sum / n)
}

/** Largest absolute sample in a float time-domain buffer, 0..1. */
export function peakOf(samples: Float32Array): number {
  let peak = 0
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] < 0 ? -samples[i] : samples[i]
    if (v > peak) peak = v
  }
  return peak
}

/**
 * Normalised correlation between two channels, -1..1.
 *
 * 1 means identical (mono), 0 uncorrelated, negative means out of phase.
 * Stereo width is derived from this: wide pads and reverb decorrelate, a
 * centred kick does not.
 */
export function correlation(left: Float32Array, right: Float32Array): number {
  const n = Math.min(left.length, right.length)
  if (n === 0) return 1
  let sumLR = 0
  let sumLL = 0
  let sumRR = 0
  for (let i = 0; i < n; i += 1) {
    const l = left[i]
    const r = right[i]
    sumLR += l * r
    sumLL += l * l
    sumRR += r * r
  }
  const denom = Math.sqrt(sumLL * sumRR)
  if (denom < 1e-9) return 1
  return clamp(sumLR / denom, -1, 1)
}

/** RMS of a byte time-domain buffer where 128 is silence. */
export function rmsOfBytes(samples: Uint8Array): number {
  const n = samples.length
  if (n === 0) return 0
  let sum = 0
  for (let i = 0; i < n; i += 1) {
    const v = (samples[i] - 128) / 128
    sum += v * v
  }
  return Math.sqrt(sum / n)
}

export class AutoGain {
  private options: AutoGainOptions
  /** The tracked loudness ceiling. */
  ceiling: number
  /** The gain applied on the most recent call. */
  gain = 1

  constructor(options: Partial<AutoGainOptions> = {}) {
    this.options = { ...DEFAULT_AUTO_GAIN_OPTIONS, ...options }
    this.ceiling = this.options.floor
  }

  /**
   * Update the ceiling from this frame's level and return the gain to apply.
   * Pass the raw (pre-gain) RMS.
   */
  process(level: number, dt: number): number {
    const { attackSec, releaseSec, floor, minGain, maxGain } = this.options
    const tau = level > this.ceiling ? attackSec : releaseSec
    this.ceiling += (level - this.ceiling) * smoothingFactor(dt, tau)
    if (this.ceiling < floor) this.ceiling = floor
    // Target ~0.72 rather than 1.0 so loud passages still have visible headroom
    // to push past the norm instead of clipping flat.
    this.gain = clamp(0.72 / this.ceiling, minGain, maxGain)
    return this.gain
  }

  /** Apply the current gain to a level and clamp into 0..1. */
  apply(level: number): number {
    return clamp01(level * this.gain)
  }

  reset(): void {
    this.ceiling = this.options.floor
    this.gain = 1
  }
}
