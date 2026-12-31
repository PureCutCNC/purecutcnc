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
 * The highest value of a grid under a flat cutter, worked out for every cell in
 * one sliding pass instead of one search per query (#1599). Answers are exactly
 * those of `safeToolTipZAt` for a flat cutter.
 */

export interface GridWindow {
  minCol: number
  maxCol: number
  minRow: number
  maxRow: number
}

/** The smallest window holding `cells`, or null when there are none. */
export function windowOfCells(cells: Uint32Array, width: number): GridWindow | null {
  if (cells.length === 0) return null
  const window = { minCol: Infinity, maxCol: -1, minRow: Infinity, maxRow: -1 }
  for (const i of cells) {
    const col = i % width
    const row = (i - col) / width
    if (col < window.minCol) window.minCol = col
    if (col > window.maxCol) window.maxCol = col
    if (row < window.minRow) window.minRow = row
    if (row > window.maxRow) window.maxRow = row
  }
  return window
}

/** For each row offset, how many columns to each side lie within `radius` cells. Empty for a negative radius. */
function discChords(radius: number): number[] {
  if (radius < 0) return []
  const chords: number[] = []
  for (let dr = 0; dr <= radius; dr += 1) chords.push(Math.floor(Math.sqrt(radius * radius - dr * dr)))
  return chords
}

/** Write the highest value within the disc of `chords` around each window cell to `out` (window-sized). */
function slideDisc(data: Float32Array, width: number, window: GridWindow, chords: number[], out: Float32Array): void {
  out.fill(Number.NEGATIVE_INFINITY)
  const cols = window.maxCol - window.minCol + 1
  const rows = window.maxRow - window.minRow + 1
  // Rows with the same chord share one pass over the data.
  const offsetsByChord = new Map<number, number[]>()
  chords.forEach((chord, dr) => {
    const offsets = offsetsByChord.get(chord) ?? []
    offsets.push(dr)
    if (dr > 0) offsets.push(-dr)
    offsetsByChord.set(chord, offsets)
  })
  const highest = new Float32Array(cols)
  const queue = new Int32Array(cols)
  for (let row = 0; row < rows; row += 1) {
    const base = (window.minRow + row) * width + window.minCol
    let hasValue = false
    for (let col = 0; col < cols && !hasValue; col += 1) hasValue = data[base + col] > Number.NEGATIVE_INFINITY
    if (!hasValue) continue
    for (const [chord, offsets] of offsetsByChord) {
      // `queue` holds the columns that can still be the highest, highest first.
      let head = 0
      let tail = 0
      let next = 0
      for (let col = 0; col < cols; col += 1) {
        for (; next < cols && next <= col + chord; next += 1) {
          const value = data[base + next]
          if (!(value > Number.NEGATIVE_INFINITY)) continue
          while (tail > head && data[base + queue[tail - 1]] <= value) tail -= 1
          queue[tail] = next
          tail += 1
        }
        while (tail > head && queue[head] < col - chord) head += 1
        highest[col] = tail > head ? data[base + queue[head]] : Number.NEGATIVE_INFINITY
      }
      for (const offset of offsets) {
        const target = row + offset
        if (target < 0 || target >= rows) continue
        const targetBase = target * cols
        for (let col = 0; col < cols; col += 1) {
          if (highest[col] > out[targetBase + col]) out[targetBase + col] = highest[col]
        }
      }
    }
  }
}

export interface FlatFootprintMax {
  /** Read `data` again. Every value outside the window must be `-Infinity`. */
  update(data: Float32Array): void
  /** The highest value under a cutter centred on cell (`col`, `row`), or undefined when only a search can tell. */
  atCell(col: number, row: number): number | undefined
  /** The same for a cutter anywhere in that cell. */
  anywhereInCell(col: number, row: number): number | undefined
}

/** `radius` is in cells. */
export function createFlatFootprintMax(width: number, window: GridWindow, radius: number): FlatFootprintMax {
  const cols = window.maxCol - window.minCol + 1
  const size = cols * (window.maxRow - window.minRow + 1)
  // A cell centre right on the rim could round either way. Leave those radii to the search.
  const inside = discChords(radius * (1 - 1e-9))
  const outside = discChords(radius * (1 + 1e-9))
  const rimIsClear = inside.length === outside.length && inside.every((chord, dr) => chord === outside[dr])
  const centred = rimIsClear ? new Float32Array(size) : null
  // Wherever the cutter stands in a cell, it covers the smaller disc around the
  // cell's centre and stays within the larger one. Where both agree, that is the answer.
  const smaller = new Float32Array(size)
  const larger = new Float32Array(size)
  const slack = Math.SQRT1_2 + 1e-6
  const smallerChords = discChords(radius - slack)
  const largerChords = discChords(radius + slack)
  const indexOf = (col: number, row: number): number => (
    col < window.minCol || col > window.maxCol || row < window.minRow || row > window.maxRow
      ? -1
      : (row - window.minRow) * cols + col - window.minCol
  )
  return {
    update(data) {
      if (centred) slideDisc(data, width, window, inside, centred)
      slideDisc(data, width, window, smallerChords, smaller)
      slideDisc(data, width, window, largerChords, larger)
    },
    atCell(col, row) {
      const i = indexOf(col, row)
      return i < 0 || !centred ? undefined : centred[i]
    },
    anywhereInCell(col, row) {
      const i = indexOf(col, row)
      return i >= 0 && smaller[i] === larger[i] ? smaller[i] : undefined
    },
  }
}
