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
import type { HeightMap } from './finishSurfaceParallel'
import { safeToolTipZAt } from './finishSurfaceParallel'
import { createFlatFootprintMax, areaOfCells, highestInReach } from './flatFootprintMax'
import { buildExactCutterSupport } from './exactCutterSupport'
import type { NormalizedTool } from './types'

function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

const flat = (radius: number): NormalizedTool => ({ type: 'flat_endmill', radius, diameter: 2 * radius } as NormalizedTool)

/** Terraces with steps and empty patches, like stock partway through a rough. */
function terraces(next: () => number, width: number, height: number, cellSize: number): HeightMap {
  const data = new Float32Array(width * height)
  const patch = 7
  const levels = Array.from({ length: Math.ceil(width / patch) * Math.ceil(height / patch) }, () => (
    next() < 0.3 ? Number.NEGATIVE_INFINITY : Math.floor(next() * 5) * 0.15
  ))
  for (let i = 0; i < data.length; i += 1) {
    const col = i % width
    const row = (i - col) / width
    data[i] = levels[Math.floor(row / patch) * Math.ceil(width / patch) + Math.floor(col / patch)]
    if (next() < 0.05) data[i] = next()
  }
  return { data, width, height, originX: -1.3, originY: 2.7, cellSize }
}

test('the sliding pass gives the same heights as searching under a flat cutter', () => {
  const next = random(1599)
  for (const cells of [0.4, 0.9, 1, 2.5, 3.7, 5, 6.25, 12.5]) {
    const map = terraces(next, 61, 47, 0.02)
    const tool = flat(cells * map.cellSize)
    const max = createFlatFootprintMax(map.width, { minCol: 0, maxCol: map.width - 1, minRow: 0, maxRow: map.height - 1 }, cells)
    max.update(map.data)
    let centres = 0
    let anywhere = 0
    for (let row = 0; row < map.height; row += 1) {
      for (let col = 0; col < map.width; col += 1) {
        const centre = max.atCell(col, row)
        if (centre !== undefined) {
          centres += 1
          const x = map.originX + (col + 0.5) * map.cellSize
          const y = map.originY + (row + 0.5) * map.cellSize
          assert.equal(centre, safeToolTipZAt(x, y, map, tool), `centre, radius ${cells}`)
        }
        const everywhere = max.anywhereInCell(col, row)
        if (everywhere === undefined) continue
        anywhere += 1
        for (const [u, v] of [[0.001, 0.001], [0.999, 0.001], [0.001, 0.999], [0.999, 0.999], [next(), next()]]) {
          const x = map.originX + (col + u) * map.cellSize
          const y = map.originY + (row + v) * map.cellSize
          // The search misses the cutter's own cell when the cutter is narrower than a cell.
          const own = map.data[row * map.width + col]
          const found = Math.max(cells < 1 ? own : Number.NEGATIVE_INFINITY, safeToolTipZAt(x, y, map, tool))
          assert.equal(everywhere, found, `radius ${cells} at ${u}, ${v}`)
        }
      }
    }
    // Radii with a cell centre exactly on the rim are left to the search.
    assert.equal(centres, cells === 1 || cells === 5 ? 0 : map.data.length)
    assert.ok(anywhere > 0, `radius ${cells} answered nothing`)
  }
})

test('a area covers only its own cells and leaves the rest to the search', () => {
  const width = 40
  const cells = Uint32Array.from([5 * width + 12, 9 * width + 20, 7 * width + 15])
  const area = areaOfCells(cells, width)
  assert.deepEqual(area, { minCol: 12, maxCol: 20, minRow: 5, maxRow: 9 })
  assert.equal(areaOfCells(new Uint32Array(0), width), null)
  const data = new Float32Array(width * 30).fill(Number.NEGATIVE_INFINITY)
  for (const i of cells) data[i] = 0.5
  assert.ok(area)
  const max = createFlatFootprintMax(width, area, 2.3)
  max.update(data)
  assert.equal(max.atCell(12, 5), 0.5)
  assert.equal(max.atCell(18, 5), Number.NEGATIVE_INFINITY)
  assert.equal(max.atCell(11, 5), undefined)
  assert.equal(max.anywhereInCell(12, 10), undefined)
})

test('a second update forgets the first', () => {
  const area = { minCol: 0, maxCol: 9, minRow: 0, maxRow: 9 }
  const max = createFlatFootprintMax(10, area, 2.3)
  const data = new Float32Array(100).fill(1)
  max.update(data)
  data.fill(Number.NEGATIVE_INFINITY)
  data[55] = 0.25
  max.update(data)
  assert.equal(max.atCell(5, 5), 0.25)
  assert.equal(max.atCell(0, 0), Number.NEGATIVE_INFINITY)
})

test('nothing under a flat cutter stands above the highest point in its reach', () => {
  const next = random(77)
  const cellSize = 0.05
  for (const radius of [0.03, 0.125, 0.31]) {
    const map = terraces(next, 48, 40, cellSize)
    // Small, steep triangles all over the map, and some across much of it.
    const positions: number[] = []
    for (let t = 0; t < 120; t += 1) {
      const size = t % 15 === 0 ? 1.2 : 0.1
      const x = map.originX + next() * map.width * cellSize
      const y = map.originY + next() * map.height * cellSize
      for (let corner = 0; corner < 3; corner += 1) positions.push(x + next() * size, y + next() * size, next() * 2)
    }
    const mesh = { positions: new Float32Array(positions), index: Uint32Array.from({ length: positions.length / 3 }, (_, i) => i) }
    const tops = highestInReach(map, mesh, radius)
    const support = buildExactCutterSupport(mesh, map, flat(radius), true)
    assert.ok(support)
    let below = 0
    for (let n = 0; n < 4000; n += 1) {
      const col = Math.floor(next() * map.width)
      const row = Math.floor(next() * map.height)
      const x = map.originX + (col + next()) * cellSize
      const y = map.originY + (row + next()) * cellSize
      const top = tops[row * map.width + col]
      assert.ok(support.tipZAt(x, y, Number.NEGATIVE_INFINITY) <= top + 1e-6, `model at ${x}, ${y}, radius ${radius}`)
      assert.ok(safeToolTipZAt(x, y, map, flat(radius)) <= top + 1e-6, `grid at ${x}, ${y}, radius ${radius}`)
      if (top < 1.5) below += 1
    }
    assert.ok(radius > 0.2 || below > 0, 'the answer is not just the highest point of everything')
  }
})
