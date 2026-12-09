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

import type { ClipperPath } from './types'

/** A raster of cells, row-major, nonzero where marked. */
export interface MarkedRaster {
  marked: Uint8Array
  cols: number
  rows: number
  /** First marked column of each row, `cols` when the row has none. */
  rowFirst: Int32Array
  /** Last marked column of each row, -1 when the row has none. */
  rowLast: Int32Array
}

/** Where the raster lies: cell (row, col) spans `origin + [col, col + 1] * cell` in X, likewise rows in Y. */
export interface RasterFrame {
  originX: number
  originY: number
  cell: number
  /** Clipper units per model unit. */
  scale: number
}

// Directions along a grid line, numbered so that a left turn adds one.
const EAST = 0
const NORTH = 1
const WEST = 2
const SOUTH = 3

/**
 * The outline of the marked cells, as Clipper rings: the region the union of
 * one rectangle per marked cell would give, traced along the cell edges in a
 * single pass instead of swept by a polygon union.
 *
 * Every ring keeps the marked cells on its left, so an outer ring has positive
 * area and a hole negative, as a non-zero union returns them. Each edge is
 * rounded outward to Clipper units, as those rectangles were: a left or bottom
 * edge down, a right or top edge up. Where two marked cells meet only at a
 * corner the trace turns left, so each keeps a ring of its own; the region is
 * the same either way. Only corners are emitted, never a vertex inside a
 * straight run.
 */
export function rasterOutlinePaths(raster: MarkedRaster, frame: RasterFrame): ClipperPath[] {
  const { marked, cols, rows, rowFirst, rowLast } = raster
  const { originX, originY, cell, scale } = frame
  const isMarked = (row: number, col: number): boolean =>
    row >= 0 && row < rows && col >= 0 && col < cols && marked[row * cols + col] !== 0

  // The direction a ring leaves grid vertex (x, y) by, having arrived going `incoming`.
  const leaving = (x: number, y: number, incoming: number): number => {
    const upperRight = isMarked(y, x)
    const upperLeft = isMarked(y, x - 1)
    const lowerRight = isMarked(y - 1, x)
    const lowerLeft = isMarked(y - 1, x - 1)
    const east = upperRight && !lowerRight
    const north = upperLeft && !upperRight
    const west = lowerLeft && !upperLeft
    const south = lowerRight && !lowerLeft
    if ((east && west) || (north && south)) return (incoming + 1) % 4
    if (east) return EAST
    if (north) return NORTH
    if (west) return WEST
    return SOUTH
  }

  // Eastward edges already traced, keyed by their start vertex. Every ring has
  // one, so scanning for them finds every ring exactly once.
  const tracedEast = new Set<number>()
  const paths: ClipperPath[] = []
  for (let row = 0; row < rows; row += 1) {
    for (let col = rowFirst[row]; col <= rowLast[row]; col += 1) {
      if (!isMarked(row, col) || isMarked(row - 1, col) || tracedEast.has(row * cols + col)) continue
      paths.push(traceRing(col, row))
    }
  }
  return paths

  function traceRing(startX: number, startY: number): ClipperPath {
    const ring: ClipperPath = []
    let x = startX
    let y = startY
    let direction = EAST
    do {
      if (direction === EAST) tracedEast.add(y * cols + x)
      if (direction === EAST) x += 1
      else if (direction === NORTH) y += 1
      else if (direction === WEST) x -= 1
      else y -= 1
      const next = leaving(x, y, direction)
      if (next !== direction) {
        const vertical = direction === NORTH || direction === SOUTH ? direction : next
        const horizontal = direction === EAST || direction === WEST ? direction : next
        // A northward edge has the marked cells west of it, so it is their right edge.
        const gridX = (originX + x * cell) * scale
        const gridY = (originY + y * cell) * scale
        ring.push({
          X: vertical === NORTH ? Math.ceil(gridX) : Math.floor(gridX),
          Y: horizontal === EAST ? Math.floor(gridY) : Math.ceil(gridY),
        })
      }
      direction = next
    } while (x !== startX || y !== startY || direction !== EAST)
    return ring
  }
}
