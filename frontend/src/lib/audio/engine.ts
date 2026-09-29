/**
 * The analysis engine: one rAF loop, one frame object, shared by every
 * visualizer surface in the app.
 *
 * Design constraints:
 *  - Exactly one loop, ever. Two visualizers mounted at once (mobile now-playing
 *    over the mini player, say) share this instance by refcount.
 *  - Zero allocation per frame. Every buffer is created once; the frame object
 *    is mutated in place and handed out by reference.
 *  - The loop stops entirely when the document is hidden or the last consumer
 *    releases. A visualizer that keeps simulating in a background tab is a
 *    battery bug, and on an installed iOS PWA it is a thermal one.
 */

import {
  buildBandMap,
  buildGroupRanges,
  mapBands,
  reduceGroups,
  spectralCentroid,
  type BandMap,
  type GroupRange,
} from './bands.ts'
import { publishFrame } from './bus.ts'
import { approach, clamp01, EnvelopeBank } from './dsp.ts'
import {
  canStartAudioGraph,
  getAudioGraph,
  onFirstGesture,
  resumeGraph,
  type AudioGraph,
} from './graph.ts'
import {
  AutoGain,
  BandNormalizer,
  correlation,
  peakOf,
  rmsOf,
  rmsOfBytes,
} from './loudness.ts'
import {
  bandMean,
  binRange,
  OnsetDetector,
  spectralFlux,
  spectralFluxRange,
  spectralPeakiness,
} from './onset.ts'
import {
  binToHz,
  harmonicPitch,
  normalisePitch,
  pitchClassOf,
  spectralPeakCount,
} from './pitch.ts'
import { TempoTracker } from './tempo.ts'
import { WaveformProcessor } from './waveform.ts'
import {
  DEFAULT_SETTINGS,
  type AnalyserSettings,
  type AudioFrame,
  type BandGroupName,
  type BandGroups,
} from './types.ts'

/** Longest step the analysis will accept. Guards against a backgrounded tab. */
const MAX_DT = 0.05

/** How long the spectrum may read as digital silence during playback before
 *  we conclude the graph is dead and switch to synthesis. */
const SILENT_GRAPH_TIMEOUT = 2.5

/**
 * Frequency windows for per-instrument onset detection.
 *
 * Chosen to be mutually exclusive rather than to capture each instrument fully:
 * the point is separation, not fidelity. The snare window deliberately sits on
 * the body rather than the crack so it does not also fire on hats.
 */
const KICK_HZ: readonly [number, number] = [20, 130]
const SNARE_HZ: readonly [number, number] = [180, 450]
const HAT_HZ: readonly [number, number] = [6000, 14000]

/**
 * Vocal / lead window. Covers the fundamental and first formants of a sung
 * line and of most chopped-vocal synth patches, while staying clear of the
 * kick below and the hats above.
 */
const VOCAL_HZ: readonly [number, number] = [250, 4000]

/** Bright tonal window — synth leads, plucks, the top of a piano. */
const LEAD_HZ: readonly [number, number] = [600, 6000]

/**
 * Search range for the fundamental. Wide enough for a bass line at the bottom
 * and a lead melody at the top, and deliberately capped well below Nyquist so
 * every candidate's fourth harmonic is still inside the spectrum.
 */
const PITCH_HZ: readonly [number, number] = [150, 2200]

type FrameConsumer = (frame: AudioFrame) => void

function emptyGroups(): BandGroups {
  return { sub: 0, bass: 0, lowMid: 0, mid: 0, presence: 0, air: 0 }
}

export class AudioEngine {
  readonly settings: AnalyserSettings
  readonly frame: AudioFrame

  private element: HTMLAudioElement | null = null
  private graph: AudioGraph | null = null

  private map: BandMap
  private groupRanges: Record<BandGroupName, GroupRange>
  private envelopes: EnvelopeBank

  // Explicitly backed by ArrayBuffer (not ArrayBufferLike): the AnalyserNode
  // write methods reject the SharedArrayBuffer-compatible default.
  private freq: Uint8Array<ArrayBuffer>
  private prevFreq: Uint8Array<ArrayBuffer>
  private timeFloat: Float32Array<ArrayBuffer>
  private timeBytes: Uint8Array<ArrayBuffer>
  private raw: Float32Array<ArrayBuffer>

  private onsetDetector = new OnsetDetector()
  // Hats can legitimately run at 32nd notes (~58 ms at 128 BPM), so their
  // cooldown has to be far shorter than the drums'.
  private kickDetector = new OnsetDetector({ sensitivity: 1.45, minInterval: 0.15 })
  private snareDetector = new OnsetDetector({ sensitivity: 1.7, minInterval: 0.15 })
  private hatDetector = new OnsetDetector({ sensitivity: 1.5, minInterval: 0.055 })
  private chopDetector = new OnsetDetector({ sensitivity: 1.55, minInterval: 0.12 })
  private tempo = new TempoTracker()
  private autoGain = new AutoGain()
  private bandNormalizer: BandNormalizer
  private waveform = new WaveformProcessor()
  private waveAccumulator = 0

  private kickBins: [number, number] = [0, 0]
  private snareBins: [number, number] = [0, 0]
  private hatBins: [number, number] = [0, 0]
  private vocalBins: [number, number] = [0, 0]
  private leadBins: [number, number] = [0, 0]
  private pitchBins: [number, number] = [0, 0]
  private sustainTimer = 0
  private sampleRate = 48000
  private stereoLeft: Float32Array<ArrayBuffer>
  private stereoRight: Float32Array<ArrayBuffer>

  private consumers = new Set<FrameConsumer>()
  private rafId = 0
  private running = false
  private lastTimestamp = 0
  private silentFor = 0
  private fastEnergy = 0
  private slowEnergy = 0
  private disposed = false
  private gestureWait: (() => void) | null = null
  private playWait: (() => void) | null = null

  private onVisibility = (): void => {
    if (document.visibilityState === 'visible') this.start()
    else this.stop()
  }

  constructor(settings: Partial<AnalyserSettings> = {}) {
    this.settings = { ...DEFAULT_SETTINGS, ...settings }
    const { fftSize, bandCount, minHz, maxHz } = this.settings

    // Sample rate is unknown until a context exists; 48 kHz is the near-universal
    // default and the map is rebuilt for real once the graph is attached.
    this.map = buildBandMap(fftSize, 48000, bandCount, minHz, maxHz)
    this.groupRanges = buildGroupRanges(this.map)
    this.envelopes = new EnvelopeBank(
      bandCount,
      this.settings.attackMs,
      this.settings.releaseMs,
    )

    const bins = fftSize / 2
    this.freq = new Uint8Array(bins)
    this.prevFreq = new Uint8Array(bins)
    this.timeFloat = new Float32Array(fftSize)
    this.timeBytes = new Uint8Array(fftSize)
    this.raw = new Float32Array(bandCount)
    this.bandNormalizer = new BandNormalizer(bandCount)
    this.stereoLeft = new Float32Array(512)
    this.stereoRight = new Float32Array(512)
    this.updateBinRanges(48000)

    this.frame = {
      time: 0,
      dt: 0,
      bands: this.envelopes.values,
      peaks: this.envelopes.peaks,
      groups: emptyGroups(),
      flux: 0,
      isOnset: false,
      onset: 0,
      kick: 0,
      snare: 0,
      hat: 0,
      isKick: false,
      isSnare: false,
      isHat: false,
      vocal: 0,
      chop: 0,
      isChop: false,
      tonality: 0,
      lead: 0,
      keys: 0,
      sustain: 0,
      harmonicity: 0,
      pitch: 0,
      pitchHz: 0,
      pitchClass: 0,
      pitchConfidence: 0,
      bpm: 0,
      beatPhase: 0,
      tempoConfidence: 0,
      pump: 1,
      impact: 0,
      peak: 0,
      crest: 0,
      stereoWidth: 0,
      wave: {
        points: this.waveform.points,
        slope: this.waveform.slope,
        velocity: this.waveform.velocity,
        curvature: this.waveform.curvature,
        count: this.waveform.renderCount,
      },
      centroid: 0.35,
      rms: 0,
      level: 0,
      energy: 0,
      gain: 1,
      playing: false,
      silent: true,
      synthetic: false,
    }

    document.addEventListener('visibilitychange', this.onVisibility)
  }

  /**
   * Point the engine at the player's audio element. Idempotent; safe to call
   * with the same element repeatedly and with null to detach.
   *
   * Graph construction may be deferred — see `canStartAudioGraph`. Until it
   * happens the engine synthesises frames, so the visualizer is never frozen
   * while it waits.
   */
  attach(element: HTMLAudioElement | null): void {
    if (this.disposed || element === this.element) return
    this.cancelGestureWait()
    this.element = element
    this.graph = null
    if (!element) return
    this.buildGraph()
  }

  private cancelGestureWait(): void {
    this.gestureWait?.()
    this.gestureWait = null
    if (this.playWait) {
      this.playWait()
      this.playWait = null
    }
  }

  private buildGraph(): void {
    const element = this.element
    if (!element || this.graph || this.disposed) return

    if (!canStartAudioGraph(element)) {
      // Not safe yet. Synthesise, and retry on whichever comes first: a user
      // gesture anywhere, or the element actually starting playback.
      this.frame.synthetic = true
      if (!this.gestureWait) {
        this.gestureWait = onFirstGesture(() => {
          this.gestureWait = null
          this.buildGraph()
        })
      }
      if (!this.playWait) {
        const onPlay = () => {
          this.playWait = null
          element.removeEventListener('play', onPlay)
          this.buildGraph()
        }
        element.addEventListener('play', onPlay)
        this.playWait = () => element.removeEventListener('play', onPlay)
      }
      return
    }

    this.cancelGestureWait()

    const graph = getAudioGraph(element, this.settings)
    if (!graph) {
      // No analysis available. Synthesis keeps the visualizer alive rather than
      // showing a frozen scene, and `frame.synthetic` makes that observable.
      this.frame.synthetic = true
      return
    }

    this.graph = graph
    this.frame.synthetic = false
    this.silentFor = 0
    resumeGraph(graph)

    const bins = graph.analyser.frequencyBinCount
    if (bins !== this.freq.length) {
      this.freq = new Uint8Array(bins)
      this.prevFreq = new Uint8Array(bins)
    }
    const { bandCount, minHz, maxHz, fftSize } = this.settings
    this.map = buildBandMap(fftSize, graph.ctx.sampleRate, bandCount, minHz, maxHz)
    this.groupRanges = buildGroupRanges(this.map)
    this.updateBinRanges(graph.ctx.sampleRate)

    if (graph.left) {
      const size = graph.left.fftSize
      if (size !== this.stereoLeft.length) {
        this.stereoLeft = new Float32Array(size)
        this.stereoRight = new Float32Array(size)
      }
    }
  }

  private updateBinRanges(sampleRate: number): void {
    const { fftSize } = this.settings
    this.kickBins = binRange(fftSize, sampleRate, KICK_HZ[0], KICK_HZ[1])
    this.snareBins = binRange(fftSize, sampleRate, SNARE_HZ[0], SNARE_HZ[1])
    this.hatBins = binRange(fftSize, sampleRate, HAT_HZ[0], HAT_HZ[1])
    this.vocalBins = binRange(fftSize, sampleRate, VOCAL_HZ[0], VOCAL_HZ[1])
    this.leadBins = binRange(fftSize, sampleRate, LEAD_HZ[0], LEAD_HZ[1])
    this.pitchBins = binRange(fftSize, sampleRate, PITCH_HZ[0], PITCH_HZ[1])
    this.sampleRate = sampleRate
  }

  /** Resume the underlying context. Call from a user gesture. */
  resume(): void {
    if (this.graph) resumeGraph(this.graph)
    else this.buildGraph()
  }

  /** True when a real analyser is feeding the loop. */
  get isMeasuring(): boolean {
    return this.graph !== null && !this.frame.synthetic
  }

  /** Reset beat/tempo state on a track change so the old groove is not carried over. */
  notifyTrackChange(): void {
    this.onsetDetector.reset()
    this.kickDetector.reset()
    this.snareDetector.reset()
    this.hatDetector.reset()
    this.chopDetector.reset()
    this.sustainTimer = 0
    this.tempo.reset()
    this.envelopes.reset()
    this.bandNormalizer.reset()
    this.waveform.reset()
    // The gain ceiling is deliberately kept: dropping it would make the first
    // second of every track flash at full scale while the AGC re-converges.
  }

  subscribe(consumer: FrameConsumer): () => void {
    this.consumers.add(consumer)
    this.start()
    return () => {
      this.consumers.delete(consumer)
    }
  }

  private start(): void {
    if (this.running || this.disposed) return
    if (document.visibilityState !== 'visible') return
    this.running = true
    this.lastTimestamp = 0
    this.rafId = requestAnimationFrame(this.tick)
  }

  private stop(): void {
    if (!this.running) return
    this.running = false
    if (this.rafId) cancelAnimationFrame(this.rafId)
    this.rafId = 0
  }

  private tick = (timestamp: number): void => {
    if (!this.running) return
    this.rafId = requestAnimationFrame(this.tick)

    const previous = this.lastTimestamp
    this.lastTimestamp = timestamp
    if (previous === 0) return

    let dt = (timestamp - previous) / 1000
    if (!(dt > 0)) return
    if (dt > MAX_DT) dt = MAX_DT

    this.analyse(dt)

    const frame = this.frame
    publishFrame(frame)
    for (const consumer of this.consumers) {
      try {
        consumer(frame)
      } catch {
        // A scene that throws must not stop analysis or playback. The React
        // error boundary handles surfacing it.
      }
    }
  }

  private analyse(dt: number): void {
    const frame = this.frame
    frame.dt = dt
    frame.time += dt

    const element = this.element
    const playing = element ? !element.paused && !element.ended : false
    frame.playing = playing

    const graph = this.graph
    let usedSynthesis = false

    if (graph) {
      const analyser = graph.analyser
      analyser.getByteFrequencyData(this.freq)

      let spectrumSum = 0
      for (let i = 0; i < this.freq.length; i += 1) spectrumSum += this.freq[i]

      if (playing && spectrumSum === 0) {
        this.silentFor += dt
      } else if (spectrumSum > 0) {
        this.silentFor = 0
        if (frame.synthetic) {
          // Real data came back (e.g. the preview→full-stream swap completed).
          frame.synthetic = false
        }
      }

      if (this.silentFor > SILENT_GRAPH_TIMEOUT && !frame.synthetic) {
        frame.synthetic = true
        // Uniform zeros while audio is audible is the signature of a
        // CORS-tainted media element. Same-origin routing is supposed to make
        // this impossible, so it is worth saying out loud.
        console.warn(
          '[audra/audio] analyser returned silence during playback — ' +
            'the media element may be cross-origin. Falling back to synthesis.',
        )
      }

      if (!frame.synthetic) {
        this.measure(dt, analyser)
      } else {
        usedSynthesis = true
      }
    } else {
      usedSynthesis = true
    }

    if (usedSynthesis) this.synthesise(dt, playing)

    frame.beatPhase = this.tempo.phase
    frame.bpm = this.tempo.bpm
    frame.tempoConfidence = this.tempo.confidence
    frame.onset = this.onsetDetector.envelope
    frame.energy = approach(frame.energy, frame.rms, dt, 0.55)
    frame.silent = frame.level < 0.004

    // --- Pump --------------------------------------------------------------
    // Duck on whichever is stronger: the detected onset, or the beat clock when
    // we trust it. Using the clock as well as the onset means the pump keeps
    // breathing through passages where the kick is buried in the mix.
    // Only let the beat clock drive the pump when the tempo lock is genuinely
    // strong. Autocorrelation on real mixes lands on a neighbouring multiple
    // often enough that a low-confidence estimate is worse than none: it makes
    // the whole scene breathe at a rate the listener cannot hear. The kick
    // envelope below is measured directly and never has that failure mode, so
    // it carries the pump whenever the clock is uncertain.
    const beatDip =
      frame.tempoConfidence > 0.35
        ? Math.exp(-frame.beatPhase * 5.5) * frame.tempoConfidence
        : 0
    // Keyed off the kick where we have one, exactly as a sidechain compressor
    // would be. The generic onset only contributes at reduced weight so hats
    // and vocal transients do not pump the whole scene.
    frame.pump = 1 - clamp01(Math.max(frame.kick, frame.onset * 0.6, beatDip))

    // --- Impact ------------------------------------------------------------
    // Fast envelope against a slow one. A drop is a sustained jump above the
    // recent norm, which a plain level threshold cannot see on a master that is
    // already compressed to the ceiling.
    this.fastEnergy = approach(this.fastEnergy, frame.rms, dt, 0.10)
    this.slowEnergy = approach(this.slowEnergy, frame.rms, dt, 2.8)
    frame.impact = clamp01((this.fastEnergy - this.slowEnergy) * 3.2)
  }

  /** The real path: measure the analyser and derive every signal from it. */
  private measure(dt: number, analyser: AnalyserNode): void {
    const frame = this.frame

    // --- Level -------------------------------------------------------------
    let level: number
    let rawPeak = 0
    if (typeof analyser.getFloatTimeDomainData === 'function') {
      analyser.getFloatTimeDomainData(this.timeFloat)
      level = rmsOf(this.timeFloat)
      rawPeak = peakOf(this.timeFloat)
    } else {
      analyser.getByteTimeDomainData(this.timeBytes)
      level = rmsOfBytes(this.timeBytes)
      rawPeak = level * 1.4
    }
    frame.level = clamp01(level)
    frame.gain = this.autoGain.process(level, dt)
    frame.rms = this.autoGain.apply(level)
    frame.peak = this.autoGain.apply(rawPeak)

    // --- Waveform ----------------------------------------------------------
    // The spring inside runs on fixed steps with tuned per-step constants, so
    // the accumulator lives here rather than inside the processor.
    this.waveAccumulator += dt
    let waveSteps = 0
    while (this.waveAccumulator >= 1 / 120 && waveSteps < 4) {
      this.waveAccumulator -= 1 / 120
      waveSteps += 1
    }
    this.waveform.process(this.timeFloat, dt, Math.max(1, waveSteps), frame.gain)
    // Crest factor in dB, mapped so 0 dB (a square wave) → 0 and ~18 dB → 1.
    frame.crest = level > 1e-4 ? clamp01(Math.log10(rawPeak / level + 1e-6) / 0.9) : 0

    // --- Stereo width ------------------------------------------------------
    const graph = this.graph
    if (graph?.left && graph.right) {
      graph.left.getFloatTimeDomainData(this.stereoLeft)
      graph.right.getFloatTimeDomainData(this.stereoRight)
      const corr = correlation(this.stereoLeft, this.stereoRight)
      // Correlation 1 (mono) → width 0; 0 (uncorrelated) → 1. Smoothed hard,
      // because width is a property of the arrangement, not of any one hit.
      frame.stereoWidth = approach(frame.stereoWidth, clamp01(1 - corr), dt, 0.35)
    }

    // --- Bands -------------------------------------------------------------
    mapBands(this.freq, this.map, this.raw)
    // Per-band rolling normalisation. This replaces a single global gain on the
    // band field: music has vastly less energy up top, so one gain for all
    // bands leaves the treble permanently flat no matter how bright the track.
    this.bandNormalizer.process(this.raw, dt, this.raw)
    this.envelopes.process(this.raw, dt)
    reduceGroups(this.envelopes.values, this.groupRanges, frame.groups)
    frame.centroid = approach(
      frame.centroid,
      spectralCentroid(this.envelopes.values, this.map),
      dt,
      0.28,
    )

    // --- Onsets and tempo --------------------------------------------------
    const flux = spectralFlux(this.freq, this.prevFreq) * 6
    const kickFlux = spectralFluxRange(this.freq, this.prevFreq, this.kickBins[0], this.kickBins[1]) * 6
    const snareFlux =
      spectralFluxRange(this.freq, this.prevFreq, this.snareBins[0], this.snareBins[1]) * 6
    const hatFlux = spectralFluxRange(this.freq, this.prevFreq, this.hatBins[0], this.hatBins[1]) * 6
    const rawVocalFlux =
      spectralFluxRange(this.freq, this.prevFreq, this.vocalBins[0], this.vocalBins[1]) * 6
    // Every flux above must be read before this copy, not after it.
    this.prevFreq.set(this.freq)
    frame.flux = clamp01(flux)

    const isOnset = this.onsetDetector.push(flux, frame.time, dt)
    frame.isOnset = isOnset
    frame.isKick = this.kickDetector.push(kickFlux, frame.time, dt)
    frame.isSnare = this.snareDetector.push(snareFlux, frame.time, dt)
    frame.isHat = this.hatDetector.push(hatFlux, frame.time, dt)
    frame.kick = this.kickDetector.envelope
    frame.snare = this.snareDetector.envelope
    frame.hat = this.hatDetector.envelope

    // --- Vocals and chops --------------------------------------------------
    // Tonality is the discriminator. A snare and a sung note occupy the same
    // octaves and reach the same level, so band energy alone fires on both;
    // weighting by how peaky the spectrum is keeps percussion out of it.
    const tonal = spectralPeakiness(this.freq, this.vocalBins[0], this.vocalBins[1])
    frame.tonality = approach(frame.tonality, tonal, dt, 0.12)

    const vocalLevel = bandMean(this.freq, this.vocalBins[0], this.vocalBins[1])
    frame.vocal = approach(
      frame.vocal,
      clamp01(vocalLevel * 1.7 * frame.tonality * frame.gain),
      dt,
      0.10,
    )

    frame.isChop = this.chopDetector.push(rawVocalFlux * frame.tonality, frame.time, dt)
    frame.chop = this.chopDetector.envelope

    // --- Leads, keys and pitch --------------------------------------------
    const leadLevel = bandMean(this.freq, this.leadBins[0], this.leadBins[1])
    frame.lead = approach(
      frame.lead,
      clamp01(leadLevel * 2.0 * frame.tonality * frame.gain),
      dt,
      0.06,
    )

    // Sustain as a dwell timer rather than an envelope ratio: what separates a
    // held chord from a stab is duration, and duration is what a timer measures.
    const tonalPresent = frame.tonality > 0.52 && leadLevel * frame.gain > 0.20
    this.sustainTimer = tonalPresent ? this.sustainTimer + dt : 0
    frame.sustain = clamp01(this.sustainTimer / 0.8)

    const peaks = spectralPeakCount(this.freq, this.vocalBins[0], this.leadBins[1], 132)
    frame.harmonicity = approach(frame.harmonicity, clamp01((peaks - 5) / 18), dt, 0.25)
    frame.keys = clamp01(frame.sustain * frame.harmonicity * (0.4 + frame.lead))

    const estimate = harmonicPitch(this.freq, this.pitchBins[0], this.pitchBins[1], 4)
    const gatedConfidence = estimate.confidence * frame.tonality
    frame.pitchConfidence = approach(frame.pitchConfidence, gatedConfidence, dt, 0.10)
    if (gatedConfidence > 0.12 && estimate.bin > 0) {
      const hz = binToHz(estimate.bin, this.settings.fftSize, this.sampleRate)
      frame.pitchHz = hz
      frame.pitch = approach(
        frame.pitch,
        normalisePitch(hz, PITCH_HZ[0], PITCH_HZ[1]),
        dt,
        0.06,
      )
      // Not smoothed: notes change discretely, and easing between them would
      // sweep through every colour in between on every note change.
      frame.pitchClass = pitchClassOf(hz)
    }

    // Full-spectrum flux leads, with the kick band reinforcing it. Driving the
    // autocorrelation from the kick alone sounds right in principle — the kick
    // is the beat grid — but measured against real tracks it drifts onto
    // adjacent multiples, because a four-on-the-floor pattern is far more
    // self-similar than the full mix and offers the correlator fewer unique
    // features to lock the period against.
    this.tempo.push(flux + kickFlux * 0.5, this.kickDetector.envelope, dt)
    if (frame.isKick) this.tempo.syncToOnset(this.kickDetector.envelope)
    else if (isOnset && this.tempo.confidence < 0.2) {
      this.tempo.syncToOnset(this.onsetDetector.envelope * 0.5)
    }
  }

  /**
   * The fallback path: a plausible, musically-plausible signal so a failed
   * analyser degrades to "ambient motion" rather than "frozen screen".
   *
   * Deliberately not a fake spectrum analyser — it makes no claim to match the
   * audio. It is slow, wide motion that keeps the scene breathing, driven down
   * to near-stillness when nothing is playing.
   */
  private synthesise(dt: number, playing: boolean): void {
    const frame = this.frame
    const t = frame.time
    const drive = playing ? 1 : 0

    // Target ~112 BPM so the phase clock still has something to lock onto.
    const beatHz = 112 / 60
    const beat = (t * beatHz) % 1
    const pulse = Math.pow(1 - beat, 3)

    const bands = this.raw
    const n = bands.length
    for (let i = 0; i < n; i += 1) {
      const k = i / (n - 1)
      const slow = 0.5 + 0.5 * Math.sin(t * (0.35 + k * 1.6) + i * 0.7)
      const tilt = Math.pow(1 - k, 1.25)
      bands[i] = clamp01(drive * (0.10 + 0.55 * tilt * slow + 0.35 * pulse * tilt))
    }
    this.envelopes.process(bands, dt)
    reduceGroups(this.envelopes.values, this.groupRanges, frame.groups)

    frame.level = drive * 0.22
    frame.gain = 1
    frame.rms = drive * (0.34 + 0.22 * pulse)
    frame.peak = drive * (0.5 + 0.35 * pulse)
    frame.crest = 0.45
    frame.lead = drive * (0.3 + 0.25 * Math.sin(t * 0.9))
    frame.sustain = drive * clamp01(0.5 + 0.5 * Math.sin(t * 0.2))
    frame.harmonicity = drive * 0.4
    frame.keys = frame.sustain * frame.harmonicity
    frame.pitch = clamp01(0.4 + 0.25 * Math.sin(t * 0.31))
    frame.pitchClass = (t * 0.13) % 1
    frame.pitchConfidence = drive * 0.5

    // Synthesise a plausible waveform too, so ribbon scenes keep moving when
    // the analyser is unavailable rather than collapsing to a flat line.
    const synth = this.timeFloat
    for (let i = 0; i < synth.length; i += 1) {
      const u = i / synth.length
      synth[i] =
        drive *
        (Math.sin(u * Math.PI * 12 + t * 2.1) * 0.35 +
          Math.sin(u * Math.PI * 31 - t * 1.3) * 0.18 +
          Math.sin(u * Math.PI * 3 + t * 0.7) * 0.3 * (0.4 + pulse))
    }
    this.waveAccumulator += dt
    let synthSteps = 0
    while (this.waveAccumulator >= 1 / 120 && synthSteps < 4) {
      this.waveAccumulator -= 1 / 120
      synthSteps += 1
    }
    this.waveform.process(synth, dt, Math.max(1, synthSteps), 1)
    frame.stereoWidth = 0.35 + 0.15 * Math.sin(t * 0.11)
    frame.centroid = approach(frame.centroid, 0.34 + 0.16 * Math.sin(t * 0.21), dt, 0.6)
    frame.flux = drive * pulse * 0.5

    const wasBeat = beat < dt * beatHz
    frame.isOnset = wasBeat && playing
    // Stand-in percussion so scenes that key off kick/hat still animate.
    frame.isKick = frame.isOnset
    frame.kick = drive * pulse
    frame.isSnare = playing && Math.abs(beat - 0.5) < dt * beatHz
    frame.snare = drive * Math.pow(1 - Math.abs(beat - 0.5) * 2, 4)
    frame.isHat = playing && (t * beatHz * 2) % 1 < dt * beatHz * 2
    frame.hat = drive * Math.pow(1 - ((t * beatHz * 2) % 1), 5)

    this.onsetDetector.push(frame.flux, frame.time, dt)
    this.tempo.push(frame.flux, frame.isOnset ? 1 : 0, dt)
    if (frame.isOnset) this.tempo.syncToOnset(1)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stop()
    this.cancelGestureWait()
    this.consumers.clear()
    document.removeEventListener('visibilitychange', this.onVisibility)
    publishFrame(null)
    // The AudioContext and MediaElementSource are intentionally NOT torn down:
    // createMediaElementSource cannot be undone, and closing the context would
    // permanently silence the element. The graph outlives the engine by design.
  }
}

// --- Shared instance --------------------------------------------------------

let shared: AudioEngine | null = null
let refCount = 0

/**
 * Get the process-wide engine, attaching it to `element`. Every call must be
 * paired with `releaseAudioEngine()`.
 */
export function acquireAudioEngine(element: HTMLAudioElement | null): AudioEngine {
  if (!shared) shared = new AudioEngine()
  refCount += 1
  shared.attach(element)
  return shared
}

export function releaseAudioEngine(): void {
  refCount = Math.max(0, refCount - 1)
  if (refCount === 0 && shared) {
    shared.dispose()
    shared = null
  }
}

/** The live engine, if one exists. Does not create or retain one. */
export function peekAudioEngine(): AudioEngine | null {
  return shared
}
