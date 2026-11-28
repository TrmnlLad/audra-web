/**
 * The play queue's rules (Spotify's): hand-queued songs play right after the
 * current one in the order they were added, "Play next" jumps the line, and
 * starting a new list keeps them.
 *
 * Run with:  node --test tests/playQueue.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clearQueued,
  enqueue,
  queuedCount,
  removeAt,
  removeEntry,
  reportUpNext,
  upNextSignature,
  startList,
  upNext,
  type QueueState,
} from '../src/lib/playQueue.ts'
import type { Track } from '../src/types/index.ts'

const t = (id: string): Track => ({ id, title: id, artist: 'A', duration: 200 })
const ids = (s: QueueState) => s.tracks.map((x) => x.id)
// Album a b c d, playing b.
const album = (): QueueState => ({ tracks: [t('a'), t('b'), t('c'), t('d')], index: 1, queuedEnd: 1 })

test('add to queue goes after the current song, ahead of the album', () => {
  const { state } = enqueue(album(), t('x'), 'end')
  assert.deepEqual(ids(state), ['a', 'b', 'x', 'c', 'd'])
  assert.equal(queuedCount(state), 1)
})

test('queued songs play in the order they were added', () => {
  let s = enqueue(album(), t('x'), 'end').state
  s = enqueue(s, t('y'), 'end').state
  assert.deepEqual(ids(s), ['a', 'b', 'x', 'y', 'c', 'd'])
})

test('play next jumps ahead of everything already queued', () => {
  let s = enqueue(album(), t('x'), 'end').state
  s = enqueue(s, t('n'), 'next').state
  assert.deepEqual(ids(s), ['a', 'b', 'n', 'x', 'c', 'd'])
  assert.equal(queuedCount(s), 2)
})

test('up next splits hand-queued songs from the rest', () => {
  const s = enqueue(album(), t('x'), 'end').state
  const { queued, context } = upNext(s)
  assert.deepEqual(queued.map((e) => e.track.id), ['x'])
  assert.deepEqual(context.map((e) => [e.track.id, e.at]), [['c', 3], ['d', 4]])
})

test('the hand-queued stretch empties as playback moves through it', () => {
  const s = enqueue(album(), t('x'), 'end').state
  const advanced = { ...s, index: 2 } // now playing x
  assert.equal(queuedCount(advanced), 0)
  // Queueing again lands right after x, not after the old marker.
  assert.deepEqual(ids(enqueue(advanced, t('y'), 'end').state), ['a', 'b', 'x', 'y', 'c', 'd'])
})

test('removing a queued song keeps the rest of the queue in place', () => {
  let s = enqueue(album(), t('x'), 'end').state
  s = enqueue(s, t('y'), 'end').state
  s = removeAt(s, 2)
  assert.deepEqual(ids(s), ['a', 'b', 'y', 'c', 'd'])
  assert.equal(queuedCount(s), 1)
})

test('removing from the rest of the album leaves the queued count alone', () => {
  const s = removeAt(enqueue(album(), t('x'), 'end').state, 3)
  assert.deepEqual(ids(s), ['a', 'b', 'x', 'd'])
  assert.equal(queuedCount(s), 1)
})

test('the current song and played songs cannot be removed', () => {
  const s = album()
  assert.equal(removeAt(s, 1), s)
  assert.equal(removeAt(s, 0), s)
  assert.equal(removeAt(s, 9), s)
})

test('undo removes exactly the entry it queued, even with the same song twice', () => {
  let s = enqueue(album(), t('x'), 'end').state
  const second = enqueue(s, t('x'), 'end')
  s = removeEntry(second.state, second.entry)
  assert.deepEqual(ids(s), ['a', 'b', 'x', 'c', 'd'])
})

test('undo after the song already played does nothing', () => {
  const r = enqueue(album(), t('x'), 'end')
  const played = { ...r.state, index: 2 }
  assert.equal(removeEntry(played, r.entry), played)
})

test('clear queue drops only the hand-queued songs', () => {
  let s = enqueue(album(), t('x'), 'end').state
  s = enqueue(s, t('y'), 'next').state
  s = clearQueued(s)
  assert.deepEqual(ids(s), ['a', 'b', 'c', 'd'])
  assert.equal(queuedCount(s), 0)
})

test('starting a new list keeps the queued songs right after the tapped one', () => {
  const s = enqueue(album(), t('x'), 'end').state
  const next = startList(s, [t('p'), t('q'), t('r')], 1, true)
  assert.deepEqual(ids(next), ['p', 'q', 'x', 'r'])
  assert.equal(next.index, 1)
  assert.equal(queuedCount(next), 1)
})

test('a handoff from another device does not merge this device’s queue', () => {
  const s = enqueue(album(), t('x'), 'end').state
  const next = startList(s, [t('p'), t('q')], 0, false)
  assert.deepEqual(ids(next), ['p', 'q'])
  assert.equal(queuedCount(next), 0)
})

test('a device reports what is coming up, hand-queued songs flagged first', () => {
  let s = enqueue(album(), t('x'), 'end').state
  s = enqueue(s, t('y'), 'end').state
  const report = reportUpNext(s, true)
  assert.deepEqual(report.items.map((i) => i.id), ['x', 'y', 'c', 'd'])
  assert.deepEqual(report.items.map((i) => !!i.queued), [true, true, false, false])
  assert.equal(report.total, 4)
})

test('adding another song changes the report, so the device beats again', () => {
  const one = enqueue(album(), t('x'), 'end').state
  const two = enqueue(one, t('y'), 'end').state
  assert.notEqual(upNextSignature(reportUpNext(one, true)), upNextSignature(reportUpNext(two, true)))
  // The same song queued twice is still a change.
  const again = enqueue(one, t('x'), 'end').state
  assert.notEqual(upNextSignature(reportUpNext(one, true)), upNextSignature(reportUpNext(again, true)))
})

test('the report is capped but keeps the full count, and is empty when idle', () => {
  const long: QueueState = {
    tracks: Array.from({ length: 80 }, (_, i) => t(`s${i}`)),
    index: 0,
    queuedEnd: 0,
  }
  const report = reportUpNext(long, true, 30)
  assert.equal(report.items.length, 30)
  assert.equal(report.total, 79)
  assert.deepEqual(reportUpNext(long, false), { items: [], total: 0 })
})
