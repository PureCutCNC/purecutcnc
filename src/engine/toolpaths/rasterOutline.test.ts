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

/**
 * The traced outline of a raster's marked cells covers exactly what the union
 * of one rectangle per marked cell covers, with the winding a non-zero union
 * returns.
 *
 * Run with: npx tsx src/engine/toolpaths/rasterOutline.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import ClipperLib from 'clipper-lib'
import { unionClipperPaths } from './modelProtection'
import { rasterOutlinePaths, type MarkedRaster, type RasterFrame } from './rasterOutline'
import type { ClipperPath } from './types'

/** A frame whose grid lines are not whole Clipper units, so the outward rounding shows. */
const FRAME: RasterFrame = { originX: -3.21234567, originY: 7.65432123, cell: 0.0123456, scale: 10_000 }

function raster(rows: string[]): MarkedRaster {
  // Written top row first, as it reads; row 0 of the raster is the bottom one.
  const lines = [...rows].reverse()
  const cols = lines[0].length
  const marked = new Uint8Array(cols * lines.length)
  const rowFirst = new Int32Array(lines.length).fill(cols)
  const rowLast = new Int32Array(lines.length).fill(-1)
  lines.forEach((line, row) => {
    for (let col = 0; col < cols; col += 1) {
      if (line[col] !== '#') continue
      marked[row * cols + col] = 1
      rowFirst[row] = Math.min(rowFirst[row], col)
      rowLast[row] = Math.max(rowLast[row], col)
    }
  })
  return { marked, cols, rows: lines.length, rowFirst, rowLast }
}

/** One rectangle per marked cell, each edge rounded outward, unioned by Clipper. */
function cellUnion(input: MarkedRaster, frame: RasterFrame): ClipperPath[] {
  const { originX, originY, cell, scale } = frame
  const rects: ClipperPath[] = []
  for (let row = 0; row < input.rows; row += 1) {
    for (let col = 0; col < input.cols; col += 1) {
      if (!input.marked[row * input.cols + col]) continue
      const x0 = Math.floor((originX + col * cell) * scale)
      const x1 = Math.ceil((originX + (col + 1) * cell) * scale)
      const y0 = Math.floor((originY + row * cell) * scale)
      const y1 = Math.ceil((originY + (row + 1) * cell) * scale)
      rects.push([{ X: x0, Y: y0 }, { X: x1, Y: y0 }, { X: x1, Y: y1 }, { X: x0, Y: y1 }])
    }
  }
  return unionClipperPaths(rects)
}

const signedArea = (paths: ClipperPath[]): number => paths.reduce((sum, path) => sum + ClipperLib.Clipper.Area(path), 0)

function xorArea(a: ClipperPath[], b: ClipperPath[]): number {
  const clipper = new ClipperLib.Clipper()
  clipper.AddPaths(a, ClipperLib.PolyType.ptSubject, true)
  clipper.AddPaths(b, ClipperLib.PolyType.ptClip, true)
  const solution = new ClipperLib.Paths()
  clipper.Execute(ClipperLib.ClipType.ctXor, solution, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero)
  return Math.abs(signedArea(solution as ClipperPath[]))
}

/** How many marked cells above the cell at `at` meet it only at a corner. */
function diagonalCorners(input: MarkedRaster, at: number): number {
  const { marked, cols, rows } = input
  const row = Math.floor(at / cols), col = at % cols
  if (!marked[at] || row + 1 >= rows) return 0
  const up = marked[at + cols] !== 0
  const right = col + 1 < cols && marked[at + 1] !== 0
  const left = col > 0 && marked[at - 1] !== 0
  const upRight = col + 1 < cols && marked[at + cols + 1] !== 0
  const upLeft = col > 0 && marked[at + cols - 1] !== 0
  return (upRight && !up && !right ? 1 : 0) + (upLeft && !up && !left ? 1 : 0)
}

function assertMatchesUnion(input: MarkedRaster, label: string): void {
  const traced = rasterOutlinePaths(input, FRAME)
  const union = cellUnion(input, FRAME)
  const area = signedArea(union)
  assert(area > 0, `${label}: the reference union has area`)
  // Two cells that meet at a corner each round outward, so their rings overlap
  // by one Clipper unit squared there; the non-zero region is the same.
  assert.equal(signedArea(unionClipperPaths(traced)), area, `${label}: same region as the union`)
  const corners = input.marked.reduce((sum, _, at) => sum + diagonalCorners(input, at), 0)
  const excess = signedArea(traced) - area
  assert(excess >= 0 && excess <= corners,
    `${label}: outer rings positive and holes negative (signed area ${signedArea(traced)} against ${area})`)
  assert.equal(xorArea(traced, union), 0, `${label}: covers exactly the union`)
  for (const ring of traced) {
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[(i + ring.length - 1) % ring.length], b = ring[i], c = ring[(i + 1) % ring.length]
      const straight = (a.X === b.X && b.X === c.X) || (a.Y === b.Y && b.Y === c.Y)
      assert(!straight, `${label}: only corners are emitted`)
    }
  }
}

test('a single cell, a ring with a hole and an L', () => {
  assertMatchesUnion(raster(['#']), 'single cell')
  assertMatchesUnion(raster(['####', '#..#', '#..#', '####']), 'ring with a hole')
  assert.equal(rasterOutlinePaths(raster(['####', '#..#', '#..#', '####']), FRAME).length, 2, 'the hole is a ring of its own')
  assertMatchesUnion(raster(['#...', '#...', '####']), 'L')
})

test('cells that meet only at a corner, both ways', () => {
  assertMatchesUnion(raster(['.#', '#.']), 'rising diagonal')
  assertMatchesUnion(raster(['#.', '.#']), 'falling diagonal')
  assertMatchesUnion(raster(['#.#.', '.#.#', '#.#.', '.#.#']), 'checkerboard')
  assertMatchesUnion(raster(['###', '#.#', '##.', '#..']), 'hole touching the outside at a corner')
})

test('random rasters match the union of their cells', () => {
  let seed = 1348
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  for (let trial = 0; trial < 60; trial += 1) {
    const rows = 1 + Math.floor(random() * 14)
    const cols = 1 + Math.floor(random() * 14)
    const density = 0.2 + random() * 0.6
    const lines = Array.from({ length: rows }, () => Array.from({ length: cols }, () => (random() < density ? '#' : '.')).join(''))
    if (!lines.some((line) => line.includes('#'))) continue
    assertMatchesUnion(raster(lines), `trial ${trial}: ${lines.join('/')}`)
  }
})
