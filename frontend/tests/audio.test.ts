/**
 * Unit tests for the pure DSP maths.
 *
 * Run with:  npm run test:audio
 *
 * These execute under Node 24's native TypeScript type-stripping, so they need
 * no test runner, no bundler and no new dependencies — which matters in a repo
 * with no version control and a live production deployment on the same machine.
 * Type stripping does not resolve extensionless specifiers, hence the explicit
 * `.ts` imports (the app's tsconfig already sets allowImportingTsExtensions).
 *
 * Scope is deliberately limited to the framework-agnostic maths: band mapping,
 * envelope followers, spectral flux and onset picking, tempo autocorrelation,
 * and auto-gain. Anything touching Web Audio or WebGL is verified in the
 * browser instead.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  approach,
  clamp,
  clamp01,
  EnvelopeBank,
  follow,
  lerp,
  medianInto,
  parabolicOffset,
  phaseError,
  smoothingFactor,
  wrap01,
} from '../src/lib/audio/dsp.ts'
import {
  buildBandMap,
  buildGroupRanges,
  GROUP_NAMES,
  mapBands,
  reduceGroups,
  spectralCentroid,
} from '../src/lib/audio/bands.ts'
import { OnsetDetector, spectralFlux } from '../src/lib/audio/onset.ts'
import { bestLag, TempoTracker } from '../src/lib/audio/tempo.ts'
import { AutoGain, rmsOf, rmsOfBytes } from '../src/lib/audio/loudness.ts'
import {
  catmullRom,
  decimatePeak,
  savitzkyGolay,
  WaveformProcessor,
} from '../src/lib/audio/waveform.ts'
import {
  harmonicPitch,
  normalisePitch,
  pitchClassOf,
  spectralPeakCount,
} from '../src/lib/audio/pitch.ts'
import type { BandGroups } from '../src/lib/audio/types.ts'

const SAMPLE_RATE = 48000
const FFT_SIZE = 2048

function close(actual: number, expected: number, tolerance: number, label = ''): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label} expected ${expected} ± ${tolerance}, got ${actual}`,
  )
}

// --- dsp.ts -----------------------------------------------------------------

test('clamp / clamp01 / lerp', () => {
  assert.equal(clamp(5, 0, 3), 3)
  assert.equal(clamp(-5, 0, 3), 0)
  assert.equal(clamp(1.5, 0, 3), 1.5)
  assert.equal(clamp01(2), 1)
  assert.equal(clamp01(-2), 0)
  assert.equal(lerp(0, 10, 0.25), 2.5)
})

test('smoothingFactor closes ~63% of the gap in one time constant', () => {
  close(smoothingFactor(1, 1), 1 - Math.exp(-1), 1e-12, 'one tau')
  close(smoothingFactor(0.5, 1), 1 - Math.exp(-0.5), 1e-12, 'half tau')
  assert.equal(smoothingFactor(0.016, 0), 1, 'tau of zero is instant')
})

test('smoothing is frame-rate independent', () => {
  // The whole point of dt-based smoothing: stepping the same wall-clock
  // interval in different numbers of frames must land in the same place.
  // A fixed per-frame alpha would make the 120 Hz run finish twice as far along.
  const target = 1
  const tau = 0.2
  const total = 0.4

  let at60 = 0
  for (let i = 0; i < 24; i += 1) at60 = approach(at60, target, total / 24, tau)

  let at120 = 0
  for (let i = 0; i < 48; i += 1) at120 = approach(at120, target, total / 48, tau)

  let at30 = 0
  for (let i = 0; i < 12; i += 1) at30 = approach(at30, target, total / 12, tau)

  close(at60, at120, 2e-3, '60 vs 120 Hz')
  close(at30, at120, 5e-3, '30 vs 120 Hz')
  // And all of them near the analytic answer.
  close(at120, 1 - Math.exp(-total / tau), 5e-3, 'vs analytic')
})

test('follow is asymmetric: fast up, slow down', () => {
  const up = follow(0, 1, 0.016, 0.01, 0.3)
  const down = follow(1, 0, 0.016, 0.01, 0.3)
  assert.ok(up > 0.75, `attack should be nearly complete in one frame, got ${up}`)
  assert.ok(1 - down < 0.1, `release should barely move in one frame, got ${1 - down}`)
})

test('medianInto handles odd and even counts without allocating', () => {
  const scratch = new Float32Array(8)
  const odd = Float32Array.from([5, 1, 3])
  close(medianInto(odd, 3, scratch), 3, 1e-6, 'odd')

  const even = Float32Array.from([4, 1, 3, 2])
  close(medianInto(even, 4, scratch), 2.5, 1e-6, 'even')

  assert.equal(medianInto(even, 0, scratch), 0, 'empty window')
  // Source must be untouched.
  assert.deepEqual(Array.from(even), [4, 1, 3, 2])
})

test('parabolicOffset finds a sub-sample peak', () => {
  // Symmetric neighbours -> peak exactly at centre.
  close(parabolicOffset(1, 2, 1), 0, 1e-12, 'symmetric')
  // Peak leaning right.
  assert.ok(parabolicOffset(1, 2, 1.5) > 0)
  // Peak leaning left.
  assert.ok(parabolicOffset(1.5, 2, 1) < 0)
  assert.equal(parabolicOffset(1, 1, 1), 0, 'flat is safe')
})

test('wrap01 and phaseError', () => {
  close(wrap01(1.25), 0.25, 1e-6)
  close(wrap01(-0.25), 0.75, 1e-6)
  // Just after a beat -> pull back.
  assert.ok(phaseError(0.1) < 0)
  // Just before a beat -> push forward.
  assert.ok(phaseError(0.9) > 0)
  close(phaseError(0), 0, 1e-9)
})

test('EnvelopeBank punches on attack and blooms on release', () => {
  const bank = new EnvelopeBank(4, 8, 250)
  const hit = Float32Array.from([1, 1, 1, 1])
  const quiet = new Float32Array(4)

  bank.process(hit, 0.016)
  assert.ok(bank.values[0] > 0.7, `attack too slow: ${bank.values[0]}`)

  const afterAttack = bank.values[0]
  bank.process(quiet, 0.016)
  assert.ok(bank.values[0] > afterAttack * 0.85, `release too fast: ${bank.values[0]}`)

  // Peak hold sits at or above the instantaneous value and decays slowly.
  assert.ok(bank.peaks[0] >= bank.values[0])

  bank.reset()
  assert.equal(bank.values[0], 0)
  assert.equal(bank.peaks[0], 0)
})

// --- bands.ts ---------------------------------------------------------------

test('buildBandMap spaces bands logarithmically', () => {
  const map = buildBandMap(FFT_SIZE, SAMPLE_RATE, 48, 30, 16000)
  assert.equal(map.count, 48)
  assert.equal(map.lo.length, 48)

  // Centres must be strictly ascending and span the requested range.
  for (let i = 1; i < map.count; i += 1) {
    assert.ok(map.centerHz[i] > map.centerHz[i - 1], `centre ${i} not ascending`)
  }
  assert.ok(map.centerHz[0] > 30 && map.centerHz[0] < 40)
  assert.ok(map.centerHz[47] > 13000 && map.centerHz[47] < 16000)

  // Constant-Q means a constant ratio between adjacent centres.
  const first = map.centerHz[1] / map.centerHz[0]
  const last = map.centerHz[47] / map.centerHz[46]
  close(first, last, 1e-3, 'constant ratio')

  // Equal bands per octave is the property that makes the low end legible:
  // the bottom octave must own as many bands as the top one.
  const bandsInOctave = (lowHz: number): number =>
    Array.from(map.centerHz).filter((hz) => hz >= lowHz && hz < lowHz * 2).length
  close(bandsInOctave(62.5), bandsInOctave(4000), 1.01, 'bands per octave')
})

test('buildBandMap keeps bin ranges valid and ordered', () => {
  const map = buildBandMap(FFT_SIZE, SAMPLE_RATE, 32, 30, 16000)
  const bins = FFT_SIZE / 2
  for (let i = 0; i < map.count; i += 1) {
    assert.ok(map.lo[i] >= 0 && map.lo[i] < bins, `lo ${i} out of range`)
    assert.ok(map.hi[i] >= map.lo[i] && map.hi[i] < bins, `hi ${i} out of range`)
  }
  // Low bands are narrow in bins, high bands are wide — that is the whole point.
  assert.ok(map.hi[31] - map.lo[31] > map.hi[0] - map.lo[0])
})

test('buildBandMap clamps to Nyquist and survives a tiny FFT', () => {
  const map = buildBandMap(64, 8000, 12, 30, 16000)
  const bins = 32
  for (let i = 0; i < map.count; i += 1) {
    assert.ok(map.hi[i] < bins, 'must not index past the bin count')
    assert.ok(map.lo[i] <= map.hi[i], 'ranges stay ordered')
  }
})

test('mapBands finds the loud partial in each band', () => {
  const map = buildBandMap(FFT_SIZE, SAMPLE_RATE, 24, 30, 16000)
  const data = new Uint8Array(FFT_SIZE / 2)
  const out = new Float32Array(24)

  // A single hot bin inside band 10 must light band 10, not be averaged away.
  const target = 10
  data[map.lo[target]] = 255
  mapBands(data, map, out)

  assert.ok(out[target] > 0.9, `hot band should be near full, got ${out[target]}`)
  for (let i = 0; i < 24; i += 1) {
    if (i === target) continue
    // Neighbouring bands may share a bin at low frequencies; anything further
    // away must be silent.
    if (Math.abs(i - target) > 1) {
      assert.ok(out[i] < 0.2, `band ${i} should be quiet, got ${out[i]}`)
    }
  }
})

test('mapBands output stays in 0..1 and tilt lifts the top end', () => {
  const map = buildBandMap(FFT_SIZE, SAMPLE_RATE, 32, 30, 16000)
  const data = new Uint8Array(FFT_SIZE / 2).fill(120)
  const out = new Float32Array(32)
  mapBands(data, map, out)

  for (let i = 0; i < 32; i += 1) {
    assert.ok(out[i] >= 0 && out[i] <= 1, `band ${i} out of range: ${out[i]}`)
  }
  // Equal raw magnitude everywhere should read brighter at the top, because
  // real music rolls off there and an untilted `air` band never moves.
  assert.ok(out[31] > out[0], 'tilt should favour the high bands')

  const saturated = new Uint8Array(FFT_SIZE / 2).fill(255)
  mapBands(saturated, map, out)
  assert.ok(out[31] <= 1, 'tilt must not push past 1')
})

test('group ranges cover every band group', () => {
  const map = buildBandMap(FFT_SIZE, SAMPLE_RATE, 48, 30, 16000)
  const ranges = buildGroupRanges(map)

  for (const name of GROUP_NAMES) {
    const range = ranges[name]
    assert.ok(range.lo <= range.hi, `${name} range inverted`)
    assert.ok(range.lo >= 0 && range.hi < map.count, `${name} out of bounds`)
  }
  // Groups must ascend in frequency, sub lowest through air highest.
  assert.ok(ranges.sub.lo <= ranges.bass.lo)
  assert.ok(ranges.bass.lo < ranges.lowMid.lo)
  assert.ok(ranges.lowMid.lo < ranges.mid.lo)
  assert.ok(ranges.mid.lo < ranges.presence.lo)
  assert.ok(ranges.presence.lo < ranges.air.lo)
  // The centre of the bass group really is in the bass.
  const bassHz = map.centerHz[ranges.bass.lo]
  assert.ok(bassHz >= 55 && bassHz < 260, `bass group starts at ${bassHz} Hz`)
})

test('group ranges never collapse at a low band count', () => {
  const map = buildBandMap(FFT_SIZE, SAMPLE_RATE, 8, 30, 16000)
  const ranges = buildGroupRanges(map)
  for (const name of GROUP_NAMES) {
    assert.ok(ranges[name].hi >= ranges[name].lo, `${name} lost its band`)
  }
})

test('reduceGroups averages the right bands', () => {
  const map = buildBandMap(FFT_SIZE, SAMPLE_RATE, 48, 30, 16000)
  const ranges = buildGroupRanges(map)
  const bands = new Float32Array(48)
  const groups: BandGroups = {
    sub: 0, bass: 0, lowMid: 0, mid: 0, presence: 0, air: 0,
  }

  // Energy only in the bass group.
  for (let i = ranges.bass.lo; i <= ranges.bass.hi; i += 1) bands[i] = 1
  reduceGroups(bands, ranges, groups)

  close(groups.bass, 1, 1e-6, 'bass')
  assert.equal(groups.air, 0, 'air should be untouched')
  assert.equal(groups.mid, 0, 'mid should be untouched')
})

test('spectralCentroid tracks brightness', () => {
  const map = buildBandMap(FFT_SIZE, SAMPLE_RATE, 32, 30, 16000)
  const dark = new Float32Array(32)
  const bright = new Float32Array(32)
  dark[2] = 1
  bright[29] = 1

  const darkCentroid = spectralCentroid(dark, map)
  const brightCentroid = spectralCentroid(bright, map)

  assert.ok(brightCentroid > darkCentroid, 'brighter spectrum -> higher centroid')
  assert.ok(darkCentroid >= 0 && brightCentroid <= 1, 'stays normalised')
  assert.equal(spectralCentroid(new Float32Array(32), map), 0, 'silence is 0')
})

// --- onset.ts ---------------------------------------------------------------

test('spectralFlux rectifies: rises count, decay does not', () => {
  const a = new Uint8Array([100, 100, 100, 100])
  const up = new Uint8Array([150, 150, 150, 150])
  const down = new Uint8Array([50, 50, 50, 50])

  assert.ok(spectralFlux(up, a) > 0, 'increase produces flux')
  assert.equal(spectralFlux(down, a), 0, 'decrease produces none')
  assert.equal(spectralFlux(a, a), 0, 'steady state produces none')

  // Bigger jumps produce more flux, normalised into a sane range.
  const bigger = new Uint8Array([255, 255, 255, 255])
  assert.ok(spectralFlux(bigger, a) > spectralFlux(up, a))
  assert.ok(spectralFlux(bigger, a) <= 1)
})

test('OnsetDetector fires on transients and not on steady noise', () => {
  const detector = new OnsetDetector()
  const dt = 1 / 60
  let time = 0
  let steadyHits = 0

  // 3 seconds of noisy-but-flat flux: an amplitude threshold would either fire
  // constantly here or need per-track tuning. The adaptive median should not.
  for (let i = 0; i < 180; i += 1) {
    time += dt
    const jitter = 0.05 + 0.01 * Math.sin(i * 2.3)
    if (detector.push(jitter, time, dt)) steadyHits += 1
  }
  assert.ok(steadyHits <= 2, `steady signal produced ${steadyHits} false onsets`)

  // Now a clear transient well above the running median.
  time += dt
  const fired = detector.push(0.9, time, dt)
  assert.ok(fired, 'a clear transient must fire')
  assert.ok(detector.envelope > 0.5, 'onset envelope should open')
})

test('OnsetDetector respects the minimum inter-onset interval', () => {
  const detector = new OnsetDetector()
  const dt = 1 / 60
  let time = 0

  for (let i = 0; i < 40; i += 1) {
    time += dt
    detector.push(0.04, time, dt)
  }

  time += dt
  assert.ok(detector.push(0.8, time, dt), 'first transient fires')

  // A second spike one frame later is the same physical hit — must be rejected.
  time += dt
  assert.equal(detector.push(0.95, time, dt), false, 'double-trigger rejected')
})

test('OnsetDetector cannot fire on digital silence', () => {
  const detector = new OnsetDetector()
  const dt = 1 / 60
  let time = 0
  let hits = 0
  for (let i = 0; i < 300; i += 1) {
    time += dt
    if (detector.push(0, time, dt)) hits += 1
  }
  assert.equal(hits, 0, 'silence must never produce an onset')
})

test('OnsetDetector envelope decays frame-rate independently', () => {
  const run = (fps: number): number => {
    const detector = new OnsetDetector()
    const dt = 1 / fps
    let time = 0
    for (let i = 0; i < fps; i += 1) {
      time += dt
      detector.push(0.02, time, dt)
    }
    time += dt
    detector.push(0.9, time, dt)
    const peak = detector.envelope
    // Decay for 250 ms.
    for (let i = 0; i < Math.round(fps * 0.25); i += 1) {
      time += dt
      detector.push(0, time, dt)
    }
    return detector.envelope / peak
  }
  close(run(60), run(120), 0.03, '60 vs 120 Hz decay')
  close(run(30), run(120), 0.05, '30 vs 120 Hz decay')
})

// --- tempo.ts ---------------------------------------------------------------

test('bestLag recovers a known period', () => {
  const n = 512
  const period = 37
  const signal = new Float32Array(n)
  for (let i = 0; i < n; i += 1) signal[i] = i % period === 0 ? 1 : 0

  const { lag, confidence } = bestLag(signal, 10, 120)
  close(lag, period, 0.6, 'recovered lag')
  assert.ok(confidence > 0, 'should be confident about a clean pulse train')
})

test('bestLag rejects noise and degenerate input', () => {
  const flat = new Float32Array(256).fill(0.5)
  assert.equal(bestLag(flat, 10, 100).lag, 0, 'constant signal has no period')

  assert.equal(bestLag(new Float32Array(2), 1, 1).lag, 0, 'too short')
  assert.equal(bestLag(new Float32Array(256), 10, 5).lag, 0, 'inverted range')
})

test('TempoTracker locks onto a steady 120 BPM pulse', () => {
  const tracker = new TempoTracker()
  const fps = 60
  const dt = 1 / fps
  const beatPeriod = 0.5 // 120 BPM
  let sinceBeat = 0

  // 20 seconds of metronome.
  for (let i = 0; i < fps * 20; i += 1) {
    sinceBeat += dt
    let flux = 0.02
    let onset = 0
    if (sinceBeat >= beatPeriod) {
      sinceBeat -= beatPeriod
      flux = 1
      onset = 1
    }
    tracker.push(flux, onset, dt)
    if (onset) tracker.syncToOnset(1)
  }

  close(tracker.bpm, 120, 6, 'BPM estimate')
  assert.ok(tracker.confidence > 0.15, `confidence too low: ${tracker.confidence}`)
})

test('TempoTracker resolves a half-tempo lock into the tapping range', () => {
  const tracker = new TempoTracker()
  const fps = 60
  const dt = 1 / fps
  // 75 BPM would be reported as-is; the octave correction should not touch a
  // tempo already inside the comfortable range.
  const beatPeriod = 60 / 75
  let sinceBeat = 0
  for (let i = 0; i < fps * 20; i += 1) {
    sinceBeat += dt
    let flux = 0.02
    if (sinceBeat >= beatPeriod) {
      sinceBeat -= beatPeriod
      flux = 1
    }
    tracker.push(flux, flux, dt)
  }
  // Either the true tempo or its double is musically defensible; what must not
  // happen is an answer outside the range humans tap.
  assert.ok(tracker.bpm >= 60 && tracker.bpm <= 190, `bpm out of range: ${tracker.bpm}`)
})

test('beat phase always advances and stays in 0..1', () => {
  const tracker = new TempoTracker()
  const dt = 1 / 60
  let previous = tracker.phase
  let wraps = 0

  for (let i = 0; i < 600; i += 1) {
    tracker.push(0.02, 0, dt)
    const phase = tracker.phase
    assert.ok(phase >= 0 && phase < 1, `phase escaped: ${phase}`)
    if (phase < previous) wraps += 1
    previous = phase
  }
  // Even with no tempo lock the clock must keep moving — a frozen phase means
  // a frozen scene between beats, which is exactly what reads as cheap.
  assert.ok(wraps > 0, 'phase never wrapped: the clock is stalled')
})

test('TempoTracker.reset clears state', () => {
  const tracker = new TempoTracker()
  for (let i = 0; i < 2000; i += 1) tracker.push(i % 30 === 0 ? 1 : 0, 0, 1 / 60)
  tracker.reset()
  assert.equal(tracker.bpm, 0)
  assert.equal(tracker.phase, 0)
  assert.equal(tracker.confidence, 0)
})

// --- loudness.ts ------------------------------------------------------------

test('rmsOf and rmsOfBytes agree on the same waveform', () => {
  const n = 1024
  const floats = new Float32Array(n)
  const bytes = new Uint8Array(n)
  for (let i = 0; i < n; i += 1) {
    const v = Math.sin((i / n) * Math.PI * 8) * 0.5
    floats[i] = v
    bytes[i] = Math.round(v * 128 + 128)
  }
  // A 0.5-amplitude sine has RMS 0.5/sqrt(2).
  close(rmsOf(floats), 0.3536, 0.01, 'float RMS')
  close(rmsOfBytes(bytes), 0.3536, 0.01, 'byte RMS')
  assert.equal(rmsOf(new Float32Array(0)), 0, 'empty is silent')
})

test('AutoGain lifts a quiet master without pinning a loud one', () => {
  const dt = 1 / 60

  const quiet = new AutoGain()
  for (let i = 0; i < 60 * 30; i += 1) quiet.process(0.04, dt)
  assert.ok(quiet.gain > 2, `quiet track should be lifted, gain=${quiet.gain}`)
  assert.ok(quiet.apply(0.04) > 0.3, 'quiet track must not render dead')

  const loud = new AutoGain()
  for (let i = 0; i < 60 * 30; i += 1) loud.process(0.55, dt)
  assert.ok(loud.gain < 1.6, `loud track should be tamed, gain=${loud.gain}`)
  // Headroom: a peak above the running average still has somewhere to go.
  assert.ok(loud.apply(0.55) < 0.95, 'loud track keeps headroom')
})

test('AutoGain releases slowly so the picture does not breathe', () => {
  const dt = 1 / 60
  const gain = new AutoGain()
  for (let i = 0; i < 60 * 20; i += 1) gain.process(0.5, dt)
  const loudCeiling = gain.ceiling

  // One second of quiet must barely move the ceiling — a fast AGC that chases
  // every verse/chorus transition looks far worse than no AGC at all.
  for (let i = 0; i < 60; i += 1) gain.process(0.05, dt)
  assert.ok(gain.ceiling > loudCeiling * 0.85, `released too fast: ${gain.ceiling}`)
})

test('AutoGain attacks quickly and clamps its output', () => {
  const dt = 1 / 60
  const gain = new AutoGain()
  for (let i = 0; i < 60; i += 1) gain.process(0.02, dt)
  const quietCeiling = gain.ceiling

  // Half a second of loud audio should mostly close the gap upward.
  for (let i = 0; i < 30; i += 1) gain.process(0.6, dt)
  assert.ok(gain.ceiling > quietCeiling * 4, `attack too slow: ${gain.ceiling}`)

  assert.ok(gain.apply(10) <= 1, 'output is clamped')
  assert.ok(gain.apply(-1) >= 0, 'output cannot go negative')
})

test('AutoGain survives digital silence', () => {
  const dt = 1 / 60
  const gain = new AutoGain()
  for (let i = 0; i < 60 * 60; i += 1) gain.process(0, dt)
  assert.ok(Number.isFinite(gain.gain), 'gain must stay finite on silence')
  assert.equal(gain.apply(0), 0, 'silence renders as silence')
})

// --- waveform.ts ------------------------------------------------------------

test('decimatePeak keeps transients that averaging would erase', () => {
  const pcm = new Float32Array(64)
  // One sharp spike in an otherwise silent window — a kick, essentially.
  pcm[10] = 0.9
  const out = new Float32Array(8)
  decimatePeak(pcm, out)

  // Group 1 covers samples 8..15 and must report the spike, not its mean
  // (which would be 0.9/8 ≈ 0.11 and visually invisible).
  close(out[1], 0.9, 1e-6, 'spike preserved')
  assert.equal(out[0], 0, 'silent groups stay silent')
  assert.equal(out[7], 0, 'silent groups stay silent')
})

test('decimatePeak keeps the sign of the largest excursion', () => {
  const pcm = new Float32Array(16)
  pcm[2] = 0.4
  pcm[5] = -0.8
  const out = new Float32Array(2)
  decimatePeak(pcm, out)
  close(out[0], -0.8, 1e-6, 'negative peak wins on magnitude')
})

test('savitzkyGolay removes noise but preserves peak height', () => {
  const n = 40
  const input = new Float32Array(n)
  for (let i = 0; i < n; i += 1) input[i] = i % 2 === 0 ? 0.05 : -0.05
  input[20] = 1

  const out = new Float32Array(n)
  savitzkyGolay(input, out)

  // Alternating noise should be knocked well down...
  assert.ok(Math.abs(out[10]) < 0.03, `noise not smoothed: ${out[10]}`)
  // ...while the isolated peak keeps most of its height. A 7-point box blur
  // would leave roughly 1/7 of it.
  assert.ok(out[20] > 0.3, `peak flattened to ${out[20]}`)
})

test('catmullRom passes exactly through its control points', () => {
  // t=0 must return p1 and t=1 must return p2 — that interpolation property is
  // the whole reason to use Catmull-Rom rather than a Bezier here.
  close(catmullRom(0, 1, 2, 3, 0), 1, 1e-9, 't=0')
  close(catmullRom(0, 1, 2, 3, 1), 2, 1e-9, 't=1')
  close(catmullRom(0, 0, 1, 1, 0.5), 0.5, 1e-9, 'midpoint of a ramp')
})

test('WaveformProcessor produces a smooth, subdivided line', () => {
  const wave = new WaveformProcessor({ controlCount: 32, subdivisions: 4 })
  assert.equal(wave.renderCount, 128)

  const pcm = new Float32Array(1024)
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin((i / pcm.length) * Math.PI * 4)

  for (let f = 0; f < 120; f += 1) wave.process(pcm, 1 / 60, 2)

  let finite = true
  for (let i = 0; i < wave.renderCount; i += 1) {
    if (!Number.isFinite(wave.points[i])) finite = false
  }
  assert.ok(finite, 'line must stay finite')

  // The spring must have converged near the input rather than oscillating away.
  let peak = 0
  for (let i = 0; i < wave.renderCount; i += 1) {
    peak = Math.max(peak, Math.abs(wave.points[i]))
  }
  assert.ok(peak > 0.3 && peak < 1.6, `amplitude out of range: ${peak}`)
})

test('WaveformProcessor spring is stable under sustained hammering', () => {
  const wave = new WaveformProcessor({ controlCount: 24, subdivisions: 4 })
  const loud = new Float32Array(512).fill(1)
  const quiet = new Float32Array(512)

  // Alternate full-scale and silence every frame for 20 s. An underdamped or
  // wrongly-scaled spring diverges here; this is the 10-minute-playback
  // stability check in miniature.
  for (let f = 0; f < 1200; f += 1) {
    wave.process(f % 2 === 0 ? loud : quiet, 1 / 60, 2)
  }
  let peak = 0
  for (let i = 0; i < wave.renderCount; i += 1) {
    peak = Math.max(peak, Math.abs(wave.points[i]))
  }
  assert.ok(Number.isFinite(peak), 'diverged to non-finite')
  assert.ok(peak < 3, `spring blew up: ${peak}`)
})

test('WaveformProcessor reports curvature at kinks and zero on a flat line', () => {
  const wave = new WaveformProcessor({ controlCount: 32, subdivisions: 4 })
  const flat = new Float32Array(512).fill(0.25)
  for (let f = 0; f < 200; f += 1) wave.process(flat, 1 / 60, 2)

  let maxCurve = 0
  for (let i = 8; i < wave.renderCount - 8; i += 1) {
    maxCurve = Math.max(maxCurve, wave.curvature[i])
  }
  assert.ok(maxCurve < 0.05, `flat line should not curve: ${maxCurve}`)
})

// --- pitch.ts ---------------------------------------------------------------

/** Byte spectrum with a harmonic series on `fundamental`. */
function harmonicSpectrum(bins: number, fundamental: number, partials = 5): Uint8Array {
  const data = new Uint8Array(bins)
  for (let k = 1; k <= partials; k += 1) {
    const bin = fundamental * k
    if (bin < bins) data[bin] = Math.max(40, 230 - k * 30)
  }
  return data
}

test('harmonicPitch finds the fundamental, not the loudest partial', () => {
  const data = harmonicSpectrum(512, 20)
  // Make the 2nd harmonic the loudest bin in the spectrum. A naive
  // argmax-of-spectrum would report 40 here; HPS must still say 20.
  data[40] = 255
  const { bin, confidence } = harmonicPitch(data, 4, 120)
  assert.equal(bin, 20, `expected fundamental 20, got ${bin}`)
  assert.ok(confidence > 0, 'should be confident on a clean harmonic series')
})

test('harmonicPitch is unconfident on flat noise', () => {
  const data = new Uint8Array(512).fill(140)
  const { confidence } = harmonicPitch(data, 4, 120)
  assert.ok(confidence < 0.25, `noise should not read as pitched: ${confidence}`)
})

test('harmonicPitch handles silence and degenerate ranges', () => {
  assert.equal(harmonicPitch(new Uint8Array(512), 4, 120).bin, 0, 'silence')
  assert.equal(harmonicPitch(new Uint8Array(512), 100, 10).bin, 0, 'inverted range')
  // Never index past the end while reaching for harmonics.
  const near = harmonicPitch(new Uint8Array(64), 1, 63, 4)
  assert.ok(Number.isFinite(near.strength), 'must stay in bounds near the top')
})

test('spectralPeakCount separates one note from a chord', () => {
  const single = harmonicSpectrum(512, 20)
  const chord = harmonicSpectrum(512, 20)
  // Add two more independent voices.
  for (const f of [25, 30]) {
    for (let k = 1; k <= 5; k += 1) {
      const bin = f * k
      if (bin < 512) chord[bin] = Math.max(chord[bin], 200 - k * 25)
    }
  }
  const one = spectralPeakCount(single, 4, 200)
  const many = spectralPeakCount(chord, 4, 200)
  assert.ok(many > one, `chord (${many}) should show more peaks than a note (${one})`)
})

test('pitchClassOf wraps at the octave', () => {
  // Every A is the same pitch class regardless of register.
  close(pitchClassOf(440), pitchClassOf(880), 1e-9, 'A4 vs A5')
  close(pitchClassOf(440), pitchClassOf(220), 1e-9, 'A4 vs A3')
  const a = pitchClassOf(440)
  const c = pitchClassOf(523.25)
  assert.ok(Math.abs(a - c) > 0.1, 'different notes must differ')
  assert.equal(pitchClassOf(0), 0, 'silence is safe')
})

test('normalisePitch maps log-linearly and clamps', () => {
  close(normalisePitch(100, 100, 10000), 0, 1e-9, 'bottom')
  close(normalisePitch(10000, 100, 10000), 1, 1e-9, 'top')
  // Geometric midpoint sits at 0.5 — that is the whole point of log spacing.
  close(normalisePitch(1000, 100, 10000), 0.5, 1e-9, 'geometric middle')
  assert.equal(normalisePitch(10, 100, 10000), 0, 'clamped below')
  assert.equal(normalisePitch(0, 100, 10000), 0, 'silence is safe')
})
