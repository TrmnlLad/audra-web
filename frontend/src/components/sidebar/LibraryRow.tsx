import type { MediaKind } from '@/types'
import { CoverArt } from '@/components/ui/CoverArt'
import { Heart } from 'lucide-react'
import { cn } from '@/lib/cn'

interface LibraryRowProps {
  title: string
  subtitle: string
  image?: string | null
  kind: MediaKind
  active?: boolean
  liked?: boolean
  seed?: string
  onSelect: () => void
}

/** Narrow library list row — matches app typography + hover/active polish. */
export function LibraryRow({
  title,
  subtitle,
  image,
  kind,
  active = false,
  liked = false,
  seed,
  onSelect,
}: LibraryRowProps) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active ? 'page' : undefined}
      className={cn('library-row group', active && 'library-row--active')}
    >
      {liked ? (
        <div className="library-row__art library-row__art--liked">
          <Heart size={17} className="text-white" fill="currentColor" />
        </div>
      ) : (
        <CoverArt
          src={image}
          alt={title}
          kind={kind}
          seed={seed ?? title}
          className="library-row__art"
        />
      )}
      <div className="library-row__text min-w-0 flex-1">
        <p className="library-row__title line-clamp-1">{title}</p>
        <p className="library-row__meta line-clamp-1">{subtitle}</p>
      </div>
    </button>
  )
}
