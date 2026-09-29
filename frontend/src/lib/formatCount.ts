/**
 * Spotify-style lifetime stream counts.
 *
 * Rendered as a full grouped number (4360576639 → "4,360,576,639") to match
 * Spotify's artist/album track lists rather than abbreviating to "4.4B".
 */
export function formatPlaycount(count: number | null | undefined): string {
  if (count == null || !Number.isFinite(count) || count <= 0) return ''
  return Math.trunc(count).toLocaleString('en-US')
}

const UNITS = [
  { limit: 1e9, suffix: 'B' },
  { limit: 1e6, suffix: 'M' },
  { limit: 1e3, suffix: 'K' },
] as const

/**
 * Compact count for narrow layouts (4360576639 → "4.4B", 220290224 → "220M").
 *
 * Drops the decimal above 100 so the value stays short enough to sit inline in a
 * track row's subtitle on a phone without pushing out the artist name.
 */
export function formatPlaycountCompact(count: number | null | undefined): string {
  if (count == null || !Number.isFinite(count) || count <= 0) return ''
  const value = Math.trunc(count)
  for (const { limit, suffix } of UNITS) {
    // 0.9995 so a value that would round up into the next unit (999,999 →
    // "1000K") is promoted to it instead ("1M").
    if (value >= limit * 0.9995) {
      const scaled = value / limit
      const digits = scaled >= 100 ? 0 : 1
      return `${scaled.toFixed(digits).replace(/\.0$/, '')}${suffix}`
    }
  }
  return String(value)
}
