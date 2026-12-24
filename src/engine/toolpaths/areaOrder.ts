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
 * Finish one area before starting the next (#1491).
 *
 * A clearing pass cuts several levels, and each level may fall into separate
 * areas. Areas whose cuts touch the same ground at any level belong together
 * and are cut level by level, so no cut is deeper than the stepdown. Areas
 * that never share ground can each be cut to full depth in turn: the stock
 * left behind is the same in either order.
 */

import ClipperLib from 'clipper-lib'
import type { Point } from '../../types/project'
import { DEFAULT_CLIPPER_SCALE, toClipperPath, xyDistanceSquared } from './geometry'
import { intersectClipperPaths } from './modelProtection'
import type { ClipperPath, ToolpathMove, ToolpathPoint } from './types'

/** Slack that keeps arc tessellation and grid rounding from hiding a contact. */
const FOOTPRINT_SLACK = 8 / DEFAULT_CLIPPER_SCALE

/** One area of one level. Levels that repeat an area should share the object. */
export interface CutArea {
  /** All the ground its cuts, entries included, may touch. */
  footprint: ClipperPath[]
  /** Points its first cut may start from. */
  starts: readonly Point[]
}

/** One level, with its areas in the order the generator lists them. */
export interface AreaLevel {
  areas: readonly CutArea[]
  /** Cut the listed areas of this level and return where the tool ends. */
  cut(selected: ReadonlySet<number>, from: ToolpathPoint | null): ToolpathPoint | null
}

type Box = [minX: number, minY: number, maxX: number, maxY: number]

function boxOf(paths: ClipperPath[]): Box {
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity]
  for (const path of paths) {
    for (const { X, Y } of path) {
      if (X < box[0]) box[0] = X
      if (Y < box[1]) box[1] = Y
      if (X > box[2]) box[2] = X
      if (Y > box[3]) box[3] = Y
    }
  }
  return box
}

function grow(paths: ClipperPath[], distance: number, end: number): ClipperPath[] {
  const offsetter = new ClipperLib.ClipperOffset(2, 1)
  offsetter.AddPaths(paths, ClipperLib.JoinType.jtRound, end)
  const result: ClipperPath[] = []
  offsetter.Execute(result, (distance + FOOTPRINT_SLACK) * DEFAULT_CLIPPER_SCALE)
  return result
}

/** Ground a cutter covers while its centre stays inside `centres`. */
export function areaFootprint(centres: ClipperPath[], reach: number): ClipperPath[] {
  return grow(centres, reach, ClipperLib.EndType.etClosedPolygon)
}

/** Ground a cutter covers along every move that is not a rapid. */
export function movesFootprint(moves: readonly ToolpathMove[], reach: number): ClipperPath[] {
  const lines: Point[][] = []
  let previous: ToolpathMove | undefined
  for (const move of moves) {
    if (move.kind !== 'rapid') {
      const joined = previous !== undefined && previous.kind !== 'rapid'
        && previous.to.x === move.from.x && previous.to.y === move.from.y
      if (joined) lines[lines.length - 1].push(move.to)
      else lines.push([move.from, move.to])
    }
    previous = move
  }
  return grow(lines.map((line) => toClipperPath(line)), reach, ClipperLib.EndType.etOpenRound)
}

/**
 * Sort every area of every level into groups that share no ground. Each group
 * maps a level index to its areas there. Groups are in order of first use.
 */
export function groupAreas(levels: readonly Pick<AreaLevel, 'areas'>[]): Map<number, Set<number>>[] {
  const areas = [...new Set(levels.flatMap((level) => level.areas))]
  const boxes = areas.map((area) => boxOf(area.footprint))
  const parent = areas.map((_, index) => index)
  const rootOf = (index: number): number => {
    let root = index
    while (parent[root] !== root) root = parent[root]
    parent[index] = root
    return root
  }
  for (let a = 0; a < areas.length; a += 1) {
    for (let b = a + 1; b < areas.length; b += 1) {
      const [p, q] = [boxes[a], boxes[b]]
      if (p[0] > q[2] || q[0] > p[2] || p[1] > q[3] || q[1] > p[3]) continue
      const [rootA, rootB] = [rootOf(a), rootOf(b)]
      if (rootA !== rootB && intersectClipperPaths(areas[a].footprint, areas[b].footprint).length > 0) parent[rootB] = rootA
    }
  }

  const indexOf = new Map(areas.map((area, index) => [area, index]))
  const groups = new Map<number, Map<number, Set<number>>>()
  levels.forEach((level, levelIndex) => level.areas.forEach((area, areaIndex) => {
    const root = rootOf(indexOf.get(area)!)
    let group = groups.get(root)
    if (!group) groups.set(root, group = new Map())
    const selected = group.get(levelIndex)
    if (selected) selected.add(areaIndex)
    else group.set(levelIndex, new Set([areaIndex]))
  }))
  return [...groups.values()]
}

/** Squared distance from the tool to the closest start; 0 before the first cut. */
export function nearestStart(starts: readonly Point[], from: Point | null): number {
  if (from === null) return 0
  let best = Infinity
  for (const start of starts) best = Math.min(best, xyDistanceSquared(from, start))
  return best
}

/** Remove and return the closest item, or the first of equally close ones. */
export function takeNearest<T>(remaining: T[], startsOf: (item: T) => readonly Point[], from: Point | null): T {
  let bestIndex = 0
  let bestDistance = Infinity
  for (let index = 0; index < remaining.length && bestDistance > 0; index += 1) {
    const distance = nearestStart(startsOf(remaining[index]), from)
    if (distance < bestDistance) {
      bestIndex = index
      bestDistance = distance
    }
  }
  return remaining.splice(bestIndex, 1)[0]
}

/**
 * Cut each group through all its levels before moving to the closest next one.
 * `levels` must be in cutting order. `stopped` ends the pass early.
 */
export function cutAreaByArea(
  levels: readonly AreaLevel[],
  from: ToolpathPoint | null,
  stopped: () => boolean = () => false,
): ToolpathPoint | null {
  const remaining = groupAreas(levels).map((group) => {
    const [levelIndex, selected] = group.entries().next().value!
    return { group, starts: [...selected].flatMap((index) => levels[levelIndex].areas[index].starts) }
  })
  let position = from
  while (remaining.length > 0) {
    const { group } = takeNearest(remaining, ({ starts }) => starts, position)
    for (const [levelIndex, selected] of group) {
      position = levels[levelIndex].cut(selected, position)
      if (stopped()) return position
    }
  }
  return position
}
