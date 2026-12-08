/**
 * The Web Audio graph.
 *
 * Three rules govern this file, and breaking any of them breaks playback for
 * every user of the app:
 *
 *  1. `createMediaElementSource()` may be called ONCE per element, ever. A
 *     second call throws InvalidStateError. React 19 StrictMode double-invokes
 *     effects in dev, so the guard is a module-level WeakMap rather than a ref.
 *
 *  2. Once the source exists, ALL audio routes through the graph. If the chain
 *     does not terminate at `ctx.destination`, playback goes silent with no
 *     error and no warning. The connection to destination is therefore made
 *     before anything else can fail, and there is a rescue path that wires the
 *     source straight to the destination if analyser setup throws.
 *
 *  3. An AudioContext starts suspended and can be stopped again by the OS
 *     (`suspended`, or `interrupted` on iOS after a call, Siri or a long time
 *     in the background). A stopped context with a media-element source means
 *     SILENCE, so every plausible wake-up signal resumes it, including every
 *     user gesture for the life of the app. Resumes are event-driven — never
 *     polled from a rAF loop.
 */

import type { AnalyserSettings } from './types.ts'

export interface AudioGraph {
  readonly ctx: AudioContext
  readonly analyser: AnalyserNode
  readonly source: MediaElementAudioSourceNode
  readonly element: HTMLAudioElement
  /** Per-channel taps for stereo width. Null when they could not be built. */
  readonly left: AnalyserNode | null
  readonly right: AnalyserNode | null
}

/** Time-domain window for the stereo correlation. Small — no FFT is needed. */
const STEREO_FFT_SIZE = 512

type WindowWithLegacyAudio = Window &
  typeof globalThis & { webkitAudioContext?: typeof AudioContext }

const graphs = new WeakMap<HTMLAudioElement, AudioGraph>()
/**
 * Output volume, once an element feeds the graph. WebKit ignores
 * `HTMLMediaElement.volume` for an element routed into Web Audio (Chromium
 * applies it inside the source node), so on desktop Safari the volume slider
 * did nothing once the visualizer had tapped the element. Volume therefore
 * lives on a GainNode after the analyser on every engine, and the element
 * itself stays at 1 — one code path, and the visualizer reads the signal at
 * full level regardless of the listener's volume.
 */
const outputs = new WeakMap<HTMLAudioElement, GainNode>()
const rejected = new WeakSet<HTMLAudioElement>()
const guarded = new WeakSet<HTMLAudioElement>()
/**
 * Set once an element's graph has wedged playback (see `retireAudioGraphs`).
 * From then on no new element is routed through Web Audio for this page.
 */
let retired = false

// --- Gesture gating ---------------------------------------------------------

let gestureSeen = false
const gestureWaiters = new Set<() => void>()

function markGesture(): void {
  if (gestureSeen) return
  gestureSeen = true
  const waiters = Array.from(gestureWaiters)
  gestureWaiters.clear()
  for (const waiter of waiters) waiter()
}

if (typeof window !== 'undefined') {
  const options = { capture: true, passive: true } as const
  window.addEventListener('pointerdown', markGesture, options)
  window.addEventListener('keydown', markGesture, options)
  window.addEventListener('touchstart', markGesture, options)
}

/**
 * Whether it is safe to build the graph yet.
 *
 * This gate exists because of an asymmetry that is easy to get wrong: an
 * AudioContext starts *suspended*, and the moment
 * `createMediaElementSource()` is called, all of the element's audio routes
 * through the graph. A suspended graph does not pass audio, so building one
 * before the context can be resumed does not merely delay the visualizer — it
 * makes playback silent, with `currentTime` still advancing and no error
 * anywhere.
 *
 * The desktop panel visualizer mounts on app load, well before any click, so
 * this is not a hypothetical. We wait for a gesture (or for the element to be
 * playing already, which implies one) and run the visualizer on synthesised
 * frames until then.
 */
export function canStartAudioGraph(element: HTMLAudioElement): boolean {
  return gestureSeen || !element.paused
}

/** Run `callback` on the first user gesture, or immediately if one has happened. */
export function onFirstGesture(callback: () => void): () => void {
  if (gestureSeen) {
    callback()
    return () => undefined
  }
  gestureWaiters.add(callback)
  return () => {
    gestureWaiters.delete(callback)
  }
}

function createContext(): AudioContext | null {
  const scope = window as WindowWithLegacyAudio
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext
  if (!Ctor) return null
  try {
    return new Ctor()
  } catch {
    return null
  }
}

/**
 * Build (or return the existing) analysis graph for `element`.
 *
 * Returns null when Web Audio is unavailable or the element cannot be tapped.
 * Callers must treat null as "run in synthetic mode", never as a fatal error —
 * a visualizer that throws would unmount PlayerProvider and kill playback.
 */
export function getAudioGraph(
  element: HTMLAudioElement,
  settings: AnalyserSettings,
): AudioGraph | null {
  const existing = graphs.get(element)
  if (existing) return existing
  if (retired || rejected.has(element)) return null

  const ctx = createContext()
  if (!ctx) {
    rejected.add(element)
    return null
  }

  let source: MediaElementAudioSourceNode
  try {
    source = ctx.createMediaElementSource(element)
  } catch {
    // Already tapped by something else, or the element is in a bad state.
    // Nothing was rerouted, so audio is untouched.
    rejected.add(element)
    void ctx.close().catch(() => undefined)
    return null
  }

  // From here on the element's audio flows through `source` and nowhere else.
  // Getting to ctx.destination is now mandatory, so do it first.
  let output: GainNode | null = null
  try {
    output = ctx.createGain()
    output.gain.value = element.muted ? 0 : element.volume
    output.connect(ctx.destination)
    outputs.set(element, output)
    element.volume = 1

    const analyser = ctx.createAnalyser()
    analyser.fftSize = settings.fftSize
    analyser.minDecibels = settings.minDecibels
    analyser.maxDecibels = settings.maxDecibels
    // Smoothing is done downstream with proper time constants; letting the
    // AnalyserNode pre-smooth would blunt the transients onset detection needs.
    analyser.smoothingTimeConstant = 0

    analyser.connect(output)
    source.connect(analyser)

    // Stereo taps are strictly optional decoration — build them only after the
    // audible path above is complete, and never let a failure here matter.
    let left: AnalyserNode | null = null
    let right: AnalyserNode | null = null
    try {
      const splitter = ctx.createChannelSplitter(2)
      const sink = ctx.createGain()
      // Silent sink. A node that does not reach the destination is not
      // guaranteed to be pulled by the graph at all, so the taps are routed to
      // a zero gain rather than left dangling — inaudible, but always running.
      sink.gain.value = 0

      left = ctx.createAnalyser()
      right = ctx.createAnalyser()
      for (const node of [left, right]) {
        node.fftSize = STEREO_FFT_SIZE
        node.smoothingTimeConstant = 0
        node.connect(sink)
      }
      source.connect(splitter)
      splitter.connect(left, 0)
      splitter.connect(right, 1)
      sink.connect(ctx.destination)
    } catch {
      left = null
      right = null
    }

    const graph: AudioGraph = { ctx, analyser, source, element, left, right }
    graphs.set(element, graph)
    installKeepAlive(graph)
    return graph
  } catch {
    // Analyser setup failed after the element was rerouted. Restore audio by
    // wiring the source straight through, and report no analysis available.
    try {
      source.connect(output ?? ctx.destination)
    } catch {
      // Nothing further we can do; the element is already rerouted.
    }
    rejected.add(element)
    return null
  }
}

/**
 * Set playback volume (0..1) for `element`, wherever it is applied: on the
 * graph's output gain once the element is tapped, on the element before that.
 */
export function setElementVolume(element: HTMLAudioElement, level: number): void {
  const v = Math.max(0, Math.min(1, level))
  const output = outputs.get(element)
  if (!output) {
    element.volume = v
    return
  }
  if (element.volume !== 1) element.volume = 1
  // A short ramp: stepping the gain while dragging the slider clicks audibly.
  const now = output.context.currentTime
  output.gain.cancelScheduledValues(now)
  output.gain.setTargetAtTime(v, now, 0.012)
}

/** Resume the context unless it is already running. Safe to call repeatedly. */
export function resumeGraph(graph: AudioGraph): void {
  const state = graph.ctx.state as string
  if (state === 'running' || state === 'closed') return
  void graph.ctx.resume().catch(() => undefined)
}

/**
 * Whether the OS has stopped this context: `suspended` everywhere, and also
 * `interrupted` on WebKit (iOS) after a call, Siri, another app taking the
 * audio session, or hours in the background. Either way the element routed
 * through it is silent and, on WebKit, stuck at 0:00 while it says it is
 * playing.
 */
function isStopped(graph: AudioGraph): boolean {
  const state = graph.ctx.state as string
  return state === 'suspended' || state === 'interrupted'
}

/** Whether `element` feeds a Web Audio graph. Such an element can never leave it. */
export function hasAudioGraph(element: HTMLAudioElement): boolean {
  return graphs.has(element)
}

/** Whether `element` feeds a graph whose context the OS has stopped (= silence). */
export function audioGraphStopped(element: HTMLAudioElement): boolean {
  const graph = graphs.get(element)
  return !!graph && isStopped(graph)
}

/** Ask the OS to resume `element`'s graph, if it has one that is stopped. */
export function resumeAudioGraph(element: HTMLAudioElement): void {
  const graph = graphs.get(element)
  if (graph) resumeGraph(graph)
}

/**
 * Stop routing new elements through Web Audio for the rest of this page.
 *
 * Called when a graph has frozen playback and the player is about to replace
 * the element. WebKit can keep an interrupted context stuck even through
 * `resume()` inside a tap, and an element cannot be unrouted, so the player
 * swaps in a fresh element; tapping that one too would only risk the same
 * wedge. The visualizer falls back to synthesised frames — playback wins.
 */
export function retireAudioGraphs(): void {
  retired = true
}

/** User gestures, after which WebKit allows `AudioContext.resume()`. */
const GESTURES = ['pointerdown', 'touchend', 'keydown', 'click'] as const

/**
 * Wire up every signal that should wake a stopped context.
 *
 * A stopped context is not a degraded visualizer — it is silent playback, so
 * this is a correctness requirement rather than a polish one.
 *
 * Regression (2026-10-08): this used to listen for only the *first* gesture
 * after the graph was built, and only for `suspended`. iOS interrupted the
 * context while the app sat in the background; every later play then sat at
 * 0:00 "playing", because iOS only lets `resume()` succeed inside a gesture
 * and no gesture listener was left. The only escape was killing the app.
 */
function installKeepAlive(graph: AudioGraph): void {
  if (guarded.has(graph.element)) return
  guarded.add(graph.element)

  const wake = () => resumeGraph(graph)
  const wakeIfStopped = () => {
    if (isStopped(graph)) wake()
  }

  // Every gesture, for the life of the app. Cheap when the context is running
  // (a state read), and the tap that starts a song is exactly the moment iOS
  // will let a stopped context resume.
  const always = { capture: true, passive: true } as const
  for (const type of GESTURES) window.addEventListener(type, wakeIfStopped, always)

  graph.element.addEventListener('play', wake)
  graph.element.addEventListener('playing', wake)
  graph.ctx.addEventListener('statechange', () => {
    // Only chase the context awake while the element actually wants to play;
    // resuming under a user-initiated pause would fight the player.
    if (isStopped(graph) && !graph.element.paused) wake()
  })
  const wakeIfPlaying = () => {
    if (!graph.element.paused) wakeIfStopped()
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wakeIfPlaying()
  })
  window.addEventListener('pageshow', wakeIfPlaying)
  window.addEventListener('focus', wakeIfPlaying)
}
