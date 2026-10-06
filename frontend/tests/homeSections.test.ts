/**
 * Home rows: playlist shelves ("Popular radio", "Best of artists") render
 * alongside tracks, albums and artists, and mobile's one-row-per-heading
 * dedupe keeps the richest kind.
 *
 * Run with:  node --test tests/homeSections.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { dedupeHomeSections } from '../src/lib/dedupeHomeSections.ts'
import { playlistSubtitle } from '../src/lib/playlistSubtitle.ts'
import type { CatalogPlaylist, HomeSection } from '../src/types/index.ts'

function section(heading: string, kind: HomeSection['kind'], id = `${heading}-${kind}`): HomeSection {
  return { id, heading, kind, tracks: [], albums: [], artists: [], playlists: [] }
}

test('playlist rows survive dedupe when their heading is unique', () => {
  const rows = [section('Popular radio', 'playlist'), section('Trending songs', 'track')]
  assert.deepEqual(dedupeHomeSections(rows).map((s) => s.kind), ['playlist', 'track'])
})

test('a playlist row beats an artist or track row with the same heading', () => {
  const rows = [section('Mixed', 'artist'), section('Mixed', 'playlist'), section('Mixed', 'track')]
  assert.equal(dedupeHomeSections(rows)[0].kind, 'playlist')
})

test('albums still win over playlists, keeping first-seen order', () => {
  const rows = [section('A', 'playlist'), section('B', 'track'), section('A', 'album')]
  const out = dedupeHomeSections(rows)
  assert.deepEqual(out.map((s) => `${s.heading}:${s.kind}`), ['A:album', 'B:track'])
})

const base: CatalogPlaylist = { id: 'spotify:p', name: 'P', official: true }

test('playlist subtitle prefers Spotify’s blurb', () => {
  assert.equal(
    playlistSubtitle({ ...base, description: 'With Morgan Wallen and more' }),
    'With Morgan Wallen and more',
  )
})

test('playlist subtitle falls back to the maker', () => {
  assert.equal(playlistSubtitle(base), 'By Spotify')
  assert.equal(playlistSubtitle({ ...base, official: false, owner: 'Ana' }), 'By Ana')
  assert.equal(playlistSubtitle({ ...base, official: false }), 'By a curator')
})
