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

/** No marked cell in the row, squared and in cells. */
const FAR_SQ = 1e12

/**
 * Distance in cells from each cell centre to the nearest marked one (issue #1599).
 * Exact, in two passes: down the columns, then the lowest parabola along each row
 * (Felzenszwalb and Huttenlocher). At least 1e6 where nothing is marked.
 */
export function distanceToMarked(marked: Uint8Array, width: number, height: number): Float32Array {
  const columnSq = new Float64Array(width * height)
  for (let col = 0; col < width; col += 1) {
    let steps = Infinity
    for (let i = col; i < marked.length; i += width) {
      steps = marked[i] ? 0 : steps + 1
      columnSq[i] = steps
    }
    steps = Infinity
    for (let i = marked.length - width + col; i >= 0; i -= width) {
      steps = marked[i] ? 0 : steps + 1
      const nearest = Math.min(steps, columnSq[i])
      columnSq[i] = nearest === Infinity ? FAR_SQ : nearest * nearest
    }
  }
  const out = new Float32Array(width * height)
  /** Columns whose parabola is lowest somewhere, and where each takes over. */
  const lowest = new Int32Array(width)
  const from = new Float64Array(width + 1)
  for (let base = 0; base < marked.length; base += width) {
    let last = -1
    for (let col = 0; col < width; col += 1) {
      const own = columnSq[base + col] + col * col
      let start = -Infinity
      for (; last >= 0; last -= 1) {
        const other = lowest[last]
        start = (own - columnSq[base + other] - other * other) / (2 * (col - other))
        if (start > from[last]) break
        start = -Infinity
      }
      last += 1
      lowest[last] = col
      from[last] = start
    }
    from[last + 1] = Infinity
    for (let col = 0, k = 0; col < width; col += 1) {
      while (from[k + 1] < col) k += 1
      const dx = col - lowest[k]
      out[base + col] = Math.sqrt(dx * dx + columnSq[base + lowest[k]])
    }
  }
  return out
}

/** Unmark specks and bridges up to two cells wide. Larger areas stay, with a one-cell stub where a bridge met them. */
export function dropSpecks(marked: Uint8Array, width: number, height: number): Uint8Array {
  const at = (mask: Uint8Array, col: number, row: number): number => (
    col < 0 || col >= width || row < 0 || row >= height ? 0 : mask[row * width + col]
  )
  const core = new Uint8Array(marked.length)
  const out = new Uint8Array(marked.length)
  for (const [from, to, all] of [[marked, core, true], [core, out, false]] as const) {
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1) {
        const count = at(from, col, row) + at(from, col - 1, row) + at(from, col + 1, row)
          + at(from, col, row - 1) + at(from, col, row + 1)
        to[row * width + col] = (all ? count === 5 : count > 0) ? 1 : 0
      }
    }
  }
  return out
}

/**
 * Join marked cells closer together than twice `radius`, in cells. The result is
 * a field: positive inside the joined area, zero on its edge, measured in cells.
 */
export function closedAreaField(marked: Uint8Array, width: number, height: number, radius: number): Float32Array {
  const distance = distanceToMarked(marked, width, height)
  const outside = new Uint8Array(marked.length)
  // Half a cell more, since the area reaches past the centres of its outer cells.
  for (let i = 0; i < outside.length; i += 1) outside[i] = distance[i] > radius + 0.5 ? 1 : 0
  const field = distanceToMarked(outside, width, height)
  for (let i = 0; i < field.length; i += 1) field[i] -= radius + 0.5
  return field
}
