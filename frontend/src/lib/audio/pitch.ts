/**
 * Monophonic pitch detection and harmonic analysis.
 *
 * Why a visualizer wants pitch at all: a real Chladni plate's mode numbers are
 * set by the frequency driving it. Higher note, finer pattern. So mapping a
 * detected pitch onto the mode numbers is not decoration — it is the physics
 * the scene is already simulating, and it makes the plate follow a melody
 * rather than just a level meter.
 *
 * Detection uses the Harmonic Product Spectrum. A pitched sound puts energy at
 * f, 2f, 3f, 4f…, so multiplying the spectrum by downsampled copies of itself
 * reinforces the true fundamental and suppresses everything else. It is cheap
 * (a few hundred multiplies), needs no autocorrelation buffer, and — unlike
 * taking the loudest peak — does not confidently report the second harmonic
 * whenever it happens to be louder than the first, which for most real
 * instruments is often.
 */

import { clamp01 } from './dsp.ts'

export interface PitchEstimate {
  /** Fundamental bin, 0 when nothing pitched was found. */
  bin: number
  /** Geometric-mean harmonic strength, 0..1. */
  strength: number
  /** How far the winner stands above the field, 0..1. */
  confidence: number
}

const EMPTY: PitchEstimate = { bin: 0, strength: 0, confidence: 0 }

/**
 * Harmonic Product Spectrum over `[loBin, hiBin]`.
 *
 * Scores each candidate by the geometric mean of its first `harmonics`
 * partials, which keeps the result on the same 0..255 scale as the input
 * regardless of how many harmonics are used.
 */
export function harmonicPitch(
  data: Uint8Array,
  loBin: number,
  hiBin: number,
  harmonics = 4,
): PitchEstimate {
  const bins = data.length
  const lo = Math.max(1, loBin)
  // A candidate is only testable if all of its partials are in range.
  const hi = Math.min(hiBin, Math.floor((bins - 1) / harmonics))
  if (hi <= lo) return EMPTY

  let bestBin = 0
  let bestScore = 0
  let total = 0
  let count = 0

  for (let b = lo; b <= hi; b += 1) {
    // Geometric mean via logs: cheaper to reason about than a raw product, and
    // it cannot overflow or collapse to zero on a single silent partial.
    let logSum = 0
    for (let k = 1; k <= harmonics; k += 1) {
      logSum += Math.log(data[b * k] + 1)
    }
    const score = Math.exp(logSum / harmonics) - 1
    total += score
    count += 1
    if (score > bestScore) {
      bestScore = score
      bestBin = b
    }
  }

  if (bestBin === 0 || bestScore <= 0) return EMPTY

  const mean = count > 0 ? total / count : 0
  // A clear pitch stands well above the average candidate; noise does not.
  const confidence = mean > 1e-6 ? clamp01((bestScore / mean - 1) / 3) : 0

  return { bin: bestBin, strength: clamp01(bestScore / 255), confidence }
}

/**
 * Count strong local maxima in a band — a cheap stand-in for polyphony.
 *
 * One note gives one peak plus its harmonics; a held chord gives several
 * independent peak clusters. This does not identify the chord, it just
 * separates "something is being held" from "one line is being played", which is
 * all a visual needs to tell a pad from a lead.
 */
export function spectralPeakCount(
  data: Uint8Array,
  loBin: number,
  hiBin: number,
  threshold = 96,
): number {
  const limit = Math.min(hiBin, data.length - 2)
  const start = Math.max(1, loBin)
  let peaks = 0
  for (let i = start; i <= limit; i += 1) {
    const v = data[i]
    if (v < threshold) continue
    if (v >= data[i - 1] && v > data[i + 1]) peaks += 1
  }
  return peaks
}

/** Bin index → frequency in Hz. */
export function binToHz(bin: number, fftSize: number, sampleRate: number): number {
  return (bin * sampleRate) / fftSize
}

/**
 * Position within the octave, 0..1, wrapping at each octave.
 * Equal for every C, every C#, and so on — so it tracks the note rather than
 * the register, which is what colour should follow.
 */
export function pitchClassOf(hz: number): number {
  if (!(hz > 0)) return 0
  const semitones = Math.log2(hz / 440) * 12
  const wrapped = ((semitones % 12) + 12) % 12
  return wrapped / 12
}

/** Log-normalised position of `hz` within [loHz, hiHz], 0..1. */
export function normalisePitch(hz: number, loHz: number, hiHz: number): number {
  if (!(hz > 0) || hiHz <= loHz) return 0
  return clamp01(Math.log(hz / loHz) / Math.log(hiHz / loHz))
}
