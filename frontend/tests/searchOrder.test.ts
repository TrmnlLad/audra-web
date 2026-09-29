/**
 * Search sections follow Spotify's top result, so the page answers the
 * question that was asked: "80s songs" opens on playlists, "drake" on the
 * artist, "hotel california" on songs.
 *
 * Run with:  node --test tests/searchOrder.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { sectionOrder } from '../src/lib/searchOrder.ts'

test('no top result keeps the default order', () => {
  assert.deepEqual(sectionOrder(null), ['tracks', 'artists', 'albums', 'playlists'])
  assert.deepEqual(sectionOrder(undefined), ['tracks', 'artists', 'albums', 'playlists'])
})

test('a playlist question leads with playlists', () => {
  assert.deepEqual(sectionOrder('playlist'), ['playlists', 'tracks', 'artists', 'albums'])
})

test('an artist question leads with the artist', () => {
  assert.deepEqual(sectionOrder('artist'), ['artists', 'tracks', 'albums', 'playlists'])
})

test('every section appears exactly once', () => {
  for (const kind of ['track', 'artist', 'album', 'playlist'] as const) {
    const order = sectionOrder(kind)
    assert.equal(new Set(order).size, 4)
  }
})
