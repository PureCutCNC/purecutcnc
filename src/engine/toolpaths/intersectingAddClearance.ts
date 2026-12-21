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

import { taperedBallSurfaceOffset } from '../../taperedBallGeometry'
import { DEFAULT_CLIPPER_SCALE } from './geometry'
import { pointInClipperPaths } from './modelProtection'
import type { ClipperPath, NormalizedTool } from './types'

/**
 * How far from a wall, in tool radii, a flat or V-bit ring still counts as
 * tracing it. Rings are offset with miter joins, so the vertex at a square
 * corner stands `sqrt(2)` radii out and has to be held with the rest.
 */
const WALL_TRACE_REACH = 1.5

interface IndexedAdd {
  paths: ClipperPath[]
  topZ: number
  minX: number
  maxX: number
  minY: number
  maxY: number
  /** Footprint edges in project units, four numbers each. */
  edges: Float64Array
}

/** Height limits the intersecting adds put on a waterline ring (issue #1470). */
export interface IntersectingAddClearance {
  /** Lowest tip Z at which the cutter body stays out of every add; -Infinity where none is in reach. */
  tipZAt(x: number, y: number): number
  /** `ringZ` where a flat or V-bit ring traces an add's wall, else -Infinity. */
  wallTraceZAt(x: number, y: number, ringZ: number): number
  /** Whether the most recent `tipZAt` hit the shank shoulder of a short-flute tapered ball. */
  lastTipHitShank?(): boolean
  /** Whether an add is close enough to the segment to constrain any of it above `minZ`. */
  mayConstrainSegment(ax: number, ay: number, bx: number, by: number, minZ: number): boolean
}

/**
 * The cutter dropped on the intersecting adds themselves, as upright prisms.
 *
 * One such add used to switch the drop to the contact surface off for every
 * ordinary ring of the operation, so a ball stood up to a radius high over the
 * whole model because of a wall it never came near (issue #1470). An add is a
 * footprint and a top, so its limit has a closed form at every point and binds
 * only within a cutter radius of the footprint (flat, V-bit, ball, or tapered
 * ball profile, tracking short-flute shank shoulder hits via `lastTipHitShank`).
 *
 * It is not read from the height map: a ring along the wall is tangent to it,
 * and a cell straddling the edge would lift that ring onto the add's top. For
 * the same reason the reach is short by `lengthEpsilon`, as in
 * `buildWaterlineCutterSupport`.
 *
 * An add also blocks below its own bottom, since the flutes pass through it.
 */
export function buildIntersectingAddClearance(
  adds: ReadonlyArray<{ paths: ClipperPath[]; topZ: number }>,
  tool: NormalizedTool,
  lengthEpsilon: number,
): IntersectingAddClearance | null {
  const indexed: IndexedAdd[] = []
  for (const add of adds) {
    const coordinates: number[] = []
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const path of add.paths) {
      for (let i = 0; i < path.length; i += 1) {
        const from = path[i]
        const to = path[(i + 1) % path.length]
        const x = from.X / DEFAULT_CLIPPER_SCALE
        const y = from.Y / DEFAULT_CLIPPER_SCALE
        coordinates.push(x, y, to.X / DEFAULT_CLIPPER_SCALE, to.Y / DEFAULT_CLIPPER_SCALE)
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
    if (coordinates.length === 0) continue
    indexed.push({ paths: add.paths, topZ: add.topZ, minX, maxX, minY, maxY, edges: Float64Array.from(coordinates) })
  }
  if (indexed.length === 0) return null

  const radius = tool.radius
  const reach = Math.max(0, radius - lengthEpsilon)
  const isBall = tool.type === 'ball_endmill'
  const taperedBall = tool.type === 'tapered_ball_endmill' ? (tool.taperedBall ?? null) : null
  const hasShortFluteShank = taperedBall !== null
    && taperedBall.fluteTopRadius < taperedBall.outerRadius - 1e-12
  const traceReach = radius * WALL_TRACE_REACH
  const constrainReach = isBall || taperedBall !== null ? reach : traceReach
  const cotHalfAngle = tool.type === 'v_bit' && tool.vBitAngle && tool.vBitAngle > 0
    ? 1 / Math.tan((tool.vBitAngle * Math.PI) / 360)
    : 0
  let lastQueryHitShank = false

  /** Distance to the footprint, 0 inside it, Infinity when beyond `limit`. */
  const distanceTo = (add: IndexedAdd, x: number, y: number, limit: number): number => {
    if (x < add.minX - limit || x > add.maxX + limit || y < add.minY - limit || y > add.maxY + limit) return Infinity
    if (pointInClipperPaths(add.paths, { x, y })) return 0
    let best = limit * limit
    let found = false
    const { edges } = add
    for (let i = 0; i < edges.length; i += 4) {
      const ex = edges[i + 2] - edges[i]
      const ey = edges[i + 3] - edges[i + 1]
      const lengthSq = ex * ex + ey * ey
      const t = lengthSq > 0
        ? Math.max(0, Math.min(1, ((x - edges[i]) * ex + (y - edges[i + 1]) * ey) / lengthSq))
        : 0
      const dx = x - edges[i] - ex * t
      const dy = y - edges[i + 1] - ey * t
      const distanceSq = dx * dx + dy * dy
      if (distanceSq <= best) {
        best = distanceSq
        found = true
      }
    }
    return found ? Math.sqrt(best) : Infinity
  }

  const tipZAt = (x: number, y: number): number => {
    lastQueryHitShank = false
    let required = -Infinity
    let bestFluteZ = -Infinity
    let bestShankZ = -Infinity
    for (const add of indexed) {
      if (add.topZ <= required) continue
      const distance = distanceTo(add, x, y, reach)
      if (!(distance < reach)) continue
      const z = isBall
        ? add.topZ - radius + Math.sqrt(radius * radius - distance * distance)
        : taperedBall !== null
          ? add.topZ - taperedBallSurfaceOffset(taperedBall, distance)
          : add.topZ - distance * cotHalfAngle
      if (hasShortFluteShank) {
        if (distance > taperedBall.fluteTopRadius) {
          if (z > bestShankZ) bestShankZ = z
        } else if (z > bestFluteZ) {
          bestFluteZ = z
        }
      }
      if (z > required) required = z
    }
    lastQueryHitShank = hasShortFluteShank && bestShankZ > bestFluteZ + 1e-9
    return required
  }

  const wallTraceZAt = (x: number, y: number, ringZ: number): number => {
    // A ball ring already stops one radius under its slice, and a tapered-ball
    // ring is already offset to its tip-Z envelope at each level and carries
    // `sideContactFloorZ = ringEntry.z`.
    if (isBall || taperedBall !== null) return -Infinity
    for (const add of indexed) {
      if (ringZ <= add.topZ + 1e-9 && distanceTo(add, x, y, traceReach) <= traceReach) return ringZ
    }
    return -Infinity
  }

  const mayConstrainSegment = (ax: number, ay: number, bx: number, by: number, minZ: number): boolean => {
    for (const add of indexed) {
      if (add.topZ <= minZ) continue
      if (
        Math.max(ax, bx) >= add.minX - constrainReach && Math.min(ax, bx) <= add.maxX + constrainReach
        && Math.max(ay, by) >= add.minY - constrainReach && Math.min(ay, by) <= add.maxY + constrainReach
      ) return true
    }
    return false
  }

  return { tipZAt, wallTraceZAt, lastTipHitShank: () => lastQueryHitShank, mayConstrainSegment }
}
