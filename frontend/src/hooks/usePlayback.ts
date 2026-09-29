/**
 * Kept as the import path the player surfaces already use. The implementation
 * lives in the context, which splits fast-changing timeline state from the
 * slow-changing "what is playing" state — see `PlaybackContext` for why.
 */
export {
  usePlayback,
  usePlaybackClock,
  usePlaybackSurface,
  type PlaybackSurface,
} from '@/contexts/PlaybackContext'
