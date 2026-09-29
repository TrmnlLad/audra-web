/**
 * Shared types for the Audra audio-analysis layer.
 *
 * Everything here is framework-agnostic — no React, no DOM beyond the Web Audio
 * types. The renderer consumes `AudioFrame` and nothing else.
 */

export type BandGroupName = 'sub' | 'bass' | 'lowMid' | 'mid' | 'presence' | 'air'

/** Per-frame energy for each perceptual band group, 0..1 (may transiently exceed 1). */
export type BandGroups = Record<BandGroupName, number>

/**
 * One frame of analysis.
 *
 * IMPORTANT: the engine reuses a single frame object and its typed arrays every
 * tick to keep the hot loop allocation-free. Consumers must treat it as
 * read-only and must not retain the arrays across frames.
 */
export interface AudioFrame {
  /** Seconds since the engine started producing frames. */
  time: number
  /** Seconds since the previous frame, clamped to a sane maximum. */
  dt: number

  /** Envelope-followed, log-spaced band energies in 0..1. Length = bandCount. */
  bands: Float32Array
  /** Slow-decaying peak hold per band, 0..1. */
  peaks: Float32Array
  /** Perceptual groupings of `bands`. */
  groups: BandGroups

  /** Normalised spectral flux for this frame, 0..~1. */
  flux: number
  /** True on the frame an onset was detected. */
  isOnset: boolean
  /** Decaying onset envelope, 1 at the onset then falling. Use this, not isOnset, for motion. */
  onset: number

  /**
   * Per-instrument onset envelopes, 0..1, each decaying from its own hit.
   *
   * Detected from band-limited spectral flux rather than the full-spectrum
   * flux, because a single generic "onset" makes every element of a scene react
   * to every sound. Splitting them is most of what gives a visualizer
   * personality: kicks can drive scale, snares a bloom, hats fine sparkle.
   */
  kick: number
  snare: number
  hat: number
  isKick: boolean
  isSnare: boolean
  isHat: boolean

  /**
   * Sustained pitched mid-range energy, 0..1 — vocals, leads, chopped stabs.
   *
   * Gated on `tonality`, because energy alone in the vocal band cannot tell a
   * held note from a snare: both are loud in the same octaves. What separates
   * them is that one is harmonic and the other is noise.
   */
  vocal: number
  /** Attack envelope for a vocal/lead entry — the "chop" in a chopped vocal. */
  chop: number
  isChop: boolean
  /**
   * How pitched the current sound is, 0 (noise) to 1 (strongly harmonic).
   * Derived from the spread of the spectrum: tonal material has tall peaks and
   * deep valleys, noise is flat.
   */
  tonality: number

  /**
   * Melodic content — synth leads, keys, plucks, any played line.
   *
   * `lead` is bright tonal energy with a fast attack (a line being played);
   * `keys` is sustained polyphonic tonal energy (a chord being held). They are
   * separated by *character* rather than by frequency band, because a lead and
   * a pad routinely occupy the same octaves.
   */
  lead: number
  keys: number
  /** Seconds-scaled 0..1: how long tonal content has been continuously held. */
  sustain: number
  /** Polyphony proxy from spectral peak count, 0 (one line) to 1 (dense chord). */
  harmonicity: number

  /**
   * Dominant pitch, log-normalised 0..1 across the melodic range.
   *
   * Worth having because a Chladni plate's mode numbers are physically set by
   * its driving frequency: feeding pitch into the mode numbers makes the
   * pattern track a melody rather than a level meter.
   */
  pitch: number
  /** Dominant pitch in Hz. 0 when nothing pitched is present. */
  pitchHz: number
  /** Position within the octave, 0..1. Equal for every C, every C#, and so on. */
  pitchClass: number
  /** Confidence in the pitch estimate, 0..1. */
  pitchConfidence: number

  /** Current tempo estimate in BPM. 0 until confident. */
  bpm: number
  /** Sawtooth 0→1 across one beat. Lets a simulation anticipate the next beat. */
  beatPhase: number
  /** 0..1 confidence in the tempo estimate. */
  tempoConfidence: number

  /**
   * Sidechain-style recovery envelope: dives toward 0 on every beat and swells
   * back to 1 before the next one.
   *
   * This is the single strongest "dance music" cue there is — the ducking
   * pump is what a compressor keyed to the kick does to every other element in
   * the mix, and eyes read it the same way ears do. Multiply scale, brightness
   * or force by it and the whole scene breathes with the track.
   */
  pump: number
  /**
   * How far the current moment exceeds the recent norm, 0..1. Spikes on drops
   * and big hits, sits near 0 through steady passages. Use it for the reactions
   * that should only happen a few times a track.
   */
  impact: number

  /** Spectral centroid mapped to 0..1 ("brightness"). Drives colour temperature. */
  centroid: number
  /** Auto-gained loudness, 0..1. Drives global energy. */
  rms: number
  /** Raw pre-gain RMS, 0..1. Use to detect actual silence. */
  level: number
  /** Instantaneous peak sample magnitude, gained, 0..1. Good for quick flashes. */
  peak: number
  /**
   * Crest factor (peak ÷ RMS) mapped to 0..1 — how punchy the moment is.
   * High on sparse, transient material; low on a wall-of-sound drop.
   */
  crest: number
  /**
   * Stereo width, 0 (mono) to 1 (fully decorrelated). Drives horizontal spread.
   * Always 0 when the stereo taps could not be built.
   */
  stereoWidth: number
  /** Slowly-integrated energy — good for things that should not twitch. */
  energy: number
  /** The normalisation gain currently applied. */
  gain: number

  /** Conditioned time-domain waveform for ribbon-style scenes. */
  wave: WaveformData

  /** Whether the element is playing right now. */
  playing: boolean
  /** True when the signal is effectively silent. */
  silent: boolean
  /**
   * True when frames are synthesised rather than measured — the analyser could
   * not be built, or returned digital silence while audio was audible (the
   * signature of a CORS-tainted graph). The visualizer stays alive either way.
   */
  synthetic: boolean
}

/**
 * The conditioned waveform, ready to draw as a ribbon.
 *
 * All four arrays are live references into the processor and are rewritten in
 * place every frame — read them, do not retain them.
 */
export interface WaveformData {
  /** Subdivided, smoothed amplitude, roughly -1..1. */
  points: Float32Array
  /** d(amplitude)/d(index) — gives the tangent, and from it the normal. */
  slope: Float32Array
  /** Temporal rate of change per second. Particles inherit this as motion. */
  velocity: Float32Array
  /** Normalised |second derivative|. Peaks where a transient just kinked the line. */
  curvature: Float32Array
  /** Number of valid entries in each array. */
  count: number
}

export interface AnalyserSettings {
  fftSize: number
  bandCount: number
  minHz: number
  maxHz: number
  /** dB window mapped onto the 0..255 byte range by getByteFrequencyData. */
  minDecibels: number
  maxDecibels: number
  /** Envelope follower attack in milliseconds. */
  attackMs: number
  /** Envelope follower release in milliseconds. */
  releaseMs: number
}

export const DEFAULT_SETTINGS: AnalyserSettings = {
  fftSize: 2048,
  // 64 log-spaced bands is the common choice for GPU visualizers: fine enough
  // to read as a continuous spectrum, coarse enough to stay stable frame to
  // frame without heavy smoothing.
  bandCount: 64,
  minHz: 30,
  maxHz: 16000,
  minDecibels: -95,
  maxDecibels: -12,
  attackMs: 8,
  // Short enough that a four-on-the-floor kick fully resets between beats at
  // 128 BPM (≈470 ms apart); a longer release smears consecutive hits into one
  // sustained level and the picture stops articulating the rhythm.
  releaseMs: 170,
}
