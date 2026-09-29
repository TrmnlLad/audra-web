import { Laptop2, Monitor, Moon, Smartphone, Tablet, WifiOff } from 'lucide-react'
import type { RemoteDevice } from '@/api/devices'
import { cn } from '@/lib/cn'

interface RemoteBannerProps {
  name: string
  kind: RemoteDevice['kind'] | null
  /** The device stopped reporting — say so rather than pretend. */
  stale: boolean
  /** Online, but did not act on the last command — most likely asleep. */
  unresponsive?: boolean
  onPlayHere: () => void
  /** `floating` sits above the desktop player bar; `inline` sits in a column. */
  variant?: 'floating' | 'inline'
  className?: string
}

function KindIcon({ kind, size = 14 }: { kind: RemoteDevice['kind'] | null; size?: number }) {
  if (kind === 'phone') return <Smartphone size={size} />
  if (kind === 'tablet') return <Tablet size={size} />
  if (kind === 'desktop') return <Monitor size={size} />
  return <Laptop2 size={size} />
}

/**
 * "Playing on <device>" — the one piece of chrome that explains why the
 * controls in front of you are moving something you cannot hear.
 *
 * Deliberately always paired with a way out: a listener who has walked away
 * from the other room needs one tap to bring the music back, not a trip into
 * the device picker to work out what state they left things in.
 */
export function RemoteBanner({
  name,
  kind,
  stale,
  unresponsive = false,
  onPlayHere,
  variant = 'floating',
  className,
}: RemoteBannerProps) {
  return (
    <div
      className={cn(
        'remote-banner',
        variant === 'floating' && 'remote-banner--floating',
        (stale || unresponsive) && 'remote-banner--stale',
        className,
      )}
      role="status"
    >
      <span className="remote-banner__icon" aria-hidden>
        {stale ? <WifiOff size={14} /> : unresponsive ? <Moon size={14} /> : <KindIcon kind={kind} />}
      </span>
      <span className="remote-banner__text">
        {stale
          ? `${name} went offline`
          : unresponsive
            ? `${name} isn’t responding`
            : `Playing on ${name}`}
      </span>
      <button type="button" onClick={onPlayHere} className="remote-banner__action">
        Play here
      </button>
    </div>
  )
}
