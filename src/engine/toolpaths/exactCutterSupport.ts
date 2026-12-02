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
 * Exact for a ball and a flat end mill (faces, edges and vertices). Other
 * cutters get no support and keep the map's answer.
 */

import type { HeightMap } from './finishSurfaceParallel'
import type { NormalizedTool } from './types'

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

export interface ExactCutterSupport {
  /**
   * The lowest tip Z at (x, y) that touches no triangle, but never below
   * `atLeast` — the map's answer. Away from a cliff, `atLeast` unchanged.
   */
  tipZAt(x: number, y: number, atLeast: number): number
}

interface SupportMesh {
  positions: Float32Array
  index: Uint32Array
}

/**
 * The exact support for `tool` over `mesh`, consulted where `heightMap` has a
 * cliff in reach; `null` for a cutter it cannot drop exactly.
 */
export function buildExactCutterSupport(
  mesh: SupportMesh,
  heightMap: HeightMap,
  tool: NormalizedTool,
): ExactCutterSupport | null {
  const isBall = tool.type === 'ball_endmill'
  if (!isBall && tool.type !== 'flat_endmill') return null
  const radius = tool.radius
  if (!(radius > 0)) return null
  const near = cliffReach(heightMap, radius)
  if (!near) return null

  const { positions, index } = mesh
  const triangleCount = Math.floor(index.length / 3)
  const triangleMaxZ = new Float64Array(triangleCount)
  // Each triangle's plan box, for a bound on its contact before the exact test.
  const box = new Float64Array(triangleCount * 4)
  // Triangles bucketed by plan box on a grid of one cutter radius.
  const bucket = radius
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (let i = 0; i < positions.length; i += 3) {
    if (positions[i] < minX) minX = positions[i]
    if (positions[i] > maxX) maxX = positions[i]
    if (positions[i + 1] < minY) minY = positions[i + 1]
    if (positions[i + 1] > maxY) maxY = positions[i + 1]
  }
  const cols = Math.max(1, Math.ceil((maxX - minX) / bucket) + 1)
  const rows = Math.max(1, Math.ceil((maxY - minY) / bucket) + 1)
  const counts = new Int32Array(cols * rows + 1)
  const span = (t: number): [number, number, number, number] => {
    const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3
    const c0 = Math.floor((Math.min(positions[a], positions[b], positions[c]) - minX) / bucket)
    const c1 = Math.floor((Math.max(positions[a], positions[b], positions[c]) - minX) / bucket)
    const r0 = Math.floor((Math.min(positions[a + 1], positions[b + 1], positions[c + 1]) - minY) / bucket)
    const r1 = Math.floor((Math.max(positions[a + 1], positions[b + 1], positions[c + 1]) - minY) / bucket)
    return [c0, c1, r0, r1]
  }
  for (let t = 0; t < triangleCount; t += 1) {
    const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3
    triangleMaxZ[t] = Math.max(positions[a + 2], positions[b + 2], positions[c + 2])
    box[t * 4] = Math.min(positions[a], positions[b], positions[c])
    box[t * 4 + 1] = Math.min(positions[a + 1], positions[b + 1], positions[c + 1])
    box[t * 4 + 2] = Math.max(positions[a], positions[b], positions[c])
    box[t * 4 + 3] = Math.max(positions[a + 1], positions[b + 1], positions[c + 1])
    const [c0, c1, r0, r1] = span(t)
    for (let r = r0; r <= r1; r += 1) for (let col = c0; col <= c1; col += 1) counts[r * cols + col + 1] += 1
  }
  for (let i = 1; i < counts.length; i += 1) counts[i] += counts[i - 1]
  const members = new Int32Array(counts[counts.length - 1])
  const fill = counts.slice(0, cols * rows)
  for (let t = 0; t < triangleCount; t += 1) {
    const [c0, c1, r0, r1] = span(t)
    for (let r = r0; r <= r1; r += 1) for (let col = c0; col <= c1; col += 1) members[fill[r * cols + col]++] = t
  }
  // Highest first in each bucket: a query stops at the first triangle whose top
  // cannot lift the tip it already has.
  for (let cell = 0; cell < cols * rows; cell += 1) {
    const slice = members.subarray(counts[cell], counts[cell + 1])
    slice.sort((p, q) => triangleMaxZ[q] - triangleMaxZ[p])
  }

  const seen = new Int32Array(triangleCount).fill(-1)
  const radiusSq = radius * radius
  let query = 0
  const contact = isBall ? ballContact : flatContact

  return {
    tipZAt(x: number, y: number, atLeast: number): number {
      if (!near(x, y)) return atLeast
      query += 1
      let best = atLeast
      const c0 = Math.max(0, Math.floor((x - radius - minX) / bucket))
      const c1 = Math.min(cols - 1, Math.floor((x + radius - minX) / bucket))
      const r0 = Math.max(0, Math.floor((y - radius - minY) / bucket))
      const r1 = Math.min(rows - 1, Math.floor((y + radius - minY) / bucket))
      for (let r = r0; r <= r1; r += 1) {
        for (let col = c0; col <= c1; col += 1) {
          const cell = r * cols + col
          for (let k = counts[cell]; k < counts[cell + 1]; k += 1) {
            const t = members[k]
            // A tip already at or above a triangle's top cannot be lifted by it,
            // nor by any after it in this bucket.
            if (triangleMaxZ[t] <= best) break
            if (seen[t] === query) continue
            seen[t] = query
            // Its top at the nearest point of its plan box bounds the contact.
            const dx = Math.max(box[t * 4] - x, 0, x - box[t * 4 + 2])
            const dy = Math.max(box[t * 4 + 1] - y, 0, y - box[t * 4 + 3])
            const dSq = dx * dx + dy * dy
            if (dSq > radiusSq) continue
            const bound = isBall ? triangleMaxZ[t] - radius + Math.sqrt(radiusSq - dSq) : triangleMaxZ[t]
            if (bound <= best) continue
            const z = contact(positions, index, t, x, y, radius)
            if (z > best) best = z
          }
        }
      }
      return best
    },
  }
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
  const mark = (a: number, b: number): void => {
    const za = data[a], zb = data[b]
    const finiteA = Number.isFinite(za), finiteB = Number.isFinite(zb)
    if (!finiteA && !finiteB) return
    if (finiteA && finiteB && Math.abs(za - zb) <= step) return
    if (finiteA) cliff[a] = 1
    if (finiteB) cliff[b] = 1
    any = true
  }
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const cell = row * width + col
      if (col + 1 < width) mark(cell, cell + 1)
      if (row + 1 < height) mark(cell, cell + width)
    }
  }
  // Crests. A ridge whose sides each tilt half the bend away from the cell
  // drops by `d tan(bend / 2)` to each neighbour `d` away, so its second
  // difference is twice that.
  const halfBend = Math.tan((CREST_BEND_DEGREES / 2) * Math.PI / 180)
  const directions: Array<[number, number, number]> = [
    [1, 0, 2 * cellSize * halfBend],
    [0, 1, 2 * cellSize * halfBend],
    [1, 1, 2 * cellSize * Math.SQRT2 * halfBend],
    [1, -1, 2 * cellSize * Math.SQRT2 * halfBend],
  ]
  for (let row = 1; row < height - 1; row += 1) {
    for (let col = 1; col < width - 1; col += 1) {
      const cell = row * width + col
      if (cliff[cell]) continue
      const z = data[cell]
      if (!Number.isFinite(z)) continue
      for (const [dc, dr, bend] of directions) {
        const a = data[cell - dr * width - dc]
        const b = data[cell + dr * width + dc]
        // At or above both, and above one: a ridge lying exactly between two
        // centres leaves them equal, and that is where its top hides best.
        if (!(z >= a && z >= b && (z > a || z > b))) continue
        if (2 * z - a - b > bend) {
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
  for (const v of [a, b, c]) {
    if ((positions[v] - x) ** 2 + (positions[v + 1] - y) ** 2 <= radiusSq) best = Math.max(best, positions[v + 2])
  }
  for (const [p, q] of [[a, b], [b, c], [c, a]] as const) {
    const ex = positions[q] - positions[p], ey = positions[q + 1] - positions[p + 1], ez = positions[q + 2] - positions[p + 2]
    const fx = positions[p] - x, fy = positions[p + 1] - y
    const qa = ex * ex + ey * ey
    if (qa < 1e-18) continue
    const qb = 2 * (fx * ex + fy * ey)
    const qc = fx * fx + fy * fy - radiusSq
    const disc = qb * qb - 4 * qa * qc
    if (disc < 0) continue
    const root = Math.sqrt(disc)
    for (const s of [(-qb - root) / (2 * qa), (-qb + root) / (2 * qa)]) {
      if (s >= 0 && s <= 1) best = Math.max(best, positions[p + 2] + ez * s)
    }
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
