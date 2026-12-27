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
 * Tool-down links between two V-bit cuts, shared by the offset and the medial
 * V-carve. A V-bit cuts wider the deeper it is, so a link between two places
 * where it fits can still cut past the outline midway (#1567, #1568).
 */

import type { Point } from '../../types/project'
import type { ToolpathPoint } from './types'

export interface VCarveLinkSpace {
  /** Z of the material surface. */
  topZ: number
  /** tan(half V-bit angle): flank radius per unit depth. */
  slope: number
  /** The region being carved, which the cut must stay inside. */
  region: { outer: Point[]; islands: Point[][] }
  /** How far past the outline still counts as on it, in project units. */
  tolerance: number
}

/** Below this XY length a move is vertical. */
const XY_EPS = 1e-6
/** Halves the bracket about 14 times: far below any tolerance on a link of a few stepovers. */
const SEARCH_STEPS = 24

/**
 * Waypoints of a link after `from`, ending at `to`. Rising out of one end's
 * cone at the bit's own flank angle and sinking into the other's stays inside
 * the two cones, which fit by definition. When one cone already contains the
 * other, the straight move does too. The cones must overlap.
 */
export function linkWaypoints(from: ToolpathPoint, to: ToolpathPoint, topZ: number, slope: number): ToolpathPoint[] {
  const gap = Math.hypot(to.x - from.x, to.y - from.y)
  const fromRadius = (topZ - from.z) * slope
  const toRadius = (topZ - to.z) * slope
  if (gap <= Math.abs(fromRadius - toRadius)) return [to]
  const t = (gap + fromRadius - toRadius) / (2 * gap)
  return [
    {
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      z: topZ - (fromRadius + toRadius - gap) / (2 * slope),
    },
    to,
  ]
}

/** True when the bit stays inside the region along the whole straight move. */
export function straightLinkFits(from: ToolpathPoint, to: ToolpathPoint, space: VCarveLinkSpace): boolean {
  const { topZ, slope, region, tolerance } = space
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dz = to.z - from.z
  for (const loop of [region.outer, ...region.islands]) {
    for (let i = 0; i < loop.length; i += 1) {
      const a = loop[i]
      const b = loop[(i + 1) % loop.length]
      const ex = b.x - a.x
      const ey = b.y - a.y
      const lengthSq = ex * ex + ey * ey
      const spare = (t: number): number => {
        const x = from.x + dx * t - a.x
        const y = from.y + dy * t - a.y
        const u = lengthSq > 0 ? Math.max(0, Math.min(1, (x * ex + y * ey) / lengthSq)) : 0
        return Math.hypot(x - u * ex, y - u * ey) - (topZ - from.z - dz * t) * slope
      }
      // The distance to a segment is convex along a line and the bit's radius
      // is linear, so the room to spare has a single minimum.
      let low = 0
      let high = 1
      for (let step = 0; step < SEARCH_STEPS; step += 1) {
        const left = low + (high - low) / 3
        const right = high - (high - low) / 3
        if (spare(left) < spare(right)) high = right
        else low = left
      }
      if (spare((low + high) / 2) < -tolerance) return false
    }
  }
  return true
}

/**
 * How to go from one cut to the next with the tool down: straight when the bit
 * fits all the way, otherwise rising and coming back down. Null when neither
 * works and the tool has to retract.
 */
export function vcarveLink(from: ToolpathPoint, to: ToolpathPoint, space: VCarveLinkSpace): ToolpathPoint[] | null {
  const { topZ, slope } = space
  const gap = Math.hypot(to.x - from.x, to.y - from.y)
  if (gap <= XY_EPS || straightLinkFits(from, to, space)) return [to]
  if (gap >= (topZ - from.z + topZ - to.z) * slope) return null
  return linkWaypoints(from, to, topZ, slope)
}
