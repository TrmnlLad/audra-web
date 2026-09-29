/**
 * A one-slot broadcast bus for the latest analysis frame.
 *
 * This module is deliberately tiny and dependency-free because it is the ONLY
 * part of the audio stack that ships in the main bundle. Everything that
 * actually costs bytes — the DSP, the Web Audio graph, the WebGL renderer and
 * the scenes — lives behind the lazy visualizer chunk and publishes here.
 *
 * That lets always-mounted chrome (the player bar) react to audio when the
 * engine happens to be running, without forcing a byte of the engine onto users
 * who never open the visualizer.
 */

import type { AudioFrame } from './types.ts'

type FrameListener = (frame: AudioFrame | null) => void

let latest: AudioFrame | null = null
const listeners = new Set<FrameListener>()

/** Called by the engine each tick. Pass null when analysis stops. */
export function publishFrame(frame: AudioFrame | null): void {
  latest = frame
  for (const listener of listeners) {
    try {
      listener(frame)
    } catch {
      // A misbehaving consumer must never take down the audio loop.
    }
  }
}

/** Most recent frame, or null when no engine is running. */
export function getLatestFrame(): AudioFrame | null {
  return latest
}

/**
 * Subscribe to frames. Fires at display rate, so listeners must be cheap —
 * write to a DOM ref or a mutable box, never setState.
 */
export function subscribeFrames(listener: FrameListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** True when an engine is currently producing frames. */
export function isAnalysisLive(): boolean {
  return latest !== null
}
