/**
 * Bus-only React helpers for always-mounted chrome.
 *
 * This is safe to import from the app shell: it touches the frame bus and
 * nothing else, so it adds no DSP, no Web Audio and no renderer to the main
 * bundle. When no visualizer has ever been opened there are simply no frames,
 * and every hook here degrades to doing nothing.
 */

import { useEffect, type RefObject } from 'react'
import { subscribeFrames } from './bus.ts'

/**
 * Drive CSS custom properties on an element from the audio frame.
 *
 * Writes directly to `style` rather than going through React state — this fires
 * at display rate, and a setState per frame would re-render the entire player
 * bar sixty times a second.
 *
 * Sets `--pulse` (low-end energy, 0..1) and `--glow` (overall energy, 0..1).
 */
export function useAudioPulse(
  target: RefObject<HTMLElement | null>,
  enabled = true,
): void {
  useEffect(() => {
    const node = target.current
    if (!node || !enabled) return

    let raf = 0
    let pulse = 0
    let glow = 0

    const unsubscribe = subscribeFrames((frame) => {
      if (!frame) {
        pulse = 0
        glow = 0
      } else {
        // Slew-limit here rather than trusting the caller: this decoration sits
        // under text, and a hard-snapping glow behind a track title is noise.
        const targetPulse = Math.min(1, frame.groups.bass * 1.1 + frame.groups.sub * 0.5)
        const targetGlow = frame.energy
        pulse += (targetPulse - pulse) * 0.25
        glow += (targetGlow - glow) * 0.12
      }
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        node.style.setProperty('--pulse', pulse.toFixed(3))
        node.style.setProperty('--glow', glow.toFixed(3))
      })
    })

    return () => {
      unsubscribe()
      if (raf) cancelAnimationFrame(raf)
      node.style.removeProperty('--pulse')
      node.style.removeProperty('--glow')
    }
  }, [target, enabled])
}
