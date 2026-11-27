/** A second request for the same song this soon is the same request. */
export const REPEAT_PLAY_MS = 600

/**
 * Is this play request a repeat of the one just made?
 *
 * Desktop listeners double-click a row out of habit (Spotify plays on double
 * click), and a fast double tap does the same on a phone. Each click used to
 * start the song again, and when this session controls another device each
 * one became its own handoff: the phone loaded the same stream twice in under
 * a tenth of a second and could end up playing nothing. Only the same song
 * counts, so tapping a different one is never delayed.
 */
export function isRepeatPlay(
  last: { id: string; at: number } | null,
  id: string,
  nowMs: number,
  windowMs = REPEAT_PLAY_MS,
): boolean {
  return !!last && last.id === id && nowMs - last.at < windowMs
}
