import { cn } from '@/lib/cn'

interface ExplicitBadgeProps {
  /** Track's content rating; the badge renders only when explicitly true. */
  explicit?: boolean | null
  className?: string
}

/**
 * The small "E" mark Spotify shows beside explicit tracks.
 *
 * Deliberately renders nothing unless `explicit === true`: providers that do
 * not report a rating (legacy library rows) leave it null, and an absent rating must not be
 * displayed as "clean" — that would be asserting something we do not know.
 */
export function ExplicitBadge({ explicit, className }: ExplicitBadgeProps) {
  if (explicit !== true) return null
  return (
    <span
      className={cn('explicit-badge', className)}
      title="Explicit"
      aria-label="Explicit"
      role="img"
    >
      E
    </span>
  )
}
