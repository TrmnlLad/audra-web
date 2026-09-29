/**
 * Pure DSP primitives. No DOM, no Web Audio, no allocation in any hot path.
 *
 * Everything time-dependent takes `dt` in seconds rather than a fixed alpha, so
 * a 120 Hz display animates at the same rate as a 60 Hz one. This is the single
 * most important property in this file: a fixed per-frame smoothing coefficient
 * makes the whole visualizer run at double speed on a ProMotion display.
 */

export const TAU = Math.PI * 2

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

export function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

/**
 * Frame-rate-independent exponential smoothing coefficient.
 *
 * `tau` is the time constant in seconds — the time to close ~63% of the gap.
 * Returns the fraction of the remaining distance to travel this frame.
 */
export function smoothingFactor(dt: number, tau: number): number {
  if (tau <= 0) return 1
  return 1 - Math.exp(-dt / tau)
}

/** One-pole smoothing step: moves `current` toward `target` with time constant `tau`. */
export function approach(current: number, target: number, dt: number, tau: number): number {
  return current + (target - current) * smoothingFactor(dt, tau)
}

/**
 * Asymmetric one-pole follower — fast on the way up, slow on the way down.
 * This asymmetry is most of what makes a visualizer feel like it "punches".
 */
export function follow(
  current: number,
  target: number,
  dt: number,
  attackTau: number,
  releaseTau: number,
): number {
  const tau = target > current ? attackTau : releaseTau
  return current + (target - current) * smoothingFactor(dt, tau)
}

/**
 * Bank of asymmetric envelope followers, one per band.
 *
 * Raw FFT magnitudes jitter frame to frame; envelopes bloom and decay. Attack
 * is measured in single-digit milliseconds so transients survive, release in
 * hundreds so the decay reads as musical rather than strobing.
 */
export class EnvelopeBank {
  readonly size: number
  readonly values: Float32Array
  readonly peaks: Float32Array
  private attackTau: number
  private releaseTau: number
  private peakFallTau: number

  constructor(size: number, attackMs: number, releaseMs: number, peakFallMs = 900) {
    this.size = size
    this.values = new Float32Array(size)
    this.peaks = new Float32Array(size)
    this.attackTau = attackMs / 1000
    this.releaseTau = releaseMs / 1000
    this.peakFallTau = peakFallMs / 1000
  }

  setTimes(attackMs: number, releaseMs: number): void {
    this.attackTau = attackMs / 1000
    this.releaseTau = releaseMs / 1000
  }

  /** Advance every follower toward `input`. Writes into `values` and `peaks` in place. */
  process(input: Float32Array, dt: number): void {
    const attack = smoothingFactor(dt, this.attackTau)
    const release = smoothingFactor(dt, this.releaseTau)
    const peakFall = smoothingFactor(dt, this.peakFallTau)
    const { values, peaks, size } = this

    for (let i = 0; i < size; i += 1) {
      const target = input[i]
      const current = values[i]
      const next = current + (target - current) * (target > current ? attack : release)
      values[i] = next
      const peak = peaks[i]
      peaks[i] = next > peak ? next : peak + (next - peak) * peakFall
    }
  }

  reset(): void {
    this.values.fill(0)
    this.peaks.fill(0)
  }
}

/**
 * Median of a Float32Array window, computed without allocating.
 *
 * `scratch` must be at least `count` long and is clobbered. Float32Array.sort()
 * is numeric by default, which is why this can avoid the comparator closure a
 * plain Array would need.
 */
export function medianInto(
  source: Float32Array,
  count: number,
  scratch: Float32Array,
): number {
  if (count <= 0) return 0
  for (let i = 0; i < count; i += 1) scratch[i] = source[i]
  const view = scratch.subarray(0, count)
  view.sort()
  const mid = count >> 1
  return (count & 1) === 1 ? view[mid] : (view[mid - 1] + view[mid]) * 0.5
}

/** Arithmetic mean of the first `count` entries. */
export function meanOf(source: Float32Array, count: number): number {
  if (count <= 0) return 0
  let sum = 0
  for (let i = 0; i < count; i += 1) sum += source[i]
  return sum / count
}

/**
 * Sub-sample peak position via parabolic interpolation around a discrete maximum.
 * Returns the fractional offset from `index`, in [-0.5, 0.5].
 */
export function parabolicOffset(prev: number, center: number, next: number): number {
  const denom = prev - 2 * center + next
  if (denom === 0) return 0
  return clamp((0.5 * (prev - next)) / denom, -0.5, 0.5)
}

/** Wrap a value into [0, 1). */
export function wrap01(value: number): number {
  const wrapped = value % 1
  return wrapped < 0 ? wrapped + 1 : wrapped
}

/**
 * Shortest signed distance from `phase` to the nearest whole beat, in [-0.5, 0.5].
 * Negative means the phase is running late and should be pulled back.
 */
export function phaseError(phase: number): number {
  const p = wrap01(phase)
  return p < 0.5 ? -p : 1 - p
}
