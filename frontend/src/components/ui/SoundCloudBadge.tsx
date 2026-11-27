import { cn } from '@/lib/cn'

interface SoundCloudBadgeProps {
  /**
   * `inline` sits in a text line; `icon` is the cloud alone, for tight rows
   * where the word would push the artist's name out; `overlay` sits on a
   * cover's corner.
   */
  variant?: 'inline' | 'icon' | 'overlay'
  className?: string
}

/**
 * Marks anything that came from SoundCloud rather than Spotify.
 *
 * SoundCloud uploads are labelled by whoever posted them, so a listener has
 * to be able to tell at a glance that a row is a SoundCloud upload (a remix,
 * a fan upload) and not the Spotify release — on every surface it appears:
 * search, rows, cards, page headers and the player.
 */
export function SoundCloudBadge({ variant = 'inline', className }: SoundCloudBadgeProps) {
  return (
    <span
      className={cn(
        'sc-badge',
        variant === 'overlay' && 'sc-badge--overlay',
        variant === 'icon' && 'sc-badge--icon',
        className,
      )}
      title="From SoundCloud"
      aria-label="From SoundCloud"
      role="img"
    >
      <svg viewBox="0 0 24 24" aria-hidden className="sc-badge__icon">
        <path
          fill="currentColor"
          d="M17.6 10.2a5.1 5.1 0 0 0-9.7-1.9V18h9.9a3.4 3.4 0 0 0-.2-6.8zM6.7 9.3v8.7h.8V9.1l-.8.2zm-1.6.9V18h.8v-7.9l-.8.1zM3.5 11.4V18h.8v-6.7l-.8.1zM1.9 12.8V18h.8v-5.3l-.8.1zM.3 14.3v3.5h.8v-3.7l-.8.2z"
        />
      </svg>
      {variant === 'icon' ? null : 'SoundCloud'}
    </span>
  )
}
