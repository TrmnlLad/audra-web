import type { HomeSection } from '@/types'

const KIND_PRIORITY: Record<HomeSection['kind'], number> = {
  album: 4,
  playlist: 3,
  track: 2,
  artist: 1,
}

/** One row per heading on mobile — prefer albums/tracks over artist-only duplicates. */
export function dedupeHomeSections(sections: HomeSection[]): HomeSection[] {
  const best = new Map<string, HomeSection>()
  const order: string[] = []

  for (const section of sections) {
    const key = section.heading.trim().toLowerCase()
    const existing = best.get(key)
    if (!existing) {
      best.set(key, section)
      order.push(key)
      continue
    }
    if (KIND_PRIORITY[section.kind] > KIND_PRIORITY[existing.kind]) {
      best.set(key, section)
    }
  }

  return order.map((key) => best.get(key)!)
}
