/**
 * Detects a media element that says it is playing while its clock stands still.
 *
 * Regression (2026-12-03, iPhone): after iOS interrupted the Web Audio context
 * behind the player, songs sat at 0:00 (or froze 1s in) while the element
 * reported "playing" — not paused, no `waiting`, no `error`. Nothing in the
 * player watched for that, so the only escape was killing the app. WebKit can
 * also refuse to resume such a context even inside a tap, so the cure is a
 * fresh, untapped element; this module only decides *when* the clock is stuck.
 *
 * Pure and timer-free so it can be tested: the player samples it once a second.
 */

/** How long a playing element's clock may stand still before it is stuck. */
export const FROZEN_CLOCK_MS = 5_000
/** Less movement than this over the window counts as standing still. */
const MIN_ADVANCE_SEC = 0.2
/**
 * A gap between samples longer than this means JS itself was frozen (iOS
 * suspends a backgrounded page), so that interval says nothing about audio.
 */
const MAX_SAMPLE_GAP_MS = 3_000

export interface ClockSample {
  /** performance.now() of the sample. */
  now: number
  currentTime: number
  /** The element is trying to play: not paused, not ended, not seeking, current load. */
  wantsToPlay: boolean
  /** readyState >= HAVE_FUTURE_DATA: it has audio and is not waiting on the network. */
  hasData: boolean
  /** The Web Audio context the element feeds is suspended/interrupted. */
  engineStopped: boolean
}

export class FrozenClock {
  /** Start of the current still window; null when not watching. */
  private since: number | null = null
  private at = 0
  private last: number | null = null

  reset(): void {
    this.since = null
    this.last = null
  }

  /** Returns true once the clock has been stuck for FROZEN_CLOCK_MS. */
  sample(s: ClockSample): boolean {
    const gap = this.last === null ? 0 : s.now - this.last
    this.last = s.now
    // Network starvation is not ours: `waiting` and the start watchdog own it.
    // A stopped engine is, even when WebKit reports little buffered data.
    const eligible = s.wantsToPlay && (s.hasData || s.engineStopped)
    if (!eligible || gap > MAX_SAMPLE_GAP_MS || this.since === null) {
      this.since = eligible ? s.now : null
      this.at = s.currentTime
      return false
    }
    if (Math.abs(s.currentTime - this.at) >= MIN_ADVANCE_SEC) {
      this.since = s.now
      this.at = s.currentTime
      return false
    }
    if (s.now - this.since < FROZEN_CLOCK_MS) return false
    // Report once per stuck window; the caller's recovery starts a new one.
    this.since = s.now
    return true
  }
}
