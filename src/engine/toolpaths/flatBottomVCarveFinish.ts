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
import { flatBottomWallCentrelines, scaleAcross, scaleAroundPaths } from './flatBottomVCarveGeometry'
import { wrappedConeScale, type FlatBottomAround } from './flatBottomVCarveAround'
import type { FlatBottomTarget, FlatBottomWallSection } from './flatBottomVCarveTarget'
import { buildExpandedTabFootprints, clampKeepOutPaths, differenceClipperPaths, unionClipperPaths } from './modelProtection'
import { takeNearest } from './areaOrder'
import { pushRapidAndPlunge, retractToSafe, rotateContourToNearestEntry } from './pocket'
import { buildMaskFromClipperPaths, buildRegionMask } from './regions'
import { resolveRegionDomainCentre } from './regionDomain'
import { boundsOf } from './rotaryModelMotion'
import { appendAll } from './appendAll'
import type { NormalizedTool, ToolpathMove, ToolpathPoint, ToolpathResult } from './types'
import { computeMedialAxis, type MedialGraph, type MedialNode } from './vcarveMedial/medialAxis'
import { resolveMedialResolution } from './vcarveMedial/resolution'
import { extractChains, medialLinkReach } from './vcarveMedial/toolpath'
import type { ToolpathWarning } from './warningCodes'

const GRID = 1 / DEFAULT_CLIPPER_SCALE
const CORNER_MARGIN = GRID * 2
const CONTACT_TOLERANCE = GRID * 12

interface Segment {
  a: Point
  b: Point
  minX: number
  minY: number
  maxX: number
  maxY: number
}

interface Edge extends Segment {
  bevel: boolean
  topZ: number
}

interface CornerCut {
  from: ToolpathPoint
  to: ToolpathPoint
  contact: number
}

function segmentBetween(a: Point, b: Point): Segment {
  return { a, b, minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y), maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) }
}

function distanceToEdge(x: number, y: number, { a, b }: Segment): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const length2 = dx * dx + dy * dy
  const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / length2))
  return Math.hypot(x - a.x - t * dx, y - a.y - t * dy)
}

/**
 * The least room between an edge and a cone going from radius `a` to `b`:
 * negative where it cuts past the edge, Infinity when they are far apart.
 * Distance to a segment minus the linearly changing cone radius is convex.
 */
function sweptEdgeRoom(from: Point, to: Point, a: number, b: number, edge: Segment): number {
  const radius = Math.max(a, b)
  if (edge.minX > Math.max(from.x, to.x) + radius || edge.maxX < Math.min(from.x, to.x) - radius
    || edge.minY > Math.max(from.y, to.y) + radius || edge.maxY < Math.min(from.y, to.y) - radius) return Infinity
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
  return clearance((low + high) / 2) - (high - low) * lipschitz / 2
}

/**
 * How far each skeleton point has to rise for the cuts beside it to fit.
 * Clearance is exact at the points but interpolated between them, which comes
 * out slightly too deep along a curve or past an inner corner; the fit check
 * would drop those cuts whole and leave the wall standing (#1569). Cuts that
 * share a point rise together, so they stay joined.
 */
function skeletonExcess({ nodes, adjacency }: MedialGraph, outline: Segment[], reach: number): number[] {
  const excess = nodes.map(() => 0)
  for (const [i, from] of nodes.entries()) {
    for (const j of adjacency[i]) {
      const to = nodes[j]
      if (j < i || Math.min(from.clearance, to.clearance) >= reach) continue
      const over = outline.reduce((worst, edge) => (
        Math.max(worst, -sweptEdgeRoom(from, to, from.clearance, to.clearance, edge))
      ), 0)
      excess[i] = Math.max(excess[i], over)
      excess[j] = Math.max(excess[j], over)
    }
  }
  return excess
}

function wallEdges(section: FlatBottomWallSection): Edge[] {
  return section.walls.flatMap(({ points, bevel }) => points.flatMap((a, index) => {
    const b = points[(index + 1) % points.length]
    if (a.x === b.x && a.y === b.y) return []
    return [{
      ...segmentBetween(a, b), bevel, topZ: section.topZ,
    }]
  }))
}

export function generateFlatBottomWallFinish(
  project: Project,
  operation: Operation,
  target: FlatBottomTarget,
  tool: NormalizedTool,
  slope: number,
  around?: FlatBottomAround,
): ToolpathResult {
  const moves: ToolpathMove[] = []
  const sectionEdges = target.wallSections.map(wallEdges)
  const edges = sectionEdges.flat()
  const warnings: ToolpathWarning[] = []
  for (const [index, section] of target.wallSections.entries()) {
    const selected = sectionEdges[index].filter(({ bevel }) => bevel)
    if (selected.length === 0) continue
    const result = generateWallSection(
      project, operation, target, section, tool, slope, edges, selected, moves.at(-1)?.to ?? null, around,
    )
    appendAll(moves, result.moves)
    for (const warning of result.warnings) {
      if (!warnings.some(({ code }) => code === warning.code)) warnings.push(warning)
    }
  }
  return {
    operationId: operation.id,
    moves,
    bounds: boundsOf(moves),
    warnings,
  }
}

function generateWallSection(
  project: Project,
  operation: Operation,
  target: FlatBottomTarget,
  section: FlatBottomWallSection,
  tool: NormalizedTool,
  slope: number,
  edges: Edge[],
  beveledEdges: Edge[],
  start: ToolpathPoint | null,
  around?: FlatBottomAround,
): ToolpathResult {
  const empty = (warnings: ToolpathWarning[]): ToolpathResult => (
    { operationId: operation.id, moves: [], warnings, bounds: null }
  )
  const depth = section.topZ - section.floorZ
  const maxDepth = Math.min(depth, operation.maxCarveDepth, tool.radius / slope,
    tool.maxCutDepth > 0 ? tool.maxCutDepth : Infinity)
  if (!Number.isFinite(maxDepth) || maxDepth <= 0) return empty([{ code: 'flatBottomWallDepthInvalid' }])

  const z = section.topZ - maxDepth
  const radius = maxDepth * slope
  const scale = around ? wrappedConeScale(around.radius, section.topZ, z, slope) : 1
  const toSection = <T extends Point>(point: T): T => around ? scaleAcross(point, around.axis, scale) : point
  const fromSection = <T extends Point>(point: T): T => around ? scaleAcross(point, around.axis, 1 / scale) : point
  const geometry = around ? scaleAroundPaths(section.opening, around.axis, scale) : section.opening
  const scaledEdge = (edge: Edge, factor: number): Edge => {
    if (!around) return edge
    const a = scaleAcross(edge.a, around.axis, factor)
    const b = scaleAcross(edge.b, around.axis, factor)
    return { ...edge, ...segmentBetween(a, b) }
  }
  const checkEdges = edges.map((edge) => {
    const factor = around ? wrappedConeScale(around.radius, edge.topZ, z, slope) : 1
    return { edge: scaledEdge(edge, factor), factor }
  })
  const contactEdges = beveledEdges.map((edge) => scaledEdge(edge, scale))
  const moves: ToolpathMove[] = []
  const warnings: ToolpathWarning[] = []
  const regionMask = buildRegionMask(target.regionFeatures)
  const tabs = buildExpandedTabFootprints(project, tool.radius)
    .filter(({ topZ }) => topZ > z)
    .flatMap(({ paths }) => paths)
  const clamps = clampKeepOutPaths(project, { z, expansion: tool.radius })
  const allowed = differenceClipperPaths(
    resolveRegionDomainCentre(section.opening, regionMask, tool.radius),
    unionClipperPaths([...tabs, ...clamps]),
  )
  const allowedMask = buildMaskFromClipperPaths(allowed)
  if (!allowedMask?.containsSegment) return empty([{ code: 'flatBottomWallIncomplete' }])
  const safeZ = getOperationSafeZ(project, [{ top: target.topZ, bottom: target.floorZ, max: target.topZ, min: target.floorZ, height: target.topZ - target.floorZ }])
  let position = start
  let blocked = false

  const containsSegment = allowedMask.containsSegment
  const canSweep = (from: ToolpathPoint, to: ToolpathPoint): boolean => (
    containsSegment(from, to)
    && checkEdges.every(({ edge, factor }) => {
      // The cone is wider where a lower pass runs alongside a taller wall.
      if (from.z >= edge.topZ && to.z >= edge.topZ) return true
      const atFrom = Math.max(0, (edge.topZ - from.z) * slope)
      const atTo = Math.max(0, (edge.topZ - to.z) * slope)
      const first = around ? scaleAcross(from, around.axis, factor) : from
      const last = around ? scaleAcross(to, around.axis, factor) : to
      return sweptEdgeRoom(first, last, atFrom, atTo, edge) >= -GRID / 2
    })
  )
  const cut = (from: ToolpathPoint, to: ToolpathPoint, contact: number, linkCorner = false) => {
    const { x, y } = toSection({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 })
    const reach = contact + CONTACT_TOLERANCE
    if (!contactEdges.some((edge) => x + reach >= edge.minX && x - reach <= edge.maxX
      && y + reach >= edge.minY && y - reach <= edge.maxY && distanceToEdge(x, y, edge) <= reach)) return
    if (!canSweep(from, to)) {
      blocked = true
      return
    }
    if (!position || position.x !== from.x || position.y !== from.y || position.z !== from.z) {
      const start = position && toSection(position)
      const entry = toSection(from)
      const gap = start ? Math.hypot(entry.x - start.x, entry.y - start.y) : Infinity
      if (linkCorner && position && position.z === from.z
        && gap <= medialLinkReach((section.topZ - position.z) * slope, (section.topZ - from.z) * slope)
        && canSweep(position, from)) {
        moves.push({ kind: 'cut', from: position, to: from })
      } else {
        pushRapidAndPlunge(moves, retractToSafe(moves, position, safeZ), from, safeZ)
      }
    }
    moves.push({ kind: 'cut', from, to })
    position = to
  }

  const here = (): Point | null => position && toSection(position)
  const loops = flatBottomWallCentrelines(geometry, radius)
  while (loops.length > 0) {
    const from = here()
    const loop = rotateContourToNearestEntry(takeNearest(loops, (points) => points, from), from)
    for (const [index, point] of loop.entries()) {
      const next = loop[(index + 1) % loop.length]
      cut({ ...fromSection(point), z }, { ...fromSection(next), z }, radius)
    }
  }

  const corners: CornerCut[][] = []
  for (const region of section.regions) {
    const scaled = { ...region, outer: region.outer.map(toSection), islands: region.islands.map((island) => island.map(toSection)) }
    const sampling = resolveMedialResolution(scaled)
    if (!sampling) continue
    const graph = computeMedialAxis(scaled, { resolution: sampling.resolution })
    const reach = radius + CORNER_MARGIN
    const outline = [scaled.outer, ...scaled.islands].flatMap((points) => (
      points.map((point, i) => segmentBetween(point, points[(i + 1) % points.length]))
    ))
    const excess = skeletonExcess(graph, outline, reach)
    const nodes = graph.nodes.map((node, i) => ({ ...node, clearance: node.clearance - excess[i] }))
    const corner = ({ x, y, clearance }: MedialNode): ToolpathPoint => ({
      ...fromSection({ x, y }),
      z: section.topZ - Math.min(maxDepth, Math.max(0, clearance - CORNER_MARGIN) / slope),
    })
    const between = (clearance: number, low: MedialNode, high: MedialNode): MedialNode => {
      const t = (clearance - low.clearance) / (high.clearance - low.clearance)
      return { x: low.x + (high.x - low.x) * t, y: low.y + (high.y - low.y) * t, clearance }
    }
    // Clip an end that lies on the full-depth pass, or above the surface.
    const clip = (end: MedialNode, other: MedialNode): MedialNode => {
      if (end.clearance > reach) return between(reach, other, end)
      if (end.clearance < CORNER_MARGIN) return between(CORNER_MARGIN, end, other)
      return end
    }
    for (const chain of extractChains(graph)) {
      let run: CornerCut[] | null = null
      for (let i = 1; i < chain.length; i += 1) {
        const first = nodes[chain[i - 1]]
        const last = nodes[chain[i]]
        if (Math.min(first.clearance, last.clearance) >= reach
          || Math.max(first.clearance, last.clearance) <= CORNER_MARGIN) {
          run = null
          continue
        }
        // Clip either endpoint without reversing the edge. Adjacent cuts keep
        // the same shared node and can be emitted as one continuous run.
        const from = clip(first, last)
        const to = clip(last, first)
        const raised = Math.max(excess[chain[i - 1]], excess[chain[i]])
        if (!run) corners.push(run = [])
        run.push({ from: corner(from), to: corner(to), contact: (from.clearance + to.clearance) / 2 + raised })
      }
    }
  }
  while (corners.length > 0) {
    for (const { from, to, contact } of takeNearest(corners, ([first]) => [toSection(first.from)], here())) {
      cut(from, to, contact, true)
    }
  }
  retractToSafe(moves, position, safeZ)
  if (blocked || moves.length === 0 || maxDepth < depth - GRID) warnings.push({ code: 'flatBottomWallIncomplete' })
  return { operationId: operation.id, moves, warnings, bounds: boundsOf(moves) }
}
