/**
 * Reconcile the two track lengths the player knows about.
 *
 * `native` is `HTMLMediaElement.duration`; `stream` is the length reported by
 * `stream-info`, measured by yt-dlp on the exact file being served.
 *
 * These normally agree to within rounding. They diverge badly on iOS WebKit —
 * which every iPhone browser uses, Chrome included — because it estimates the
 * duration of the progressive MP4s we proxy from YouTube by bitrate instead of
 * reading the container, announcing a 4-minute song as roughly 6 minutes. When
 * the player keyed end-of-track detection off that number, the element ran on
 * past the real audio emitting silence, and the queue only advanced at the
 * invented end. Desktop parses the container properly, so the bug looked
 * iPhone-exclusive.
 *
 * The stream length wins any real disagreement. The element's own value is
 * preferred when it corroborates the stream length, so desktop keeps its
 * sub-second precision (yt-dlp reports whole seconds).
 */
export function trustedDuration(native: number, stream: number): number {
  const nativeOk = Number.isFinite(native) && native > 0
  const streamOk = Number.isFinite(stream) && stream > 0

  if (!streamOk) return nativeOk ? native : 0
  if (!nativeOk) return stream

  // Container/encoder rounding is a second or two; the iOS estimate is off by
  // minutes. Outside this band the element is guessing, not measuring.
  const tolerance = Math.max(3, stream * 0.05)
  return Math.abs(native - stream) <= tolerance ? native : stream
}
