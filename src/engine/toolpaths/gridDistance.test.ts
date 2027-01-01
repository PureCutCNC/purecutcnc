/**
 * Copyright 2026 Franja (Frank) Povazanj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { closedAreaField, distanceToMarked, dropSpecks } from './gridDistance'

function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

test('the distance is the one to the nearest marked cell', () => {
  const next = random(1599)
  for (const [width, height, share] of [[23, 17, 0.02], [23, 17, 0.3], [1, 9, 0.2], [14, 1, 0.2], [31, 12, 0.005]]) {
    const marked = Uint8Array.from({ length: width * height }, () => (next() < share ? 1 : 0))
    marked[Math.floor(next() * marked.length)] = 1
    const distance = distanceToMarked(marked, width, height)
    for (let i = 0; i < marked.length; i += 1) {
      let nearest = Infinity
      for (let j = 0; j < marked.length; j += 1) {
        if (marked[j]) nearest = Math.min(nearest, Math.hypot(i % width - j % width, Math.floor(i / width) - Math.floor(j / width)))
      }
      assert.ok(Math.abs(distance[i] - nearest) < 1e-4, `${width}x${height} cell ${i}: ${distance[i]} instead of ${nearest}`)
    }
  }
})

test('with nothing marked every cell is far away', () => {
  assert.ok(distanceToMarked(new Uint8Array(60), 10, 6).every((distance) => distance >= 1e6))
})

const draw = (rows: string[]): Uint8Array => Uint8Array.from(rows.join(''), (cell) => (cell === '#' ? 1 : 0))

test('specks and thin bridges go, and larger areas keep their outline', () => {
  const marked = draw([
    '#.........',
    '...###....',
    '..#####...',
    '..########',
    '..#####...',
    '...###....',
  ])
  assert.deepEqual(dropSpecks(marked, 10, 6), draw([
    '..........',
    '...###....',
    '..#####...',
    '..######..',
    '..#####...',
    '...###....',
  ]))
})

test('areas closer than twice the radius join, and ones further apart do not', () => {
  const width = 60
  const height = 40
  const blocks = (gap: number): Uint8Array => Uint8Array.from({ length: width * height }, (_, i) => {
    const col = i % width
    const row = Math.floor(i / width)
    return row >= 12 && row < 28 && ((col >= 10 && col < 20) || (col >= 20 + gap && col < 30 + gap)) ? 1 : 0
  })
  const middle = (gap: number): number => closedAreaField(blocks(gap), width, height, 4)[20 * width + 20 + Math.floor(gap / 2)]
  assert.ok(middle(5) > 0)
  assert.ok(middle(12) < 0)
})

test('the joined area covers every marked cell and does not grow past them', () => {
  const width = 50
  const height = 50
  const marked = Uint8Array.from({ length: width * height }, (_, i) => (
    Math.hypot(i % width - 25, Math.floor(i / width) - 25) <= 11 ? 1 : 0
  ))
  const field = closedAreaField(marked, width, height, 5)
  for (let i = 0; i < field.length; i += 1) {
    const fromCentre = Math.hypot(i % width - 25, Math.floor(i / width) - 25)
    if (marked[i]) assert.ok(field[i] >= 0, `cell ${i} was dropped`)
    if (fromCentre > 12.5) assert.ok(field[i] < 0, `cell ${i} was added`)
  }
})
