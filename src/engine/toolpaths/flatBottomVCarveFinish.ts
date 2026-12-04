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

import type { Operation, Point, Project } from '../../types/project'
import { DEFAULT_CLIPPER_SCALE, getOperationSafeZ } from './geometry'
import { flatBottomWallCentrelines } from './flatBottomVCarveGeometry'
import type { FlatBottomTarget } from './flatBottomVCarveTarget'
import { buildExpandedTabFootprints, clampKeepOutPaths, differenceClipperPaths, unionClipperPaths } from './modelProtection'
import { pushRapidAndPlunge, retractToSafe } from './pocket'
import { buildMaskFromClipperPaths, buildRegionMask } from './regions'
import { resolveRegionDomainCentre } from './regionDomain'
import { boundsOf } from './rotaryModelMotion'
import type { NormalizedTool, ToolpathMove, ToolpathPoint, ToolpathResult } from './types'
import { computeMedialAxis } from './vcarveMedial/medialAxis'
import { resolveMedialResolution } from './vcarveMedial/resolution'
import { extractChains } from './vcarveMedial/toolpath'
import type { ToolpathWarning } from './warningCodes'

const GRID = 1 / DEFAULT_CLIPPER_SCALE
const CORNER_MARGIN = GRID * 2
const CONTACT_TOLERANCE = GRID * 12

interface Edge {
  a: Point
  b: Point
  minX: number
  minY: number
  maxX: number
  maxY: number
  bevel: boolean
}

function distanceToEdge(x: number, y: number, { a, b }: Edge): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const length2 = dx * dx + dy * dy
  const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / length2))
  return Math.hypot(x - a.x - t * dx, y - a.y - t * dy)
}

/** Distance to a segment minus the linearly changing cone radius is convex. */
function sweptEdgeClear(from: ToolpathPoint, to: ToolpathPoint, a: number, b: number, edge: Edge): boolean {
  const radius = Math.max(a, b)
  if (edge.minX > Math.max(from.x, to.x) + radius || edge.maxX < Math.min(from.x, to.x) - radius
    || edge.minY > Math.max(from.y, to.y) + radius || edge.maxY < Math.min(from.y, to.y) - radius) return true
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dr = b - a
  const clearance = (t: number) => distanceToEdge(from.x + t * dx, from.y + t * dy, edge) - (a + t * dr)
  const lipschitz = Math.hypot(dx, dy) + Math.abs(dr)
  let low = 0
  let high = 1
  for (let i = 0; i < 70 && (high - low) * lipschitz > GRID / 4; i += 1) {
    const first = low + (high - low) / 3
    const second = high - (high - low) / 3
    if (clearance(first) <= clearance(second)) high = second
    else low = first
  }
  return clearance((low + high) / 2) - (high - low) * lipschitz / 2 >= -GRID / 2
}

function wallEdges(target: FlatBottomTarget): Edge[] {
  return target.walls.flatMap(({ points, bevel }) => points.flatMap((a, index) => {
    const b = points[(index + 1) % points.length]
    if (a.x === b.x && a.y === b.y) return []
    return [{
      a, b, bevel,
      minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y),
      maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y),
    }]
  }))
}

export function generateFlatBottomWallFinish(
  project: Project,
  operation: Operation,
  target: FlatBottomTarget,
  tool: NormalizedTool,
  slope: number,
): ToolpathResult {
  const empty = (warnings: ToolpathWarning[]): ToolpathResult => (
    { operationId: operation.id, moves: [], warnings, bounds: null }
  )
  if (!target.walls.some((wall) => wall.bevel)) return empty([])
  const depth = target.topZ - target.floorZ
  const maxDepth = Math.min(depth, operation.maxCarveDepth, tool.radius / slope,
    tool.maxCutDepth > 0 ? tool.maxCutDepth : Infinity)
  if (!Number.isFinite(maxDepth) || maxDepth <= 0) return empty([{ code: 'flatBottomWallDepthInvalid' }])

  const z = target.topZ - maxDepth
  const radius = maxDepth * slope
  const moves: ToolpathMove[] = []
  const warnings: ToolpathWarning[] = []
  const edges = wallEdges(target)
  const beveledEdges = edges.filter(({ bevel }) => bevel)
  const regionMask = buildRegionMask(target.regionFeatures)
  const tabs = buildExpandedTabFootprints(project, tool.radius)
    .filter(({ topZ }) => topZ > z)
    .flatMap(({ paths }) => paths)
  const clamps = clampKeepOutPaths(project, { z, expansion: tool.radius })
  const allowed = differenceClipperPaths(
    resolveRegionDomainCentre(target.opening, regionMask, tool.radius),
    unionClipperPaths([...tabs, ...clamps]),
  )
  const allowedMask = buildMaskFromClipperPaths(allowed)
  if (!allowedMask?.containsSegment) return empty([{ code: 'flatBottomWallIncomplete' }])
  const safeZ = getOperationSafeZ(project, [{ top: target.topZ, bottom: target.floorZ, max: target.topZ, min: target.floorZ, height: depth }])
  let position: ToolpathPoint | null = null
  let blocked = false
  const coneRadius = (point: ToolpathPoint) => (target.topZ - point.z) * slope

  const containsSegment = allowedMask.containsSegment
  const cut = (from: ToolpathPoint, to: ToolpathPoint, contact: number) => {
    const x = (from.x + to.x) / 2
    const y = (from.y + to.y) / 2
    const reach = contact + CONTACT_TOLERANCE
    if (!beveledEdges.some((edge) => x + reach >= edge.minX && x - reach <= edge.maxX
      && y + reach >= edge.minY && y - reach <= edge.maxY && distanceToEdge(x, y, edge) <= reach)) return
    if (!containsSegment(from, to)
      || !edges.every((edge) => sweptEdgeClear(from, to, coneRadius(from), coneRadius(to), edge))) {
      blocked = true
      return
    }
    if (!position || position.x !== from.x || position.y !== from.y || position.z !== from.z) {
      position = pushRapidAndPlunge(moves, retractToSafe(moves, position, safeZ), from, safeZ)
    }
    moves.push({ kind: 'cut', from, to })
    position = to
  }

  for (const loop of flatBottomWallCentrelines(target.opening, radius)) {
    for (const [index, point] of loop.entries()) {
      const next = loop[(index + 1) % loop.length]
      cut({ ...point, z }, { ...next, z }, radius)
    }
  }

  for (const region of target.regions) {
    const sampling = resolveMedialResolution(region)
    if (!sampling) continue
    const graph = computeMedialAxis(region, { resolution: sampling.resolution })
    for (const chain of extractChains(graph)) {
      for (let i = 1; i < chain.length; i += 1) {
        let from = graph.nodes[chain[i - 1]]
        let to = graph.nodes[chain[i]]
        if (from.clearance > to.clearance) [from, to] = [to, from]
        const reach = radius + CORNER_MARGIN
        if (from.clearance >= reach) continue
        if (to.clearance > reach) {
          const t = (reach - from.clearance) / (to.clearance - from.clearance)
          to = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, clearance: reach }
        }
        const corner = ({ x, y, clearance }: typeof from): ToolpathPoint => ({
          x, y,
          z: target.topZ - Math.min(maxDepth, Math.max(0, clearance - CORNER_MARGIN) / slope),
        })
        cut(corner(from), corner(to), (from.clearance + to.clearance) / 2)
      }
    }
  }
  retractToSafe(moves, position, safeZ)
  if (blocked || moves.length === 0 || maxDepth < depth - GRID) warnings.push({ code: 'flatBottomWallIncomplete' })
  return { operationId: operation.id, moves, warnings, bounds: boundsOf(moves) }
}
