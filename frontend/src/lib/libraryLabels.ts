/** Library sidebar row subtitles — type · detail (Spotify-style). */
export function albumLibrarySubtitle(artist: string | null | undefined): string {
  const name = artist?.trim() || 'Unknown Artist'
  return `Album · ${name}`
}

export function playlistLibrarySubtitle(trackCount: number): string {
  const n = Math.max(0, trackCount)
  if (n === 0) return 'Your playlist'
  const label = n === 1 ? 'song' : 'songs'
  return `Your playlist · ${n} ${label}`
}
