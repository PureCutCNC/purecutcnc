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
 * The cutter dropped onto the mesh's own triangles, where the height map can
 * under-read it (issue #1295).
 *
 * A height map is the model sampled at cell centres. Over a smooth surface the
 * drop on it is within the lattice dip `smoothToolTipZAt` already fills; at a
 * cliff it is not: a lip or a wall's top edge narrower than a cell lies between
 * centres, and a ball beside it drops as if the edge stood a cell further away
 * — on `work/busto-w-ops-2.camj` about 0.05 in under an ear's lip. A crest
 * sharper than a cell does the same on a gentle surface (issue #1303): its top
 * falls between centres and the ball sits lower than it lets. So where the map
 * has a step steeper than {@link STEEP_RISE_PER_CELL} or a crest bending more
 * than {@link CREST_BEND_DEGREES} within the cutter's reach, the cutter is
 * dropped exactly on every triangle that can touch it and that reaches above
 * the map's answer; everywhere else the map's answer stands unchanged.
 *
 * Exact for a ball, a tapered ball, a flat end mill, and a V-bit (faces, edges and vertices).
 * Other cutters get no support and keep the map's answer.
 */

import type { HeightMap } from './finishSurfaceParallel'
import type { NormalizedTool } from './types'
import { taperedBallSurfaceOffset, type TaperedBallProfile } from '../../taperedBallGeometry'

/**
 * A step between neighbouring cells taller than this many cells marks a cliff
 * the centre samples may have mis-placed: 60 degrees. A smooth surface below
 * it is read to within the lattice dip.
 */
const STEEP_RISE_PER_CELL = Math.sqrt(3)

/**
 * A cell at or above both its neighbours (and above one) along a row, column
 * or diagonal, where the surface bends by more than this, marks a crest whose top may lie between
 * centres (issue #1303). A smooth surface bends by its curvature times a cell,
 * and an ordinary mesh's facets by a few degrees, so neither is marked; a
 * valley is not marked at all, since there the map over-reads and leaves
 * material rather than cutting it.
 */
const CREST_BEND_DEGREES = 10

/** Buckets are at least this fraction of the cutter radius. */
const SMALLEST_BUCKET = 6
/** How many buckets the triangles may be listed in before the buckets are made larger. */
const MAX_ENTRIES_PER_TRIANGLE = 12
const MAX_ENTRIES_SPARE = 200_000

export interface ExactCutterSupport {
  /**
   * The lowest tip Z at (x, y) that touches no triangle, but never below
   * `atLeast` — the map's answer. Away from a cliff, `atLeast` unchanged.
   */
  tipZAt(x: number, y: number, atLeast: number): number
  /** True when the most recent `tipZAt` call was lifted by the tapered-ball shank above `cuttingLength`. */
  lastTipHitShank?(): boolean
  /**
   * Conservative test: `true` if any mesh triangle within `radius` of
   * `[x0..x1] x [y0..y1]` has its top above `threshold`.
   */
  canExceedOnBox(x0: number, y0: number, x1: number, y1: number, threshold: number): boolean
  /** True when `(x, y)` is inside `cliffReach` (so `tipZAt` may lift a finite `atLeast`). */
  hasNear(x: number, y: number): boolean
}

interface SupportMesh {
  positions: Float32Array
  index: Uint32Array
}

/**
 * The exact support for `tool` over `mesh`, consulted where `heightMap` has a
 * cliff in reach; `null` for a cutter it cannot drop exactly. `everywhere` also
 * consults it on gentle surfaces: a flat end mill touches a slope with its rim,
 * up to a cell uphill of the last centre the map can offer (#1560).
 */
export function buildExactCutterSupport(
  mesh: SupportMesh,
  heightMap: HeightMap,
  tool: NormalizedTool,
  everywhere = false,
): ExactCutterSupport | null {
  const isBall = tool.type === 'ball_endmill'
  const isVBit = tool.type === 'v_bit'
  const isTaperedBall = tool.type === 'tapered_ball_endmill'
  const taperedBall = isTaperedBall ? (tool.taperedBall ?? null) : null
  if (!isBall && !isVBit && !isTaperedBall && tool.type !== 'flat_endmill') return null
  if (isTaperedBall && !taperedBall) return null
  let vBitInvSlope = 0
  if (isVBit) {
    const angle = tool.vBitAngle
    if (typeof angle !== 'number' || !Number.isFinite(angle) || angle <= 0 || angle >= 180) return null
    vBitInvSlope = 1 / Math.tan((angle * 0.5 * Math.PI) / 180)
  }
  const radius = tool.radius
  if (!(radius > 0)) return null
  const near = everywhere ? () => true : cliffReach(heightMap, radius)
  if (!near) return null

  const { positions, index } = mesh
  const triangleCount = Math.floor(index.length / 3)
  const triangleMaxZ = new Float64Array(triangleCount)
  // Each triangle's plan box, for a bound on its contact before the exact test.
  const box = new Float64Array(triangleCount * 4)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (let i = 0; i < positions.length; i += 3) {
    if (positions[i] < minX) minX = positions[i]
    if (positions[i] > maxX) maxX = positions[i]
    if (positions[i + 1] < minY) minY = positions[i + 1]
    if (positions[i + 1] > maxY) maxY = positions[i + 1]
  }
  let extents = 0
  for (let t = 0; t < triangleCount; t += 1) {
    const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3
    const x0 = Math.min(positions[a], positions[b], positions[c])
    const x1 = Math.max(positions[a], positions[b], positions[c])
    const y0 = Math.min(positions[a + 1], positions[b + 1], positions[c + 1])
    const y1 = Math.max(positions[a + 1], positions[b + 1], positions[c + 1])
    triangleMaxZ[t] = Math.max(positions[a + 2], positions[b + 2], positions[c + 2])
    box[t * 4] = x0
    box[t * 4 + 1] = y0
    box[t * 4 + 2] = x1
    box[t * 4 + 3] = y1
    extents += Math.max(x1 - x0, y1 - y0)
  }
  // Triangles bucketed by plan box. Small buckets let a query pass over most of
  // what lies under the cutter (#1599), but a wide triangle is then in many.
  let bucket = Math.min(radius, Math.max(radius / SMALLEST_BUCKET, (2 * extents) / Math.max(1, triangleCount)))
  while (bucket < radius && bucketEntries(box, bucket) > MAX_ENTRIES_PER_TRIANGLE * triangleCount + MAX_ENTRIES_SPARE) bucket = Math.min(radius, bucket * 2)
  const cols = Math.max(1, Math.ceil((maxX - minX) / bucket) + 1)
  const rows = Math.max(1, Math.ceil((maxY - minY) / bucket) + 1)
  const counts = new Int32Array(cols * rows + 1)
  // Each triangle's bucket span (first column, last column, first row, last
  // row), kept from the counting pass for the filling pass.
  const spans = new Int32Array(triangleCount * 4)
  for (let t = 0; t < triangleCount; t += 1) {
    const c0 = Math.floor((box[t * 4] - minX) / bucket)
    const c1 = Math.floor((box[t * 4 + 2] - minX) / bucket)
    const r0 = Math.floor((box[t * 4 + 1] - minY) / bucket)
    const r1 = Math.floor((box[t * 4 + 3] - minY) / bucket)
    spans[t * 4] = c0
    spans[t * 4 + 1] = c1
    spans[t * 4 + 2] = r0
    spans[t * 4 + 3] = r1
    for (let r = r0; r <= r1; r += 1) for (let col = c0; col <= c1; col += 1) counts[r * cols + col + 1] += 1
  }
  for (let i = 1; i < counts.length; i += 1) counts[i] += counts[i - 1]
  const members = new Int32Array(counts[counts.length - 1])
  const fill = counts.slice(0, cols * rows)
  // Highest first in each bucket: a query stops at the first triangle whose top
  // cannot lift the tip it already has. Filling in that order sorts every
  // bucket at once, with one sort of the triangles instead of one per bucket.
  const byHeight = trianglesHighestFirst(triangleMaxZ)
  for (let k = 0; k < triangleCount; k += 1) {
    const t = byHeight[k]
    const c0 = spans[t * 4], c1 = spans[t * 4 + 1], r0 = spans[t * 4 + 2], r1 = spans[t * 4 + 3]
    for (let r = r0; r <= r1; r += 1) for (let col = c0; col <= c1; col += 1) members[fill[r * cols + col]++] = t
  }

  const seen = new Int32Array(triangleCount).fill(-1)
  const radiusSq = radius * radius
  /** How far the cutter's surface stands above its tip at a distance from the axis, at least. */
  const rise = (distance: number): number => {
    // Short by a hair, so rounding never drops a bucket the cutter just reaches.
    const d = Math.max(0, distance - bucket * 1e-9)
    if (d > radius) return Number.POSITIVE_INFINITY
    const z = isBall
      ? radius - Math.sqrt(radiusSq - d * d)
      : taperedBall
        ? taperedBallSurfaceOffset(taperedBall, d)
        : isVBit ? vBitInvSlope * d : 0
    return z * (1 - 1e-9)
  }
  // The buckets in reach of a tip anywhere in the middle one, nearest first.
  // The nearest triangles mostly settle the tip, and then the rest are out of reach.
  const ring = Math.ceil(radius / bucket) + 1
  const nearest: { col: number; row: number; distance: number }[] = []
  for (let row = -ring; row <= ring; row += 1) {
    for (let col = -ring; col <= ring; col += 1) {
      const distance = Math.hypot(Math.max(0, Math.abs(col) - 1), Math.max(0, Math.abs(row) - 1)) * bucket
      if (rise(distance) < Number.POSITIVE_INFINITY) nearest.push({ col, row, distance })
    }
  }
  nearest.sort((p, q) => p.distance - q.distance || Math.hypot(p.col, p.row) - Math.hypot(q.col, q.row))
  const nearestCols = Int32Array.from(nearest, ({ col }) => col)
  const nearestRows = Int32Array.from(nearest, ({ row }) => row)
  const nearestRise = Float64Array.from(nearest, ({ distance }) => rise(distance))
  const bucketTops = new Float64Array(cols * rows).fill(Number.NEGATIVE_INFINITY)
  for (let cell = 0; cell < bucketTops.length; cell += 1) {
    if (counts[cell] < counts[cell + 1]) bucketTops[cell] = triangleMaxZ[members[counts[cell]]]
  }
  // The highest top within reach of a tip in each bucket.
  const reachTops = highestAround(bucketTops, cols, rows, ring)
  let query = 0
  let lastQueryShankHit = false

  return {
    lastTipHitShank(): boolean {
      return lastQueryShankHit
    },
    tipZAt(x: number, y: number, atLeast: number): number {
      lastQueryShankHit = false
      if (Number.isFinite(atLeast) && !near(x, y)) return atLeast
      query += 1
      let best = atLeast
      const midCol = Math.floor((x - minX) / bucket)
      const midRow = Math.floor((y - minY) / bucket)
      const topZ = midCol < 0 || midRow < 0 || midCol >= cols || midRow >= rows
        ? Number.POSITIVE_INFINITY
        : reachTops[midRow * cols + midCol]
      for (let n = 0; n < nearestCols.length; n += 1) {
        if (topZ - nearestRise[n] <= best) break
        const col = midCol + nearestCols[n]
        const r = midRow + nearestRows[n]
        if (col < 0 || r < 0 || col >= cols || r >= rows) continue
        const cell = r * cols + col
        if (bucketTops[cell] - nearestRise[n] <= best) continue
        // How far below a top anywhere in this bucket the tip may sit. A triangle
        // reaching nearer than the bucket is in the nearer one too.
        const nearX = Math.max(minX + col * bucket - x, x - minX - (col + 1) * bucket, 0)
        const nearY = Math.max(minY + r * bucket - y, y - minY - (r + 1) * bucket, 0)
        const drop = rise(Math.sqrt(nearX * nearX + nearY * nearY))
        for (let k = counts[cell]; k < counts[cell + 1]; k += 1) {
          const t = members[k]
          // A tip already at or above a triangle's top cannot be lifted by it,
          // nor by any after it in this bucket.
          if (triangleMaxZ[t] - drop <= best) break
          if (seen[t] === query) continue
          seen[t] = query
          // Its top at the nearest point of its plan box bounds the contact.
          const dx = Math.max(box[t * 4] - x, 0, x - box[t * 4 + 2])
          const dy = Math.max(box[t * 4 + 1] - y, 0, y - box[t * 4 + 3])
          const dSq = dx * dx + dy * dy
          if (dSq > radiusSq) continue
          const bound = isBall
            ? triangleMaxZ[t] - radius + Math.sqrt(radiusSq - dSq)
            : taperedBall
              ? triangleMaxZ[t] - taperedBallSurfaceOffset(taperedBall, Math.sqrt(dSq))
              : isVBit
                ? triangleMaxZ[t] - vBitInvSlope * Math.sqrt(dSq)
                : triangleMaxZ[t]
          if (bound <= best) continue
          if (isBall && ballClearsPlane(positions, index, t, x, y, best + radius, radiusSq)) continue
          const z = isBall
            ? ballContact(positions, index, t, x, y, radius)
            : taperedBall
              ? taperedBallContact(positions, index, t, x, y, taperedBall)
              : isVBit
                ? vBitContact(positions, index, t, x, y, radius, vBitInvSlope)
                : flatContact(positions, index, t, x, y, radius)
          if (z > best) {
            best = z
            if (taperedBall) lastQueryShankHit = lastTaperedBallShankHit
          }
        }
      }
      return best
    },
    canExceedOnBox(x0: number, y0: number, x1: number, y1: number, threshold: number): boolean {
      const c0 = Math.max(0, Math.floor((x0 - radius - minX) / bucket))
      const c1 = Math.min(cols - 1, Math.floor((x1 + radius - minX) / bucket))
      const r0 = Math.max(0, Math.floor((y0 - radius - minY) / bucket))
      const r1 = Math.min(rows - 1, Math.floor((y1 + radius - minY) / bucket))
      for (let r = r0; r <= r1; r += 1) {
        const base = r * cols
        for (let col = c0; col <= c1; col += 1) {
          const start = counts[base + col]
          if (start < counts[base + col + 1] && triangleMaxZ[members[start]] > threshold) return true
        }
      }
      return false
    },
    hasNear: near,
  }
}

/** The highest value within `reach` cells of each cell, along both axes. */
function highestAround(values: Float64Array, cols: number, rows: number, reach: number): Float64Array {
  const across = new Float64Array(values.length)
  const highest = new Float64Array(values.length)
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      let top = Number.NEGATIVE_INFINITY
      for (let c = Math.max(0, col - reach); c <= Math.min(cols - 1, col + reach); c += 1) top = Math.max(top, values[row * cols + c])
      across[row * cols + col] = top
    }
  }
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      let top = Number.NEGATIVE_INFINITY
      for (let r = Math.max(0, row - reach); r <= Math.min(rows - 1, row + reach); r += 1) top = Math.max(top, across[r * cols + col])
      highest[row * cols + col] = top
    }
  }
  return highest
}

/** How many buckets the triangles' plan boxes would take up in all. */
function bucketEntries(box: Float64Array, bucket: number): number {
  let entries = 0
  for (let i = 0; i < box.length; i += 4) {
    entries += (Math.floor((box[i + 2] - box[i]) / bucket) + 2) * (Math.floor((box[i + 3] - box[i + 1]) / bucket) + 2)
  }
  return entries
}

const MAX_PACKED_TRIANGLES = 2 ** 21

/**
 * Triangle indices, highest `heights` first and equal heights in index order.
 *
 * Heights are float32 values, so each maps to an order-preserving 32-bit key;
 * packed with its index into one double (32 + 21 bits fit the 53-bit mantissa)
 * the whole list sorts with the engine's native numeric sort, which is several
 * times faster than a comparator. Meshes too large to pack use the comparator.
 */
function trianglesHighestFirst(heights: Float64Array): Int32Array {
  const count = heights.length
  const order = new Int32Array(count)
  if (count >= MAX_PACKED_TRIANGLES) {
    for (let t = 0; t < count; t += 1) order[t] = t
    return order.sort((p, q) => heights[q] - heights[p])
  }
  const float = new Float32Array(1)
  const bits = new Uint32Array(float.buffer)
  const packed = new Float64Array(count)
  for (let t = 0; t < count; t += 1) {
    float[0] = heights[t]
    const raw = bits[0]
    // Ascending key for ascending float; reversed so the sort runs highest first.
    const ascending = (raw & 0x80000000) !== 0 ? ~raw >>> 0 : (raw ^ 0x80000000) >>> 0
    packed[t] = (0xFFFFFFFF - ascending) * count + t
  }
  packed.sort()
  for (let k = 0; k < count; k += 1) order[k] = packed[k] % count
  return order
}

/**
 * Whether a cliff or a crest of the map lies within the cutter's reach of
 * (x, y): a step between 4-neighbours taller than {@link STEEP_RISE_PER_CELL}
 * cells, the edge of the sampled surface, or a cell standing at or above both
 * neighbours along a line with a second difference beyond a
 * {@link CREST_BEND_DEGREES} bend, grown by the radius plus a cell.
 */
function cliffReach(heightMap: HeightMap, radius: number): ((x: number, y: number) => boolean) | null {
  const { width, height, data, cellSize, originX, originY } = heightMap
  const step = cellSize * STEEP_RISE_PER_CELL
  const cliff = new Uint8Array(width * height)
  let any = false
  // A step between 4-neighbours taller than `step`, or an edge of the sampled
  // surface, marks the cells on its finite side(s).
  const mark = (a: number, b: number): void => {
    const za = data[a], zb = data[b]
    const finiteA = za === za && za !== Infinity && za !== -Infinity
    const finiteB = zb === zb && zb !== Infinity && zb !== -Infinity
    if (finiteA && finiteB) {
      const rise = za - zb
      if (rise <= step && -rise <= step) return
    } else if (!finiteA && !finiteB) return
    if (finiteA) cliff[a] = 1
    if (finiteB) cliff[b] = 1
    any = true
  }
  for (let row = 0; row < height; row += 1) {
    const base = row * width
    const lastRow = row + 1 >= height
    const borderRow = row === 0 || lastRow
    for (let col = 0; col < width; col += 1) {
      const cell = base + col
      // A finite cell on the outer border of the height map may abut a wall
      // whose true edge sits up to half a cell outside the last sample centre.
      if (borderRow || col === 0 || col + 1 === width) {
        const z = data[cell]
        if (z === z && z !== Infinity && z !== -Infinity) {
          cliff[cell] = 1
          any = true
        }
      }
      if (col + 1 < width) mark(cell, cell + 1)
      if (!lastRow) mark(cell, cell + width)
    }
  }
  // Crests. A ridge whose sides each tilt half the bend away from the cell
  // drops by `d tan(bend / 2)` to each neighbour `d` away, so its second
  // difference is twice that.
  const halfBend = Math.tan((CREST_BEND_DEGREES / 2) * Math.PI / 180)
  // Row, column and the two diagonals, as the cell offset to one neighbour and
  // the second difference that marks a crest along it.
  const offsets = [1, width, width + 1, width - 1]
  const bends = [
    2 * cellSize * halfBend,
    2 * cellSize * halfBend,
    2 * cellSize * Math.SQRT2 * halfBend,
    2 * cellSize * Math.SQRT2 * halfBend,
  ]
  for (let row = 1; row < height - 1; row += 1) {
    for (let col = 1; col < width - 1; col += 1) {
      const cell = row * width + col
      if (cliff[cell]) continue
      const z = data[cell]
      if (!Number.isFinite(z)) continue
      for (let d = 0; d < 4; d += 1) {
        const a = data[cell - offsets[d]]
        const b = data[cell + offsets[d]]
        // At or above both, and above one: a ridge lying exactly between two
        // centres leaves them equal, and that is where its top hides best.
        if (!(z >= a && z >= b && (z > a || z > b))) continue
        if (2 * z - a - b > bends[d]) {
          cliff[cell] = 1
          any = true
          break
        }
      }
    }
  }
  if (!any) return null
  // Grown by the reach in a square neighbourhood (separable running counts).
  const reach = Math.ceil(radius / cellSize) + 1
  const across = new Uint8Array(width * height)
  for (let row = 0; row < height; row += 1) {
    let inWindow = 0
    const base = row * width
    for (let col = 0; col < Math.min(width, reach); col += 1) inWindow += cliff[base + col]
    for (let col = 0; col < width; col += 1) {
      if (col + reach < width) inWindow += cliff[base + col + reach]
      if (col - reach - 1 >= 0) inWindow -= cliff[base + col - reach - 1]
      across[base + col] = inWindow > 0 ? 1 : 0
    }
  }
  const nearCliff = new Uint8Array(width * height)
  for (let col = 0; col < width; col += 1) {
    let inWindow = 0
    for (let row = 0; row < Math.min(height, reach); row += 1) inWindow += across[row * width + col]
    for (let row = 0; row < height; row += 1) {
      if (row + reach < height) inWindow += across[(row + reach) * width + col]
      if (row - reach - 1 >= 0) inWindow -= across[(row - reach - 1) * width + col]
      nearCliff[row * width + col] = inWindow > 0 ? 1 : 0
    }
  }
  return (x: number, y: number): boolean => {
    const col = Math.floor((x - originX) / cellSize)
    const row = Math.floor((y - originY) / cellSize)
    // Off the map: no sample to trust, so drop exactly.
    if (col < 0 || row < 0 || col >= width || row >= height) return true
    return nearCliff[row * width + col] === 1
  }
}

/**
 * Whether a ball centred at (x, y, z) lies wholly above triangle `t`'s plane,
 * so that the triangle cannot lift it. Cheaper than the contact it saves.
 */
function ballClearsPlane(
  positions: Float32Array, index: Uint32Array, t: number, x: number, y: number, z: number, radiusSq: number,
): boolean {
  const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3
  const ax = positions[a], ay = positions[a + 1], az = positions[a + 2]
  const ux = positions[b] - ax, uy = positions[b + 1] - ay, uz = positions[b + 2] - az
  const vx = positions[c] - ax, vy = positions[c + 1] - ay, vz = positions[c + 2] - az
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
  const above = nx * (x - ax) + ny * (y - ay) + nz * (z - az)
  // Above means on the side the normal's upward direction points to.
  return above * nz > 0 && above * above > radiusSq * (nx * nx + ny * ny + nz * nz) * (1 + 1e-9)
}

/** Lowest ball tip at (x, y) clear of triangle `t`, or -Infinity if it cannot touch it. */
function ballContact(positions: Float32Array, index: Uint32Array, t: number, x: number, y: number, radius: number): number {
  const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3
  const radiusSq = radius * radius
  let best = Number.NEGATIVE_INFINITY
  // Vertices.
  for (const v of [a, b, c]) {
    const dSq = (positions[v] - x) ** 2 + (positions[v + 1] - y) ** 2
    if (dSq <= radiusSq) best = Math.max(best, positions[v + 2] - radius + Math.sqrt(radiusSq - dSq))
  }
  // Edges. In the edge's vertical plane, with `u` the horizontal distance along
  // it from the point nearest the axis and `r` the ball's section radius there,
  // the centre height over the edge is z0 + m u + sqrt(r^2 - u^2): concave, and
  // highest at u = m r / sqrt(1 + m^2), clamped to the edge.
  for (const [p, q] of [[a, b], [b, c], [c, a]] as const) {
    const ex = positions[q] - positions[p], ey = positions[q + 1] - positions[p + 1], ez = positions[q + 2] - positions[p + 2]
    const length = Math.hypot(ex, ey)
    if (length < 1e-12) continue
    const tx = ex / length, ty = ey / length
    const fx = x - positions[p], fy = y - positions[p + 1]
    const along = fx * tx + fy * ty
    const acrossSq = fx * fx + fy * fy - along * along
    const sectionSq = radiusSq - acrossSq
    if (!(sectionSq > 0)) continue
    const section = Math.sqrt(sectionSq)
    const slope = ez / length
    // `u` measured from the foot of the axis on the edge's line.
    const low = Math.max(-along, -section)
    const high = Math.min(length - along, section)
    if (low > high) continue
    const ideal = slope * section / Math.sqrt(1 + slope * slope)
    const u = Math.min(high, Math.max(low, ideal))
    const z = positions[p + 2] + slope * (along + u) + Math.sqrt(Math.max(0, sectionSq - u * u)) - radius
    if (z > best) best = z
  }
  // Face: the ball tangent to the plane, if the touch point is inside.
  const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2]
  const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2]
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
  const length = Math.hypot(nx, ny, nz)
  if (length > 1e-18) {
    nx /= length; ny /= length; nz /= length
    if (nz < 0) { nx = -nx; ny = -ny; nz = -nz }
    if (nz > 1e-9) {
      const px = x - radius * nx, py = y - radius * ny
      if (insideTriangle(positions, a, b, c, px, py)) {
        // The plane's height under the touch point, then up the normal to the centre.
        const planeZ = positions[a + 2] - (nx * (px - positions[a]) + ny * (py - positions[a + 1])) / nz
        best = Math.max(best, planeZ + radius * nz - radius)
      }
    }
  }
  return best
}

/** Lowest flat-bottom tip at (x, y) clear of triangle `t`, or -Infinity if it cannot touch it. */
function flatContact(positions: Float32Array, index: Uint32Array, t: number, x: number, y: number, radius: number): number {
  const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3
  const radiusSq = radius * radius
  let best = Number.NEGATIVE_INFINITY
  // The highest point of a plane over the disc and the triangle lies on a
  // vertex inside the disc, an edge's crossing of the circle, or the circle's
  // own highest point if that is inside the triangle.
  for (let corner = 0; corner < 3; corner += 1) {
    const v = corner === 0 ? a : corner === 1 ? b : c
    if ((positions[v] - x) ** 2 + (positions[v + 1] - y) ** 2 <= radiusSq) best = Math.max(best, positions[v + 2])
    const w = corner === 0 ? b : corner === 1 ? c : a
    best = Math.max(best, edgeCrossingTop(positions, v, w, x, y, radiusSq))
  }
  const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2]
  const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2]
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
  if (Math.abs(nz) > 1e-18) {
    // The plane rises along (-nx, -ny) / nz; its top over the circle is there.
    const gx = -nx / nz, gy = -ny / nz
    const g = Math.hypot(gx, gy)
    const px = g > 1e-12 ? x + radius * gx / g : x
    const py = g > 1e-12 ? y + radius * gy / g : y
    if (insideTriangle(positions, a, b, c, px, py)) {
      best = Math.max(best, positions[a + 2] + gx * (px - positions[a]) + gy * (py - positions[a + 1]))
    }
  }
  return best
}

/**
 * The highest Z on edge p-q (vertex offsets into `positions`) where it crosses
 * the circle of squared radius `radiusSq` about (x, y); -Infinity if it does not.
 */
function edgeCrossingTop(positions: Float32Array, p: number, q: number, x: number, y: number, radiusSq: number): number {
  const ex = positions[q] - positions[p], ey = positions[q + 1] - positions[p + 1], ez = positions[q + 2] - positions[p + 2]
  const fx = positions[p] - x, fy = positions[p + 1] - y
  const qa = ex * ex + ey * ey
  if (qa < 1e-18) return Number.NEGATIVE_INFINITY
  const qb = 2 * (fx * ex + fy * ey)
  const qc = fx * fx + fy * fy - radiusSq
  const disc = qb * qb - 4 * qa * qc
  if (disc < 0) return Number.NEGATIVE_INFINITY
  const root = Math.sqrt(disc)
  let top = Number.NEGATIVE_INFINITY
  const near = (-qb - root) / (2 * qa)
  if (near >= 0 && near <= 1) top = positions[p + 2] + ez * near
  const far = (-qb + root) / (2 * qa)
  if (far >= 0 && far <= 1) top = Math.max(top, positions[p + 2] + ez * far)
  return top
}

/**
 * Lowest V-bit tip at (x, y) clear of triangle `t`, or -Infinity if it cannot
 * touch it. The cone rises at `invSlope = cot(vBitAngle / 2)` out to `radius`,
 * so any contact point at lateral distance `r <= radius` constrains the tip to
 * at least `z - invSlope * r`.
 */
function vBitContact(
  positions: Float32Array,
  index: Uint32Array,
  t: number,
  x: number,
  y: number,
  radius: number,
  invSlope: number,
): number {
  const a = index[t * 3] * 3
  const b = index[t * 3 + 1] * 3
  const c = index[t * 3 + 2] * 3
  const radiusSq = radius * radius
  let best = Number.NEGATIVE_INFINITY
  // Vertices and edges (allocation-free).
  for (let corner = 0; corner < 3; corner += 1) {
    const v = corner === 0 ? a : corner === 1 ? b : c
    const dx = positions[v] - x
    const dy = positions[v + 1] - y
    const dSq = dx * dx + dy * dy
    if (dSq <= radiusSq) {
      const z = positions[v + 2] - invSlope * Math.sqrt(dSq)
      if (z > best) best = z
    }
    const w = corner === 0 ? b : corner === 1 ? c : a
    const ez = vBitEdgeContact(positions, v, w, x, y, radiusSq, invSlope)
    if (ez > best) best = ez
  }
  // Non-vertical face: concave over the disc, so an interior maximum is at the
  // cone apex (x, y) (r = 0) or on the steepest-uphill rim (r = radius) when
  // the face slope exceeds the cone wall slope (g > invSlope).
  const ux = positions[b] - positions[a]
  const uy = positions[b + 1] - positions[a + 1]
  const uz = positions[b + 2] - positions[a + 2]
  const vx = positions[c] - positions[a]
  const vy = positions[c + 1] - positions[a + 1]
  const vz = positions[c + 2] - positions[a + 2]
  let nx = uy * vz - uz * vy
  let ny = uz * vx - ux * vz
  let nz = ux * vy - uy * vx
  const length = Math.hypot(nx, ny, nz)
  if (length > 1e-18) {
    nx /= length
    ny /= length
    nz /= length
    if (nz < 0) {
      nx = -nx
      ny = -ny
      nz = -nz
    }
    if (nz > 1e-12) {
      const gx = -nx / nz
      const gy = -ny / nz
      if (insideTriangle(positions, a, b, c, x, y)) {
        const apexZ = positions[a + 2] + gx * (x - positions[a]) + gy * (y - positions[a + 1])
        if (apexZ > best) best = apexZ
      }
      const g = Math.hypot(gx, gy)
      if (g > invSlope) {
        const px = x + radius * (gx / g)
        const py = y + radius * (gy / g)
        if (insideTriangle(positions, a, b, c, px, py)) {
          const planeZ = positions[a + 2] + gx * (px - positions[a]) + gy * (py - positions[a + 1])
          const rimZ = planeZ - invSlope * radius
          if (rimZ > best) best = rimZ
        }
      }
    }
  }
  return best
}

/**
 * Highest V-bit tip Z constrained by edge p-q within squared lateral radius
 * `radiusSq` of (x, y), or -Infinity if the edge does not enter the disc.
 */
function vBitEdgeContact(
  positions: Float32Array,
  p: number,
  q: number,
  x: number,
  y: number,
  radiusSq: number,
  invSlope: number,
): number {
  const ex = positions[q] - positions[p]
  const ey = positions[q + 1] - positions[p + 1]
  const ez = positions[q + 2] - positions[p + 2]
  const length = Math.hypot(ex, ey)
  if (length < 1e-12) return Number.NEGATIVE_INFINITY
  const tx = ex / length
  const ty = ey / length
  const fx = x - positions[p]
  const fy = y - positions[p + 1]
  const along = fx * tx + fy * ty
  const acrossSq = Math.max(0, fx * fx + fy * fy - along * along)
  const sectionSq = radiusSq - acrossSq
  if (sectionSq < 0) return Number.NEGATIVE_INFINITY
  const section = Math.sqrt(sectionSq)
  const low = Math.max(-along, -section)
  const high = Math.min(length - along, section)
  if (low > high) return Number.NEGATIVE_INFINITY
  const slope = ez / length
  const z0 = positions[p + 2]
  let best = z0 + slope * (along + low) - invSlope * Math.sqrt(acrossSq + low * low)
  if (high > low) {
    const zHigh = z0 + slope * (along + high) - invSlope * Math.sqrt(acrossSq + high * high)
    if (zHigh > best) best = zHigh
  }
  if (Math.abs(slope) < invSlope) {
    const denom = invSlope * invSlope - slope * slope
    if (denom > 0) {
      const uStar = (slope / Math.sqrt(denom)) * Math.sqrt(acrossSq)
      if (uStar > low && uStar < high) {
        const zStar = z0 + slope * (along + uStar) - invSlope * Math.sqrt(acrossSq + uStar * uStar)
        if (zStar > best) best = zStar
      }
    }
  }
  return best
}

function insideTriangle(positions: Float32Array, a: number, b: number, c: number, px: number, py: number): boolean {
  const ax = positions[a], ay = positions[a + 1]
  const bx = positions[b], by = positions[b + 1]
  const cx = positions[c], cy = positions[c + 1]
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by)
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy)
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay)
  const negative = d1 < 0 || d2 < 0 || d3 < 0
  const positive = d1 > 0 || d2 > 0 || d3 > 0
  return !(negative && positive)
}

let lastTaperedBallShankHit = false

/**
 * Lowest tapered-ball tip at (x, y) clear of triangle `t`, or -Infinity if it
 * cannot touch it. Combines exact vertex/edge/face contacts on the C1-smooth
 * sphere cap + cone flank with the cylindrical shank shoulder when `fluteTopRadius < outerRadius`.
 */
function taperedBallContact(
  positions: Float32Array,
  index: Uint32Array,
  t: number,
  x: number,
  y: number,
  profile: TaperedBallProfile,
): number {
  lastTaperedBallShankHit = false
  const a = index[t * 3] * 3
  const b = index[t * 3 + 1] * 3
  const c = index[t * 3 + 2] * 3
  const fluteSq = profile.fluteTopRadius * profile.fluteTopRadius
  let fluteBest = Number.NEGATIVE_INFINITY

  for (let corner = 0; corner < 3; corner += 1) {
    const v = corner === 0 ? a : corner === 1 ? b : c
    const dx = positions[v] - x
    const dy = positions[v + 1] - y
    const dSq = dx * dx + dy * dy
    if (dSq <= fluteSq) {
      const z = positions[v + 2] - taperedBallSurfaceOffset(profile, Math.sqrt(dSq))
      if (z > fluteBest) fluteBest = z
    }
    const w = corner === 0 ? b : corner === 1 ? c : a
    const ez = taperedBallEdgeContact(positions, v, w, x, y, profile)
    if (ez > fluteBest) fluteBest = ez
  }

  const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2]
  const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2]
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
  const length = Math.hypot(nx, ny, nz)
  if (length > 1e-18) {
    nx /= length; ny /= length; nz /= length
    if (nz < 0) { nx = -nx; ny = -ny; nz = -nz }
    if (nz > 1e-12) {
      const gx = -nx / nz
      const gy = -ny / nz
      const g = Math.hypot(gx, gy)
      if (g <= profile.cotBeta + 1e-9) {
        const px = x - profile.tipRadius * nx
        const py = y - profile.tipRadius * ny
        if (insideTriangle(positions, a, b, c, px, py)) {
          const planeZ = positions[a + 2] + gx * (px - positions[a]) + gy * (py - positions[a + 1])
          const z = planeZ + profile.tipRadius * nz - profile.tipRadius
          if (z > fluteBest) fluteBest = z
        }
      }
      if (g >= profile.cotBeta - 1e-9 && g > 1e-12) {
        const px = x + profile.fluteTopRadius * (gx / g)
        const py = y + profile.fluteTopRadius * (gy / g)
        if (insideTriangle(positions, a, b, c, px, py)) {
          const planeZ = positions[a + 2] + gx * (px - positions[a]) + gy * (py - positions[a + 1])
          const z = planeZ - taperedBallSurfaceOffset(profile, profile.fluteTopRadius)
          if (z > fluteBest) fluteBest = z
        }
      }
    }
  }

  if (profile.fluteTopRadius < profile.outerRadius - 1e-12) {
    const shankZ = flatContact(positions, index, t, x, y, profile.outerRadius) - profile.cuttingLength
    if (shankZ > fluteBest + 1e-9) {
      lastTaperedBallShankHit = true
      return shankZ
    }
  }
  return fluteBest
}

function taperedBallEdgeContact(
  positions: Float32Array,
  p: number,
  q: number,
  x: number,
  y: number,
  profile: TaperedBallProfile,
): number {
  const ex = positions[q] - positions[p]
  const ey = positions[q + 1] - positions[p + 1]
  const ez = positions[q + 2] - positions[p + 2]
  const length = Math.hypot(ex, ey)
  if (length < 1e-12) return Number.NEGATIVE_INFINITY
  const tx = ex / length
  const ty = ey / length
  const fx = x - positions[p]
  const fy = y - positions[p + 1]
  const along = fx * tx + fy * ty
  const acrossSq = Math.max(0, fx * fx + fy * fy - along * along)
  const fluteSq = profile.fluteTopRadius * profile.fluteTopRadius
  const sectionFluteSq = fluteSq - acrossSq
  if (sectionFluteSq < 0) return Number.NEGATIVE_INFINITY
  const sectionFlute = Math.sqrt(sectionFluteSq)
  const low = Math.max(-along, -sectionFlute)
  const high = Math.min(length - along, sectionFlute)
  if (low > high) return Number.NEGATIVE_INFINITY

  const slope = ez / length
  const z0 = positions[p + 2]
  const evalAt = (u: number): number => (
    z0 + slope * (along + u) - taperedBallSurfaceOffset(profile, Math.sqrt(acrossSq + u * u))
  )
  let best = Math.max(evalAt(low), evalAt(high))

  const tanSq = profile.tanRadius * profile.tanRadius
  if (acrossSq <= tanSq) {
    const sectionTan = Math.sqrt(tanSq - acrossSq)
    const sLow = Math.max(low, -sectionTan)
    const sHigh = Math.min(high, sectionTan)
    if (sLow <= sHigh) {
      const rTipSq = profile.tipRadius * profile.tipRadius
      const ballSection = Math.sqrt(Math.max(0, rTipSq - acrossSq))
      const uSphere = (slope * ballSection) / Math.sqrt(1 + slope * slope)
      const uClamped = Math.min(sHigh, Math.max(sLow, uSphere))
      best = Math.max(best, evalAt(sLow), evalAt(sHigh), evalAt(uClamped))
    }
  }

  const k = profile.cotBeta
  if (Math.abs(slope) < k && acrossSq > 0) {
    const denom = k * k - slope * slope
    if (denom > 0) {
      const uCone = (slope / Math.sqrt(denom)) * Math.sqrt(acrossSq)
      if (uCone > low && uCone < high && acrossSq + uCone * uCone >= tanSq) {
        best = Math.max(best, evalAt(uCone))
      }
    }
  }
  return best
}
