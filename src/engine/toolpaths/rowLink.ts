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
 * Links between the rows of a Parallel pocket (#1495).
 *
 * Two neighbouring rows end on the same wall. Where the wall bulges into the
 * pocket, the straight move between them cuts into it, so the link follows the
 * wall instead.
 */

import type { Point } from '../../types/project'
import { convertLength } from '../../utils/units'
import type { Units } from '../../utils/units'
import { regionAreaPaths } from './finishFloorCoverage'
import { offsetClipperPaths, segmentInsideClipperPaths } from './modelProtection'
import { appendAll } from './appendAll'
import { transitionLinksAtDepth, transitionToCutEntry } from './pocket'
import type { EntryPolicy } from './entry'
import type { ClipperPath, ResolvedPocketRegion, ToolpathMove, ToolpathPoint } from './types'

/** A link may pass this far outside the tool's area, in mm: rounding, not a cut. */
const TOLERANCE_MM = 0.01

interface OnLoop { index: number; t: number }

function placeOnLoop(loop: readonly Point[], p: Point, tolerance: number): OnLoop | null {
  let best: OnLoop | null = null
  let nearest = tolerance
  for (let index = 0; index < loop.length; index += 1) {
    const a = loop[index]
    const b = loop[(index + 1) % loop.length]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lengthSq = dx * dx + dy * dy
    const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq)) : 0
    const distance = Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t)
    if (distance <= nearest) {
      nearest = distance
      best = { index, t }
    }
  }
  return best
}

/** The corners passed when walking the loop forward from one place to another. */
function cornersBetween(loop: readonly Point[], from: OnLoop, to: OnLoop): Point[] {
  const corners: Point[] = []
  if (from.index === to.index && to.t >= from.t) return corners
  let index = from.index
  do {
    index = (index + 1) % loop.length
    corners.push(loop[index])
  } while (index !== to.index)
  return corners
}

const pathLength = (points: readonly Point[]): number => points.reduce((sum, point, index) => (
  index === 0 ? 0 : sum + Math.hypot(point.x - points[index - 1].x, point.y - points[index - 1].y)
), 0)

export type RowLink = (from: Point, to: Point, limit: number) => Point[] | null

/**
 * Finds the way between two points of the tool's area `regions`, as the points
 * after `from`: straight, or along a wall both are on when that is no longer
 * than `limit`. `null` when neither works.
 */
export function buildRowLink(regions: ResolvedPocketRegion[], toolRadius: number, units: Units): RowLink {
  return buildEdgeLink(regionAreaPaths(regions), regions.flatMap((region) => [region.outer, ...region.islands]), toolRadius, units)
}

/** `buildRowLink` for an area given as paths, holes wound against outlines, and its edges. */
export function buildEdgeLink(
  paths: ClipperPath[],
  loops: readonly (readonly Point[])[],
  toolRadius: number,
  units: Units,
): RowLink {
  const tolerance = convertLength(TOLERANCE_MM, 'mm', units)
  const area = offsetClipperPaths(paths, tolerance)
  return (from, to, limit) => {
    if (segmentInsideClipperPaths(area, from, to, toolRadius / 20)) return [to]
    for (const loop of loops) {
      const start = placeOnLoop(loop, from, tolerance)
      const end = start && placeOnLoop(loop, to, tolerance)
      if (!start || !end) continue
      const ways = [cornersBetween(loop, start, end), cornersBetween(loop, end, start).reverse()]
        .map((corners) => [from, ...corners, to])
        .sort((a, b) => pathLength(a) - pathLength(b))
      if (pathLength(ways[0]) <= limit) return ways[0].slice(1)
    }
    return null
  }
}

/** `transitionToCutEntry` for the rows and wall contours of a Parallel level. */
export function transitionToRow(
  moves: ToolpathMove[],
  from: ToolpathPoint | null,
  to: ToolpathPoint,
  safeZ: number,
  maxLinkDistance: number,
  rowLink: RowLink,
  entryPolicy?: EntryPolicy,
): ToolpathPoint {
  if (!from || !transitionLinksAtDepth(from, to, safeZ, maxLinkDistance)) {
    return transitionToCutEntry(moves, from, to, safeZ, maxLinkDistance, undefined, entryPolicy)
  }
  const way = rowLink(from, to, maxLinkDistance * 2)
  if (!way) return transitionToCutEntry(moves, from, to, safeZ, maxLinkDistance, () => false, entryPolicy)
  let at = from
  const link = way.map((point, index): ToolpathMove => {
    const next = index === way.length - 1 ? to : { x: point.x, y: point.y, z: to.z }
    const move: ToolpathMove = { kind: 'cut', from: at, to: next }
    at = next
    return move
  })
  appendAll(moves, link)
  return to
}
