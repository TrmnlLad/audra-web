/**
 * Tempo estimation and beat phase.
 *
 * The flux signal from the onset detector is resampled onto a fixed-rate grid
 * (independent of display refresh) and autocorrelated. The lag with the
 * strongest correlation inside a musical range is the beat period.
 *
 * The output that actually matters to the renderer is `phase`: a 0→1 sawtooth
 * across each beat. Reacting to onsets alone always looks a frame late and
 * makes motion read as twitchy; a phase clock lets a simulation *anticipate*
 * the next beat — wind up before it lands — which is what makes the motion feel
 * locked to the music instead of chasing it.
 */

import { clamp, clamp01, parabolicOffset, phaseError, wrap01 } from './dsp.ts'

export interface TempoOptions {
  /** Seconds per slot in the onset-strength grid. */
  hopSec: number
  /** Slots retained. hopSec * historyLen sets the analysis window. */
  historyLen: number
  minBpm: number
  maxBpm: number
  /** Slots between re-analyses. Autocorrelation is too costly to run per frame. */
  analyseEveryHops: number
}

export const DEFAULT_TEMPO_OPTIONS: TempoOptions = {
  hopSec: 1 / 150,
  historyLen: 1024,
  minBpm: 60,
  maxBpm: 190,
  analyseEveryHops: 64,
}

/** Reusable autocorrelation scratch. Sized for any musically plausible lag. */
const acfScratch = new Float32Array(4096)

/** Sub-multiples tried when demoting a harmonic lock, largest divisor first so
 *  the smallest surviving candidate (the fundamental) wins. */
const SUBMULTIPLES = [4, 3, 2] as const

/**
 * Autocorrelate `signal` (mean-removed internally) and return the best lag in
 * [minLag, maxLag] with sub-sample refinement, plus a 0..1 confidence.
 *
 * Pure — separated out so the maths can be tested without a clock.
 */
export function bestLag(
  signal: Float32Array,
  minLag: number,
  maxLag: number,
): { lag: number; confidence: number } {
  const n = signal.length
  const hi = Math.min(maxLag, n - 2)
  if (n < 4 || minLag < 1 || hi <= minLag) return { lag: 0, confidence: 0 }

  let mean = 0
  for (let i = 0; i < n; i += 1) mean += signal[i]
  mean /= n

  let energy = 0
  for (let i = 0; i < n; i += 1) {
    const v = signal[i] - mean
    energy += v * v
  }
  if (energy <= 1e-9) return { lag: 0, confidence: 0 }

  const from = Math.max(1, minLag - 1)
  const to = Math.min(n - 1, hi + 1)
  const acf = acfScratch.length > to ? acfScratch : new Float32Array(to + 1)

  for (let lag = from; lag <= to; lag += 1) {
    let sum = 0
    const limit = n - lag
    for (let i = 0; i < limit; i += 1) {
      sum += (signal[i] - mean) * (signal[i + lag] - mean)
    }
    // Normalise by the full window rather than the overlap length. Dividing by
    // the overlap looks fairer to long lags, but it cancels the natural decay
    // of the autocorrelation and lets a harmonic beat the fundamental: a pulse
    // train correlates equally at every multiple of its period, so the tie gets
    // broken by noise and the tempo comes out at 1/2 or 1/3 of the real one.
    acf[lag] = sum / n
  }

  let peakLag = 0
  let peakValue = -Infinity
  for (let lag = minLag; lag <= hi; lag += 1) {
    if (acf[lag] > peakValue) {
      peakValue = acf[lag]
      peakLag = lag
    }
  }

  if (peakLag === 0 || peakValue <= 0) return { lag: 0, confidence: 0 }

  // Explicitly demote a harmonic lock: if a sub-multiple of the winning lag
  // correlates nearly as well, that shorter lag is the true period.
  for (const divisor of SUBMULTIPLES) {
    const candidate = Math.round(peakLag / divisor)
    if (candidate >= minLag && candidate <= hi && acf[candidate] >= peakValue * 0.8) {
      peakLag = candidate
      peakValue = acf[candidate]
      break
    }
  }

  const prevValue = peakLag - 1 >= from ? acf[peakLag - 1] : 0
  const nextValue = peakLag + 1 <= to ? acf[peakLag + 1] : 0

  const refined = peakLag + parabolicOffset(prevValue, peakValue, nextValue)
  const variance = energy / n
  const confidence = clamp01(peakValue / Math.max(variance, 1e-9))

  return { lag: refined, confidence }
}

export class TempoTracker {
  private options: TempoOptions
  private grid: Float32Array
  private linear: Float32Array
  private cursor = 0
  private filled = 0
  private accumulator = 0
  private slotPeak = 0
  private hopsSinceAnalysis = 0

  /** Current estimate in BPM. 0 until the first confident analysis. */
  bpm = 0
  /** 0..1 sawtooth across one beat. */
  phase = 0
  /** 0..1 confidence in `bpm`. */
  confidence = 0

  constructor(options: Partial<TempoOptions> = {}) {
    this.options = { ...DEFAULT_TEMPO_OPTIONS, ...options }
    this.grid = new Float32Array(this.options.historyLen)
    this.linear = new Float32Array(this.options.historyLen)
  }

  /**
   * Feed one frame. `flux` is the raw spectral flux; `onsetStrength` biases the
   * grid toward detected beats. Advances the phase clock by `dt`.
   */
  push(flux: number, onsetStrength: number, dt: number): void {
    const { hopSec, historyLen, analyseEveryHops, minBpm, maxBpm } = this.options

    // Accumulate the frame's peak into the current fixed-rate slot. Using the
    // peak rather than the mean stops a fast display from diluting transients.
    const strength = flux + onsetStrength * 0.5
    if (strength > this.slotPeak) this.slotPeak = strength

    this.accumulator += dt
    while (this.accumulator >= hopSec) {
      this.accumulator -= hopSec
      this.grid[this.cursor] = this.slotPeak
      this.slotPeak = 0
      this.cursor = (this.cursor + 1) % historyLen
      if (this.filled < historyLen) this.filled += 1
      this.hopsSinceAnalysis += 1
    }

    if (this.hopsSinceAnalysis >= analyseEveryHops && this.filled >= historyLen >> 1) {
      this.hopsSinceAnalysis = 0
      this.analyse(minBpm, maxBpm)
    }

    this.advancePhase(dt)
  }

  /** Pull the phase clock toward zero on a detected beat. */
  syncToOnset(strength: number): void {
    if (this.bpm <= 0) return
    // Only correct toward the beat we are already near, and only partially, so
    // a syncopated hit nudges rather than resets the grid.
    const error = phaseError(this.phase)
    const pull = 0.35 * clamp01(strength) * clamp01(this.confidence * 2)
    this.phase = wrap01(this.phase + error * pull)
  }

  private advancePhase(dt: number): void {
    if (this.bpm <= 0) {
      // With no tempo lock, keep a slow default pulse so nothing sits frozen.
      this.phase = wrap01(this.phase + dt * 0.5)
      return
    }
    this.phase = wrap01(this.phase + (dt * this.bpm) / 60)
  }

  private analyse(minBpm: number, maxBpm: number): void {
    const { hopSec, historyLen } = this.options
    const count = this.filled

    // Unwrap the ring into oldest-first linear order for the autocorrelation.
    const start = (this.cursor - count + historyLen) % historyLen
    for (let i = 0; i < count; i += 1) {
      this.linear[i] = this.grid[(start + i) % historyLen]
    }
    const window = this.linear.subarray(0, count)

    const minLag = Math.max(2, Math.floor(60 / maxBpm / hopSec))
    const maxLag = Math.ceil(60 / minBpm / hopSec)
    const { lag, confidence } = bestLag(window, minLag, maxLag)
    if (lag <= 0 || confidence < 0.08) {
      this.confidence *= 0.7
      return
    }

    let bpm = 60 / (lag * hopSec)

    // Octave correction. Autocorrelation happily locks onto half or double the
    // perceived tempo; nudge the answer into the range humans actually tap.
    if (bpm < 85 && bpm * 2 <= maxBpm) bpm *= 2
    else if (bpm > 175 && bpm / 2 >= minBpm) bpm /= 2

    bpm = clamp(bpm, minBpm, maxBpm)

    if (this.bpm <= 0) {
      this.bpm = bpm
    } else {
      // Ease toward the new estimate so a single bad analysis cannot snap the
      // phase clock, but jump if the change is large (an actual track change).
      const ratio = bpm / this.bpm
      this.bpm = ratio > 1.25 || ratio < 0.8 ? bpm : this.bpm + (bpm - this.bpm) * 0.25
    }
    this.confidence = this.confidence + (confidence - this.confidence) * 0.4
  }

  reset(): void {
    this.grid.fill(0)
    this.cursor = 0
    this.filled = 0
    this.accumulator = 0
    this.slotPeak = 0
    this.hopsSinceAnalysis = 0
    this.bpm = 0
    this.phase = 0
    this.confidence = 0
  }
}
