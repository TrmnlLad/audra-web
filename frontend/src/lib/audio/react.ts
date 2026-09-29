/**
 * React bindings for the analysis engine.
 *
 * These live in the lazy visualizer chunk — importing this file pulls in the
 * whole DSP stack, so nothing in the always-mounted app shell may reference it.
 * Eager consumers use `pulse.ts` (bus-only) instead.
 */

import { useEffect, useRef, useState } from 'react'
import { acquireAudioEngine, releaseAudioEngine, type AudioEngine } from './engine.ts'
import type { AudioFrame } from './types.ts'

/**
 * Acquire the shared engine for the lifetime of the calling component and point
 * it at `element`. Refcounted, so several visualizer surfaces can be mounted at
 * once without ever starting a second analysis loop.
 */
export function useAudioEngine(element: HTMLAudioElement | null): AudioEngine | null {
  const [engine, setEngine] = useState<AudioEngine | null>(null)

  useEffect(() => {
    const instance = acquireAudioEngine(element)
    setEngine(instance)
    // Mounting a visualizer is always downstream of a user gesture (a tap on the
    // mini player, a click on the fullscreen button), so this is a legal place
    // to resume a suspended context.
    instance.resume()
    return () => {
      setEngine(null)
      releaseAudioEngine()
    }
  }, [element])

  return engine
}

/**
 * Run `callback` once per analysis frame.
 *
 * The callback is held in a ref so a consumer can close over fresh props
 * without resubscribing (and therefore without restarting the loop) each
 * render. The frame passed in is reused between ticks — read it, do not keep it.
 */
export function useAudioFrames(
  engine: AudioEngine | null,
  callback: (frame: AudioFrame) => void,
): void {
  const ref = useRef(callback)
  ref.current = callback

  useEffect(() => {
    if (!engine) return
    return engine.subscribe((frame) => ref.current(frame))
  }, [engine])
}
