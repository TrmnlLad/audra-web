/**
 * Onset detection by spectral flux with an adaptive median threshold.
 *
 * Amplitude thresholds do not work on modern masters: everything is compressed
 * to within a few dB of the ceiling, so a kick that is obviously a beat to a
 * listener barely moves the RMS. Spectral flux — the positive-rectified,
 * bin-to-bin increase in magnitude — measures *change* rather than level, which
 * survives compression. The threshold is a rolling median of recent flux rather
 * than a constant, so a dense passage does not fire continuously and a sparse
 * one still fires at all.
 */

import { clamp01, medianInto, meanOf } from './dsp.ts'

export interface OnsetOptions {
  /** Frames of flux history feeding the adaptive threshold. */
  historySize: number
  /** Multiplier on the rolling median. Higher = fewer, stronger onsets. */
  sensitivity: number
  /** Absolute floor so digital silence cannot produce onsets. */
  floor: number
  /** Minimum seconds between onsets — rejects the double-trigger on one transient. */
  minInterval: number
}

export const DEFAULT_ONSET_OPTIONS: OnsetOptions = {
  historySize: 48,
  sensitivity: 1.6,
  floor: 0.012,
  // ~545 BPM of onsets — far beyond anything musical, but tight enough to stop
  // a noisy transient (a hi-hat, a crash) firing three times on its own attack.
  minInterval: 0.11,
}

/**
 * Positive-rectified spectral flux between two byte spectra, normalised to
 * roughly 0..1. Only increases count — decay is not an onset.
 */
export function spectralFlux(current: Uint8Array, previous: Uint8Array): number {
  const n = Math.min(current.length, previous.length)
  if (n === 0) return 0
  let sum = 0
  for (let i = 0; i < n; i += 1) {
    const diff = current[i] - previous[i]
    if (diff > 0) sum += diff
  }
  return sum / (n * 255)
}

/**
 * Spectral flux restricted to a bin range.
 *
 * This is what separates a kick from a hi-hat. Both are transients and both
 * spike the full-spectrum flux, so a single detector cannot tell them apart —
 * but a kick moves almost no energy above 200 Hz and a hat moves almost none
 * below 5 kHz, so band-limiting the same measurement isolates them cleanly.
 */
export function spectralFluxRange(
  current: Uint8Array,
  previous: Uint8Array,
  loBin: number,
  hiBin: number,
): number {
  const limit = Math.min(hiBin, current.length - 1, previous.length - 1)
  const start = Math.max(0, loBin)
  if (limit < start) return 0
  let sum = 0
  for (let i = start; i <= limit; i += 1) {
    const diff = current[i] - previous[i]
    if (diff > 0) sum += diff
  }
  return sum / ((limit - start + 1) * 255)
}

/**
 * Spectral "peakiness" over a bin range, 0 (flat/noisy) to 1 (strongly tonal).
 *
 * A proper spectral-flatness measure is the ratio of geometric to arithmetic
 * mean, which costs a pow per bin. The standard deviation of the dB spectrum
 * separates the same two cases nearly as well for a fraction of the cost: a
 * harmonic sound puts tall partials next to empty valleys and so has a wide
 * spread, while noise sits at a roughly constant level across the band.
 *
 * Operates directly on the byte spectrum, which is already dB-scaled.
 */
export function spectralPeakiness(
  data: Uint8Array,
  loBin: number,
  hiBin: number,
  scale = 46,
): number {
  const limit = Math.min(hiBin, data.length - 1)
  const start = Math.max(0, loBin)
  const count = limit - start + 1
  if (count < 4) return 0

  let sum = 0
  for (let i = start; i <= limit; i += 1) sum += data[i]
  const mean = sum / count

  let variance = 0
  for (let i = start; i <= limit; i += 1) {
    const d = data[i] - mean
    variance += d * d
  }
  const deviation = Math.sqrt(variance / count)
  return clamp01(deviation / scale)
}

/** Mean level over a bin range, normalised to 0..1. */
export function bandMean(data: Uint8Array, loBin: number, hiBin: number): number {
  const limit = Math.min(hiBin, data.length - 1)
  const start = Math.max(0, loBin)
  if (limit < start) return 0
  let sum = 0
  for (let i = start; i <= limit; i += 1) sum += data[i]
  return sum / ((limit - start + 1) * 255)
}

/** Inclusive FFT bin range covering [loHz, hiHz]. */
export function binRange(
  fftSize: number,
  sampleRate: number,
  loHz: number,
  hiHz: number,
): [number, number] {
  const bins = Math.max(1, Math.floor(fftSize / 2))
  const hzPerBin = sampleRate / 2 / bins
  const lo = Math.max(0, Math.min(bins - 1, Math.floor(loHz / hzPerBin)))
  const hi = Math.max(lo, Math.min(bins - 1, Math.ceil(hiHz / hzPerBin)))
  return [lo, hi]
}

export class OnsetDetector {
  private history: Float32Array
  private scratch: Float32Array
  private filled = 0
  private cursor = 0
  private previousFlux = 0
  private lastOnsetTime = -Infinity
  private options: OnsetOptions

  /** Current adaptive threshold — exposed for debugging and instrumentation. */
  threshold = 0
  /** Decaying 1→0 envelope since the last onset. */
  envelope = 0

  constructor(options: Partial<OnsetOptions> = {}) {
    this.options = { ...DEFAULT_ONSET_OPTIONS, ...options }
    this.history = new Float32Array(this.options.historySize)
    this.scratch = new Float32Array(this.options.historySize)
  }

  /**
   * Feed one frame of flux. Returns true exactly on the frame an onset starts.
   *
   * `time` is in seconds and only needs to be monotonic.
   */
  push(flux: number, time: number, dt: number): boolean {
    const { sensitivity, floor, minInterval, historySize } = this.options

    const median = medianInto(this.history, this.filled, this.scratch)
    const mean = meanOf(this.history, this.filled)
    // Blend median (robust to the onsets themselves) with mean (tracks density).
    this.threshold = Math.max(floor, median * sensitivity + mean * 0.25)

    const rising = flux > this.previousFlux
    const loudEnough = flux > this.threshold
    const settled = time - this.lastOnsetTime >= minInterval
    const isOnset = this.filled >= 8 && rising && loudEnough && settled

    if (isOnset) {
      this.lastOnsetTime = time
      // Scale the kick by how far past threshold we got, so a soft hat and a
      // downbeat do not produce identical motion.
      this.envelope = clamp01(0.55 + (flux / Math.max(this.threshold, 1e-5) - 1) * 0.5)
    } else {
      // ~180 ms half-life, frame-rate independent.
      this.envelope *= Math.exp(-dt / 0.26)
    }

    this.history[this.cursor] = flux
    this.cursor = (this.cursor + 1) % historySize
    if (this.filled < historySize) this.filled += 1
    this.previousFlux = flux

    return isOnset
  }

  reset(): void {
    this.history.fill(0)
    this.filled = 0
    this.cursor = 0
    this.previousFlux = 0
    this.lastOnsetTime = -Infinity
    this.threshold = 0
    this.envelope = 0
  }
}
