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

import { appendAll } from './appendAll'
import type { ToolpathPoint } from './types'

type SurfaceZ = (x: number, y: number) => number

/**
 * Points between two neighbouring samples where the surface leaves the straight
 * move between them, found by halving. At a wall they close in on its edge, so
 * the move steps up or down there instead of cutting through it.
 */
function pointsBetween(from: ToolpathPoint, to: ToolpathPoint, surfaceZAt: SurfaceZ, tolerance: number): ToolpathPoint[] {
  if (Math.hypot(to.x - from.x, to.y - from.y) <= tolerance) return []
  const x = (from.x + to.x) / 2
  const y = (from.y + to.y) / 2
  const middle = { x, y, z: surfaceZAt(x, y) }
  if (Math.abs(middle.z - (from.z + to.z) / 2) <= tolerance) return []
  return [
    ...pointsBetween(from, middle, surfaceZAt, tolerance),
    middle,
    ...pointsBetween(middle, to, surfaceZAt, tolerance),
  ]
}

/**
 * Adds points where a long straight move stays above the surface between its
 * ends, so a pass keeps touching the model along its whole length (#1473).
 *
 * A ring's corner can lie outside the model, where nothing is below the cutter
 * and it stays at the slice height. A long side between two such corners used
 * to stay up there too, and never came down to the surface it crossed.
 *
 * Each move longer than two cells is sampled once per cell. One that stands
 * more than `tolerance` above the surface is split until it follows it to half
 * that, between the samples too. Other moves are left as they are: `refineSurfacePathAtCliffs` raises
 * the ones that run under the surface.
 */
export function lowerLongMovesOntoSurface(
  points: ToolpathPoint[],
  surfaceZAt: SurfaceZ,
  cellSize: number,
  tolerance: number,
  closed: boolean,
): ToolpathPoint[] {
  if (points.length < 2 || !(cellSize > 0) || !(tolerance > 0)) return points
  // Half, so that a move lowered onto the surface does not end up a whole tolerance under it.
  const close = tolerance / 2
  const out: ToolpathPoint[] = [points[0]]
  const count = closed ? points.length : points.length - 1
  for (let i = 0; i < count; i += 1) {
    const from = points[i]
    const to = points[(i + 1) % points.length]
    const length = Math.hypot(to.x - from.x, to.y - from.y)
    if (length > 2 * cellSize) {
      const steps = Math.ceil(length / cellSize)
      const samples: ToolpathPoint[] = [from]
      for (let s = 1; s < steps; s += 1) {
        const x = from.x + (to.x - from.x) * (s / steps)
        const y = from.y + (to.y - from.y) * (s / steps)
        samples.push({ x, y, z: surfaceZAt(x, y) })
      }
      samples.push(to)
      const above = (s: number, a: number, b: number): number => (
        samples[a].z + (samples[b].z - samples[a].z) * ((s - a) / (b - a)) - samples[s].z
      )
      if (samples.some((_, s) => s > 0 && s < steps && above(s, 0, steps) > tolerance)) {
        const kept = [0, steps]
        const pending: Array<[number, number]> = [[0, steps]]
        for (let span = pending.pop(); span; span = pending.pop()) {
          const [a, b] = span
          let furthest = close
          let split = -1
          for (let s = a + 1; s < b; s += 1) {
            const off = Math.abs(above(s, a, b))
            if (off > furthest) { furthest = off; split = s }
          }
          if (split < 0) continue
          kept.push(split)
          pending.push([a, split], [split, b])
        }
        kept.sort((a, b) => a - b)
        for (let k = 1; k < kept.length; k += 1) {
          const a = samples[kept[k - 1]]
          const b = samples[kept[k]]
          if (kept[k] - kept[k - 1] === 1) appendAll(out, pointsBetween(a, b, surfaceZAt, close))
          if (k < kept.length - 1) out.push(b)
        }
      }
    }
    if (i + 1 < points.length) out.push(to)
  }
  return out
}
