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
 * over the model surface (Parallel lines ride up and over the model; Offset and
 * Seeded offset rings climb its side like a waterline within the layer).
 *
 * Every cut is capped against the highest remaining stock under the entire
 * cutter footprint (never exceeding `stepdown` on slopes), and every polyline
 * is sampled at `<= cellSize` and refined at cliffs against exact cutter
 * support so ridges between cells are never nicked.
 */

import ClipperLib from 'clipper-lib'
import { effectiveToolTipRadius, taperedBallGeometry } from '../../taperedBallGeometry'
import { isBarStock } from '../../types/barStock'
import type { Operation, Point, Project } from '../../types/project'
import { formatLength } from '../../utils/units'
import { appendAll } from './appendAll'
import { barEntryStartZ } from './barSection'
import { expandedClampBounds } from './clamps'
import { createEntryPolicy, isTrochoidalOperation, withEntryHandoffFeedScale, withEntryStartZ } from './entry'
import { EngagementTelemetryAccumulator, nominalEngagement } from './engagement'
import { prepareSurfaceDomainAndSupport } from './finishSurface'
import { queryHeightMapTopZ, safeToolTipZAt, smoothToolTipZAt, type HeightMap } from './finishSurfaceParallel'
import { createSurfaceDomainLinkCheck } from './finishSurfaceSlope'
import { applyContourDirection, DEFAULT_CLIPPER_SCALE, getOperationClearance, toClipperPath } from './geometry'
import { buildLiftedLink, liftedLinkMoves } from './liftedLink'
import { differenceClipperPaths, intersectClipperPaths, safeSubtractBottomZAtPoint, unionClipperPathsEvenOdd } from './modelProtection'
import { cornerSmoothingRadius, planContourSmoothing } from './offsetSmoothing'
import {
  SLOT_FEED_ADJACENCY_FACTOR,
  SLOT_FEED_ENGAGEMENT_FACTOR,
  SLOT_FEED_OWN_TRAIL_FACTOR,
  applyLevelFeed,
  buildContourLoops,
  buildOffsetRegionTree,
  buildPocketParallelSegments,
  contourStartPoint,
  engagementRadialDepth,
  executeDifference,
  orderClosedContoursGreedy,
  orderOpenSegmentsGreedy,
  orderRegionsGreedy,
  polyTreeToRegions,
  resolveSlotFeedScale,
  retractToSafe,
  rotateContourToNearestEntry,
  toClosedCutMoves,
  transitionToCutEntry,
  updateBounds,
  type OffsetRegionNode,
} from './pocket'
import { areaCoverage, effectivePocketPattern } from './pocketPatterns'
import { planSeedCircles, seedCircleContours, seedStartRadius } from './seedClearing'
import { refineSurfacePathAtCliffs, runsBelowStockTop } from './surfacePathCliffs'
import { resolve3DSurfaceStepdown } from './surfaceStepdown3d'
import { applyToolpathToSurfaceStockMap, buildSurfaceInProcessStockMap, type SurfaceStockSourcePass } from './surfaceStockMap'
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

/**
 * True when `operation` uses the surface-following 3D roughing generator
 * (`rough_surface`, non-trochoidal, with `followModelSurface: true`).
 */
export function isFollowSurfaceRough(operation: Operation): boolean {
  return operation.kind === 'rough_surface'
    && !isTrochoidalOperation(operation)
    && (operation.followModelSurface ?? false)
}

/**
 * Inflate a cutter horizontally by `radialLeave` for drop-cutter / exact-support
 * queries so steep walls retain `>= radialLeave` stock while horizontal floors
 * remain governed by `axialLeave`. Keep the uninflated cutter for stock sweeps.
 */
export function inflateToolForRadialLeave(tool: NormalizedTool, radialLeave: number): NormalizedTool {
  if (!(radialLeave > 1e-9)) return tool
  const diameter = tool.diameter + 2 * radialLeave
  const radius = tool.radius + radialLeave
  if (tool.type === 'tapered_ball_endmill' && tool.taperedBall) {
    const tb = tool.taperedBall
    const profile = taperedBallGeometry({
      type: 'tapered_ball_endmill',
      diameter,
      tipRadius: tb.tipRadius + radialLeave,
      taperAngle: tb.taperAngle,
      cuttingLength: tb.cuttingLength,
    })
    if (profile) return { ...tool, diameter, radius, taperedBall: profile }
  }
  return { ...tool, diameter, radius }
}

function interpolateCrossing(a: Point, b: Point, va: number, vb: number, level: number): Point {
  if (!Number.isFinite(va) || !Number.isFinite(vb)) {
    return { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 }
  }
  const span = vb - va
  const raw = Math.abs(span) <= 1e-12 ? 0.5 : (level - va) / span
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

function collectOffsetTreeContours(
  node: OffsetRegionNode,
  direction: Operation['cutDirection'],
  smoothRadius: number | undefined,
  depth: number,
  out: Array<{ points: Point[]; anchor: Point }>,
): void {
  const dir = direction ?? 'conventional'
  if (node.region.outer.length >= 3) {
    const directed = applyContourDirection([node.region.outer], dir)[0]
    const contour = smoothRadius && depth > 0
      ? planContourSmoothing(directed, smoothRadius, { broadCorners: true }).points
      : directed
    if (contour.length >= 3) out.push({ points: contour, anchor: contour[0] })
  }
  for (const island of applyContourDirection(node.region.islands.filter((i) => i.length >= 3), dir)) {
    out.push({ points: island, anchor: island[0] })
  }
  for (const child of node.children) {
    collectOffsetTreeContours(child, dir, smoothRadius, depth + 1, out)
  }
}

export interface RoughSurfaceFollowOptions {
  readonly restClipperPaths?: ClipperPath[]
  readonly priorPasses?: readonly SurfaceStockSourcePass[]
  readonly sharedTelemetry?: EngagementTelemetryAccumulator | null
  readonly maxCleanupPasses?: number
}

/**
 * Generate a surface-following 3D roughing toolpath for `Parallel`, `Offset`,
 * or `Seeded offset`. Existing flat-layer callers never reach this module.
 */
export function generateRoughSurfaceFollowToolpath(
  project: Project,
  operation: Operation,
  options: RoughSurfaceFollowOptions = {},
): PocketToolpathResult {
  const resolvedResult = resolve3DSurfaceStepdown(project, operation, {
    operationLabel: 'Rough surface',
    includeEnvelopeRegions: true,
  })
  if (!resolvedResult.ok) return resolvedResult.result
  const { resolved } = resolvedResult
  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  const roughCellCap = project.meta.units === 'inch' ? 0.02 : 0.5
  const prepared = prepareSurfaceDomainAndSupport(project, operation, {
    missingTargetCode: 'surface3dNotMesh',
    noMeshCode: 'surface3dNotMesh',
    noDepthCode: 'surface3dNoDepthInPocket',
    radialLeave,
    transformSupportTool: inflateToolForRadialLeave,
    buildDomainAndSupport: true,
    boundsPadding: 2 * resolved.tool.radius + radialLeave,
    requestedCellSize: (t, op) => {
      const tipR = effectiveToolTipRadius(t)
      const sp = Math.max(op.stepover * (2 * tipR), 1e-3)
      return Math.max(1e-6, Math.min(tipR / 3, sp * 0.5, roughCellCap))
    },
  })
  if (!prepared.ok) return prepared.result

  const {
    tool, supportTool, modelTopZ, stockFloor, axialLeave, effectiveBottom,
    cutCeiling, relatedSubtracts, minCutZAtPoint, retainedCheck,
    heightMap, support,
  } = prepared.data
  const warnings = [...resolved.warnings]
  for (const w of prepared.data.warnings) appendUniqueWarning(warnings, w)
  if (!heightMap) {
    return { operationId: resolved.operationId, moves: [], warnings, bounds: null, stepLevels: [] }
  }

  const coverage = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern))
  const smoothRadius = cornerSmoothingRadius(operation.roundOutsideCorners, tool.radius, resolved.effectiveStepover)
  const islandJoinType = operation.roundOutsideCorners ? ClipperLib.JoinType.jtRound : ClipperLib.JoinType.jtMiter
  const seedStart = coverage.seedCircles ? seedStartRadius(operation, tool.radius) : 0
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

  let shankClearanceHit = false
  const shankTracker = tool.taperedBall ? { hit: false } : undefined
  const targetAllowanceZ = (x: number, y: number): number => {
    const floor = roughFloorAtPoint({ x, y })
    const topZ = queryHeightMapTopZ(heightMap, x, y)
    if (shankTracker) shankTracker.hit = false
    const mapped = smoothToolTipZAt(x, y, heightMap, supportTool, shankTracker)
    const dropped = support ? support.tipZAt(x, y, mapped) : mapped
    const surfaceZ = Math.max(topZ ?? Number.NEGATIVE_INFINITY, dropped)
    if (!Number.isFinite(surfaceZ)) {
      return floor > cutCeiling + 1e-9 ? Number.NEGATIVE_INFINITY : floor
    }
    if (shankTracker && (support?.lastTipHitShank?.() || (shankTracker.hit && dropped === mapped))) {
      shankClearanceHit = true
    }
    const clamped = Math.max(surfaceZ + axialLeave, floor)
    return clamped > cutCeiling + 1e-9 ? Number.NEGATIVE_INFINITY : clamped
  }

  const { width, height, originX, originY, cellSize } = heightMap
  const targetZGrid = new Float32Array(width * height)
  for (let row = 0; row < height; row += 1) {
    const cy = originY + (row + 0.5) * cellSize
    const rowBase = row * width
    for (let col = 0; col < width; col += 1) {
      targetZGrid[rowBase + col] = targetAllowanceZ(originX + (col + 0.5) * cellSize, cy)
    }
  }

  const stockTop = !isBarStock(project.stock) && project.stock.thickness > 0
    ? Math.max(modelTopZ, project.stock.thickness)
    : modelTopZ
  const stockMap = buildSurfaceInProcessStockMap({
    heightMap,
    initialStockZ: Math.min(cutCeiling, stockTop),
    passes: options.priorPasses ?? [],
    stockFloorZ: Number.isFinite(stockFloor) ? stockFloor : Number.NEGATIVE_INFINITY,
  })

  // Use the exact cutter footprint for stock capping so a wide flat rim cannot
  // clip an adjacent taller stock cell by sub-micron rounding on links or turns.
  const stockProbeTool: NormalizedTool = tool

  const minFloor = project.meta.units === 'inch' ? MIN_RESIDUAL_MM / 25.4 : MIN_RESIDUAL_MM
  const minResidual = Math.max(AIR_SKIP_EPS, Math.min(minFloor, 0.1 * operation.stepdown))
  const residualField = new Float32Array(width * height)
  const sampleStep = cellSize
  const linkSpacing = cellSize * 0.5
  const linkMaxDistance = resolved.effectiveStepover * 2

  const allMoves: ToolpathMove[] = []
  const allStepLevels = new Set<number>()
  let currentPosition: ToolpathPoint | null = null

  const levels = resolved.levels
  if (levels.length === 0) {
    return { operationId: resolved.operationId, moves: [], warnings, bounds: null, stepLevels: [] }
  }

  const deepestLevel = levels[levels.length - 1]
  const expandedClamps = expandedClampBounds(project, tool.radius)
  const clampMargin = 1e-4
  const runLayer = (level: typeof deepestLevel): { emitted: boolean; remainingCappedStock: number } => {
    let envelopePaths = level.envelopeInsetPaths ?? []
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

    // Fresh HeightMap wrapper per layer so `tileMaxCache` (WeakMap<HeightMap>)
    // never serves stale max-Z summaries after in-place `stockZ` updates.
    const layerStockGrid: HeightMap = { data: stockMap.stockZ, width, height, originX, originY, cellSize }
    const stockCapTipZ = (x: number, y: number): number => {
      const centerStock = stockMap.sampleStockZ(x, y)
      if (!(stockProbeTool.radius > 0)) return centerStock
      const footprintMax = safeToolTipZAt(x, y, layerStockGrid, stockProbeTool)
      return Number.isFinite(footprintMax) ? Math.max(centerStock, footprintMax) : centerStock
    }

    let maxResid = 0
    for (let i = 0; i < width * height; i += 1) {
      const tZ = targetZGrid[i]
      if (!Number.isFinite(tZ)) {
        residualField[i] = Number.NEGATIVE_INFINITY
        continue
      }
      const r = stockMap.stockZ[i] - Math.max(level.z, tZ)
      residualField[i] = r
      if (r > maxResid) maxResid = r
    }
    if (maxResid < minResidual) return { emitted: false, remainingCappedStock: 0 }

    let activePaths = extractSuperlevelClipperPaths(residualField, width, height, originX, originY, cellSize, minResidual)
    if (activePaths.length === 0) return { emitted: false, remainingCappedStock: 0 }
    activePaths = intersectClipperPaths(activePaths, envelopePaths)
    if (options.restClipperPaths) {
      if (options.restClipperPaths.length === 0) return { emitted: false, remainingCappedStock: 0 }
      activePaths = intersectClipperPaths(activePaths, options.restClipperPaths)
    }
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
      const targetZ = targetAllowanceZ(x, y)
      if (!Number.isFinite(targetZ)) return Number.NEGATIVE_INFINITY
      const capZ = stockCapTipZ(x, y)
      return Math.max(level.z, targetZ, capZ - operation.stepdown)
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
    const maxLinkZStep = Math.max(AIR_SKIP_EPS, operation.stepdown * 0.5)
    const straightLinkCheck = (from: ToolpathPoint, to: ToolpathPoint): boolean => {
      if (Math.abs(to.z - from.z) > maxLinkZStep) return false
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
        const refined = refineSurfacePathAtCliffs(sampled, layerCutZ, cellSize, false)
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
    const emitSurfacePolyline = (rawPts: Point[], closed: boolean): void => {
      if (rawPts.length < (closed ? 3 : 2)) return
      const edgeCount = closed ? rawPts.length : rawPts.length - 1
      const samples: Array<{ pt: ToolpathPoint; capZ: number; floorZ: number; targetZ: number; active: boolean }> = []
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
          const tZ = targetAllowanceZ(x, y)
          if (!Number.isFinite(tZ)) {
            samples.push({ pt: { x, y, z: levelSafeZ }, capZ: Number.NEGATIVE_INFINITY, floorZ: Number.NaN, targetZ: Number.NEGATIVE_INFINITY, active: false })
            continue
          }
          const capZ = stockCapTipZ(x, y)
          const floorTargetZ = Math.max(level.z, tZ)
          const z = Math.max(floorTargetZ, capZ - operation.stepdown)
          const active = z < capZ - AIR_SKIP_EPS
          if (active && z > floorTargetZ + minResidual) {
            const col = Math.max(0, Math.min(width - 1, Math.floor((x - originX) / cellSize)))
            const row = Math.max(0, Math.min(height - 1, Math.floor((y - originY) / cellSize)))
            const cellIdx = row * width + col
            const prev = cappedCells.get(cellIdx)
            if (!prev || floorTargetZ < prev.floorTargetZ) {
              cappedCells.set(cellIdx, { x, y, floorTargetZ })
            }
          }
          samples.push({ pt: { x, y, z }, capZ, floorZ: roughFloorAtPoint({ x, y }), targetZ: tZ, active })
        }
      }
      if (samples.length < 2) return

      const runs: ToolpathPoint[][] = []
      let currentRun: ToolpathPoint[] = []
      let prevFloor = Number.NaN
      for (let i = 0; i < samples.length; i += 1) {
        const s = samples[i]
        if (!s.active) {
          if (currentRun.length >= 2) runs.push(currentRun)
          currentRun = []
          prevFloor = Number.NaN
          continue
        }
        if (Number.isFinite(prevFloor) && Math.abs(s.floorZ - prevFloor) > FLOOR_SPLIT_EPS) {
          if (currentRun.length >= 2) runs.push(currentRun)
          currentRun = []
        }
        prevFloor = s.floorZ
        currentRun.push(s.pt)
      }
      if (currentRun.length >= 2) runs.push(currentRun)

      // Stitch wrap-around active run on closed rings so there is no artificial lift seam.
      const wholeClosed = closed && runs.length === 1 && samples.every((s) => s.active)
        && Number.isFinite(samples[0].floorZ)
        && Math.abs(samples[0].floorZ - samples[samples.length - 1].floorZ) <= FLOOR_SPLIT_EPS
      if (!wholeClosed && closed && runs.length >= 2 && samples[0].active && samples[samples.length - 1].active
        && Math.abs(samples[0].floorZ - samples[samples.length - 1].floorZ) <= FLOOR_SPLIT_EPS) {
        const tail = runs.pop()!
        runs[0] = [...tail, ...runs[0]]
      }

      for (const run of runs) {
        const refined = refineSurfacePathAtCliffs(run, layerCutZ, cellSize, wholeClosed)
        const retainedRuns = retainedCheck === null
          ? [{ points: refined, closed: wholeClosed }]
          : retainedCheck.splitPolyline(refined, wholeClosed, (p) => p.z, (x, y, z) => ({ x, y, z }))
        const inStock = cutCeiling === Infinity
          ? retainedRuns
          : retainedRuns.flatMap((entry) => runsBelowStockTop(entry, cutCeiling))
        for (const piece of inStock) {
          if (piece.points.length < (piece.closed ? 3 : 2)) continue
          const entry = piece.points[0]
          if (currentPosition && currentPosition.z < levelSafeZ && Math.abs(entry.z - currentPosition.z) <= maxLinkZStep) {
            const rawLifted = liftedLink(currentPosition, entry)
            if (rawLifted) {
              const refinedLink = refineSurfacePathAtCliffs(rawLifted, layerCutZ, cellSize, false)
              let linkSafe = true
              for (let i = 1; i < refinedLink.length; i += 1) {
                const a = refinedLink[i - 1]
                const b = refinedLink[i]
                if (Math.abs(b.z - a.z) > maxLinkZStep) { linkSafe = false; break }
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
          const count = piece.closed ? piece.points.length : piece.points.length - 1
          const cliffJumpZ = Math.max(cellSize * 0.5, operation.stepdown * 0.25)
          for (let i = 0; i < count; i += 1) {
            const from = piece.points[i]
            const to = piece.points[(i + 1) % piece.points.length]
            const dz = to.z - from.z
            if (Math.abs(dz) > cliffJumpZ && Math.hypot(to.x - from.x, to.y - from.y) > 1e-6) {
              if (dz > 0) {
                const top: ToolpathPoint = { x: from.x, y: from.y, z: to.z }
                allMoves.push({ kind: 'cut', from, to: top })
                allMoves.push({ kind: 'cut', from: top, to })
              } else {
                const corner: ToolpathPoint = { x: to.x, y: to.y, z: from.z }
                allMoves.push({ kind: 'cut', from, to: corner })
                allMoves.push({ kind: 'cut', from: corner, to })
              }
            } else {
              allMoves.push({ kind: 'cut', from, to })
            }
          }
          currentPosition = piece.closed ? piece.points[0] : piece.points[piece.points.length - 1]
        }
      }
    }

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
        let ringRegion: ResolvedPocketRegion = region
        if (coverage.seedCircles && seedStart > 0 && level.insetRegions.length > 0) {
          const flatOuterAndHoles = differenceClipperPaths(
            level.insetRegions.map((r) => toClipperPath(r.outer)),
            level.insetRegions.flatMap((r) => r.islands.map((island) => toClipperPath(island))),
          )
          const seedBasePaths = intersectClipperPaths(activePaths, flatOuterAndHoles)
          const seedRegions = seedBasePaths.length > 0
            ? polyTreeToRegions(executeDifference(seedBasePaths, []), [], [])
            : []
          const plans = seedRegions.flatMap((sr) =>
            planSeedCircles(sr, seedStart, resolved.effectiveStepover, tool.diameter, radialLeave))
          if (plans.length > 0) {
            for (const plan of plans) {
              currentPosition = retractToSafe(allMoves, currentPosition, levelSafeZ)
              const circles = applyContourDirection(
                seedCircleContours(plan, resolved.effectiveStepover),
                resolved.direction,
              )
              let prevEnd: ToolpathPoint | null = null
              for (const baseCircle of circles) {
                const circle = rotateContourToNearestEntry(baseCircle, prevEnd ?? currentPosition)
                currentPosition = transitionToCutEntry(
                  allMoves,
                  currentPosition,
                  contourStartPoint(circle, level.z),
                  levelSafeZ,
                  linkMaxDistance,
                  undefined,
                  layerEntryPolicy,
                )
                const circleMoves = toClosedCutMoves(circle, level.z)
                appendAll(allMoves, circleMoves)
                currentPosition = circleMoves.at(-1)?.to ?? currentPosition
                prevEnd = currentPosition
              }
            }
            ringRegion = { ...region, islands: [...region.islands, ...plans.map((p) => p.island)] }
          }
        }
        const tree = buildOffsetRegionTree(ringRegion, resolved.effectiveStepover, project.meta.units, islandJoinType)
        const contours: Array<{ points: Point[]; anchor: Point }> = []
        collectOffsetTreeContours(tree, resolved.direction, smoothRadius, 0, contours)
        for (const item of contours) {
          const rotated = rotateContourToNearestEntry(item.points, currentPosition)
          emitSurfacePolyline(rotated, true)
        }
      }
    }

    const levelMoves = allMoves.slice(layerStartIndex)
    if (levelMoves.length === 0) return { emitted: false, remainingCappedStock: 0 }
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
    applyToolpathToSurfaceStockMap(stockMap, tool, allMoves.slice(layerStartIndex), stockFloor)
    let remainingCappedStock = 0
    if (cappedCells.size > 0) {
      const postStockGrid: HeightMap = { data: stockMap.stockZ, width, height, originX, originY, cellSize }
      for (const sample of cappedCells.values()) {
        const centerZ = stockMap.sampleStockZ(sample.x, sample.y)
        const footprintMax = stockProbeTool.radius > 0
          ? safeToolTipZAt(sample.x, sample.y, postStockGrid, stockProbeTool)
          : centerZ
        const postCapZ = Number.isFinite(footprintMax) ? Math.max(centerZ, footprintMax) : centerZ
        const resid = postCapZ - sample.floorTargetZ
        if (resid > remainingCappedStock) remainingCappedStock = resid
      }
      if (remainingCappedStock <= minResidual) remainingCappedStock = 0
    }
    return { emitted: true, remainingCappedStock }
  }

  let remainingCappedStock = 0
  for (const level of levels) {
    const res = runLayer(level)
    if (level === deepestLevel) remainingCappedStock = res.remainingCappedStock
  }
  const maxCleanupPasses = options.maxCleanupPasses !== undefined
    ? Math.max(0, Math.floor(options.maxCleanupPasses))
    : Math.max(
        MIN_CLEANUP_PASSES,
        Math.ceil(Math.max(0, stockTop - deepestLevel.z) / operation.stepdown) + 4,
      )
  let cleanupPassesRun = 0
  for (let extra = 0; extra < maxCleanupPasses && remainingCappedStock > 0; extra += 1) {
    const res = runLayer(deepestLevel)
    if (!res.emitted) break
    cleanupPassesRun += 1
    if (res.remainingCappedStock <= 0) {
      remainingCappedStock = 0
      break
    }
    const stalled = remainingCappedStock - res.remainingCappedStock <= CLEANUP_CONVERGENCE_EPS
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
