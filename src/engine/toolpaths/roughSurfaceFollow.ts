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
 *
 * Surface-following 3D roughing generator (`rough_surface` with
 * `followModelSurface: true`, #1486).
 *
 * Each stepdown layer removes remaining stock above its floor while continuing
 * over the model surface (Parallel lines ride up and over the model; Offset
 * rings climb its side like a waterline within the layer).
 *
 * Every cut is capped against the highest remaining stock under the entire
 * cutter footprint (never exceeding `stepdown` on slopes), and every polyline
 * is sampled at `<= cellSize` and refined at cliffs against exact cutter
 * support so ridges between cells are never nicked.
 */

import ClipperLib from 'clipper-lib'
import { effectiveToolTipRadius, taperedBallGeometry } from '../../taperedBallGeometry'
import { shapedCellTops } from '../shapedStock'
import { isBarStock } from '../../types/barStock'
import type { Operation, Point, Project } from '../../types/project'
import { formatLength } from '../../utils/units'
import { appendAll } from './appendAll'
import { simplifyClosedRing } from './arcReconstruction'
import { barEntryStartZ } from './barSection'
import { expandedClampBounds } from './clamps'
import { indexClipperPath, pointInIndexedPath, type IndexedClipperPath } from './clipperPathIndex'
import { closedAreaField, dropSpecks } from './gridDistance'
import { createEntryPolicy, withEntryHandoffFeedScale, withEntryStartZ } from './entry'
import { EngagementTelemetryAccumulator, nominalEngagement } from './engagement'
import { prepareSurfaceDomainAndSupport } from './finishSurface'
import { safeToolTipZAt, smoothToolTipZAt, type HeightMap } from './finishSurfaceParallel'
import { createSurfaceDomainLinkCheck } from './finishSurfaceSlope'
import { applyContourDirection, DEFAULT_CLIPPER_SCALE, getOperationClearance, oppositeDirection, toClipperPath } from './geometry'
import { createFlatFootprintMax, highestInReach, areaOfCells } from './flatFootprintMax'
import { buildLiftedLink, liftedLinkMoves } from './liftedLink'
import { differenceClipperPaths, intersectClipperPaths, offsetClipperPaths, safeSubtractBottomZAtPoint, unionClipperPaths, unionClipperPathsEvenOdd } from './modelProtection'
import { sliceDecimationTolerance } from './modelSection'
import { growAreas, type LinkedRestDomain } from './linkedRest'
import { cornerSmoothingRadius } from './offsetSmoothing'
import {
  SLOT_FEED_ADJACENCY_FACTOR,
  SLOT_FEED_ENGAGEMENT_FACTOR,
  SLOT_FEED_OWN_TRAIL_FACTOR,
  applyLevelFeed,
  buildContourLoops,
  buildOffsetRegionTree,
  buildPocketParallelSegments,
  engagementRadialDepth,
  prepareOffsetOuterContour,
  executeDifference,
  orderClosedContoursGreedy,
  orderOpenSegmentsGreedy,
  orderRegionsGreedy,
  polyTreeToRegions,
  resolveSlotFeedScale,
  retractToSafe,
  rotateContourToNearestEntry,
  transitionToCutEntry,
  updateBounds,
  type OffsetRegionNode,
} from './pocket'
import { areaCoverage, effectivePocketPattern } from './pocketPatterns'
import { earlierInsets, roughRestLevels } from './roughRest'
import { refineSurfacePathAtCliffs, runsBelowStockTop } from './surfacePathCliffs'
import { toPyramidCutterProfile } from './surfacePyramid'
import { resolve3DSurfaceStepdown } from './surfaceStepdown3d'
import { applyToolpathToSurfaceStockMap, buildSurfaceInProcessStockMap } from './surfaceStockMap'
import type {
  ClipperPath,
  NormalizedTool,
  PocketToolpathResult,
  ResolvedPocketRegion,
  ToolpathBounds,
  ToolpathMove,
  ToolpathPoint,
} from './types'
import { appendUniqueWarning } from './warningDedup'

const AIR_SKIP_EPS = 1e-4
const FLOOR_SPLIT_EPS = 1e-6
const MIN_RESIDUAL_MM = 0.02
const MIN_CLEANUP_PASSES = 8
const CLEANUP_CONVERGENCE_EPS = 1e-5
const VERTICAL_MOVE_XY_EPS = 1e-9

/**
 * True when `operation` offers `followModelSurface` (`rough_surface` with
 * effective pattern `offset` or `parallel`; excludes `seeded_offset` and `trochoidal`).
 */
export function supportsFollowSurfaceRough(
  operation: Pick<Operation, 'kind' | 'pocketPattern'>,
): boolean {
  if (operation.kind !== 'rough_surface') return false
  const effective = effectivePocketPattern(operation.kind, operation.pocketPattern)
  return effective === 'offset' || effective === 'parallel'
}

/**
 * True when `operation` uses the surface-following 3D roughing generator.
 */
export function isFollowSurfaceRough(operation: Operation): boolean {
  return supportsFollowSurfaceRough(operation) && (operation.followModelSurface ?? false)
}

/**
 * Adjust a cutter horizontally by signed `radialDelta` for drop-cutter /
 * exact-support queries (positive inflates for `radialLeave`; negative shrinks
 * by decimation/chord tolerance along tangent walls). Keep the unadjusted
 * cutter for stock sweeps.
 */
export function inflateToolForRadialLeave(tool: NormalizedTool, radialDelta: number): NormalizedTool {
  if (Math.abs(radialDelta) <= 1e-9) return tool
  const radius = Math.max(1e-6, tool.radius + radialDelta)
  const diameter = 2 * radius
  if (tool.type === 'tapered_ball_endmill' && tool.taperedBall) {
    const tb = tool.taperedBall
    const profile = taperedBallGeometry({
      type: 'tapered_ball_endmill',
      diameter,
      tipRadius: Math.max(1e-6, tb.tipRadius + radialDelta),
      taperAngle: tb.taperAngle,
      cuttingLength: tb.cuttingLength,
    })
    if (profile) return { ...tool, diameter, radius, taperedBall: profile }
  }
  return { ...tool, diameter, radius }
}

/**
 * Strictly finite bilinear interpolation of height-map cell centers.
 * Returns `-Infinity` outside the cell-center domain or when any surrounding
 * sample is non-finite so off-mesh perimeter lanes never smear nearby model heights.
 */
function bilinearFiniteHeightMapTopZ(heightMap: HeightMap, x: number, y: number): number {
  const gx = (x - heightMap.originX) / heightMap.cellSize - 0.5
  const gy = (y - heightMap.originY) / heightMap.cellSize - 0.5
  const c0 = Math.floor(gx)
  const r0 = Math.floor(gy)
  const c1 = c0 + 1
  const r1 = r0 + 1
  if (c0 < 0 || c1 >= heightMap.width || r0 < 0 || r1 >= heightMap.height) {
    return Number.NEGATIVE_INFINITY
  }
  const { width, data } = heightMap
  const z00 = data[r0 * width + c0]
  const z10 = data[r0 * width + c1]
  const z01 = data[r1 * width + c0]
  const z11 = data[r1 * width + c1]
  if (!Number.isFinite(z00) || !Number.isFinite(z10) || !Number.isFinite(z01) || !Number.isFinite(z11)) {
    return Number.NEGATIVE_INFINITY
  }
  const tx = gx - c0
  const ty = gy - r0
  return (z00 * (1 - tx) + z10 * tx) * (1 - ty) + (z01 * (1 - tx) + z11 * tx) * ty
}

function interpolateCrossing(a: Point, b: Point, va: number, vb: number, level: number): Point {
  if (!Number.isFinite(va) || !Number.isFinite(vb)) {
    return { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 }
  }
  const ca = va < 0 ? 0 : va
  const cb = vb < 0 ? 0 : vb
  const span = cb - ca
  const raw = Math.abs(span) <= 1e-12 ? 0.5 : (level - ca) / span
  const t = Math.max(1e-3, Math.min(1 - 1e-3, raw))
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

function msEdgePoint(pts: readonly Point[], vals: readonly number[], edge: number, level: number): Point {
  switch (edge) {
    case 0: return interpolateCrossing(pts[0], pts[1], vals[0], vals[1], level)
    case 1: return interpolateCrossing(pts[1], pts[2], vals[1], vals[2], level)
    case 2: return interpolateCrossing(pts[2], pts[3], vals[2], vals[3], level)
    default: return interpolateCrossing(pts[3], pts[0], vals[3], vals[0], level)
  }
}

function msEdgePairs(mask: number, centreHigh: boolean): ReadonlyArray<readonly [number, number]> {
  switch (mask) {
    case 1: return [[3, 0]]
    case 2: return [[0, 1]]
    case 3: return [[3, 1]]
    case 4: return [[1, 2]]
    case 5: return centreHigh ? [[0, 1], [2, 3]] : [[3, 0], [1, 2]]
    case 6: return [[0, 2]]
    case 7: return [[3, 2]]
    case 8: return [[2, 3]]
    case 9: return [[0, 2]]
    case 10: return centreHigh ? [[3, 0], [1, 2]] : [[0, 1], [2, 3]]
    case 11: return [[1, 2]]
    case 12: return [[1, 3]]
    case 13: return [[0, 1]]
    case 14: return [[3, 0]]
    default: return []
  }
}

function msKey(p: Point, invTol: number): string {
  return `${Math.round(p.x * invTol)}:${Math.round(p.y * invTol)}`
}

/**
 * Extract closed superlevel polygons `{ field >= threshold }` using marching
 * squares on a grid conceptually padded by a 1-cell `-Infinity` border so every
 * contour closes cleanly. Uses even-odd union to resolve nested holes.
 */
export function extractSuperlevelClipperPaths(
  field: Float32Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  cellSize: number,
  threshold: number,
): ClipperPath[] {
  const sample = (pc: number, pr: number): number => {
    if (pc <= 0 || pc > width || pr <= 0 || pr > height) return Number.NEGATIVE_INFINITY
    return field[(pr - 1) * width + (pc - 1)]
  }
  const segments: Array<{ a: Point; b: Point }> = []
  const pw = width + 2
  const ph = height + 2
  for (let pr = 0; pr < ph - 1; pr += 1) {
    const y0 = originY + (pr - 0.5) * cellSize
    const y1 = y0 + cellSize
    for (let pc = 0; pc < pw - 1; pc += 1) {
      const v0 = sample(pc, pr)
      const v1 = sample(pc + 1, pr)
      const v2 = sample(pc + 1, pr + 1)
      const v3 = sample(pc, pr + 1)
      let mask = 0
      if (v0 >= threshold) mask |= 1
      if (v1 >= threshold) mask |= 2
      if (v2 >= threshold) mask |= 4
      if (v3 >= threshold) mask |= 8
      if (mask === 0 || mask === 15) continue
      const x0 = originX + (pc - 0.5) * cellSize
      const x1 = x0 + cellSize
      const pts: [Point, Point, Point, Point] = [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 },
      ]
      const vals: [number, number, number, number] = [v0, v1, v2, v3]
      const finiteSum = (Number.isFinite(v0) ? v0 : threshold - 1)
        + (Number.isFinite(v1) ? v1 : threshold - 1)
        + (Number.isFinite(v2) ? v2 : threshold - 1)
        + (Number.isFinite(v3) ? v3 : threshold - 1)
      const centreHigh = finiteSum * 0.25 >= threshold
      for (const [eA, eB] of msEdgePairs(mask, centreHigh)) {
        segments.push({ a: msEdgePoint(pts, vals, eA, threshold), b: msEdgePoint(pts, vals, eB, threshold) })
      }
    }
  }
  if (segments.length === 0) return []

  const invTol = 1 / Math.max(cellSize * 1e-4, 1e-6)
  const adjacency = new Map<string, number[]>()
  const addAdj = (p: Point, idx: number): void => {
    const key = msKey(p, invTol)
    const list = adjacency.get(key)
    if (list) list.push(idx)
    else adjacency.set(key, [idx])
  }
  for (let i = 0; i < segments.length; i += 1) {
    addAdj(segments[i].a, i)
    addAdj(segments[i].b, i)
  }

  const used = new Uint8Array(segments.length)
  const loops: ClipperPath[] = []
  for (let start = 0; start < segments.length; start += 1) {
    if (used[start]) continue
    used[start] = 1
    const first = segments[start].a
    let curr = segments[start].b
    const pts: Point[] = [first]
    const firstKey = msKey(first, invTol)
    for (let step = 0; step < segments.length; step += 1) {
      pts.push(curr)
      const key = msKey(curr, invTol)
      if (key === firstKey) break
      const candidates = adjacency.get(key)
      if (!candidates) break
      let nextIdx = -1
      for (const candidate of candidates) {
        if (!used[candidate]) { nextIdx = candidate; break }
      }
      if (nextIdx < 0) break
      used[nextIdx] = 1
      const seg = segments[nextIdx]
      curr = msKey(seg.a, invTol) === key ? seg.b : seg.a
    }
    if (pts.length >= 4) {
      pts.pop()
      loops.push(toClipperPath(pts))
    }
  }
  return loops.length > 0 ? unionClipperPathsEvenOdd(loops) : []
}

/**
 * The area of a level's regions. A ledge on the model is a region inside another
 * region's island, so each region loses only its own islands (#1555).
 */
export function regionAreas(regions: readonly ResolvedPocketRegion[]): ClipperPath[] {
  return unionClipperPaths(regions.flatMap((region) => differenceClipperPaths(
    [toClipperPath(region.outer)],
    region.islands.map((island) => toClipperPath(island)),
  )))
}

/** Tells whether any of the cuts passes within `reach` of a point, at or below `z`. `reach` is at most `cell`. */
export function cutsNear(moves: readonly ToolpathMove[], cell: number): (x: number, y: number, z: number, reach: number) => boolean {
  const cells = new Map<string, ToolpathMove[]>()
  for (const move of moves) {
    if (move.kind !== 'cut') continue
    const { from, to } = move
    for (let col = Math.floor(Math.min(from.x, to.x) / cell) - 1; col <= Math.floor(Math.max(from.x, to.x) / cell) + 1; col += 1) {
      for (let row = Math.floor(Math.min(from.y, to.y) / cell) - 1; row <= Math.floor(Math.max(from.y, to.y) / cell) + 1; row += 1) {
        const key = `${col},${row}`
        const list = cells.get(key)
        if (list) list.push(move)
        else cells.set(key, [move])
      }
    }
  }
  return (x, y, z, reach) => (cells.get(`${Math.floor(x / cell)},${Math.floor(y / cell)}`) ?? []).some(({ from, to }) => {
    const dx = to.x - from.x
    const dy = to.y - from.y
    const lengthSq = dx * dx + dy * dy
    const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((x - from.x) * dx + (y - from.y) * dy) / lengthSq)) : 0
    return from.z + (to.z - from.z) * t <= z && Math.hypot(x - from.x - dx * t, y - from.y - dy * t) <= reach
  })
}

/** Inside or on the edge of an outline with holes, in Clipper units. */
function insideIndexedPaths(paths: readonly IndexedClipperPath[], x: number, y: number): boolean {
  let inside = false
  for (const path of paths) {
    const hit = pointInIndexedPath(path, x, y)
    if (hit === -1) return true
    if (hit === 1) inside = !inside
  }
  return inside
}

/** The ring without a repeated closing point. */
function openRing(points: Point[]): Point[] {
  const last = points[points.length - 1]
  return points.length > 3 && Math.hypot(last.x - points[0].x, last.y - points[0].y) < 1e-12 ? points.slice(0, -1) : points
}

/** Outer rings from the wall inwards, then island rings from the farthest in to the island wall (#1545). */
export function collectOffsetTreeContours(
  node: OffsetRegionNode,
  direction: Operation['cutDirection'],
  smoothRadius: number | undefined,
  toolRadius: number,
  depth: number,
  out: Array<{ points: Point[]; anchor: Point; depth: number }>,
  parent?: OffsetRegionNode,
): void {
  const dir = direction ?? 'conventional'
  // Outer rings inside the root one have their stock on the other side (#1544).
  // Rounding a corner keeps the tip no other ring cuts, as in a pocket (#1535).
  const contour = prepareOffsetOuterContour(
    node, depth > 0 ? oppositeDirection(dir) : dir, smoothRadius, depth, undefined, toolRadius, parent,
  )?.points
  if (contour && contour.length >= 3) out.push({ points: contour, anchor: contour[0], depth })
  for (const child of node.children) {
    collectOffsetTreeContours(child, dir, smoothRadius, toolRadius, depth + 1, out, node)
  }
  for (const island of applyContourDirection(node.region.islands.filter((i) => i.length >= 3), dir)) {
    out.push({ points: island, anchor: island[0], depth })
  }
}

export interface RoughSurfaceFollowOptions {
  /** Rest pass: cut only the spots the earlier passes' cutters do not fit into. */
  readonly restDomain?: LinkedRestDomain
  readonly sharedTelemetry?: EngagementTelemetryAccumulator | null
  readonly maxCleanupPasses?: number
}

/**
 * Generate a surface-following 3D roughing toolpath for `Parallel` or `Offset`.
 * Existing flat-layer callers (including `Seeded offset` and `Trochoidal`)
 * never reach this module.
 */
export function generateRoughSurfaceFollowToolpath(
  project: Project,
  operation: Operation,
  options: RoughSurfaceFollowOptions = {},
): PocketToolpathResult {
  const resolvedResult = resolve3DSurfaceStepdown(project, operation, {
    operationLabel: 'Rough surface',
    includeEnvelopeRegions: true,
    earlierInsets: earlierInsets(options.restDomain),
  })
  if (!resolvedResult.ok) return resolvedResult.result
  const { resolved } = resolvedResult
  const restClipperPaths = options.restDomain && roughRestLevels(operation, resolved, options.restDomain).centres
  if (restClipperPaths?.length === 0) {
    return { operationId: resolved.operationId, moves: [], warnings: resolved.warnings, bounds: null, stepLevels: [] }
  }
  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  const supportRadiusTol = sliceDecimationTolerance(resolved.tool.radius, project.meta.units)
  /** Height-map cells per cutter radius. */
  const roughCell = (t: NormalizedTool, perRadius: number): number => {
    const tipR = effectiveToolTipRadius(t)
    const sp = Math.max(operation.stepover * (2 * tipR), 1e-3)
    // A wide cutter bridges more, so its cells can be larger for the same result (#1599).
    const roughCellCap = Math.max(project.meta.units === 'inch' ? 0.02 : 0.5, tipR / 5)
    return Math.max(1e-6, Math.min(tipR / perRadius, sp * 0.5, roughCellCap))
  }
  const prepared = prepareSurfaceDomainAndSupport(project, operation, {
    missingTargetCode: 'surface3dNotMesh',
    noMeshCode: 'surface3dNotMesh',
    noDepthCode: 'surface3dNoDepthInPocket',
    radialLeave,
    transformSupportTool: (t, rl) => inflateToolForRadialLeave(t, rl - supportRadiusTol),
    buildDomainAndSupport: true,
    boundsPadding: 2 * resolved.tool.radius + radialLeave,
    // Stock between two cell centres goes unseen. A rest pass meets steps edge-on
    // all along its spots, so there a coarse grid lets the rim cut too deep.
    requestedCellSize: (t) => roughCell(t, options.restDomain ? 8 : 3),
  })
  if (!prepared.ok) return prepared.result

  const {
    tool, supportTool, modelTopZ, stockFloor, axialLeave, effectiveBottom,
    cutCeiling, relatedSubtracts, minCutZAtPoint, retainedCheck,
    heightMap, support,
  } = prepared.data
  const warnings = [...resolved.warnings]
  for (const w of prepared.data.warnings) {
    // A rest pass asks for a finer grid than a plain rough. Missing only that is no loss.
    if (options.restDomain && w.code === 'surfaceHeightMapReduced' && heightMap && heightMap.cellSize <= roughCell(tool, 3)) continue
    appendUniqueWarning(warnings, w)
  }
  if (!heightMap) {
    return { operationId: resolved.operationId, moves: [], warnings, bounds: null, stepLevels: [] }
  }

  const coverage = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern))
  const smoothRadius = cornerSmoothingRadius(operation.roundOutsideCorners, tool.radius, resolved.effectiveStepover)
  const islandJoinType = operation.roundOutsideCorners ? ClipperLib.JoinType.jtRound : ClipperLib.JoinType.jtMiter
  const slotScale = resolveSlotFeedScale(operation)
  const slotDistance = Math.max(tool.diameter * SLOT_FEED_ENGAGEMENT_FACTOR, resolved.effectiveStepover * SLOT_FEED_ADJACENCY_FACTOR)
  const ownTrailTolerance = resolved.effectiveStepover * SLOT_FEED_OWN_TRAIL_FACTOR
  const telemetry = options.sharedTelemetry !== undefined
    ? options.sharedTelemetry
    : operation.pocketFeedReduction === 'engagement'
      ? new EngagementTelemetryAccumulator(nominalEngagement(
        Math.max(engagementRadialDepth(operation, tool.diameter), 1 / DEFAULT_CLIPPER_SCALE),
        tool.radius,
      ))
      : null

  // Roughing keeps `+ axialLeave` on subtract bottoms (matching `surfaceStepdown3d.ts`).
  const roughEffectiveBottom = Math.max(effectiveBottom, Number.isFinite(stockFloor) ? stockFloor : Number.NEGATIVE_INFINITY)
  const roughFloorAtPoint = (point: Point): number => {
    const subBottom = safeSubtractBottomZAtPoint(relatedSubtracts, point)
    const baseFloor = subBottom !== null
      ? Math.max(stockFloor, subBottom + axialLeave)
      : roughEffectiveBottom
    const tabOrSubFloor = minCutZAtPoint(point)
    const retainedZ = retainedCheck ? retainedCheck.requiredTipZ(point.x, point.y) : Number.NEGATIVE_INFINITY
    return Math.max(baseFloor, tabOrSubFloor, retainedZ)
  }

  // The height grid rounds the model's edge outwards, so a lane that just fits the
  // cutter looks blocked. The sliced outline of each level is exact: inside it the
  // cutter reaches that level, as it does with the option off (#1535).
  const outlines = resolved.levels
    .map(({ z, insetRegions }) => ({
      z,
      paths: offsetClipperPaths(
        regionAreas(insetRegions),
        2 / DEFAULT_CLIPPER_SCALE,
      ).map(indexClipperPath),
    }))
    .sort((a, b) => a.z - b.z)
  const lowestOutlineZ = (x: number, y: number, limit: number): number => {
    const px = Math.round(x * DEFAULT_CLIPPER_SCALE)
    const py = Math.round(y * DEFAULT_CLIPPER_SCALE)
    const reached = outlines.find(({ z, paths }) => z >= limit || insideIndexedPaths(paths, px, py))
    return Math.min(limit, reached?.z ?? limit)
  }

  let shankClearanceHit = false
  const shankTracker = tool.taperedBall ? { hit: false } : undefined
  const targetAllowanceZ = (x: number, y: number): number => {
    const floor = roughFloorAtPoint({ x, y })
    const topZ = bilinearFiniteHeightMapTopZ(heightMap, x, y)
    if (shankTracker) shankTracker.hit = false
    const mapped = smoothToolTipZAt(x, y, heightMap, supportTool, shankTracker)
    const dropped = support ? support.tipZAt(x, y, mapped) : mapped
    const surfaceZ = Math.max(topZ, dropped)
    if (!Number.isFinite(surfaceZ)) {
      return floor > cutCeiling + 1e-9 ? Number.NEGATIVE_INFINITY : floor
    }
    if (shankTracker && (support?.lastTipHitShank?.() || (shankTracker.hit && dropped === mapped))) {
      shankClearanceHit = true
    }
    const clamped = Math.max(lowestOutlineZ(x, y, surfaceZ + axialLeave), floor)
    return clamped > cutCeiling + 1e-9 ? Number.NEGATIVE_INFINITY : clamped
  }

  const { width, height, originX, originY, cellSize } = heightMap
  const reachTops = toPyramidCutterProfile(supportTool).kind === 'flat'
    ? highestInReach(heightMap, prepared.data.surface.mesh, supportTool.radius)
    : null
  /**
   * `targetAllowanceZ` where that is above `limit`, otherwise some height up to `limit`.
   * Where nothing under the cutter stands that high, the exact height is not needed (#1599).
   */
  const targetZAbove = (x: number, y: number, limit: number): number => {
    if (reachTops && limit <= cutCeiling) {
      const col = Math.floor((x - originX) / cellSize)
      const row = Math.floor((y - originY) / cellSize)
      if (col >= 0 && row >= 0 && col < width && row < height
        && reachTops[row * width + col] + axialLeave <= limit && roughFloorAtPoint({ x, y }) <= limit) return limit
    }
    return targetAllowanceZ(x, y)
  }
  /** The grid cells a layer looks at: all, or on a rest pass only those within `reach` of the spots' cutter centres. */
  const cellsWithin = (reach: number): Uint32Array => {
    if (!restClipperPaths) return Uint32Array.from({ length: width * height }, (_, i) => i)
    const near = growAreas(restClipperPaths, reach).map(indexClipperPath)
    const cells: number[] = []
    for (let i = 0; i < width * height; i += 1) {
      const x = Math.round((originX + (i % width + 0.5) * cellSize) * DEFAULT_CLIPPER_SCALE)
      const y = Math.round((originY + (Math.floor(i / width) + 0.5) * cellSize) * DEFAULT_CLIPPER_SCALE)
      if (insideIndexedPaths(near, x, y)) cells.push(i)
    }
    return Uint32Array.from(cells)
  }
  const cellCenter = (i: number): Point => ({
    x: originX + (i % width + 0.5) * cellSize,
    y: originY + (Math.floor(i / width) + 0.5) * cellSize,
  })
  const closeRadius = resolved.effectiveStepover * 1.5
  /** Where a layer looks for stock. The margin keeps the edge of a spot from being rounded off. */
  const searchReach = closeRadius + 2 * cellSize
  const searchCells = cellsWithin(searchReach)
  /** What a cutter at any of those covers. */
  const stockCells = cellsWithin(searchReach + tool.radius + 2 * cellSize)
  const targetZGrid = new Float32Array(width * height).fill(Number.NEGATIVE_INFINITY)
  for (const i of cellsWithin(searchReach + 2 * (tool.radius + 2 * cellSize))) {
    const { x, y } = cellCenter(i)
    targetZGrid[i] = targetAllowanceZ(x, y)
  }

  const stockTop = !isBarStock(project.stock) && project.stock.thickness > 0
    ? Math.max(modelTopZ, project.stock.thickness)
    : modelTopZ
  const stockMap = buildSurfaceInProcessStockMap({
    heightMap,
    initialStockZ: Math.min(cutCeiling, stockTop),
    // A cut planned above a lower part of the blank is dropped as air, so the
    // map would never come down there (#1551).
    initialStockTops: project.stock.shaped
      ? shapedCellTops(project.stock, heightMap, Number.isFinite(stockFloor) ? stockFloor : 0)
      : undefined,
    passes: options.restDomain?.earlier ?? [],
    stockFloorZ: Number.isFinite(stockFloor) ? stockFloor : Number.NEGATIVE_INFINITY,
  })

  // Match the decimation tolerance margin used on `supportTool` so a wide flat
  // rim cannot clip an adjacent taller stock cell by sub-micron rounding.
  const stockProbeTool: NormalizedTool = inflateToolForRadialLeave(tool, -supportRadiusTol)

  // Compute the lowest stock height physically reachable at each cell under
  // any valid cutter placement so cells inside a raised feature's radial
  // collar or unreachable corner stop capping adjacent passes once reached.
  const negTargetData = new Float32Array(width * height)
  for (let i = 0; i < width * height; i += 1) {
    negTargetData[i] = Number.isFinite(targetZGrid[i]) ? -targetZGrid[i] : Number.NEGATIVE_INFINITY
  }
  const negTargetMap: HeightMap = { data: negTargetData, width, height, originX, originY, cellSize }
  const isFlatProbe = stockProbeTool.radius > 0 && toPyramidCutterProfile(stockProbeTool).kind === 'flat'
  const negTargetMax = isFlatProbe
    ? createFlatFootprintMax(width, { minCol: 0, maxCol: width - 1, minRow: 0, maxRow: height - 1 }, stockProbeTool.radius / cellSize)
    : null
  negTargetMax?.update(negTargetData)
  const minReachableZGrid = new Float32Array(width * height)
  for (const i of stockCells) {
    const { x, y } = cellCenter(i)
    const mz = heightMap.data[i]
    const modelMin = Number.isFinite(mz) ? mz + axialLeave : Number.NEGATIVE_INFINITY
    const dual = stockProbeTool.radius > 0
      ? negTargetMax?.atCell(i % width, Math.floor(i / width)) ?? safeToolTipZAt(x, y, negTargetMap, stockProbeTool)
      : negTargetData[i]
    const sweptMin = Number.isFinite(dual) ? -dual : targetZGrid[i]
    minReachableZGrid[i] = Number.isFinite(sweptMin) ? Math.max(modelMin, sweptMin) : modelMin
  }

  const minFloor = project.meta.units === 'inch' ? MIN_RESIDUAL_MM / 25.4 : MIN_RESIDUAL_MM
  const minResidual = Math.max(AIR_SKIP_EPS, Math.min(minFloor, 0.1 * operation.stepdown))
  const unitMm = project.meta.units === 'inch' ? 1 / 25.4 : 1
  const minCutPieceLength = Math.min(unitMm, Math.max(cellSize, resolved.effectiveStepover * 0.5))
  const maxFinishedBridgeLength = Math.max(4 * tool.diameter, 8 * resolved.effectiveStepover)
  const residualField = new Float32Array(width * height).fill(Number.NEGATIVE_INFINITY)
  const sampleStep = cellSize
  // The larger cells of a wide cutter are for finding stock. Its path is checked as finely as any other.
  const pathCheckCell = Math.min(cellSize, project.meta.units === 'inch' ? 0.02 : 0.5) * 0.5
  // The refinement lets a path dip a quarter of `pathCheckCell` below the surface (#1560).
  const linkSpacing = pathCheckCell
  const linkMaxDistance = resolved.effectiveStepover * 2

  const allMoves: ToolpathMove[] = []
  const allStepLevels = new Set<number>()
  let currentPosition: ToolpathPoint | null = null

  const levels = resolved.levels
  if (levels.length === 0) {
    return { operationId: resolved.operationId, moves: [], warnings, bounds: null, stepLevels: [] }
  }

  // The ledges of each level: regions inside the island of another region at that
  // level or at one above it.
  const islandsSoFar: { region: ResolvedPocketRegion; island: IndexedClipperPath }[] = []
  const ledgesByLevel = levels.map(({ insetRegions }) => {
    for (const region of insetRegions) {
      for (const island of region.islands) islandsSoFar.push({ region, island: indexClipperPath(toClipperPath(island)) })
    }
    return insetRegions.filter((ledge) => {
      const x = Math.round(ledge.outer[0].x * DEFAULT_CLIPPER_SCALE)
      const y = Math.round(ledge.outer[0].y * DEFAULT_CLIPPER_SCALE)
      return islandsSoFar.some(({ region, island }) => region !== ledge && insideIndexedPaths([island], x, y))
    })
  })

  // Mark cells inside the active layer's clearable material footprint so uncut
  // surrounding stock walls outside the tool-centre envelope never cap a
  // tangent perimeter pass upward.
  const insideClearable = new Uint8Array(width * height)
  const updateInsideClearable = (envPaths: ClipperPath[]): void => {
    const clearableOuterPaths = offsetClipperPaths(
      envPaths,
      Math.max(1e-6, tool.radius - supportRadiusTol),
    )
    const indexedClearable = clearableOuterPaths.map(indexClipperPath)
    for (const i of stockCells) {
      const { x, y } = cellCenter(i)
      const [cx, cy] = [Math.round(x * DEFAULT_CLIPPER_SCALE), Math.round(y * DEFAULT_CLIPPER_SCALE)]
      insideClearable[i] = insideIndexedPaths(indexedClearable, cx, cy) ? 1 : 0
    }
  }
  let pendingCappedPoints: Point[] = []
  const capStockData = new Float32Array(width * height).fill(Number.NEGATIVE_INFINITY)
  const stockArea = isFlatProbe ? areaOfCells(stockCells, width) : null
  const capStockMax = stockArea && createFlatFootprintMax(width, stockArea, stockProbeTool.radius / cellSize)
  const buildCapStockGrid = (): HeightMap => {
    for (const i of stockCells) {
      const minReachZ = minReachableZGrid[i]
      const finishedCell = Number.isFinite(minReachZ) && stockMap.stockZ[i] <= minReachZ + minResidual
      capStockData[i] = insideClearable[i] && !finishedCell ? stockMap.stockZ[i] : Number.NEGATIVE_INFINITY
    }
    capStockMax?.update(capStockData)
    // Fresh wrapper object so `tileMaxCache` (WeakMap<HeightMap>) never serves
    // stale max-Z summaries after in-place `stockZ` updates.
    return { data: capStockData, width, height, originX, originY, cellSize }
  }

  const sampleCapGridZ = (grid: HeightMap, x: number, y: number): number => {
    const col = Math.floor((x - originX) / cellSize)
    const row = Math.floor((y - originY) / cellSize)
    const centerCap = col >= 0 && col < width && row >= 0 && row < height
      ? grid.data[row * width + col]
      : Number.NEGATIVE_INFINITY
    if (!(stockProbeTool.radius > 0)) return centerCap
    const footprintMax = capStockMax?.anywhereInCell(col, row) ?? safeToolTipZAt(x, y, grid, stockProbeTool)
    return Math.max(centerCap, footprintMax)
  }

  const deepestLevel = levels[levels.length - 1]
  const expandedClamps = expandedClampBounds(project, tool.radius)
  const clampMargin = 1e-4
  const runLayer = (level: typeof deepestLevel, isCleanupPass = false): { emitted: boolean; remainingCappedStock: number } => {
    let envelopePaths = level.envelopeInsetPaths ?? []
    // On a rest pass the spots bound every cut and link, as a region would.
    if (restClipperPaths) envelopePaths = intersectClipperPaths(envelopePaths, restClipperPaths)
    if (envelopePaths.length === 0) return { emitted: false, remainingCappedStock: 0 }
    if (expandedClamps.length > 0) {
      const blockingClampPaths = expandedClamps
        .filter((c) => level.z < c.requiredZ)
        .map((c) => toClipperPath([
          { x: c.minX - clampMargin, y: c.minY - clampMargin },
          { x: c.maxX + clampMargin, y: c.minY - clampMargin },
          { x: c.maxX + clampMargin, y: c.maxY + clampMargin },
          { x: c.minX - clampMargin, y: c.maxY + clampMargin },
        ]))
      if (blockingClampPaths.length > 0) {
        envelopePaths = differenceClipperPaths(envelopePaths, blockingClampPaths)
        if (envelopePaths.length === 0) return { emitted: false, remainingCappedStock: 0 }
      }
    }

    updateInsideClearable(envelopePaths)
    let layerStockGrid = buildCapStockGrid()
    const stockCapTipZ = (x: number, y: number): number => sampleCapGridZ(layerStockGrid, x, y)

    let maxResid = 0
    for (const i of searchCells) {
      const tZ = targetZGrid[i]
      if (!Number.isFinite(tZ)) continue
      let capZ = capStockMax?.atCell(i % width, Math.floor(i / width))
      if (capZ === undefined) {
        const { x, y } = cellCenter(i)
        capZ = stockCapTipZ(x, y)
      }
      const r = capZ - Math.max(level.z, tZ)
      residualField[i] = r
      if (r > maxResid) maxResid = r
    }
    const loopHasUncutStock = (loop: readonly Point[]): boolean => {
      for (let i = 0; i < loop.length; i += 1) {
        const a = loop[i]
        const b = loop[(i + 1) % loop.length]
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / sampleStep))
        for (let s = 0; s < steps; s += 1) {
          const t = s / steps
          const x = a.x + (b.x - a.x) * t
          const y = a.y + (b.y - a.y) * t
          const tZ = targetAllowanceZ(x, y)
          if (!Number.isFinite(tZ)) continue
          if (stockCapTipZ(x, y) - Math.max(level.z, tZ) >= minResidual) return true
        }
      }
      return false
    }
    const activeFlatRegions = level.insetRegions.filter(
      (reg) => [reg.outer, ...reg.islands].some(loopHasUncutStock),
    )
    let flatPaths: ClipperPath[] = []
    if (activeFlatRegions.length > 0) {
      flatPaths = regionAreas(activeFlatRegions)
      flatPaths = intersectClipperPaths(flatPaths, envelopePaths)
    }
    const seedHalf = Math.max(cellSize * 2, resolved.effectiveStepover)
    const seedPaths: ClipperPath[] = []
    for (const pt of pendingCappedPoints) {
      const tZ = targetAllowanceZ(pt.x, pt.y)
      if (!Number.isFinite(tZ)) continue
      if (stockCapTipZ(pt.x, pt.y) - Math.max(level.z, tZ) >= minResidual) {
        seedPaths.push(toClipperPath([
          { x: pt.x - seedHalf, y: pt.y - seedHalf },
          { x: pt.x + seedHalf, y: pt.y - seedHalf },
          { x: pt.x + seedHalf, y: pt.y + seedHalf },
          { x: pt.x - seedHalf, y: pt.y + seedHalf },
        ]))
      }
    }
    if (maxResid < minResidual && flatPaths.length === 0 && seedPaths.length === 0) return { emitted: false, remainingCappedStock: 0 }

    // Joining the spots on the grid costs the same however rough the ground is.
    // As outlines, it took a fifth of the time (#1599).
    let marked: Uint8Array = new Uint8Array(width * height)
    for (const i of searchCells) marked[i] = residualField[i] >= minResidual ? 1 : 0
    if (!isCleanupPass) marked = dropSpecks(marked, width, height)
    const otherAreas = [...flatPaths, ...seedPaths].map(indexClipperPath)
    if (otherAreas.length > 0) {
      for (const i of searchCells) {
        if (marked[i]) continue
        const { x, y } = cellCenter(i)
        if (insideIndexedPaths(otherAreas, Math.round(x * DEFAULT_CLIPPER_SCALE), Math.round(y * DEFAULT_CLIPPER_SCALE))) marked[i] = 1
      }
    }
    const joined = extractSuperlevelClipperPaths(
      closedAreaField(marked, width, height, closeRadius / cellSize), width, height, originX, originY, cellSize, 0,
    )
    const smoothed: ClipperPath[] = ClipperLib.Clipper.CleanPolygons(joined, cellSize * 0.1 * DEFAULT_CLIPPER_SCALE)
    // The grid only comes within a cell of a flat area's outline, which is exact.
    let activePaths = unionClipperPaths([...smoothed.filter((path) => path.length >= 3), ...flatPaths])
    activePaths = intersectClipperPaths(activePaths, envelopePaths)
    if (activePaths.length === 0) return { emitted: false, remainingCappedStock: 0 }

    const activeRegions = orderRegionsGreedy(
      polyTreeToRegions(executeDifference(activePaths, []), [], []),
      currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
    )
    if (activeRegions.length === 0) return { emitted: false, remainingCappedStock: 0 }

    const layerStartIndex = allMoves.length
    const levelSafeZ = resolved.safeZ
    const linkInside = createSurfaceDomainLinkCheck(envelopePaths)
    const layerCutZ = (x: number, y: number): number => {
      const lowest = Math.max(level.z, stockCapTipZ(x, y) - operation.stepdown)
      const targetZ = targetZAbove(x, y, lowest)
      return Number.isFinite(targetZ) ? Math.max(lowest, targetZ) : Number.NEGATIVE_INFINITY
    }
    const liftedLink = buildLiftedLink({
      surfaceTipZ: layerCutZ,
      spacing: linkSpacing,
      linkInside,
      retainedCheck,
      safeZ: levelSafeZ,
      cutCeiling,
      maxDistance: linkMaxDistance,
    })
    const maxStraightLinkZStep = Math.max(AIR_SKIP_EPS, operation.stepdown * 0.5)
    const maxLinkZStep = Math.max(AIR_SKIP_EPS, operation.stepdown * 1.25)
    const straightLinkCheck = (from: ToolpathPoint, to: ToolpathPoint): boolean => {
      if (Math.abs(to.z - from.z) > maxStraightLinkZStep) return false
      if (!linkInside(from, to)) return false
      if (retainedCheck !== null && !retainedCheck.segmentIsClear(from, to)) return false
      const length = Math.hypot(to.x - from.x, to.y - from.y)
      if (length === 0) return true
      const steps = Math.max(2, Math.ceil(length / linkSpacing))
      for (let i = 1; i < steps; i += 1) {
        const t = i / steps
        const x = from.x + (to.x - from.x) * t
        const y = from.y + (to.y - from.y) * t
        const chordZ = from.z + (to.z - from.z) * t
        const req = layerCutZ(x, y)
        if (chordZ > cutCeiling + 1e-9 || (Number.isFinite(req) && chordZ < req - AIR_SKIP_EPS)) return false
      }
      return true
    }

    const layerEntryPolicy = withEntryStartZ(
      withEntryHandoffFeedScale(
        createEntryPolicy(operation, tool.diameter, activeRegions, (w) => appendUniqueWarning(warnings, w)),
        slotScale,
      ),
      barEntryStartZ(
        project,
        level.z,
        activeRegions.flatMap((r) => [r.outer, ...r.islands]),
        getOperationClearance(project),
        levelSafeZ,
        tool.radius,
      ),
    )

    const transitionToSurfaceEntry = (entry: ToolpathPoint): ToolpathPoint => {
      if (!layerEntryPolicy) {
        return transitionToCutEntry(allMoves, currentPosition, entry, levelSafeZ, linkMaxDistance, straightLinkCheck)
      }
      const tempMoves: ToolpathMove[] = []
      const endPoint = transitionToCutEntry(
        tempMoves,
        currentPosition,
        entry,
        levelSafeZ,
        linkMaxDistance,
        straightLinkCheck,
        layerEntryPolicy,
      )
      const feedRatio = operation.feed > 0 && operation.plungeFeed > 0 ? operation.plungeFeed / operation.feed : 1
      for (const move of tempMoves) {
        if (move.kind !== 'lead_in') {
          allMoves.push(move)
          continue
        }
        const segLen = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
        const steps = Math.max(1, Math.ceil(segLen / sampleStep))
        const sampled: ToolpathPoint[] = []
        for (let i = 0; i <= steps; i += 1) {
          const t = i / steps
          const x = move.from.x + (move.to.x - move.from.x) * t
          const y = move.from.y + (move.to.y - move.from.y) * t
          const plannedZ = move.from.z + (move.to.z - move.from.z) * t
          const minZ = layerCutZ(x, y)
          sampled.push({ x, y, z: Number.isFinite(minZ) ? Math.max(plannedZ, minZ) : plannedZ })
        }
        const refined = refineSurfacePathAtCliffs(sampled, layerCutZ, pathCheckCell, false)
        for (let i = 1; i < refined.length; i += 1) {
          const from = refined[i - 1]
          const to = refined[i]
          const dz = to.z - from.z
          let feedScale = move.feedScale
          if (dz < -1e-9) {
            const len3d = Math.hypot(to.x - from.x, to.y - from.y, dz)
            const plungeScale = Math.min(1, feedRatio * (len3d / Math.abs(dz)))
            feedScale = feedScale === undefined ? plungeScale : Math.min(feedScale, plungeScale)
          }
          allMoves.push({
            kind: 'lead_in',
            from,
            to,
            ...(feedScale !== undefined ? { feedScale } : {}),
          })
        }
      }
      return endPoint
    }

    const cappedCells = new Map<number, { x: number; y: number; floorTargetZ: number }>()
    /** `uncutAt` says where to cut even though the stock grid shows nothing left. */
    const emitSurfacePolyline = (rawPts: Point[], closed: boolean, uncutAt?: (x: number, y: number, z: number) => boolean): void => {
      if (rawPts.length < (closed ? 3 : 2)) return
      const edgeCount = closed ? rawPts.length : rawPts.length - 1
      type Sample = { pt: ToolpathPoint; capZ: number; floorZ: number; targetZ: number; canFollow: boolean; cuts: boolean }
      const samples: Sample[] = []
      let hasCut = false
      for (let e = 0; e < edgeCount; e += 1) {
        const a = rawPts[e]
        const b = rawPts[(e + 1) % rawPts.length]
        const segLen = Math.hypot(b.x - a.x, b.y - a.y)
        const steps = Math.max(1, Math.ceil(segLen / sampleStep))
        const end = e === edgeCount - 1 && !closed ? steps : steps - 1
        for (let i = 0; i <= end; i += 1) {
          const t = i / steps
          const x = a.x + (b.x - a.x) * t
          const y = a.y + (b.y - a.y) * t
          const tZ = targetZAbove(x, y, level.z)
          if (!Number.isFinite(tZ)) {
            samples.push({ pt: { x, y, z: levelSafeZ }, capZ: Number.NEGATIVE_INFINITY, floorZ: Number.NaN, targetZ: Number.NEGATIVE_INFINITY, canFollow: false, cuts: false })
            continue
          }
          const capZ = stockCapTipZ(x, y)
          const floorTargetZ = Math.max(level.z, tZ)
          const z = Math.max(floorTargetZ, capZ - operation.stepdown)
          const canFollow = z <= cutCeiling + 1e-9
          const cuts = canFollow && (capZ - z >= minResidual || (uncutAt?.(x, y, z) ?? false))
          if (cuts) hasCut = true
          samples.push({ pt: { x, y, z }, capZ, floorZ: roughFloorAtPoint({ x, y }), targetZ: tZ, canFollow, cuts })
        }
      }
      if (samples.length < 2 || !hasCut) return

      const sameFloor = (a: Sample, b: Sample): boolean => (
        Number.isFinite(a.floorZ) && Number.isFinite(b.floorZ) && Math.abs(a.floorZ - b.floorZ) <= FLOOR_SPLIT_EPS
      )
      const edgeLen = (a: Sample, b: Sample): number => Math.hypot(b.pt.x - a.pt.x, b.pt.y - a.pt.y)

      const runs: Array<{ points: ToolpathPoint[]; closed: boolean }> = []
      let ordered: Sample[] | null = samples
      if (closed) {
        const n = samples.length
        let firstUnfollowable = -1
        let firstFloorBreak = -1
        for (let i = 0; i < n; i += 1) {
          if (!samples[i].canFollow && firstUnfollowable < 0) firstUnfollowable = i
          if (firstFloorBreak < 0 && !sameFloor(samples[(i + n - 1) % n], samples[i])) firstFloorBreak = i
        }
        let longGapStart = -1
        if (firstUnfollowable < 0 && firstFloorBreak < 0) {
          let firstCut = -1
          for (let i = 0; i < n; i += 1) {
            if (samples[i].cuts) { firstCut = i; break }
          }
          if (firstCut >= 0) {
            let idx = 0
            while (idx < n) {
              const sIdx = (firstCut + idx) % n
              if (samples[sIdx].cuts) { idx += 1; continue }
              const gapStart = sIdx
              let gapLen = edgeLen(samples[(sIdx + n - 1) % n], samples[sIdx])
              while (idx < n && !samples[(firstCut + idx) % n].cuts) {
                const cur = (firstCut + idx) % n
                const nxt = (cur + 1) % n
                gapLen += edgeLen(samples[cur], samples[nxt])
                idx += 1
              }
              if (gapLen > maxFinishedBridgeLength) {
                longGapStart = gapStart
                break
              }
            }
          }
        }
        if (firstUnfollowable < 0 && firstFloorBreak < 0 && longGapStart < 0) {
          runs.push({ points: samples.map((s) => s.pt), closed: true })
          ordered = null
        } else {
          const breakIdx = firstUnfollowable >= 0 ? firstUnfollowable : (firstFloorBreak >= 0 ? firstFloorBreak : longGapStart)
          ordered = [...samples.slice(breakIdx), ...samples.slice(0, breakIdx)]
        }
      }

      if (ordered !== null) {
        let currentRun: ToolpathPoint[] = []
        let pendingBridge: ToolpathPoint[] = []
        let pendingGapLen = 0
        let prevSample: Sample | null = null
        for (const s of ordered) {
          if (!s.canFollow || (prevSample !== null && !sameFloor(prevSample, s))) {
            if (currentRun.length >= 2) runs.push({ points: currentRun, closed: false })
            currentRun = []
            pendingBridge = []
            pendingGapLen = 0
            prevSample = s.canFollow ? s : null
            if (s.cuts) currentRun.push(s.pt)
            continue
          }
          if (s.cuts) {
            if (pendingBridge.length > 0) {
              if (currentRun.length > 0 && pendingGapLen + edgeLen(prevSample!, s) <= maxFinishedBridgeLength) {
                appendAll(currentRun, pendingBridge)
              } else {
                if (currentRun.length >= 2) runs.push({ points: currentRun, closed: false })
                currentRun = []
              }
              pendingBridge = []
              pendingGapLen = 0
            }
            currentRun.push(s.pt)
          } else if (currentRun.length > 0) {
            pendingGapLen += edgeLen(prevSample!, s)
            if (pendingGapLen > maxFinishedBridgeLength) {
              if (currentRun.length >= 2) runs.push({ points: currentRun, closed: false })
              currentRun = []
              pendingBridge = []
              pendingGapLen = 0
            } else {
              pendingBridge.push(s.pt)
            }
          }
          prevSample = s
        }
        if (currentRun.length >= 2) runs.push({ points: currentRun, closed: false })
      }

      for (const run of runs) {
        const refined = refineSurfacePathAtCliffs(run.points, layerCutZ, pathCheckCell, run.closed)
        const retainedRuns = retainedCheck === null
          ? [{ points: refined, closed: run.closed }]
          : retainedCheck.splitPolyline(refined, run.closed, (p) => p.z, (x, y, z) => ({ x, y, z }))
        const inStock = cutCeiling === Infinity
          ? retainedRuns
          : retainedRuns.flatMap((entry) => runsBelowStockTop(entry, cutCeiling))
        for (const piece of inStock) {
          if (piece.points.length < (piece.closed ? 3 : 2)) continue
          const count = piece.closed ? piece.points.length : piece.points.length - 1
          let pieceLen = 0
          for (let i = 0; i < count; i += 1) {
            const a = piece.points[i]
            const b = piece.points[(i + 1) % piece.points.length]
            pieceLen += Math.hypot(b.x - a.x, b.y - a.y)
          }
          const effectiveMinLen = isCleanupPass ? cellSize * 0.5 : minCutPieceLength
          if (pieceLen < effectiveMinLen) continue
          if (piece.closed && !isCleanupPass) {
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
            for (const pt of piece.points) {
              if (pt.x < minX) minX = pt.x
              if (pt.x > maxX) maxX = pt.x
              if (pt.y < minY) minY = pt.y
              if (pt.y > maxY) maxY = pt.y
            }
            if (Math.hypot(maxX - minX, maxY - minY) < minCutPieceLength) continue
          }
          let engagesStock = uncutAt !== undefined
          for (let i = 0; i < piece.points.length && !engagesStock; i += 1) {
            const pt = piece.points[i]
            if (stockCapTipZ(pt.x, pt.y) - pt.z >= AIR_SKIP_EPS) { engagesStock = true; break }
          }
          if (!engagesStock) {
            for (let i = 0; i < count; i += 1) {
              const a = piece.points[i]
              const b = piece.points[(i + 1) % piece.points.length]
              const mx = (a.x + b.x) * 0.5
              const my = (a.y + b.y) * 0.5
              const mz = (a.z + b.z) * 0.5
              if (stockCapTipZ(mx, my) - mz >= AIR_SKIP_EPS) { engagesStock = true; break }
            }
          }
          if (!engagesStock) continue
          for (const pt of piece.points) {
            const capZ = stockCapTipZ(pt.x, pt.y)
            if (!(pt.z < capZ - AIR_SKIP_EPS && pt.z > level.z + minResidual && pt.z <= capZ - operation.stepdown + minResidual)) continue
            const tZ = targetZAbove(pt.x, pt.y, level.z)
            if (!Number.isFinite(tZ)) continue
            const floorTargetZ = Math.max(level.z, tZ)
            if (pt.z > floorTargetZ + minResidual) {
              const col = Math.max(0, Math.min(width - 1, Math.floor((pt.x - originX) / cellSize)))
              const row = Math.max(0, Math.min(height - 1, Math.floor((pt.y - originY) / cellSize)))
              const cellIdx = row * width + col
              const prev = cappedCells.get(cellIdx)
              if (!prev || floorTargetZ < prev.floorTargetZ) {
                cappedCells.set(cellIdx, { x: pt.x, y: pt.y, floorTargetZ })
              }
            }
          }
          const entry = piece.points[0]
          if (currentPosition && currentPosition.z < levelSafeZ && Math.abs(entry.z - currentPosition.z) <= maxLinkZStep) {
            const rawLifted = liftedLink(currentPosition, entry)
            if (rawLifted) {
              const refinedLink = refineSurfacePathAtCliffs(rawLifted, layerCutZ, pathCheckCell, false)
              let linkSafe = true
              for (let i = 1; i < refinedLink.length; i += 1) {
                const a = refinedLink[i - 1]
                const b = refinedLink[i]
                if (Math.abs(b.z - a.z) > operation.stepdown) { linkSafe = false; break }
                const mx = (a.x + b.x) * 0.5
                const my = (a.y + b.y) * 0.5
                const mz = (a.z + b.z) * 0.5
                const req = layerCutZ(mx, my)
                if (Number.isFinite(req) && mz < req - AIR_SKIP_EPS) { linkSafe = false; break }
              }
              if (linkSafe) {
                appendAll(allMoves, liftedLinkMoves(refinedLink))
                currentPosition = refinedLink[refinedLink.length - 1]
              }
            }
          }
          if (currentPosition && currentPosition.z < levelSafeZ
            && retainedCheck !== null && !retainedCheck.segmentIsClear(currentPosition, entry)) {
            currentPosition = retractToSafe(allMoves, currentPosition, levelSafeZ)
          }
          currentPosition = transitionToSurfaceEntry(entry)
          const cliffJumpZ = Math.max(cellSize * 0.5, operation.stepdown * 0.25)
          for (let i = 0; i < count; i += 1) {
            const from = piece.points[i]
            const to = piece.points[(i + 1) % piece.points.length]
            const dz = to.z - from.z
            const xyLen = Math.hypot(to.x - from.x, to.y - from.y)
            if (Math.abs(dz) > cliffJumpZ && xyLen > 1e-6) {
              if (dz > 0) {
                const top: ToolpathPoint = { x: from.x, y: from.y, z: to.z }
                allMoves.push({ kind: 'cut', from, to: top })
                allMoves.push({ kind: 'cut', from: top, to })
              } else {
                const corner: ToolpathPoint = { x: to.x, y: to.y, z: from.z }
                allMoves.push({ kind: 'cut', from, to: corner })
                allMoves.push({ kind: 'plunge', from: corner, to })
              }
            } else if (dz < -1e-9 && xyLen <= VERTICAL_MOVE_XY_EPS) {
              allMoves.push({ kind: 'plunge', from, to })
            } else {
              allMoves.push({ kind: 'cut', from, to })
            }
          }
          currentPosition = piece.closed ? piece.points[0] : piece.points[piece.points.length - 1]
        }
      }
    }

    // Before the lanes are cut, because what they leave along a wall can be too thin for the grid to show.
    const unfinishedLedges = (ledgesByLevel[levels.indexOf(level) - 1] ?? []).filter(
      (ledge) => [ledge.outer, ...ledge.islands].some(loopHasUncutStock),
    )
    const startGrid: HeightMap | null = coverage.rasterSegments && (flatPaths.length > 0 || unfinishedLedges.length > 0)
      ? { ...layerStockGrid, data: capStockData.slice() }
      : null

    if (coverage.rasterSegments) {
      const boundaryContours = orderClosedContoursGreedy(
        applyContourDirection(buildContourLoops(activeRegions), resolved.direction),
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )
      for (const contour of boundaryContours) {
        const rotated = rotateContourToNearestEntry(contour, currentPosition)
        emitSurfacePolyline(rotated, true)
      }
      const segments = orderOpenSegmentsGreedy(
        buildPocketParallelSegments(activeRegions, resolved.effectiveStepover, operation.pocketAngle),
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )
      for (const segment of segments) {
        emitSurfacePolyline(segment, false)
      }
    } else {
      for (const region of activeRegions) {
        const tree = buildOffsetRegionTree(region, resolved.effectiveStepover, project.meta.units, islandJoinType)
        const contours: Array<{ points: Point[]; anchor: Point; depth: number }> = []
        collectOffsetTreeContours(tree, resolved.direction, smoothRadius, tool.radius, 0, contours)
        for (const item of contours) {
          // Offsetting leaves far more points than a ring's shape needs, and each is
          // looked up in the model. The outermost ring runs along walls and stays exact.
          const ring = item.depth > 0
            ? openRing(simplifyClosedRing(item.points, supportRadiusTol).points)
            : item.points
          emitSurfacePolyline(rotateContourToNearestEntry(ring, currentPosition), true)
        }
      }
    }

    if (allMoves.length > layerStartIndex) {
      applyToolpathToSurfaceStockMap(stockMap, tool, allMoves.slice(layerStartIndex), stockFloor)
      layerStockGrid = buildCapStockGrid()
    }

    // Second pass over active flat-floor wall-foot contours so any lane arc
    // merged into the 3D model region is cut after Step 1 clears open stock.
    // A ledge whose floor lies between this level and the one above has no region
    // here, and the grid's rounded edge keeps the lanes off its walls. Trace its
    // outline from the level above where stock is left along it (#1555).
    if (flatPaths.length > 0 || unfinishedLedges.length > 0) {
      const wallStartIndex = allMoves.length
      const flatRegions = orderRegionsGreedy(
        polyTreeToRegions(executeDifference(flatPaths, []), [], []),
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )
      const ledgePaths = intersectClipperPaths(regionAreas(unfinishedLedges), envelopePaths)
      const ledgeRegions = polyTreeToRegions(executeDifference(ledgePaths, []), [], [])
      const wallContours = orderClosedContoursGreedy(
        applyContourDirection(buildContourLoops([...flatRegions, ...ledgeRegions]), resolved.direction),
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )
      // Lanes run around an outline read off the grid, up to a cell away from this
      // exact one. The strip between them hides in cells that count as wall, so a
      // wall is done only where a cut has followed it (#1555).
      const followed = startGrid && cutsNear(allMoves.slice(layerStartIndex), cellSize)
      const uncutAt = startGrid && followed
        ? (x: number, y: number, z: number): boolean => (
          !followed(x, y, z + minResidual, cellSize * 0.1)
          && safeToolTipZAt(x, y, startGrid, stockProbeTool) - z >= minResidual
        )
        : undefined
      for (const contour of wallContours) {
        const rotated = rotateContourToNearestEntry(contour, currentPosition)
        emitSurfacePolyline(rotated, true, uncutAt)
      }
      if (allMoves.length > wallStartIndex) {
        applyToolpathToSurfaceStockMap(stockMap, tool, allMoves.slice(wallStartIndex), stockFloor)
        layerStockGrid = buildCapStockGrid()
      }
    }

    if (allMoves.length === layerStartIndex) return { emitted: false, remainingCappedStock: 0 }
    allStepLevels.add(level.z)
    applyLevelFeed(
      allMoves,
      layerStartIndex,
      operation,
      slotScale,
      slotDistance,
      ownTrailTolerance,
      tool.diameter,
      resolved.effectiveStepover,
      telemetry,
    )
    const cutFeed = operation.feed || tool.defaultFeed
    const plungeFeed = operation.plungeFeed || tool.defaultPlungeFeed
    const feedRatio = cutFeed > 0 && plungeFeed > 0 ? plungeFeed / cutFeed : 1
    for (let mi = layerStartIndex; mi < allMoves.length; mi += 1) {
      const m = allMoves[mi]
      if (m.kind !== 'cut' && m.kind !== 'lead_in') continue
      const dz = m.to.z - m.from.z
      if (!(dz < -1e-9)) continue
      const xyLen = Math.hypot(m.to.x - m.from.x, m.to.y - m.from.y)
      if (xyLen <= VERTICAL_MOVE_XY_EPS) {
        allMoves[mi] = {
          kind: 'plunge',
          from: m.from,
          to: m.to,
          ...(m.source !== undefined ? { source: m.source } : {}),
        }
      } else if (feedRatio < 1) {
        const len3d = Math.hypot(xyLen, dz)
        const plungeScale = Math.min(1, feedRatio * (len3d / Math.abs(dz)))
        if (plungeScale < (m.feedScale ?? 1)) {
          allMoves[mi] = { ...m, feedScale: plungeScale }
        }
      }
    }
    let remainingCappedStock = 0
    const nextPending: Point[] = []
    if (cappedCells.size > 0) {
      const postStockGrid = buildCapStockGrid()
      for (const sample of cappedCells.values()) {
        const postCapZ = sampleCapGridZ(postStockGrid, sample.x, sample.y)
        const resid = postCapZ - sample.floorTargetZ
        if (resid > minResidual) nextPending.push({ x: sample.x, y: sample.y })
        if (resid > remainingCappedStock) remainingCappedStock = resid
      }
      if (remainingCappedStock <= minResidual) remainingCappedStock = 0
    }
    pendingCappedPoints = nextPending
    return { emitted: true, remainingCappedStock }
  }

  let remainingCappedStock = 0
  for (const level of levels) {
    const res = runLayer(level, false)
    if (level === deepestLevel) remainingCappedStock = res.remainingCappedStock
  }
  const maxCleanupPasses = options.maxCleanupPasses !== undefined
    ? Math.max(0, Math.floor(options.maxCleanupPasses))
    : Math.max(
        MIN_CLEANUP_PASSES,
        Math.ceil(Math.max(0, stockTop - deepestLevel.z) / operation.stepdown) + 4,
      )
  const subCellCleanupTol = Math.max(minResidual * 4, cellSize * 0.25)
  let cleanupPassesRun = 0
  for (let extra = 0; extra < maxCleanupPasses && remainingCappedStock > 0; extra += 1) {
    const prevStock = stockMap.stockZ.slice()
    const res = runLayer(deepestLevel, true)
    if (!res.emitted) {
      if (remainingCappedStock <= subCellCleanupTol) remainingCappedStock = 0
      break
    }
    cleanupPassesRun += 1
    if (res.remainingCappedStock <= 0) {
      remainingCappedStock = 0
      break
    }
    let maxStockDrop = 0
    for (let i = 0; i < prevStock.length; i += 1) {
      const drop = prevStock[i] - stockMap.stockZ[i]
      if (drop > maxStockDrop) maxStockDrop = drop
    }
    const stalled = maxStockDrop <= CLEANUP_CONVERGENCE_EPS
    remainingCappedStock = res.remainingCappedStock
    if (stalled) break
  }
  if (remainingCappedStock > 0) {
    appendUniqueWarning(warnings, {
      code: 'surface3dFollowCleanupIncomplete',
      params: {
        passes: cleanupPassesRun,
        remaining: formatLength(remainingCappedStock, project.meta.units),
        units: project.meta.units === 'inch' ? 'in' : 'mm',
      },
    })
  }

  if (shankClearanceHit) appendUniqueWarning(warnings, { code: 'taperedBallShankClearance' })
  if (currentPosition && (currentPosition as ToolpathPoint).z !== resolved.safeZ) {
    retractToSafe(allMoves, currentPosition, resolved.safeZ)
  }

  let bounds: ToolpathBounds | null = null
  for (const move of allMoves) {
    bounds = updateBounds(bounds, move.from)
    bounds = updateBounds(bounds, move.to)
  }
  return {
    operationId: resolved.operationId,
    moves: allMoves,
    warnings,
    bounds,
    stepLevels: [...allStepLevels].sort((a, b) => b - a),
    ...(!options.sharedTelemetry && telemetry ? { engagementTelemetry: telemetry.toTelemetry() } : {}),
  }
}
