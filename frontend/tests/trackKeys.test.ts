/**
 * Row keys for track lists.
 *
 * Search rows used to be keyed by `${id}-${index}`, which hid duplicate ids
 * from React and re-keyed every row whenever one above it moved. Keys are now
 * the id itself, with a suffix only for a genuine repeat.
 *
 * Run with:  node --test tests/trackKeys.test.ts   (or npm test)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { trackKeys } from '../src/lib/trackKeys.ts'

test('unique ids are used as-is', () => {
  assert.deepEqual(trackKeys([{ id: 'a' }, { id: 'b' }, { id: 'c' }]), ['a', 'b', 'c'])
})

test('a repeated id gets an occurrence suffix, first occurrence bare', () => {
  assert.deepEqual(trackKeys([{ id: 'a' }, { id: 'b' }, { id: 'a' }, { id: 'a' }]), [
    'a',
    'b',
    'a#2',
    'a#3',
  ])
})

test('keys are stable when a row above is removed', () => {
  const before = trackKeys([{ id: 'x' }, { id: 'y' }, { id: 'z' }])
  const after = trackKeys([{ id: 'y' }, { id: 'z' }])
  assert.equal(before[1], after[0])
  assert.equal(before[2], after[1])
})

test('empty list', () => {
  assert.deepEqual(trackKeys([]), [])
})
