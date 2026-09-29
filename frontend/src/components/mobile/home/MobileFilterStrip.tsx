import type { ContentFilter } from '@/types'
import { cn } from '@/lib/cn'

const FILTERS: ContentFilter[] = ['All', 'Music', 'Albums', 'Artists']

interface MobileFilterStripProps {
  value: ContentFilter
  onChange: (filter: ContentFilter) => void
}

/** Horizontally scrollable genre/filter chips — mobile home only. */
export function MobileFilterStrip({ value, onChange }: MobileFilterStripProps) {
  return (
    <div
      className="mobile-filter-strip"
      role="tablist"
      aria-label="Browse filters"
    >
      {FILTERS.map((filter) => {
        const active = value === filter
        return (
          <button
            key={filter}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(filter)}
            className={cn('mobile-filter-chip', active && 'mobile-filter-chip-active')}
          >
            {filter}
          </button>
        )
      })}
    </div>
  )
}
