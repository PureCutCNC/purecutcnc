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
 * The laps of a continuous ramp (issue #1612): the cutter follows a closed cut
 * path, goes down by the same depth on every lap, and ends with one complete
 * flat lap at full depth.
 *
 * Pure geometry. `edge.ts` decides which loops may be cut this way and what
 * they do instead. The sloped laps are `cut` moves, never `lead_in`: the tab
 * pass lifts only cuts over a tab.
 */

import type { Point } from '../../types/project'
import { splitCurveChord } from './curveChordEvidence'
import { plungeLimitedFeedScale } from './entry'
import type { ToolpathMove, ToolpathPoint } from './types'

/** A full-depth point this close to a path vertex is that vertex, in project units. */
const VERTEX_EPSILON = 1e-6

export interface ContinuousRampSettings {
  /** Top of the material, where the ramp starts. */
  topZ: number
  /** Full depth, where the flat lap runs. */
  bottomZ: number
  /** Depth per lap. */
  stepdown: number
  /** Steepest angle allowed. A path too short for `stepdown` at this angle goes down less per lap. */
  rampAngle: number
  cutFeed: number
  plungeFeed: number
}

export interface ContinuousRampLaps {
  /** The ramp, from the loop's first point at `topZ` to `bottomZ`. */
  descent: ToolpathMove[]
  /** The loop again, starting where the ramp reaches full depth. Not repeated at the end. */
  flatLap: Point[]
  depthPerLap: number
}

/** The loop without a repeated closing point. */
function openRing(loop: Point[]): Point[] {
  const first = loop[0]
  const last = loop[loop.length - 1]
  return loop.length > 1 && first.x === last.x && first.y === last.y ? loop.slice(0, -1) : loop
}

/**
 * Plan the laps round `loop`, in its own direction from its own first point.
 * Null when there is nothing to ramp down, or when it would take more than
 * `maxMoves` moves, which only a very short path at a shallow angle does.
 */
export function planContinuousRamp(
  loop: Point[],
  settings: ContinuousRampSettings,
  maxMoves: number,
): ContinuousRampLaps | null {
  const { topZ, bottomZ, stepdown, rampAngle, cutFeed, plungeFeed } = settings
  const ring = openRing(loop)
  const depth = topZ - bottomZ
  if (ring.length < 2 || !(depth > 0) || !(stepdown > 0) || !(rampAngle > 0)) return null

  // Distance along the loop to each vertex, and back to the first.
  const distances = [0]
  for (let index = 0; index < ring.length; index += 1) {
    const from = ring[index]
    const to = ring[(index + 1) % ring.length]
    distances.push(distances[index] + Math.hypot(to.x - from.x, to.y - from.y))
  }
  const lapLength = distances[ring.length]
  if (!(lapLength > VERTEX_EPSILON)) return null

  const depthPerLap = Math.min(stepdown, lapLength * Math.tan((rampAngle * Math.PI) / 180))
  if (!((depth / depthPerLap) * ring.length <= maxMoves)) return null
  const slope = depthPerLap / lapLength
  const travel = depth / slope
  const scale = plungeLimitedFeedScale(cutFeed, plungeFeed, (Math.atan(slope) * 180) / Math.PI)

  const descent: ToolpathMove[] = []
  let current: ToolpathPoint = { x: ring[0].x, y: ring[0].y, z: topZ }
  const goTo = (point: Point, z: number): void => {
    const to = { x: point.x, y: point.y, z }
    // Stated even at full feed: the exporter joins moves of equal feed into one
    // run, and a run that starts on the slope posts the flat lap without arcs.
    descent.push({ kind: 'cut', from: current, to, feedScale: scale })
    current = to
  }

  for (let lap = 0; ; lap += 1) {
    for (let index = 0; index < ring.length; index += 1) {
      const next = (index + 1) % ring.length
      if (!(distances[index + 1] > distances[index])) continue
      // Measured from the top every time, so no error builds up over the laps.
      const atNext = lap * lapLength + distances[index + 1]
      if (atNext < travel - VERTEX_EPSILON) {
        goTo(ring[next], topZ - atNext * slope)
        continue
      }
      if (atNext <= travel + VERTEX_EPSILON) {
        goTo(ring[next], bottomZ)
        return { descent, flatLap: [...ring.slice(next), ...ring.slice(0, next)], depthPerLap }
      }
      // Full depth is reached part way along this segment.
      const from = ring[index]
      const to = ring[next]
      const ratio = (travel - lap * lapLength - distances[index]) / (distances[index + 1] - distances[index])
      const split = { x: from.x + (to.x - from.x) * ratio, y: from.y + (to.y - from.y) * ratio }
      splitCurveChord(from, to, split)
      goTo(split, bottomZ)
      return { descent, flatLap: [split, ...ring.slice(index + 1), ...ring.slice(0, index + 1)], depthPerLap }
    }
  }
}
