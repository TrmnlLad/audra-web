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

// --- "Show all" ------------------------------------------------------------
import { firstRowClass, sectionCountLabel, sectionItemCount } from '../src/lib/homeSection.ts'

test('a home row knows its full size from total, not its preview', () => {
  const row = { ...section('More like Journey', 'artist'), total: 40 }
  row.artists = Array.from({ length: 12 }, (_, i) => ({ id: `spotify:a${i}`, name: `A${i}` }))
  assert.equal(sectionItemCount(row), 40)
  assert.equal(sectionCountLabel(row), '40 artists')
})

test('a full section without total counts its items', () => {
  const row = section('Recently played', 'track')
  row.tracks = [{ id: 'spotify:t', title: 'T', artist: 'A', duration: 1 }]
  assert.equal(sectionCountLabel(row), '1 song')
})

test('count labels name each kind', () => {
  assert.equal(sectionCountLabel({ ...section('a', 'album'), total: 2 }), '2 albums')
  assert.equal(sectionCountLabel({ ...section('p', 'playlist'), total: 50 }), '50 playlists')
})

test('desktop rows show one line of cards at every breakpoint', () => {
  // Columns at base/sm/md/lg/xl are 2/3/4/5/6: card i shows from the
  // breakpoint where i < columns, and never past the sixth.
  assert.equal(firstRowClass(0), undefined)
  assert.equal(firstRowClass(1), undefined)
  assert.equal(firstRowClass(2), 'hidden sm:block')
  assert.equal(firstRowClass(3), 'hidden md:block')
  assert.equal(firstRowClass(4), 'hidden lg:block')
  assert.equal(firstRowClass(5), 'hidden xl:block')
  for (const i of [6, 7, 11, 49]) assert.equal(firstRowClass(i), 'hidden')
})
