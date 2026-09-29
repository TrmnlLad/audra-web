/**
 * Log-spaced (constant-Q) band mapping.
 *
 * FFT bins are linear in frequency; hearing is logarithmic. Rendering raw bins
 * gives the classic broken-looking spectrum where the bottom two octaves are
 * crammed into one bar and the top half of the display is permanently dead.
 * Constant-Q spacing puts an equal number of bands per octave, which is what
 * makes the low end legible and the high end alive.
 */

import type { BandGroupName, BandGroups } from './types.ts'
import { clamp01 } from './dsp.ts'

export interface BandMap {
  readonly count: number
  /** First FFT bin belonging to each band. */
  readonly lo: Int32Array
  /** Last FFT bin belonging to each band (inclusive). */
  readonly hi: Int32Array
  /** Geometric centre frequency of each band, in Hz. */
  readonly centerHz: Float32Array
  /**
   * Per-band correction added in byte-dB space before normalising.
   *
   * Recorded music rolls off steeply above a few kHz, so an untilted analyser
   * shows an `air` band that never moves. This applies a gentle positive tilt
   * toward the top so the high bands carry usable signal.
   */
  readonly tilt: Float32Array
}

export interface GroupRange {
  readonly lo: number
  readonly hi: number
}

/** Perceptual band-group edges in Hz, as specified by the visualizer brief. */
export const GROUP_EDGES: Record<BandGroupName, readonly [number, number]> = {
  sub: [20, 60],
  bass: [60, 250],
  lowMid: [250, 500],
  mid: [500, 2000],
  presence: [2000, 6000],
  air: [6000, 16000],
}

export const GROUP_NAMES: readonly BandGroupName[] = [
  'sub',
  'bass',
  'lowMid',
  'mid',
  'presence',
  'air',
]

/**
 * Build the bin ranges for `count` constant-Q bands spanning [minHz, maxHz].
 *
 * Pure and deterministic — this is the piece the unit tests pin down.
 */
export function buildBandMap(
  fftSize: number,
  sampleRate: number,
  count: number,
  minHz: number,
  maxHz: number,
  tiltDb = 10,
  dbRange = 83,
): BandMap {
  const binCount = Math.max(1, Math.floor(fftSize / 2))
  const nyquist = sampleRate / 2
  const hzPerBin = nyquist / binCount

  const lo = new Int32Array(count)
  const hi = new Int32Array(count)
  const centerHz = new Float32Array(count)
  const tilt = new Float32Array(count)

  const top = Math.min(maxHz, nyquist)
  const span = Math.log(top / minHz)
  // getByteFrequencyData maps [minDecibels, maxDecibels] onto 0..255.
  const tiltScale = (tiltDb / dbRange) * 255

  for (let i = 0; i < count; i += 1) {
    const f0 = minHz * Math.exp((span * i) / count)
    const f1 = minHz * Math.exp((span * (i + 1)) / count)
    centerHz[i] = Math.sqrt(f0 * f1)

    let b0 = Math.floor(f0 / hzPerBin)
    let b1 = Math.ceil(f1 / hzPerBin) - 1

    b0 = b0 < 0 ? 0 : b0 > binCount - 1 ? binCount - 1 : b0
    b1 = b1 < b0 ? b0 : b1 > binCount - 1 ? binCount - 1 : b1

    lo[i] = b0
    hi[i] = b1
    // Ramp the tilt in logarithmically so it is ~0 at minHz and +tiltDb at maxHz.
    tilt[i] = tiltScale * (Math.log(centerHz[i] / minHz) / span)
  }

  return { count, lo, hi, centerHz, tilt }
}

/**
 * Reduce raw byte FFT data into normalised band energies.
 *
 * Takes the maximum bin within each band rather than the mean: a narrow, loud
 * partial should light its band fully instead of being averaged into mush by
 * the dozens of near-silent bins beside it in the upper octaves.
 */
export function mapBands(data: Uint8Array, map: BandMap, out: Float32Array): void {
  const { lo, hi, tilt, count } = map
  for (let i = 0; i < count; i += 1) {
    const start = lo[i]
    const end = hi[i]
    let peak = 0
    for (let bin = start; bin <= end; bin += 1) {
      const v = data[bin]
      if (v > peak) peak = v
    }
    out[i] = clamp01((peak + tilt[i]) / 255)
  }
}

/** Resolve which band indices fall inside each perceptual group. */
export function buildGroupRanges(map: BandMap): Record<BandGroupName, GroupRange> {
  const ranges = {} as Record<BandGroupName, GroupRange>
  for (const name of GROUP_NAMES) {
    const [fLo, fHi] = GROUP_EDGES[name]
    let first = -1
    let last = -1
    for (let i = 0; i < map.count; i += 1) {
      const hz = map.centerHz[i]
      if (hz >= fLo && hz < fHi) {
        if (first === -1) first = i
        last = i
      }
    }
    // Every group must own at least one band, even at low band counts.
    if (first === -1) {
      let nearest = 0
      let best = Infinity
      const target = Math.sqrt(fLo * fHi)
      for (let i = 0; i < map.count; i += 1) {
        const d = Math.abs(Math.log(map.centerHz[i] / target))
        if (d < best) {
          best = d
          nearest = i
        }
      }
      first = nearest
      last = nearest
    }
    ranges[name] = { lo: first, hi: last }
  }
  return ranges
}

/** Average the band energies inside each group into `out`. */
export function reduceGroups(
  bands: Float32Array,
  ranges: Record<BandGroupName, GroupRange>,
  out: BandGroups,
): void {
  for (const name of GROUP_NAMES) {
    const { lo, hi } = ranges[name]
    let sum = 0
    for (let i = lo; i <= hi; i += 1) sum += bands[i]
    out[name] = sum / (hi - lo + 1)
  }
}

/**
 * Spectral centroid ("brightness") normalised to 0..1 across the mapped range.
 *
 * Computed over bands rather than raw bins so it inherits the constant-Q
 * weighting — otherwise the linear bin distribution biases it permanently high.
 */
export function spectralCentroid(bands: Float32Array, map: BandMap): number {
  let weighted = 0
  let total = 0
  for (let i = 0; i < map.count; i += 1) {
    const energy = bands[i]
    weighted += energy * i
    total += energy
  }
  if (total <= 1e-6) return 0
  return clamp01(weighted / total / Math.max(1, map.count - 1))
}
