/**
 * Waveform conditioning for ribbon-style visuals.
 *
 * The line you see in a polished music visualizer is not the raw waveform.
 * Raw PCM at 60 fps is visually incoherent: it is dense, it jitters violently
 * frame to frame because each frame samples a different window, and drawing it
 * directly gives you noise rather than motion.
 *
 * The pipeline here is the standard fix, in order:
 *
 *   PCM → peak-preserving decimation → temporal EMA → Savitzky-Golay
 *       → spring simulation → Catmull-Rom subdivision
 *       → slope / velocity / curvature
 *
 * Each stage earns its place:
 *
 *  - **Peak-preserving decimation** rather than averaging. Averaging a window of
 *    PCM toward its mean destroys transients — a kick is a brief excursion, and
 *    the mean of a window containing one is close to the mean of a window
 *    without it. Taking the extreme keeps the punch.
 *  - **Temporal EMA** removes frame-to-frame jitter. This is the single biggest
 *    contributor to the line looking "buttery" instead of noisy.
 *  - **Savitzky-Golay** smooths along the line without flattening peaks, which
 *    is exactly what a box blur or neighbour average would do. It fits a local
 *    polynomial instead of averaging, so a sharp kick survives while noise dies.
 *  - **Spring physics** gives the line inertia, so it overshoots and settles
 *    rather than snapping to each new target. This is what reads as "elastic".
 *  - **Catmull-Rom** interpolates through every control point (unlike a Bezier),
 *    turning a coarse polyline into a continuous curve.
 *
 * Everything here is pure and allocation-free after construction.
 */

import { clamp01 } from './dsp.ts'

/** 7-point quadratic Savitzky-Golay kernel, normalised by 21. */
const SG_KERNEL = [-2, 3, 6, 7, 6, 3, -2] as const
const SG_NORM = 21
const SG_HALF = 3

export interface WaveformOptions {
  /** Control points extracted from the PCM window. */
  controlCount: number
  /** Catmull-Rom subdivisions between control points. */
  subdivisions: number
  /** Temporal smoothing weight for the previous frame, 0..1. Higher = smoother. */
  ema: number
  /** Spring constant pulling the line toward its target. */
  stiffness: number
  /** Spring velocity retention per step. */
  damping: number
}

export const DEFAULT_WAVEFORM_OPTIONS: WaveformOptions = {
  controlCount: 160,
  subdivisions: 8,
  ema: 0.84,
  stiffness: 0.15,
  damping: 0.82,
}

/**
 * Decimate `pcm` to `out.length` control points, keeping the largest excursion
 * in each group rather than its mean.
 */
export function decimatePeak(pcm: Float32Array, out: Float32Array): void {
  const groups = out.length
  if (groups === 0) return
  const stride = pcm.length / groups

  for (let g = 0; g < groups; g += 1) {
    const start = Math.floor(g * stride)
    const end = Math.min(pcm.length, Math.floor((g + 1) * stride))
    let extreme = 0
    let magnitude = -1
    for (let i = start; i < end; i += 1) {
      const v = pcm[i]
      const m = v < 0 ? -v : v
      if (m > magnitude) {
        magnitude = m
        extreme = v
      }
    }
    out[g] = extreme
  }
}

/**
 * Savitzky-Golay smoothing along the array. Edges fall back to the input value,
 * which is fine here because the ribbon fades out at both ends anyway.
 */
export function savitzkyGolay(input: Float32Array, out: Float32Array): void {
  const n = input.length
  for (let i = 0; i < n; i += 1) {
    if (i < SG_HALF || i >= n - SG_HALF) {
      out[i] = input[i]
      continue
    }
    let sum = 0
    for (let k = -SG_HALF; k <= SG_HALF; k += 1) {
      sum += input[i + k] * SG_KERNEL[k + SG_HALF]
    }
    out[i] = sum / SG_NORM
  }
}

/** Catmull-Rom interpolation between p1 and p2, with p0/p3 as neighbours. */
export function catmullRom(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  t: number,
): number {
  const t2 = t * t
  const t3 = t2 * t
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  )
}

export class WaveformProcessor {
  readonly controlCount: number
  readonly renderCount: number

  /** Smoothed, subdivided amplitude in roughly -1..1. */
  readonly points: Float32Array
  /** d(amplitude)/d(index), for tangents and normals. */
  readonly slope: Float32Array
  /** Temporal rate of change per second — what particles inherit as motion. */
  readonly velocity: Float32Array
  /** |second derivative| along the line, normalised. High at sharp kinks. */
  readonly curvature: Float32Array

  private options: WaveformOptions
  private control: Float32Array
  private smoothed: Float32Array
  private filtered: Float32Array
  private springPos: Float32Array
  private springVel: Float32Array
  private previous: Float32Array
  private primed = false

  constructor(options: Partial<WaveformOptions> = {}) {
    this.options = { ...DEFAULT_WAVEFORM_OPTIONS, ...options }
    const { controlCount, subdivisions } = this.options

    this.controlCount = controlCount
    this.renderCount = controlCount * subdivisions

    this.control = new Float32Array(controlCount)
    this.smoothed = new Float32Array(controlCount)
    this.filtered = new Float32Array(controlCount)
    this.springPos = new Float32Array(controlCount)
    this.springVel = new Float32Array(controlCount)

    this.points = new Float32Array(this.renderCount)
    this.slope = new Float32Array(this.renderCount)
    this.velocity = new Float32Array(this.renderCount)
    this.curvature = new Float32Array(this.renderCount)
    this.previous = new Float32Array(this.renderCount)
  }

  /**
   * Advance one frame.
   *
   * `steps` is how many fixed spring steps to run — the caller owns the
   * accumulator so the spring stays frame-rate independent with the fixed
   * per-step constants the look depends on.
   */
  process(pcm: Float32Array, dt: number, steps: number, gain = 1): void {
    const { ema, stiffness, damping, subdivisions } = this.options
    const n = this.controlCount

    decimatePeak(pcm, this.control)
    if (gain !== 1) {
      for (let i = 0; i < n; i += 1) this.control[i] *= gain
    }

    if (!this.primed) {
      this.smoothed.set(this.control)
      this.springPos.set(this.control)
      this.primed = true
    } else {
      for (let i = 0; i < n; i += 1) {
        this.smoothed[i] = this.smoothed[i] * ema + this.control[i] * (1 - ema)
      }
    }

    savitzkyGolay(this.smoothed, this.filtered)

    // Spring toward the filtered target. Fixed-step so stiffness and damping
    // keep their tuned meaning regardless of display rate.
    const stepCount = Math.max(1, Math.min(4, steps))
    for (let s = 0; s < stepCount; s += 1) {
      for (let i = 0; i < n; i += 1) {
        this.springVel[i] += (this.filtered[i] - this.springPos[i]) * stiffness
        this.springVel[i] *= damping
        this.springPos[i] += this.springVel[i]
      }
    }

    // Catmull-Rom subdivision into the render buffer.
    const points = this.points
    const spring = this.springPos
    for (let i = 0; i < n; i += 1) {
      const p0 = spring[i === 0 ? 0 : i - 1]
      const p1 = spring[i]
      const p2 = spring[i + 1 < n ? i + 1 : n - 1]
      const p3 = spring[i + 2 < n ? i + 2 : n - 1]
      for (let s = 0; s < subdivisions; s += 1) {
        points[i * subdivisions + s] = catmullRom(p0, p1, p2, p3, s / subdivisions)
      }
    }

    // Slope, curvature and temporal velocity over the subdivided line.
    const m = this.renderCount
    const inverseDt = dt > 1e-6 ? 1 / dt : 0
    for (let i = 0; i < m; i += 1) {
      const prev = points[i === 0 ? 0 : i - 1]
      const next = points[i + 1 < m ? i + 1 : m - 1]
      this.slope[i] = (next - prev) * 0.5
      // Second difference: large where the line kinks sharply, which is exactly
      // where a transient just landed.
      this.curvature[i] = clamp01(Math.abs(next - 2 * points[i] + prev) * 24)
      this.velocity[i] = (points[i] - this.previous[i]) * inverseDt
    }
    this.previous.set(points)
  }

  reset(): void {
    this.primed = false
    this.control.fill(0)
    this.smoothed.fill(0)
    this.filtered.fill(0)
    this.springPos.fill(0)
    this.springVel.fill(0)
    this.points.fill(0)
    this.slope.fill(0)
    this.velocity.fill(0)
    this.curvature.fill(0)
    this.previous.fill(0)
  }
}
