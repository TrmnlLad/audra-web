import type { ReactNode } from 'react'

interface MobileCarouselRowProps {
  id?: string
  title: string
  /** Opens the whole section. Without it the row has no "Show all". */
  onShowAll?: () => void
  children: ReactNode
}

/** Horizontal snap-scrolling row for albums, tracks, artists, and playlists. */
export function MobileCarouselRow({ id, title, onShowAll, children }: MobileCarouselRowProps) {
  const headingId = id ? `mobile-row-${id}` : undefined
  return (
    <section className="mobile-carousel-section" aria-labelledby={headingId}>
      <div className="mobile-carousel-section__head">
        <h2 id={headingId} className="mobile-carousel-section__title">
          {title}
        </h2>
        {onShowAll ? (
          <button
            type="button"
            className="mobile-carousel-section__link"
            onClick={onShowAll}
            aria-label={`Show all: ${title}`}
          >
            Show all
          </button>
        ) : null}
      </div>
      <div className="mobile-carousel-scroll">{children}</div>
    </section>
  )
}
