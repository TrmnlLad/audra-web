import type { ReactNode } from 'react'

interface MobileCarouselRowProps {
  id?: string
  title: string
  children: ReactNode
}

/** Horizontal snap-scrolling row for albums, tracks, and artists. */
export function MobileCarouselRow({ id, title, children }: MobileCarouselRowProps) {
  const headingId = id ? `mobile-row-${id}` : undefined
  return (
    <section className="mobile-carousel-section" aria-labelledby={headingId}>
      <div className="mobile-carousel-section__head">
        <h2 id={headingId} className="mobile-carousel-section__title">
          {title}
        </h2>
        <button type="button" className="mobile-carousel-section__link">
          Show all
        </button>
      </div>
      <div className="mobile-carousel-scroll">{children}</div>
    </section>
  )
}
