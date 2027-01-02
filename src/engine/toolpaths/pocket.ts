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

import { findOperationTool } from '../../toolPolicy'
import type { LinkedRestDomain } from './linkedRest'
import ClipperLib from 'clipper-lib'
import { createCurveClipper, offsetPathsWithCurves, sampledCutMove } from './curveChordEvidence'
import type { ToolpathWarning } from './warningCodes'
import { appendUniqueWarning } from './warningDedup'
import { addOpenSubject, openPathsFromPolyTree } from '../clipperOpenPaths'
import { loadSTLTransformedGeometry } from '../csg'
import { isTrochoidalPocket } from '../../types/project'
import type { CutDirection, Operation, Point, Project } from '../../types/project'
import type { Units } from '../../utils/units'
import {
  createEntryPolicy,
  findLargestClearanceCircle,
  helixAngularDirection,
  isEntryHandoffMove,
  synthesizeEntry,
  withEntryHandoffFeedScale,
  withEntryRampPath,
  withEntryStartZ,
  type EntryPolicy,
} from './entry'
import type {
  ClipperPath,
  PocketToolpathResult,
  ResolvedPocketBand,
  ResolvedPocketResult,
  ResolvedPocketRegion,
  ToolpathBounds,
  ToolpathMove,
  ToolpathPoint,
} from './types'
import {
  DEFAULT_CLIPPER_SCALE,
  roundJoinArcTolerance,
  applyContourDirection,
  applyContourDirectionBySide,
  cutterProfileToolError,
  checkMaxCutDepthWarning,
  fromClipperPath,
  getOperationClearance,
  getOperationSafeZ,
  isClockwise,
  normalizeWinding,
  normalizeToolForProject,
  oppositeDirection,
  resolveFeatureZSpan,
  toClipperPath,
  xyDistanceSquared,
  samePointXY,
} from './geometry'
import {
  collectReliefCorners,
  generateCornerReliefPass,
  resolveReliefStepdown,
  type ReliefLoop,
} from './cornerRelief'
import { areaFootprint, cutAreaByArea, type AreaLevel, type CutArea } from './areaOrder'
import { isFeatureFirst, mergePocketToolpathResults, perFeatureOperations } from './multiFeature'
import {
  cornerSmoothingRadius,
  planContourSmoothing,
  type ContourSmoothingPlan,
  type ContourTurnTransition,
} from './offsetSmoothing'
import { coverageReachLoops, floorCoverage, regionAreaPaths, restrictFloorRoot } from './finishFloorCoverage'
import {
  barEntryStartZ,
  barSectionAtZ,
  barSectionContains,
  clipPathsToBarSection,
} from './barSection'
import { buildSweptCoverage, sweptRegionIsCovered } from './sweptCoverage'
import {
  buildOffsetDomainCheck,
  pocketTangentLinkOptions,
  tangentSLink,
  type TangentLinkOptions,
} from './tangentLink'
import { buildWallCornerCleanupContour, hasWarnableSkippedWallCorner } from './wallCornerCleanup'
import {
  beginXyLeadLevel,
  emitXyLead,
  emitXyLeadOut,
  closedContourFromMoves,
  emitOpenWallLeadOut,
  resolveXyLeadOptions,
  rotateRingForLead,
  planOpenWallLeadIn,
  planWallLeadIn,
  roughingRingIsTheFinishedWall,
  warnXyLeadDeclined,
  type XyLeadContext,
} from './xyLead'
import {
  planSeedCircles,
  seedBaselineIsland,
  seedCircleContours,
  seedStartRadius,
  type SeedCirclePlan,
} from './seedClearing'
import { planSeedLeftovers, type SeedLeftoverExcursion } from './seedLeftover'
import { areaCoverage, effectivePocketPattern, TROCHOIDAL_MAX_COVERING_STEPOVER } from './pocketPatterns'
import { clearingControlApplies } from './clearingControls'
import {
  EngagementFeedQuantizer,
  EngagementTelemetryAccumulator,
  SweptMaterialIndex,
  nominalEngagement,
} from './engagement'
import { resolvePocketRegions } from './resolver'
import {
  buildRegionMask,
  splitFeatureTargets,
} from './regions'
import { resolveRegionDomainArea } from './regionDomain'
import { appendClampBlockedWarnings, clampKeepOutPaths, clampsBlockingArea, differenceClipperPaths, unionClipperPaths } from './modelProtection'
import {
  buildCumulativeModelKeepOuts,
  modelSilhouetteClipperPaths,
  sliceDecimationTolerance,
  type ImportedModelSection,
} from './modelSection'
import { resolveFeatureInstance, resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { appendAll } from './appendAll'
import { buildTrochoidalContour, DEFAULT_TROCHOIDAL_POINT_BUDGET, ORBIT_SAGITTA_FRACTION } from './trochoidalEdge'
import type { TrochoidalContourError } from './trochoidalEdge'
import { createTrochoidalPathStore } from './trochoidalLevelPaths'
import type { TrochoidalPathParams } from './trochoidalLevelPaths'
import { appendLinkedTrochoidalRing, recordTrochoidalRingEnd } from './trochoidalRingLinks'
import {
  appendOrbitCuts,
  appendTrochoidalEntry,
  resolveTrochoidalGeometry,
  trochoidalEntryMoveCount,
  MAX_TROCHOIDAL_ENTRY_MOVES,
  TROCHOIDAL_CORE_WIDTH_RATIO,
  TROCHOIDAL_MIN_WIDTH_RATIO,
} from './trochoidalPath'
import type { TrochoidalOperationBudget } from './trochoidalPath'
import { buildRowLink, transitionToRow } from './rowLink'

/** Guide offset safety allowance (1 % of D). Same contract as edge routes:
 *  the orbit is emitted as a polyline and the allowance covers the sagitta
 *  between chords. See planning/TROCHOIDAL_EDGE_DESIGN.md. */
export const TROCHOIDAL_GUIDE_SAFETY_FRACTION = 0.01

/**
 * Rebuilds a pocket's raw domain with the model material that remains above a
 * level removed. The usual inset work then expands the new islands by the
 * cutter radius, exactly like sketch-defined pocket islands.
 */
function subtractModelKeepOutsFromPocketRegions(
  regions: ResolvedPocketRegion[],
  modelKeepOutPaths: ClipperPath[],
  targetFeatureIds: string[],
  islandFeatureIds: string[],
): ResolvedPocketRegion[] {
  if (modelKeepOutPaths.length === 0) return regions
  return polyTreeToRegions(
    executeDifference(regionAreaPaths(regions), modelKeepOutPaths),
    targetFeatureIds,
    islandFeatureIds,
  ).filter((region) => region.outer.length >= 3)
}

function pocketRegionsAtLevel(
  band: ResolvedPocketBand,
  modelKeepOutPaths: ClipperPath[],
): ResolvedPocketRegion[] {
  return subtractModelKeepOutsFromPocketRegions(
    band.regions,
    modelKeepOutPaths,
    band.targetFeatureIds,
    band.islandFeatureIds,
  )
}

/** Every closed loop of a region set, for the bar section's own tests. */
function regionLoops(regions: readonly ResolvedPocketRegion[]): Point[][] {
  return regions.flatMap((region) => [region.outer, ...region.islands])
}

/**
 * A clearing level's material region restricted to the bar's real section at
 * that Z (#1054 slice 3). A round bar is narrower near its crown, so a shallow
 * level's whole footprint is mostly air; intersecting the **material** region
 * (never the tool-centre path) keeps the offset semantics the generators
 * already have — the cutter's edge still reaches the bar's surface, and the
 * pocket's own walls, which are boundaries inside the bar, do not move.
 *
 * Returns the input regions themselves when the section already contains them,
 * so a level the bar does not narrow keeps its previous byte-for-byte path.
 * `null` for a non-bar project (a block, a square blank's full side, an Around
 * sheet), `[]` for a level above the crown or outside the bar.
 */
function clipRegionsToBarSection(
  project: Pick<Project, 'meta' | 'stock'>,
  z: number,
  regions: ResolvedPocketRegion[],
): ResolvedPocketRegion[] {
  if (regions.length === 0) return regions
  const section = barSectionAtZ(project, z)
  if (!section) return regions
  if (section.halfWidth <= 0) return []
  if (barSectionContains(section, regionLoops(regions))) return regions
  const clipped = clipPathsToBarSection(section, regionAreaPaths(regions))
  if (clipped.length === 0) return []
  return polyTreeToRegions(
    executeDifference(clipped, []),
    [...new Set(regions.flatMap((region) => region.targetFeatureIds))],
    [...new Set(regions.flatMap((region) => region.islandFeatureIds))],
  ).filter((region) => region.outer.length >= 3)
}

/** {@link pocketRegionsAtLevel}, restricted to the bar's section at `z`. */
function pocketRegionsAtLevelClipped(
  project: Pick<Project, 'meta' | 'stock'>,
  band: ResolvedPocketBand,
  z: number,
  modelKeepOutPaths: ClipperPath[],
): ResolvedPocketRegion[] {
  return clipRegionsToBarSection(project, z, pocketRegionsAtLevel(band, modelKeepOutPaths))
}

/** Whether clipping this level to the bar's section would change its regions. */
function barClipChangesLevel(
  project: Pick<Project, 'meta' | 'stock'>,
  z: number,
  regions: readonly ResolvedPocketRegion[],
): boolean {
  const section = barSectionAtZ(project, z)
  if (!section) return false
  if (section.halfWidth <= 0) return true
  return !barSectionContains(section, regionLoops(regions))
}

function resolvePocketModelSections(
  project: Project,
  operation: Operation,
  toolRadius: number,
): ImportedModelSection[] {
  const targetIds = operation.target.source === 'features'
    ? new Set(operation.target.featureIds)
    : new Set<string>()
  const decimationTolerance = sliceDecimationTolerance(toolRadius, project.meta.units)

  return resolvedProjectFeatures(project)
    .filter((feature) => (
      feature.operation === 'model'
      && feature.kind === 'stl'
      && !targetIds.has(feature.id)
    ))
    .map((feature) => ({
      featureId: feature.id,
      geometry: loadSTLTransformedGeometry(feature, project),
      silhouettePaths: modelSilhouetteClipperPaths(feature),
      decimationTolerance,
      units: project.meta.units,
    }))
}

interface PolyTreeNode {
  IsHole(): boolean
  Contour(): ClipperPath
  Childs?: () => PolyTreeNode[]
  m_Childs?: PolyTreeNode[]
}

function getChildren(node: PolyTreeNode): PolyTreeNode[] {
  return node.Childs ? node.Childs() : (node.m_Childs ?? [])
}

/**
 * Remove consecutive vertices that are closer than minDist (in integer Clipper units).
 * Reduces noise introduced by Clipper offset operations.
 */
function cleanClipperPath(path: ClipperPath, minDist: number): ClipperPath {
  if (path.length === 0) return path
  const out: ClipperPath = [path[0]]
  for (let i = 1; i < path.length; i++) {
    const prev = out[out.length - 1]
    const cur = path[i]
    const dx = cur.X - prev.X
    const dy = cur.Y - prev.Y
    if (Math.sqrt(dx * dx + dy * dy) >= minDist) {
      out.push(cur)
    }
  }
  return out
}

function offsetPaths(
  paths: ClipperPath[],
  delta: number,
  units: Units,
  joinType: number = ClipperLib.JoinType.jtMiter,
): ClipperPath[] {
  if (paths.length === 0) {
    return []
  }

  // Filter near-duplicate vertices (threshold: 1 Clipper unit ≈ 1/scale project units)
  return offsetPathsWithCurves(paths, delta, joinType, roundJoinArcTolerance(delta, units)).map(path => cleanClipperPath(path, 1.0))
}

export function executeDifference(subjectPaths: ClipperPath[], clipPaths: ClipperPath[]): PolyTreeNode {
  const clipper = createCurveClipper()
  if (subjectPaths.length > 0) {
    clipper.AddPaths(subjectPaths, ClipperLib.PolyType.ptSubject, true)
  }
  if (clipPaths.length > 0) {
    clipper.AddPaths(clipPaths, ClipperLib.PolyType.ptClip, true)
  }

  const polyTree = new ClipperLib.PolyTree()
  clipper.Execute(
    ClipperLib.ClipType.ctDifference,
    polyTree,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero,
  )

  return polyTree as PolyTreeNode
}

export function polyTreeToRegions(
  node: PolyTreeNode,
  targetFeatureIds: string[],
  islandFeatureIds: string[],
  scale = DEFAULT_CLIPPER_SCALE,
): ResolvedPocketRegion[] {
  const regions: ResolvedPocketRegion[] = []
  const contour = node.Contour()

  if (contour.length > 0 && !node.IsHole()) {
    const children = getChildren(node)
    const islands = children
      .filter((child) => child.IsHole())
      .map((child) => fromClipperPath(child.Contour(), scale))

    regions.push({
      outer: fromClipperPath(contour, scale),
      islands,
      targetFeatureIds,
      islandFeatureIds,
    })
  }

  for (const child of getChildren(node)) {
    appendAll(regions, polyTreeToRegions(child, targetFeatureIds, islandFeatureIds, scale))
  }

  return regions
}

export function contourStartPoint(points: Point[], z: number): ToolpathPoint {
  const first = points[0] ?? { x: 0, y: 0 }
  return { x: first.x, y: first.y, z }
}

export function toClosedCutMoves(points: Point[], z: number): ToolpathMove[] {
  if (points.length < 2) {
    return []
  }

  const moves: ToolpathMove[] = []
  for (let index = 0; index < points.length - 1; index += 1) {
    moves.push(sampledCutMove(points[index], points[index + 1], z))
  }

  const first = points[0]
  const last = points[points.length - 1]
  if (first.x !== last.x || first.y !== last.y) {
    moves.push(sampledCutMove(last, first, z))
  }

  return moves
}

export function pushRapidAndPlunge(
  moves: ToolpathMove[],
  from: ToolpathPoint | null,
  toXY: ToolpathPoint,
  safeZ: number,
  entryPolicy?: EntryPolicy,
): ToolpathPoint {
  if (entryPolicy) {
    return synthesizeEntry(moves, from, toXY, safeZ, entryPolicy).end
  }

  const start = from ?? { x: toXY.x, y: toXY.y, z: safeZ }

  if (!from || from.x !== toXY.x || from.y !== toXY.y || from.z !== safeZ) {
    moves.push({
      kind: 'rapid',
      from: start,
      to: { x: toXY.x, y: toXY.y, z: safeZ },
    })
  }

  moves.push({
    kind: 'plunge',
    from: { x: toXY.x, y: toXY.y, z: safeZ },
    to: toXY,
  })

  return toXY
}

export function retractToSafe(moves: ToolpathMove[], from: ToolpathPoint | null, safeZ: number): ToolpathPoint | null {
  if (!from) {
    return null
  }

  const safePoint = { x: from.x, y: from.y, z: safeZ }
  if (from.z !== safeZ) {
    moves.push({
      kind: 'rapid',
      from,
      to: safePoint,
    })
  }
  return safePoint
}

/**
 * Optional callback for deciding whether a straight tool-center segment from
 * `from` to `to` can be cut directly at Z (skipping retract/plunge). Returns
 * true when the segment is known to lie inside already-cleared material.
 */
export type SafeLinkCheck = (from: ToolpathPoint, to: ToolpathPoint) => boolean

type OffsetTraversalMode = 'outer-first' | 'inner-first'

/**
 * Merge one band's warnings into the operation's own list, uniquely.
 *
 * Each band builds a warning list of its own, so the same advisory reaches the
 * operation once per band as well as once per step level within one — the
 * shipped t-style example carried the identical sentence twelve times (issue
 * #754). Keyed exactly as `appendUniqueWarning` is, so an advisory naming a
 * different band Z still gets its own line.
 */
function appendUniqueWarnings(warnings: ToolpathWarning[], incoming: readonly ToolpathWarning[]): void {
  for (const warning of incoming) {
    appendUniqueWarning(warnings, warning)
  }
}

const XY_ALIGN_EPS = 1e-6

/**
 * A cut is fully engaged (slotting) when the nearest path already cut at the
 * same level is about a tool diameter away — at that distance no neighbouring
 * kerf absorbs any of the tool's width. The factor leaves a margin so cuts a
 * few percent shy of a true slot still get the reduced feed. Cuts closer to a
 * prior kerf are over-engaged at most transiently (e.g. ring corners, whose
 * diagonal spacing exceeds the stepover) and keep the normal feed.
 */
export const SLOT_FEED_ENGAGEMENT_FACTOR = 0.9

/**
 * Lower bound on the slot distance: a pass at exactly one stepover from its
 * neighbour must never be misclassified as engaged, even with stepovers close
 * to (or beyond) the engagement threshold.
 */
export const SLOT_FEED_ADJACENCY_FACTOR = 1.05

/**
 * Lateral wiggle (as a fraction of the stepover) tolerated when deciding that
 * a prior kerf directly behind the tool is its own trail: below half a
 * stepover it cannot be a neighbouring pass, so it must be the path just cut.
 */
export const SLOT_FEED_OWN_TRAIL_FACTOR = 0.45

/**
 * Sampling resolution for the engagement feed path, as fractions of the tool
 * diameter. The measured ring-corner spike peaks within about one diameter of
 * the corner and decays over roughly two; the legacy slot-feed chunking
 * (a quarter of the slot distance) is too coarse to resolve it.
 */
const ENGAGEMENT_SAMPLE_CORNER_ANGLE = Math.PI / 8
const ENGAGEMENT_SAMPLE_CORNER_SPAN = 2
const ENGAGEMENT_SAMPLE_BASE_LENGTH = 0.5
const ENGAGEMENT_SAMPLE_CORNER_LENGTH = 0.25
const ENGAGEMENT_SAMPLE_POINTS_PER_CHUNK = 3

/**
 * Minimum fragment length for one ring, scaled from the fixed one-tool-diameter
 * floor. A ring's natural feed pattern — the nominal straight run between two
 * corners — is half a side, i.e. `perimeter / 8` for a square ring. On a ring
 * whose perimeter is under eight tool diameters that natural run is shorter
 * than one tool diameter, so a fixed minimum would forbid the run from ever
 * holding its own fragment and the reduced corner feed would run the whole
 * ring. Capping at one tool diameter keeps the floor unchanged on rings large
 * enough to care.
 */
const ENGAGEMENT_MIN_FRAGMENT_PERIMETER_DIVISOR = 8

/** Minimum fragment length for a ring of the given perimeter; links (null) keep the tool-diameter floor. */
function ringMinFragmentLength(toolDiameter: number, ringPerimeter: number | null): number {
  if (ringPerimeter === null || !Number.isFinite(ringPerimeter)) return toolDiameter
  return Math.min(toolDiameter, ringPerimeter / ENGAGEMENT_MIN_FRAGMENT_PERIMETER_DIVISOR)
}

// ── Engagement cache probes ───────────────────────────────────────────
//
// Call-count probes for the per-distinct-traversal classification cache. Cost
// assertions count work — never wall clocks (AGENTS.md § Build & Verify) —
// so tests reset and read these counters instead of timing generation. Only
// `resetEngagementCacheProbeCounts` and `engagementCacheProbeCounts` are
// public; the counters advance only inside pocket generation.

let engagementBandCacheBuildCount = 0
let engagementCacheLevelUseCount = 0
let engagementCacheMissCount = 0

/** Read the engagement cache probe counters (builds, level uses, and misses so far). */
export function engagementCacheProbeCounts(): {
  bandCacheBuilds: number
  cacheLevelUses: number
  cacheMisses: number
} {
  return {
    bandCacheBuilds: engagementBandCacheBuildCount,
    cacheLevelUses: engagementCacheLevelUseCount,
    cacheMisses: engagementCacheMissCount,
  }
}

/** Reset the engagement cache probe counters. Tests call this before measuring. */
export function resetEngagementCacheProbeCounts(): void {
  engagementBandCacheBuildCount = 0
  engagementCacheLevelUseCount = 0
  engagementCacheMissCount = 0
}

/**
 * Resolve the operation's slot-feed percentage into a cut-feed multiplier.
 * Returns null when the reduction is disabled (kinds that do not declare the
 * slot-feed control -- CLEARING_CONTROL_SUPPORT decides, issue #616 --
 * undefined, out-of-range, or 100%), which callers use to skip all slot-feed
 * work so the generated move stream is byte-identical to the pre-feature
 * output.
 */
export function resolveSlotFeedScale(operation: Operation): number | null {
  if (!clearingControlApplies(operation.kind, 'slotFeed')) return null
  const percent = operation.pocketSlotFeedPercent
  if (percent === undefined || !(percent > 0) || percent >= 100) return null
  return percent / 100
}

interface PriorCutSegment {
  ax: number
  ay: number
  bx: number
  by: number
}

/**
 * Spatial index over previously cut segments: segments are inserted into every
 * grid cell their adjacency-inflated bounding box covers, so a point query
 * only has to test its own cell's bucket.
 */
class PriorCutIndex {
  private readonly cells = new Map<string, PriorCutSegment[]>()
  private readonly cellSize: number
  private readonly adjacency: number
  private readonly ownTrailLateralTolerance: number
  private readonly maxPieceLength: number

  constructor(cellSize: number, adjacency: number, ownTrailLateralTolerance: number, maxPieceLength: number) {
    this.cellSize = cellSize
    this.adjacency = adjacency
    this.ownTrailLateralTolerance = ownTrailLateralTolerance
    this.maxPieceLength = maxPieceLength
  }

  /**
   * Segments are stored in pieces no longer than maxPieceLength. The
   * directional query below tests each piece's closest point: with long
   * segments the closest point can collapse onto a shared corner and be
   * dismissed as the tool's own trail even though the rest of the kerf wraps
   * laterally around the query point (e.g. a link hopping diagonally out of a
   * ring corner). Short pieces provide those lateral witness points.
   */
  insert(segment: PriorCutSegment): void {
    const dx = segment.bx - segment.ax
    const dy = segment.by - segment.ay
    const length = Math.hypot(dx, dy)
    const pieceCount = Math.max(1, Math.ceil(length / this.maxPieceLength))
    for (let piece = 0; piece < pieceCount; piece += 1) {
      const t0 = piece / pieceCount
      const t1 = (piece + 1) / pieceCount
      this.insertPiece({
        ax: segment.ax + dx * t0,
        ay: segment.ay + dy * t0,
        bx: segment.ax + dx * t1,
        by: segment.ay + dy * t1,
      })
    }
  }

  private insertPiece(segment: PriorCutSegment): void {
    const pad = this.adjacency
    const colMin = Math.floor((Math.min(segment.ax, segment.bx) - pad) / this.cellSize)
    const colMax = Math.floor((Math.max(segment.ax, segment.bx) + pad) / this.cellSize)
    const rowMin = Math.floor((Math.min(segment.ay, segment.by) - pad) / this.cellSize)
    const rowMax = Math.floor((Math.max(segment.ay, segment.by) + pad) / this.cellSize)
    for (let col = colMin; col <= colMax; col += 1) {
      for (let row = rowMin; row <= rowMax; row += 1) {
        const key = `${col},${row}`
        const bucket = this.cells.get(key)
        if (bucket) {
          bucket.push(segment)
        } else {
          this.cells.set(key, [segment])
        }
      }
    }
  }

  /**
   * Is the point (x, y), moving in direction (dirX, dirY) (unit vector),
   * within the adjacency distance of a prior kerf that actually reduces the
   * tool's engagement? A prior whose closest point lies directly BEHIND the
   * motion (negative along-component, near-zero lateral offset) is the tool's
   * own trail — the kerf it just cut — and says nothing about the material
   * ahead, so it is ignored. Priors beside or ahead of the motion count.
   */
  isNearPrior(x: number, y: number, dirX: number, dirY: number): boolean {
    const bucket = this.cells.get(`${Math.floor(x / this.cellSize)},${Math.floor(y / this.cellSize)}`)
    if (!bucket) return false
    const adjacencySq = this.adjacency * this.adjacency
    for (const segment of bucket) {
      const dx = segment.bx - segment.ax
      const dy = segment.by - segment.ay
      const lengthSq = dx * dx + dy * dy
      const t = lengthSq > 0
        ? Math.max(0, Math.min(1, ((x - segment.ax) * dx + (y - segment.ay) * dy) / lengthSq))
        : 0
      const vx = segment.ax + dx * t - x
      const vy = segment.ay + dy * t - y
      if (vx * vx + vy * vy > adjacencySq) continue
      const along = vx * dirX + vy * dirY
      const lateral = Math.abs(vx * dirY - vy * dirX)
      if (along < 1e-9 && lateral < this.ownTrailLateralTolerance) continue
      return true
    }
    return false
  }
}

function interpolateMovePoint(move: ToolpathMove, t: number): ToolpathPoint {
  if (t <= 0) return { ...move.from }
  if (t >= 1) return { ...move.to }
  return {
    x: move.from.x + (move.to.x - move.from.x) * t,
    y: move.from.y + (move.to.y - move.from.y) * t,
    z: move.from.z + (move.to.z - move.from.z) * t,
  }
}

function sliceMoveForFeed(move: ToolpathMove, start: number, end: number, feedScale?: number): ToolpathMove {
  // The slice keeps any sampling allowance: a sub-span of a straight chord
  // bows from the source curve no more than the whole chord does.
  return {
    ...move,
    from: interpolateMovePoint(move, start),
    to: interpolateMovePoint(move, end),
    ...(feedScale === undefined ? {} : { feedScale }),
  }
}

/**
 * Stamp the reduced slot feed onto the fully engaged portions of the cut
 * moves appended since startIndex (one Z level's worth of cutting).
 *
 * Engagement model: a cut is fully engaged (slotting) exactly when it runs
 * farther than `slotDistance` (about a tool diameter) from every path already
 * cut at this level — no neighbouring kerf is absorbing part of the tool's
 * width. This single rule covers every case: the first pass into virgin
 * material, each disjoint section's own inner start, ring segments crossing
 * uncleared pinch corridors, and link cuts through virgin strips — while
 * passes near an existing kerf (ordinary stepover rings, ring corners, the
 * back side of a thin loop overlapping its own kerf, and links crossing
 * already-cleared floor) keep the normal feed.
 *
 * Moves are classified in chunks of a quarter of the slot distance and split
 * where the classification changes. The tool's own trail — a prior kerf lying
 * directly behind the motion direction — is excluded from the test, so a
 * straight slot stays fully engaged however long it runs, while a genuinely
 * lateral neighbour (an adjacent scanline or ring, however recently cut)
 * counts immediately. `ownTrailTolerance` is the lateral wiggle allowed for
 * that behind-the-tool exclusion (covers gently curved trails). Rapids and
 * plunges are left untouched and don't count as cleared paths.
 */
function applySlotFeedToLevel(
  moves: ToolpathMove[],
  startIndex: number,
  scale: number,
  slotDistance: number,
  ownTrailTolerance: number,
): void {
  if (startIndex >= moves.length) return

  const chunkLength = slotDistance / 4
  const index = new PriorCutIndex(slotDistance, slotDistance, ownTrailTolerance, chunkLength)
  const stamped: ToolpathMove[] = []

  for (let moveIndex = startIndex; moveIndex < moves.length; moveIndex += 1) {
    const move = moves[moveIndex]
    if (move.kind !== 'cut') {
      stamped.push(move)
      continue
    }

    const dx = move.to.x - move.from.x
    const dy = move.to.y - move.from.y
    const length = Math.hypot(dx, dy)
    if (length <= 1e-9) {
      stamped.push(move)
      continue
    }
    const dirX = dx / length
    const dirY = dy / length

    const chunkCount = Math.max(1, Math.ceil(length / chunkLength))
    let fragmentStartT = 0
    let fragmentEngaged: boolean | null = null

    const emitFragment = (t0: number, t1: number, engaged: boolean) => {
      stamped.push(sliceMoveForFeed(move, t0, t1, engaged ? scale : undefined))
    }

    for (let chunk = 0; chunk < chunkCount; chunk += 1) {
      const t0 = chunk / chunkCount
      const t1 = (chunk + 1) / chunkCount
      const tMid = (t0 + t1) / 2
      const engaged = !index.isNearPrior(
        move.from.x + dx * tMid,
        move.from.y + dy * tMid,
        dirX,
        dirY,
      )
      if (fragmentEngaged === null) {
        fragmentEngaged = engaged
      } else if (engaged !== fragmentEngaged) {
        emitFragment(fragmentStartT, t0, fragmentEngaged)
        fragmentStartT = t0
        fragmentEngaged = engaged
      }
    }
    emitFragment(fragmentStartT, 1, fragmentEngaged ?? true)

    index.insert({
      ax: move.from.x,
      ay: move.from.y,
      bx: move.to.x,
      by: move.to.y,
    })
  }

  moves.length = startIndex
  for (const move of stamped) {
    moves.push(move)
  }
}

/** One reduced-feed span of the legacy slot-feed stream, in level coordinates. */
interface SlotFeedSpan {
  from: ToolpathPoint
  to: ToolpathPoint
  scale: number
}

/**
 * The reduced-feed spans the shipped slot-feed pass stamps over one level's
 * moves — computed by running the shipped classifier itself over a clone, so
 * the spans are byte-for-byte what a legacy generation of the same level
 * emits. The engagement path clamps against these geometrically (see
 * `applyEngagementFeedToLevel`). Only the current level's spans are returned:
 * the clone carries every earlier level's engagement-stamped fragments too,
 * and letting those leak into the clamp would make deeper levels clamp
 * against their own shallower siblings' output — a Z-invariant ring tree
 * would then emit a depth-dependent feed (the S2d drift defect).
 */
function legacySlotSpans(
  moves: ToolpathMove[],
  startIndex: number,
  scale: number,
  slotDistance: number,
  ownTrailTolerance: number,
): SlotFeedSpan[] {
  const clone = moves.map((move) => ({ ...move, from: { ...move.from }, to: { ...move.to } }))
  applySlotFeedToLevel(clone, startIndex, scale, slotDistance, ownTrailTolerance)
  const spans: SlotFeedSpan[] = []
  for (let index = startIndex; index < clone.length; index += 1) {
    const move = clone[index]
    if (move.kind === 'cut' && move.feedScale !== undefined) {
      spans.push({ from: move.from, to: move.to, scale: move.feedScale })
    }
  }
  return spans
}

/** Squared distance from (px, py) to the segment A→B. */
function pointSegmentDistanceSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  const t = lenSq > 0
    ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
    : 0
  const qx = ax + dx * t - px
  const qy = ay + dy * t - py
  return qx * qx + qy * qy
}

/** Two-fold signed-area orientation test. */
function orientation(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

/** Overlap tolerance for the pointwise clamp: retraced paths share exact
 * contour vertices, so 1e-9 in distance (1e-18 squared) covers only float
 * dust and never distinct parallel paths. */
const CLAMP_OVERLAP_EPS_SQ = 1e-18

/** Do the two segments share a point, within float dust? */
function segmentsTouch(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const o1 = orientation(ax, ay, bx, by, cx, cy)
  const o2 = orientation(ax, ay, bx, by, dx, dy)
  const o3 = orientation(cx, cy, dx, dy, ax, ay)
  const o4 = orientation(cx, cy, dx, dy, bx, by)
  // Proper crossing: opposite sides both ways.
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    return true
  }
  // Collinear overlap (retraced paths share exact contour vertices) shows up
  // as an endpoint lying on the other segment.
  return Math.min(
    pointSegmentDistanceSq(ax, ay, cx, cy, dx, dy),
    pointSegmentDistanceSq(bx, by, cx, cy, dx, dy),
    pointSegmentDistanceSq(cx, cy, ax, ay, bx, by),
    pointSegmentDistanceSq(dx, dy, ax, ay, bx, by),
  ) <= CLAMP_OVERLAP_EPS_SQ
}

/**
 * Engagement-scaled feed application for one Z level, used when the
 * operation's pocketFeedReduction is 'engagement' (issue #498).
 * Composes with `applySlotFeedToLevel`'s structure rather than adding a
 * second pass: one traversal of the level's moves, one splitting rule
 * (split where the emitted scale changes), the tail rebuilt once.
 *
 * Sampling resolution — the load-bearing part. The corner spike the manager
 * measured on a 60 mm square pocket (2.94 rad within about one tool diameter
 * of every interior ring corner, decaying to nominal over roughly two
 * diameters) is invisible to `applySlotFeedToLevel`'s quarter-slot-distance
 * chunks. So each cut move is chunked at half a tool diameter, refined to a
 * quarter diameter within two diameters of a move end whose direction changes
 * by at least ENGAGEMENT_SAMPLE_CORNER_ANGLE, and each chunk reports the
 * maximum engagement across three interior points — a spike between chunk
 * midpoints is still seen. Every one of those choices biases toward more
 * engagement, therefore lower feed.
 *
 * The chunk samples feed an `EngagementFeedQuantizer` (hysteresis and a
 * minimum fragment length, because arc fitting refuses to join moves whose
 * feedScale differs at all) and the operation's telemetry accumulator. Moves
 * are split where the emitted scale changes; a maximal run of one scale that
 * falls below the minimum fragment length is merged into its lower-scale
 * neighbour. Moves at scale 1 carry no feedScale (absent means full feed, as
 * everywhere else). With `slotScale` null — no pocketSlotFeedPercent anchor to
 * interpolate toward — samples are recorded for telemetry only and the move
 * stream is untouched.
 *
 * Conservative composition with the shipped slot feed is geometric and
 * pointwise. The shipped classifier stamps its own spans over the level's
 * moves (`legacySlotSpans`), and any engagement chunk whose span shares a
 * point with a stamped span is clamped to the stamped scale. A chunkwise
 * verdict — the earlier form — cannot hold the never-raise invariant when the
 * two chunkings disagree: a later move retracing a legacy slot span (the
 * parallel pattern's boundary contour and first fill line) is classified
 * "near prior" by the legacy index and escapes unclamped, emitting full feed
 * where legacy reduced it. Matching spans geometrically closes that hole:
 * wherever legacy slowed, engagement may only slow further.
 */
function applyEngagementFeedToLevel(
  moves: ToolpathMove[],
  startIndex: number,
  slotScale: number | null,
  toolDiameter: number,
  stepoverDistance: number,
  slotDistance: number,
  ownTrailTolerance: number,
  telemetry: EngagementTelemetryAccumulator,
  cache: OffsetBandEngagementClassification | null,
): void {
  if (startIndex >= moves.length) return
  if (cache !== null) engagementCacheLevelUseCount += 1
  const toolRadius = toolDiameter / 2
  const nominal = nominalEngagement(stepoverDistance, toolRadius)
  const minFragmentLength = toolDiameter
  const baseStep = toolDiameter * ENGAGEMENT_SAMPLE_BASE_LENGTH
  const refinedStep = toolDiameter * ENGAGEMENT_SAMPLE_CORNER_LENGTH
  const refineSpan = toolDiameter * ENGAGEMENT_SAMPLE_CORNER_SPAN
  const index = cache === null ? new SweptMaterialIndex(toolRadius) : null
  const slotSpans = slotScale === null
    ? []
    : legacySlotSpans(moves, startIndex, slotScale, slotDistance, ownTrailTolerance)
  const quantizer = slotScale === null
    ? null
    : new EngagementFeedQuantizer({ nominal, slotScale, minFragmentLength })

  interface LevelCut {
    move: ToolpathMove
    moveIndex: number
    dirX: number
    dirY: number
    length: number
    refinedStart: boolean
    refinedEnd: boolean
  }

  // Pass A: collect the cut moves' geometry so sampling can refine near
  // direction changes at either end of a move. The previous/next CUT move
  // defines the junction angle even when a rapid sits in between.
  const cuts: LevelCut[] = []
  for (let moveIndex = startIndex; moveIndex < moves.length; moveIndex += 1) {
    const move = moves[moveIndex]
    if (move.kind !== 'cut') continue
    const dx = move.to.x - move.from.x
    const dy = move.to.y - move.from.y
    const length = Math.hypot(dx, dy)
    if (length <= 1e-9) continue
    cuts.push({
      move,
      moveIndex,
      dirX: dx / length,
      dirY: dy / length,
      length,
      refinedStart: false,
      refinedEnd: false,
    })
  }
  for (let cutIndex = 0; cutIndex < cuts.length; cutIndex += 1) {
    const cut = cuts[cutIndex]
    const junctionAngle = (other: LevelCut): number => {
      const dot = Math.min(1, Math.max(-1, cut.dirX * other.dirX + cut.dirY * other.dirY))
      return Math.acos(dot)
    }
    // Unknown neighbours (level start/end) refine too: no evidence about the
    // junction resolves toward more sampling, not less.
    cut.refinedStart = cutIndex === 0 || junctionAngle(cuts[cutIndex - 1]) >= ENGAGEMENT_SAMPLE_CORNER_ANGLE
    cut.refinedEnd = cutIndex === cuts.length - 1 || junctionAngle(cuts[cutIndex + 1]) >= ENGAGEMENT_SAMPLE_CORNER_ANGLE
  }

  interface SampledChunk {
    move: ToolpathMove
    cutIndex: number
    t0: number
    t1: number
    length: number
    scale: number
    minFragmentLength: number
  }

  // Pass B: sample each chunk (max over interior points), feed the quantizer
  // and telemetry, and index the move once it is cut. With a per-band cache
  // the chunk classification is looked up by canonical segment identity —
  // computed once, reused at every level — and no index is built or queried
  // here. A cache miss (a segment the canonical traversal did not emit) is
  // resolved conservatively: full engagement π, never a restored feed.
  const chunks: SampledChunk[] = []
  for (let cutIndex = 0; cutIndex < cuts.length; cutIndex += 1) {
    const cut = cuts[cutIndex]
    const cached = cache?.chunksForMove(
      cutIndex,
      cut.move.from.x,
      cut.move.from.y,
      cut.move.to.x,
      cut.move.to.y,
    ) ?? null
    if (cached !== null) {
      const chunkMinFragmentLength = ringMinFragmentLength(toolDiameter, cached.ringPerimeter)
      quantizer?.setMinFragmentLength(chunkMinFragmentLength)
      for (const chunk of cached.chunks) {
        const chunkLength = (chunk.t1 - chunk.t0) * cut.length
        if (chunkLength <= 1e-12) continue
        quantizer?.push(chunk.engagement, chunkLength)
        telemetry.addSample(chunk.engagement, chunkLength)
        chunks.push({ move: cut.move, cutIndex, t0: chunk.t0, t1: chunk.t1, length: chunkLength, scale: 1, minFragmentLength: chunkMinFragmentLength })
      }
      continue
    }
    if (cache !== null) engagementCacheMissCount += 1
    quantizer?.setMinFragmentLength(minFragmentLength)
    const boundaries = engagementChunkBoundaries(
      cut.length,
      cut.refinedStart,
      cut.refinedEnd,
      baseStep,
      refinedStep,
      refineSpan,
    )
    for (let boundary = 0; boundary + 1 < boundaries.length; boundary += 1) {
      const t0 = boundaries[boundary] / cut.length
      const t1 = boundaries[boundary + 1] / cut.length
      const chunkLength = (t1 - t0) * cut.length
      if (chunkLength <= 1e-12) continue
      let engagement = cache !== null ? Math.PI : 0
      if (index !== null) {
        for (let point = 0; point < ENGAGEMENT_SAMPLE_POINTS_PER_CHUNK; point += 1) {
          const t = t0 + ((t1 - t0) * (point + 1)) / (ENGAGEMENT_SAMPLE_POINTS_PER_CHUNK + 1)
          const sample = index.engagementAt(
            cut.move.from.x + (cut.move.to.x - cut.move.from.x) * t,
            cut.move.from.y + (cut.move.to.y - cut.move.from.y) * t,
            cut.dirX,
            cut.dirY,
          )
          if (sample > engagement) engagement = sample
        }
      }
      quantizer?.push(engagement, chunkLength)
      telemetry.addSample(engagement, chunkLength)
      chunks.push({ move: cut.move, cutIndex, t0, t1, length: chunkLength, scale: 1, minFragmentLength })
    }
    index?.addSweptSegment(cut.move.from.x, cut.move.from.y, cut.move.to.x, cut.move.to.y)
  }

  // Pass C: assign each chunk the quantizer's emitted scale by walking both
  // sequences by cumulative distance (both sum the same pushed distances).
  if (quantizer) {
    const fragments = quantizer.fragments()
    let fragmentIndex = 0
    let remaining = fragments[0]?.distance ?? 0
    for (const chunk of chunks) {
      while (fragmentIndex < fragments.length && remaining <= 1e-9) {
        fragmentIndex += 1
        remaining += fragments[fragmentIndex]?.distance ?? 0
      }
      chunk.scale = fragments[Math.min(fragmentIndex, fragments.length - 1)]?.scale ?? 1
      remaining -= chunk.length
    }
    // Pointwise conservative composition with the shipped slot feed: clamp any
    // chunk whose span shares a point with a legacy slot span. Geometry, not
    // chunk indices — a later move retracing a stamped span must inherit the
    // stamp, which a per-chunk legacy verdict cannot see.
    if (slotSpans.length > 0) {
      for (const chunk of chunks) {
        const from = interpolateMovePoint(chunk.move, chunk.t0)
        const to = interpolateMovePoint(chunk.move, chunk.t1)
        for (const span of slotSpans) {
          if (segmentsTouch(from.x, from.y, to.x, to.y, span.from.x, span.from.y, span.to.x, span.to.y)) {
            chunk.scale = Math.min(chunk.scale, span.scale)
            break
          }
        }
      }
    }
  }

  // Pass D: minimum fragment length over the emitted stream. A maximal run of
  // one scale — broken by non-cut moves, so the runs below are what a
  // controller actually sees — must not be shorter than its own minimum (the
  // tightest of its chunks' per-ring minima). Merge any shorter run into its
  // lower-scale neighbour, the same rule `EngagementFeedQuantizer.fragments`
  // applies to its own stretches.
  if (quantizer) {
    interface ScaleRun {
      scale: number
      start: number
      end: number
      length: number
      minFragmentLength: number
    }
    const runs: ScaleRun[] = []
    let runStart = 0
    for (let chunkIndex = 1; chunkIndex <= chunks.length; chunkIndex += 1) {
      const breaks = chunkIndex === chunks.length
        || chunks[chunkIndex].scale !== chunks[chunkIndex - 1].scale
        || (chunks[chunkIndex].cutIndex !== chunks[chunkIndex - 1].cutIndex
          && cuts[chunks[chunkIndex].cutIndex].moveIndex - cuts[chunks[chunkIndex - 1].cutIndex].moveIndex > 1)
      if (!breaks) continue
      let length = 0
      let minFragmentLength = Infinity
      for (let chunkIndex2 = runStart; chunkIndex2 < chunkIndex; chunkIndex2 += 1) {
        length += chunks[chunkIndex2].length
        if (chunks[chunkIndex2].minFragmentLength < minFragmentLength) minFragmentLength = chunks[chunkIndex2].minFragmentLength
      }
      runs.push({ scale: chunks[runStart].scale, start: runStart, end: chunkIndex, length, minFragmentLength })
      runStart = chunkIndex
    }
    // Two runs are emitted as one stretch only when their cut moves sit next
    // to each other in the stream — a non-cut move between them breaks what a
    // controller sees, so merging across one cannot repair a short run.
    const isAdjacent = (left: ScaleRun, right: ScaleRun): boolean => {
      const leftCut = chunks[left.end - 1].cutIndex
      const rightCut = chunks[right.start].cutIndex
      return leftCut === rightCut || cuts[rightCut].moveIndex - cuts[leftCut].moveIndex === 1
    }
    for (let runIndex = 0; runIndex < runs.length; ) {
      if (runs.length === 1 || runs[runIndex].length >= runs[runIndex].minFragmentLength - 1e-9) {
        runIndex += 1
        continue
      }
      const next = runs[runIndex + 1]
      const prev = runs[runIndex - 1]
      const adjacentBefore = prev !== undefined && isAdjacent(prev, runs[runIndex])
      const adjacentAfter = next !== undefined && isAdjacent(runs[runIndex], next)
      // Prefer a directly adjacent neighbour (only there does the merge grow
      // the emitted stretch); among adjacent ones prefer the lower scale, the
      // same rule EngagementFeedQuantizer.fragments uses. A run bounded by
      // non-cut moves on both sides keeps its scale — it is a lone fed
      // stretch, not an alternation.
      const targetIndex = adjacentAfter && (!adjacentBefore || next.scale <= prev.scale)
        ? runIndex + 1
        : adjacentBefore
          ? runIndex - 1
          : (next && (!prev || next.scale <= prev.scale) ? runIndex + 1 : runIndex - 1)
      const target = runs[targetIndex]
      // A minimum-fragment merge must not bridge the full-feed ceiling in
      // either direction. Extending a reduced run into a full-feed neighbour
      // holds the slot feed into material measured at or below nominal, and
      // absorbing a short full-feed run into a reduced one does the same from
      // the other side. A short run next to full feed is a genuine short slot
      // or a genuine short cleared gap (a neck crossing): it keeps its own
      // scale at its own length. Only bucket-to-bucket merges (both reduced)
      // are still consolidated.
      if (runs[runIndex].scale >= 1 || target.scale >= 1) {
        runIndex += 1
        continue
      }
      // A bucket-to-bucket merge takes the lower scale, so a merge that would
      // lower the higher-scale run by more than one rung is refused: a run
      // entitled to a near-full scale must not be dragged to the slot floor by
      // a slot it merely touches (issue #498, slice S9). Rung adjacency is the
      // quantizer's own rule — on the non-uniform ladder (#591) adjacent gaps
      // differ, so no single width expresses "one rung".
      if (!quantizer.scalesWithinOneRung(runs[runIndex].scale, target.scale)) {
        runIndex += 1
        continue
      }
      const mergedScale = Math.min(runs[runIndex].scale, target.scale)
      // Relabel the whole merged span, target included: the lower scale
      // extends over both runs, so the emitted chunks match the run table.
      const mergedStart = Math.min(runs[runIndex].start, target.start)
      const mergedEnd = Math.max(runs[runIndex].end, target.end)
      for (let chunkIndex = mergedStart; chunkIndex < mergedEnd; chunkIndex += 1) {
        chunks[chunkIndex].scale = mergedScale
      }
      target.scale = mergedScale
      target.length += runs[runIndex].length
      target.minFragmentLength = Math.min(runs[runIndex].minFragmentLength, target.minFragmentLength)
      target.start = mergedStart
      target.end = mergedEnd
      runs.splice(runIndex, 1)
      if (targetIndex < runIndex) runIndex = targetIndex
    }
  }

  // Pass E: rebuild the level's moves, splitting where the scale changes —
  // the same tail rebuild as applySlotFeedToLevel.
  const stamped: ToolpathMove[] = []
  let chunkCursor = 0
  for (let moveIndex = startIndex; moveIndex < moves.length; moveIndex += 1) {
    const move = moves[moveIndex]
    const moveChunks: SampledChunk[] = []
    while (chunkCursor < chunks.length && chunks[chunkCursor].move === move) {
      moveChunks.push(chunks[chunkCursor])
      chunkCursor += 1
    }
    if (moveChunks.length === 0) {
      // Cuts too short to chunk still carry the pointwise clamp: wherever
      // legacy slowed, engagement may only slow further.
      if (move.kind === 'cut' && slotSpans.length > 0 && move.feedScale === undefined) {
        let lowest = 1
        let touched = false
        for (const span of slotSpans) {
          if (pointSegmentDistanceSq(move.from.x, move.from.y, span.from.x, span.from.y, span.to.x, span.to.y) <= CLAMP_OVERLAP_EPS_SQ) {
            touched = true
            lowest = Math.min(lowest, span.scale)
          }
        }
        if (touched && lowest < 1) {
          stamped.push({ ...move, feedScale: lowest })
          continue
        }
      }
      stamped.push(move)
      continue
    }
    let fragmentStartT = 0
    let fragmentScale: number | null = null
    const emitFragment = (t0: number, t1: number, scale: number) => {
      stamped.push(sliceMoveForFeed(move, t0, t1, scale < 1 ? scale : undefined))
    }
    for (const chunk of moveChunks) {
      if (fragmentScale === null) {
        fragmentScale = chunk.scale
      } else if (chunk.scale !== fragmentScale) {
        emitFragment(fragmentStartT, chunk.t0, fragmentScale)
        fragmentStartT = chunk.t0
        fragmentScale = chunk.scale
      }
    }
    emitFragment(fragmentStartT, 1, fragmentScale ?? 1)
  }

  moves.length = startIndex
  for (const move of stamped) {
    moves.push(move)
  }
}

/**
 * Chunk boundaries along a cut move of the given length: a refined region
 * (refinedStep) spans refineSpan from each end that needs it, the middle uses
 * baseStep. Each region contributes a whole number of equal chunks, so the
 * boundaries are deterministic; overlapping refined regions on a short move
 * resolve to the head region only.
 */
function engagementChunkBoundaries(
  length: number,
  refinedStart: boolean,
  refinedEnd: boolean,
  baseStep: number,
  refinedStep: number,
  refineSpan: number,
): number[] {
  const boundaries: number[] = [0]
  const appendChunks = (from: number, to: number, step: number) => {
    if (to - from <= 0) return
    const count = Math.max(1, Math.ceil((to - from) / step))
    for (let index = 1; index < count; index += 1) {
      boundaries.push(from + ((to - from) * index) / count)
    }
  }
  const headEnd = refinedStart ? Math.min(refineSpan, length) : 0
  const tailStart = Math.max(refinedEnd ? length - refineSpan : length, headEnd)
  appendChunks(0, headEnd, refinedStep)
  appendChunks(headEnd, tailStart, baseStep)
  appendChunks(tailStart, length, refinedStep)
  boundaries.push(length)
  return boundaries
}

/**
 * The radial depth of cut the operation's feed was chosen for — the quantity
 * `nominalEngagement` has to be measured against.
 *
 * For every contour pattern that is `toolDiameter x stepover`, because the
 * stepover IS the radial bite. A trochoidal pocket does not work that way: its
 * stepover spaces the RINGS, as a fraction of the channel, and a ring is not a
 * cut. The cut is the orbit, and its radial bite per loop is the ADVANCE.
 *
 * Using the contour formula here put nominal at 1.571 rad on a 1/4 in cutter at
 * 0.5 stepover, where the orbit actually bites 0.644 rad — a bar above anything
 * the strategy ever does. Measured on work/trochoidal-pocket-test2.camj the
 * engagement control then reduced 0.7 % of moves, against 52.8 % for a contour
 * pocket on the same part. The direction of that error is the unsafe one: a bar
 * set too high runs full feed through exactly the heavy moves it exists to
 * catch.
 */
export function engagementRadialDepth(operation: Operation, toolDiameter: number): number {
  if (isTrochoidalPocket(operation)) {
    return resolveTrochoidalGeometry(operation, toolDiameter).advance
  }
  return toolDiameter * operation.stepover
}

/** Per-level feed application: the engagement path, or the shipped slot feed. */
export function applyLevelFeed(
  moves: ToolpathMove[],
  startIndex: number,
  operation: Operation,
  slotScale: number | null,
  slotDistance: number,
  ownTrailTolerance: number,
  toolDiameter: number,
  /** Kept for the shipped slot-feed path below; the engagement nominal derives
   *  its own depth from the operation, which is not the same number. */
  _stepoverDistance: number,
  telemetry: EngagementTelemetryAccumulator | null,
  cache: OffsetBandEngagementClassification | null = null,
): void {
  if (telemetry !== null && operation.pocketFeedReduction === 'engagement') {
    applyEngagementFeedToLevel(
      moves,
      startIndex,
      slotScale,
      toolDiameter,
      engagementRadialDepth(operation, toolDiameter),
      slotDistance,
      ownTrailTolerance,
      telemetry,
      cache,
    )
  } else if (slotScale !== null) {
    applySlotFeedToLevel(moves, startIndex, slotScale, slotDistance, ownTrailTolerance)
  }
}

/**
 * Will `transitionToCutEntry` link to `toXY` at depth, rather than descend onto
 * it?
 *
 * An XY lead (issue #695) only has work to do when the cutter is about to
 * ARRIVE on a contour from above: a contour reached by an at-depth link is
 * already engaged, there is no plunge to move off the surface, and the link is
 * the S-link's business. The predicate lives here, next to the branch it
 * mirrors, because a copy of it elsewhere would drift — and it did: a first
 * version that only asked "are we at safe Z" missed the retract-and-re-enter
 * path and left the island wall being plunged onto.
 */
export function transitionLinksAtDepth(
  from: ToolpathPoint | null,
  toXY: ToolpathPoint,
  safeZ: number,
  maxLinkDistance: number,
  safeLinkCheck?: SafeLinkCheck,
): boolean {
  if (!from) return false
  const distance = Math.hypot(toXY.x - from.x, toXY.y - from.y)
  if (distance <= XY_ALIGN_EPS) return false
  const isStartingFromSafeZ = Math.abs(from.z - safeZ) <= XY_ALIGN_EPS
  const isDescendingToCut = toXY.z < safeZ - XY_ALIGN_EPS
  if (isStartingFromSafeZ && isDescendingToCut) return false
  if (distance > maxLinkDistance) return false
  return !safeLinkCheck || safeLinkCheck(from, toXY)
}

export function transitionToCutEntry(
  moves: ToolpathMove[],
  from: ToolpathPoint | null,
  toXY: ToolpathPoint,
  safeZ: number,
  maxLinkDistance: number,
  safeLinkCheck?: SafeLinkCheck,
  entryPolicy?: EntryPolicy,
): ToolpathPoint {
  if (from) {
    const dx = toXY.x - from.x
    const dy = toXY.y - from.y
    const distance = Math.hypot(dx, dy)
    const dz = toXY.z - from.z

    // Same XY (within epsilon): no XY travel needed. If Z descends, plunge
    // straight down to the next cut start rather than retracting to safe Z
    // and re-plunging. If Z ascends, rapid up. Same Z: no-op.
    if (distance <= XY_ALIGN_EPS) {
      if (dz < -XY_ALIGN_EPS) {
        if (entryPolicy) {
          const safePosition = retractToSafe(moves, from, safeZ)
          return pushRapidAndPlunge(moves, safePosition, toXY, safeZ, entryPolicy)
        }
        moves.push({ kind: 'plunge', from, to: toXY })
      } else if (dz > XY_ALIGN_EPS) {
        moves.push({ kind: 'rapid', from, to: toXY })
      }
      return toXY
    }

    const isStartingFromSafeZ = Math.abs(from.z - safeZ) <= XY_ALIGN_EPS
    const isDescendingToCut = toXY.z < safeZ - XY_ALIGN_EPS
    if (isStartingFromSafeZ && isDescendingToCut) {
      // After a level retract, keep XY travel at safe Z and enter the next level vertically.
      return pushRapidAndPlunge(moves, from, toXY, safeZ, entryPolicy)
    }

    if (distance <= maxLinkDistance) {
      // Direct cut link — works across Z levels (3D cut moves are valid
      // for ramping between layers in roughing/surface operations). When
      // a safe-link check is supplied it must also approve the segment;
      // this is the path used by 3D roughing to link offset rings at Z
      // inside the previously cleared area instead of round-tripping
      // through safe Z.
      if (!safeLinkCheck || safeLinkCheck(from, toXY)) {
        moves.push({
          kind: 'cut',
          from,
          to: toXY,
        })
        return toXY
      }
    }
  }

  const safePosition = retractToSafe(moves, from, safeZ)
  return pushRapidAndPlunge(moves, safePosition, toXY, safeZ, entryPolicy)
}

export function generateStepLevels(topZ: number, bottomZ: number, stepdown: number): number[] {
  if (!(stepdown > 0)) {
    return [bottomZ]
  }

  const descending = bottomZ < topZ
  if (!descending) {
    return [bottomZ]
  }

  const levels: number[] = []
  let current = topZ
  while (current - stepdown > bottomZ) {
    current -= stepdown
    levels.push(current)
  }
  levels.push(bottomZ)
  return levels
}

export function resolveBandBottomZ(band: ResolvedPocketBand, operation: Operation): number | null {
  const descending = band.bottomZ < band.topZ
  const axialLeave = Math.max(0, operation.stockToLeaveAxial)
  const effectiveBottom = descending
    ? band.bottomZ + axialLeave
    : band.bottomZ - axialLeave

  if (descending && effectiveBottom >= band.topZ) {
    return null
  }

  if (!descending && effectiveBottom <= band.topZ) {
    return null
  }

  return effectiveBottom
}

export function updateBounds(bounds: ToolpathBounds | null, point: ToolpathPoint): ToolpathBounds {
  if (!bounds) {
    return {
      minX: point.x,
      minY: point.y,
      minZ: point.z,
      maxX: point.x,
      maxY: point.y,
      maxZ: point.z,
    }
  }

  return {
    minX: Math.min(bounds.minX, point.x),
    minY: Math.min(bounds.minY, point.y),
    minZ: Math.min(bounds.minZ, point.z),
    maxX: Math.max(bounds.maxX, point.x),
    maxY: Math.max(bounds.maxY, point.y),
    maxZ: Math.max(bounds.maxZ, point.z),
  }
}

export function buildInsetRegions(
  region: ResolvedPocketRegion,
  delta: number,
  units: Units,
  outerJoinType: number = ClipperLib.JoinType.jtMiter,
  islandJoinType: number = outerJoinType,
): ResolvedPocketRegion[] {
  const scale = DEFAULT_CLIPPER_SCALE
  const outerPath = toClipperPath(normalizeWinding(region.outer, false), scale)
  const islandPaths = region.islands.map((island) => toClipperPath(normalizeWinding(island, false), scale))

  const insetOuterPaths = offsetPaths([outerPath], -delta * scale, units, outerJoinType)
  if (insetOuterPaths.length === 0) {
    return []
  }

  const expandedIslandPaths = offsetPaths(islandPaths, delta * scale, units, islandJoinType)
  const clipped = executeDifference(insetOuterPaths, expandedIslandPaths)
  return polyTreeToRegions(clipped, region.targetFeatureIds, region.islandFeatureIds, scale)
    .filter((nextRegion) => nextRegion.outer.length >= 3)
}

export function buildContourLoops(regions: ResolvedPocketRegion[]): Point[][] {
  const contours: Point[][] = []

  for (const region of regions) {
    if (region.outer.length >= 3) {
      contours.push(region.outer)
    }

    for (const island of region.islands) {
      if (island.length >= 3) {
        contours.push(island)
      }
    }
  }

  return contours
}

function buildExpandedIslandContours(
  regions: ResolvedPocketRegion[],
  delta: number,
  units: Units,
  joinType: number,
): Point[][] {
  const scale = DEFAULT_CLIPPER_SCALE
  return regions.flatMap((region) => {
    const islandPaths = region.islands.map((island) => toClipperPath(normalizeWinding(island, false), scale))
    return offsetPaths(islandPaths, delta * scale, units, joinType)
      .map((path) => restoreHoleWinding(fromClipperPath(path, scale)))
      .filter((island) => island.length >= 3)
  })
}

/**
 * Put an island ring back into hole winding after an outward offset (issue
 * #706).
 *
 * The offset above normalizes every island to outer (CCW) winding first,
 * because a hole-wound path would shrink instead of expanding. Nothing
 * converted it back, so the rings came out wound like outer contours and the
 * downstream direction pass read them as pocket wall: `applyContourDirection`
 * assumes every contour it is handed shares one role, and by winding these
 * looked like they did. The island was then cut in the same rotational sense as
 * the wall — climb-milled when conventional was asked for, and the reverse, on
 * every rounded pocket finish with an island.
 *
 * Reversing here rather than classifying at the call site keeps that assumption
 * true of the input: what this construction returns is a hole ring, so it says
 * so, and the unrounded branch's rings — which come out of `buildInsetRegions`
 * already wound as holes — keep arriving the same way.
 *
 * The point list is reversed as-is, with no closing point appended, so the
 * emitted geometry is what this function returned before and only the traversal
 * sense changes.
 */
function restoreHoleWinding(points: Point[]): Point[] {
  if (points.length < 3) return points
  return isClockwise(points) ? points : [...points].reverse()
}

/**
 * Orient the open island-cleanup runs to the requested cut direction (issue
 * #706).
 *
 * These runs follow island geometry, so the tool rides outside the ring they
 * clean — the mirror of the wall's role. They are open polylines, so the
 * closed-contour direction pass in `cutClosedContours` never sees them, and a
 * run's own signed area cannot say what role it plays:
 * `applyContourDirectionBySide` takes both from the caller, which is what its
 * per-contour role and open-polyline branch exist for.
 *
 * Applied *after* `orderOpenSegmentsGreedy`, not before. That ordering picks
 * each run's start by proximity to the current position, so it re-reverses
 * whatever winding arrives and a direction set first is discarded — measured:
 * reversing at the assignment changed nothing. Ordering first keeps the
 * nearest-first sequence; the run is then traversed the way the setting asks,
 * which can put its start at the far end. Honoring the direction is worth the
 * longer approach.
 */
function applyIslandCleanupRunDirection(runs: Point[][], direction: CutDirection): Point[][] {
  if (runs.length === 0) return runs
  const roles = runs.map(() => false)
  return applyContourDirectionBySide(runs, direction, 'tool-inside', roles, undefined, roles)
}

/**
 * The tool-centre domain of a finish wall pass: each region's outer boundary
 * eroded by the wall delta. A cut whose centre leaves this is a cut into the
 * pocket wall.
 *
 * Islands are deliberately *not* subtracted. What this domain exists to clip
 * are the island rings, which lie exactly on the boundary of the
 * island-expanded region -- subtracting it would decide every ring on a
 * tangency instead of on whether the cutter fits.
 */
function buildWallCentreDomain(
  regions: ResolvedPocketRegion[],
  delta: number,
  units: Units,
  joinType: number,
): ClipperPath[] {
  const scale = DEFAULT_CLIPPER_SCALE
  return regions.flatMap((region) => offsetPaths(
    [toClipperPath(normalizeWinding(region.outer, false), scale)],
    -delta * scale,
    units,
    joinType,
  ))
}

function polylineLeavesDomain(points: Point[], domain: ClipperPath[]): boolean {
  if (domain.length === 0) return true
  const clipper = new ClipperLib.Clipper()
  addOpenSubject(clipper, toClipperPath(points, DEFAULT_CLIPPER_SCALE))
  clipper.AddPaths(domain, ClipperLib.PolyType.ptClip, true)
  const tree = new ClipperLib.PolyTree()
  clipper.Execute(
    ClipperLib.ClipType.ctDifference,
    tree,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero,
  )
  return openPathsFromPolyTree(tree).length > 0
}

interface WallDomainResult {
  kept: Point[][]
  /** A pass was dropped, so the island wall is not finished everywhere. */
  dropped: boolean
}

/**
 * Keep only the island passes the cutter can follow without leaving the pocket
 * (issue #746).
 *
 * The rounded finish builds its island passes by offsetting the raw island
 * outward -- the ring at the finish delta, the acute-corner cleanups one
 * stepover further out. Neither construction can see the pocket wall, so when
 * the stock between island and wall is narrower than the cutter the pass runs
 * outside the pocket and gouges the wall. The direct offset is still the right
 * construction: it is what guarantees the island gets its own full finished
 * ring, which taking the ring out of the clipped region tree loses whenever the
 * difference merges the island hole into the outer boundary (issue #550). What
 * it was missing is that a pass is only valid where the cutter fits.
 *
 * Dropped whole rather than trimmed to the surviving spans, for two reasons.
 * For the ring it costs nothing: a ring can only leave the domain by crossing
 * it, and where it crosses, the expanded island stops being a hole in the
 * rounded wall regions and folds into their OUTER contour, which this same pass
 * already cuts -- so the spans would retrace a just-finished wall vertex for
 * vertex. For a cleanup run it is the safe choice: trimming an arc that pokes
 * out through its middle leaves two fragments either side of the island tip,
 * and the emission links consecutive runs at depth, so the link between them
 * cuts straight across the island the arc was cleaning around.
 */
function passesInsideWallDomain(passes: Point[][], domain: ClipperPath[], closed: boolean): WallDomainResult {
  const result: WallDomainResult = { kept: [], dropped: false }
  for (const pass of passes) {
    if (pass.length < (closed ? 3 : 2)) continue
    // A closed pass is walked with its seam segment included.
    if (polylineLeavesDomain(closed ? [...pass, pass[0]] : pass, domain)) result.dropped = true
    else result.kept.push(pass)
  }
  return result
}

function withoutDuplicateClosingPoint(points: Point[]): Point[] {
  return points.length > 1 && pointEpsilonEqual(points[0], points[points.length - 1])
    ? points.slice(0, -1)
    : points
}

function isAcuteCorner(points: Point[], index: number): boolean {
  const count = points.length
  if (count < 3) return false
  const current = points[index]
  const previous = points[(index + count - 1) % count]
  const next = points[(index + 1) % count]
  const previousVector = { x: previous.x - current.x, y: previous.y - current.y }
  const nextVector = { x: next.x - current.x, y: next.y - current.y }
  const previousLength = Math.hypot(previousVector.x, previousVector.y)
  const nextLength = Math.hypot(nextVector.x, nextVector.y)
  if (previousLength <= 1e-9 || nextLength <= 1e-9) return false
  const cosine = (
    previousVector.x * nextVector.x + previousVector.y * nextVector.y
  ) / (previousLength * nextLength)
  return cosine > 1e-6
}

function circularPointRun(points: Point[], start: number, end: number): Point[] {
  const run: Point[] = []
  for (let index = start; ; index = (index + 1) % points.length) {
    run.push(points[index])
    if (index === end) break
  }
  return run
}

function extractRoundedCornerSegment(contour: Point[], corner: Point, delta: number): Point[] {
  if (contour.length < 2) return []
  const threshold = delta + Math.max(delta * 0.04, 2 / DEFAULT_CLIPPER_SCALE)
  const withinThreshold = (index: number) =>
    Math.sqrt(distanceSquared(contour[(index + contour.length) % contour.length], corner)) <= threshold
  let nearestIndex = 0
  let nearestDistance = Number.POSITIVE_INFINITY
  for (let index = 0; index < contour.length; index += 1) {
    const distance = distanceSquared(contour[index], corner)
    if (distance < nearestDistance) {
      nearestIndex = index
      nearestDistance = distance
    }
  }
  if (Math.sqrt(nearestDistance) > threshold) return []

  let start = nearestIndex
  for (let scanned = 0; scanned < contour.length - 1 && withinThreshold(start - 1); scanned += 1) {
    start = (start + contour.length - 1) % contour.length
  }
  let end = nearestIndex
  for (let scanned = 0; scanned < contour.length - 1 && withinThreshold(end + 1); scanned += 1) {
    end = (end + 1) % contour.length
  }

  const segment = circularPointRun(contour, start, end)
  return segment.length >= 2 ? segment : []
}

function buildAcuteIslandCornerCleanupSegments(regions: ResolvedPocketRegion[], delta: number, units: Units): Point[][] {
  const scale = DEFAULT_CLIPPER_SCALE
  const segments: Point[][] = []
  for (const region of regions) {
    for (const island of region.islands) {
      const sourcePoints = withoutDuplicateClosingPoint(island)
      const acuteCorners = sourcePoints.filter((_, index) => isAcuteCorner(sourcePoints, index))
      if (acuteCorners.length === 0) continue

      const islandPath = toClipperPath(normalizeWinding(sourcePoints, false), scale)
      const offsetContours = offsetPaths([islandPath], delta * scale, units, ClipperLib.JoinType.jtRound)
        .map((path) => fromClipperPath(path, scale))
        .filter((contour) => contour.length >= 3)
      for (const corner of acuteCorners) {
        const candidates = offsetContours
          .map((contour) => extractRoundedCornerSegment(contour, corner, delta))
          .filter((segment) => segment.length >= 2)
        if (candidates.length > 0) {
          segments.push(candidates.sort((left, right) => right.length - left.length)[0])
        }
      }
    }
  }
  return segments
}

export function buildOuterContours(regions: ResolvedPocketRegion[]): Point[][] {
  return regions
    .map((region) => region.outer)
    .filter((contour) => contour.length >= 3)
}

export function buildPocketFloorContours(
  regions: ResolvedPocketRegion[],
  initialInset: number,
  stepoverDistance: number,
  units: Units,
): Point[][] {
  const contours: Point[][] = []
  const minStepover = 1 / DEFAULT_CLIPPER_SCALE
  const effectiveStepover = Math.max(stepoverDistance, minStepover)
  let currentRegions = regions.flatMap((region) => buildInsetRegions(region, initialInset, units))

  // Floor cleanup should not implicitly double as a wall-finish contour.
  // Start one stepover inside the finish boundary so "Finish floor" can be
  // used independently from "Finish walls".
  currentRegions = currentRegions.flatMap((region) => buildInsetRegions(region, effectiveStepover, units))

  while (currentRegions.length > 0) {
    const loops = buildOuterContours(currentRegions)
    if (loops.length === 0) {
      break
    }

    appendAll(contours, loops)
    currentRegions = currentRegions.flatMap((region) => buildInsetRegions(region, effectiveStepover, units))
  }

  return contours
}

function pointEpsilonEqual(a: Point, b: Point): boolean {
  return Math.abs(a.x - b.x) <= 1e-9 && Math.abs(a.y - b.y) <= 1e-9
}

function polygonYBounds(points: Point[]): { minY: number; maxY: number } | null {
  if (points.length < 3) {
    return null
  }

  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const point of points) {
    minY = Math.min(minY, point.y)
    maxY = Math.max(maxY, point.y)
  }

  return Number.isFinite(minY) && Number.isFinite(maxY) ? { minY, maxY } : null
}

function scanlineCrossings(points: Point[], y: number, intersections: number[]): void {
  const closed =
    points.length > 0 && pointEpsilonEqual(points[0], points[points.length - 1])
      ? points
      : [...points, points[0]]

  for (let index = 0; index < closed.length - 1; index += 1) {
    const a = closed[index]
    const b = closed[index + 1]

    if (Math.abs(a.y - b.y) <= 1e-9) {
      continue
    }

    const intersects =
      (a.y <= y && b.y > y) ||
      (b.y <= y && a.y > y)

    if (!intersects) {
      continue
    }

    const t = (y - a.y) / (b.y - a.y)
    intersections.push(a.x + (b.x - a.x) * t)
  }
}

function pairScanlineCrossings(intersections: number[]): Array<[number, number]> {
  intersections.sort((left, right) => left - right)

  const intervals: Array<[number, number]> = []
  for (let index = 0; index + 1 < intersections.length; index += 2) {
    const start = intersections[index]
    const end = intersections[index + 1]
    if (end - start > 1e-9) {
      intervals.push([start, end])
    }
  }

  return intervals
}

function scanlineIntervals(points: Point[], y: number): Array<[number, number]> {
  const intersections: number[] = []
  scanlineCrossings(points, y, intersections)
  return pairScanlineCrossings(intersections)
}

/** Even-odd inside intervals of a loop set whose holes are loops of their own. */
function evenOddScanlineIntervals(loops: Point[][], y: number): Array<[number, number]> {
  const intersections: number[] = []
  for (const loop of loops) {
    scanlineCrossings(loop, y, intersections)
  }
  return pairScanlineCrossings(intersections)
}

function subtractIntervals(
  baseIntervals: Array<[number, number]>,
  clipIntervals: Array<[number, number]>,
): Array<[number, number]> {
  let remaining = [...baseIntervals]

  for (const [clipStart, clipEnd] of clipIntervals) {
    const next: Array<[number, number]> = []
    for (const [start, end] of remaining) {
      if (clipEnd <= start || clipStart >= end) {
        next.push([start, end])
        continue
      }

      if (clipStart > start) {
        next.push([start, clipStart])
      }
      if (clipEnd < end) {
        next.push([clipEnd, end])
      }
    }
    remaining = next
  }

  return remaining.filter(([start, end]) => end - start > 1e-9)
}

/** Both lists ascending and disjoint; the result is too. */
function intersectIntervals(
  baseIntervals: Array<[number, number]>,
  clipIntervals: Array<[number, number]>,
): Array<[number, number]> {
  const kept: Array<[number, number]> = []
  for (const [start, end] of baseIntervals) {
    for (const [clipStart, clipEnd] of clipIntervals) {
      const from = Math.max(start, clipStart)
      const to = Math.min(end, clipEnd)
      if (to - from > 1e-9) {
        kept.push([from, to])
      }
    }
  }
  return kept
}

function rotatePoint(point: Point, cosTheta: number, sinTheta: number): Point {
  return {
    x: point.x * cosTheta - point.y * sinTheta,
    y: point.x * sinTheta + point.y * cosTheta,
  }
}

function distanceSquared(a: Point, b: Point): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return dx * dx + dy * dy
}

function contourNearestVertexIndex(points: Point[], anchor: Point): { index: number; distance: number } {
  let bestIndex = 0
  let bestDistance = Number.POSITIVE_INFINITY

  for (let index = 0; index < points.length; index += 1) {
    const distance = distanceSquared(anchor, points[index])
    if (distance < bestDistance) {
      bestIndex = index
      bestDistance = distance
    }
  }

  return { index: bestIndex, distance: bestDistance }
}

function contourNearestVertexDistance(points: Point[], anchor: Point): number {
  return contourNearestVertexIndex(points, anchor).distance
}

function rotateClosedContour(points: Point[], startIndex: number): Point[] {
  if (points.length <= 1 || startIndex <= 0 || startIndex >= points.length) {
    return points
  }

  return [...points.slice(startIndex), ...points.slice(0, startIndex)]
}

function contourEntryDistanceSquared(points: Point[], anchor: Point): number {
  if (points.length === 0) {
    return Number.POSITIVE_INFINITY
  }

  return contourNearestVertexDistance(points, anchor)
}

export function rotateContourToNearestEntry(points: Point[], anchor: Point | null): Point[] {
  if (points.length === 0 || anchor === null) {
    return points
  }

  const { index } = contourNearestVertexIndex(points, anchor)
  return rotateClosedContour(points, index)
}

/**
 * Start a lone loop at the point closest to the tool (#1491). A loop may repeat
 * its first point at the end. Left in, the repeat would land mid-loop as a move
 * of no length.
 */
export function startLoopNearest(points: Point[], anchor: Point | null): Point[] {
  if (points.length === 0 || anchor === null) return points
  const closes = points.length > 1 && samePointXY(points[0], points[points.length - 1])
  return rotateContourToNearestEntry(closes ? points.slice(0, -1) : points, anchor)
}

function rotateContourToBestEntry(
  points: Point[],
  fromAnchor: Point | null,
  nextAnchors: Point[],
): Point[] {
  if (points.length === 0) {
    return points
  }

  let bestIndex = 0
  let bestScore = Number.POSITIVE_INFINITY

  for (let index = 0; index < points.length; index += 1) {
    const candidate = points[index]
    const fromDistance = fromAnchor ? distanceSquared(fromAnchor, candidate) : 0
    const nextDistance = nextAnchors.length > 0
      ? Math.min(...nextAnchors.map((anchor) => distanceSquared(anchor, candidate)))
      : 0
    const score = fromDistance + nextDistance

    if (score < bestScore) {
      bestIndex = index
      bestScore = score
    }
  }

  return rotateClosedContour(points, bestIndex)
}

function contourAnchorPoint(points: Point[]): Point | null {
  const first = points[0]
  return first ? { x: first.x, y: first.y } : null
}

function regionEntryDistanceSquared(region: ResolvedPocketRegion, anchor: Point): number {
  return contourEntryDistanceSquared(region.outer, anchor)
}

export function orderRegionsGreedy(regions: ResolvedPocketRegion[], start: Point | null): ResolvedPocketRegion[] {
  if (regions.length <= 1 || start === null) {
    return regions
  }

  const remaining = [...regions]
  const ordered: ResolvedPocketRegion[] = []
  let current = start

  while (remaining.length > 0) {
    let bestIndex = 0
    let bestDistance = Number.POSITIVE_INFINITY

    for (let index = 0; index < remaining.length; index += 1) {
      const distance = regionEntryDistanceSquared(remaining[index], current)
      if (distance < bestDistance) {
        bestIndex = index
        bestDistance = distance
      }
    }

    const [nextRegion] = remaining.splice(bestIndex, 1)
    ordered.push(nextRegion)
    current = contourAnchorPoint(nextRegion.outer) ?? current
  }

  return ordered
}

export function orderClosedContoursGreedy(contours: Point[][], start: Point | null): Point[][] {
  if (contours.length <= 1 || start === null) {
    return contours
  }

  const remaining = contours
    .filter((contour) => contour.length >= 3)
    .map((contour) => [...contour])
  const ordered: Point[][] = []
  let current = start

  while (remaining.length > 0) {
    let bestIndex = 0
    let bestDistance = Number.POSITIVE_INFINITY

    for (let index = 0; index < remaining.length; index += 1) {
      const distance = contourEntryDistanceSquared(remaining[index], current)
      if (distance < bestDistance) {
        bestIndex = index
        bestDistance = distance
      }
    }

    const [nextContour] = remaining.splice(bestIndex, 1)
    const rotated = rotateContourToNearestEntry(nextContour, current)
    ordered.push(rotated)
    current = contourAnchorPoint(rotated) ?? current
  }

  return ordered
}

export function orderClosedContoursGreedyPreservingRotation(contours: Point[][], start: Point | null): Point[][] {
  if (contours.length <= 1 || start === null) {
    return contours
  }

  const remaining = contours
    .filter((contour) => contour.length >= 3)
    .map((contour) => [...contour])
  const ordered: Point[][] = []
  let current = start

  while (remaining.length > 0) {
    let bestIndex = 0
    let bestDistance = Number.POSITIVE_INFINITY

    for (let index = 0; index < remaining.length; index += 1) {
      const distance = contourEntryDistanceSquared(remaining[index], current)
      if (distance < bestDistance) {
        bestIndex = index
        bestDistance = distance
      }
    }

    const [nextContour] = remaining.splice(bestIndex, 1)
    ordered.push(nextContour)
    current = contourAnchorPoint(nextContour) ?? current
  }

  return ordered
}

export function orderOpenSegmentsGreedy(segments: Point[][], start: Point | null): Point[][] {
  if (segments.length <= 1 || start === null) {
    return segments
  }

  const remaining = segments
    .filter((segment) => segment.length >= 2)
    .map((segment) => [...segment])
  const ordered: Point[][] = []
  let current = start

  while (remaining.length > 0) {
    let bestIndex = 0
    let bestReverse = false
    let bestDistance = Number.POSITIVE_INFINITY

    for (let index = 0; index < remaining.length; index += 1) {
      const segment = remaining[index]
      const first = segment[0]
      const last = segment[segment.length - 1]
      const forwardDistance = distanceSquared(current, first)
      if (forwardDistance < bestDistance) {
        bestIndex = index
        bestReverse = false
        bestDistance = forwardDistance
      }

      const reverseDistance = distanceSquared(current, last)
      if (reverseDistance < bestDistance) {
        bestIndex = index
        bestReverse = true
        bestDistance = reverseDistance
      }
    }

    const [nextSegment] = remaining.splice(bestIndex, 1)
    const orderedSegment = bestReverse ? [...nextSegment].reverse() : nextSegment
    ordered.push(orderedSegment)
    current = orderedSegment[orderedSegment.length - 1]
  }

  return ordered
}

/**
 * Raster scan lines over `regions`. With `reach` — even-odd loops — each span is
 * clipped to it, keeping the lines where the unclipped raster puts them: a
 * raster rebuilt over a smaller area shifts its phase with that area's bounds
 * and can leave a strip along an edge running parallel to the lines.
 */
export function buildPocketParallelSegments(
  regions: ResolvedPocketRegion[],
  stepoverDistance: number,
  angleDeg: number,
  reach?: Point[][],
): Point[][] {
  const segments: Point[][] = []
  const minStepover = 1 / DEFAULT_CLIPPER_SCALE
  const step = Math.max(stepoverDistance, minStepover)
  const angleRad = (angleDeg * Math.PI) / 180
  const cosForward = Math.cos(angleRad)
  const sinForward = Math.sin(angleRad)
  const cosInverse = Math.cos(-angleRad)
  const sinInverse = Math.sin(-angleRad)
  const rotatedReach = reach?.map((loop) => loop.map((point) => rotatePoint(point, cosInverse, sinInverse)))

  regions.forEach((region, regionIndex) => {
    const rotatedOuter = region.outer.map((point) => rotatePoint(point, cosInverse, sinInverse))
    const rotatedIslands = region.islands.map((island) => island.map((point) => rotatePoint(point, cosInverse, sinInverse)))
    const bounds = polygonYBounds(rotatedOuter)
    if (!bounds) {
      return
    }

    let scanIndex = 0
    for (let y = bounds.minY + step / 2; y < bounds.maxY - step / 2 + 1e-9; y += step) {
      const outerIntervals = scanlineIntervals(rotatedOuter, y)
      if (outerIntervals.length === 0) {
        scanIndex += 1
        continue
      }

      const islandIntervals = rotatedIslands.flatMap((island) => scanlineIntervals(island, y))
      const fillIntervals = subtractIntervals(outerIntervals, islandIntervals)
      const cutIntervals = rotatedReach
        ? intersectIntervals(fillIntervals, evenOddScanlineIntervals(rotatedReach, y))
        : fillIntervals

      for (const [startX, endX] of cutIntervals) {
        const left = rotatePoint({ x: startX, y }, cosForward, sinForward)
        const right = rotatePoint({ x: endX, y }, cosForward, sinForward)
        const reverse = (regionIndex + scanIndex) % 2 === 1
        segments.push(reverse ? [right, left] : [left, right])
      }

      scanIndex += 1
    }
  })

  return segments
}

interface TangentSLinkSplice {
  cutMoves: ToolpathMove[]
  nextPosition: ToolpathPoint
}

/**
 * Replace one trailing straight planar link with a tangent S and re-seam its
 * arrival contour. Two link shapes share this transition, so keeping the
 * splice here prevents the paths drifting:
 * - legacy (#545): exactly one appended move — a planar direct cut link whose
 *   exit tangent comes from the previous contour's closing chord.
 * - entry (#581): a synthesized helix/ramp ends in one straight planar
 *   lead_in handoff; its exit tangent is the entry path's own final chord.
 *   The handoff is recognized by its emission-time mark — a trailing
 *   flat-revolution chord is structurally identical to a handoff.
 * When no S fits, the straight link stays.
 */
export function spliceTangentSLink(
  moves: ToolpathMove[],
  linkStartIndex: number,
  contour: Point[],
  cutMoves: ToolpathMove[],
  tangentLink: TangentLinkOptions | undefined,
): TangentSLinkSplice | null {
  if (!tangentLink || cutMoves.length === 0 || moves.length <= linkStartIndex || linkStartIndex === 0) {
    return null
  }

  const legacySingle = moves.length === linkStartIndex + 1
  const linkIndex = moves.length - 1
  const linkMove = moves[linkIndex]
  const previous = moves[linkIndex - 1]
  if (legacySingle) {
    if (linkMove.kind !== 'cut' || previous.kind !== 'cut') return null
  } else if (!isEntryHandoffMove(linkMove)) {
    return null
  }
  if (
    Math.abs(previous.to.x - linkMove.from.x) > 1e-9
    || Math.abs(previous.to.y - linkMove.from.y) > 1e-9
    // The S is an XY planar link; a ramping cut link (3D) has no planar S and
    // must not be spliced at the wrong Z.
    || Math.abs(linkMove.from.z - linkMove.to.z) > 1e-9
  ) {
    return null
  }

  const exitTangentX = linkMove.from.x - previous.from.x
  const exitTangentY = linkMove.from.y - previous.from.y
  const exitTangentLen = Math.hypot(exitTangentX, exitTangentY)
  const linkDx = linkMove.to.x - linkMove.from.x
  const linkDy = linkMove.to.y - linkMove.from.y
  const linkLen = Math.hypot(linkDx, linkDy)
  const firstChordDx = cutMoves[0].to.x - cutMoves[0].from.x
  const firstChordDy = cutMoves[0].to.y - cutMoves[0].from.y
  const firstChordLen = Math.hypot(firstChordDx, firstChordDy)
  if (exitTangentLen <= 1e-9 || linkLen <= 1e-9 || firstChordLen <= 1e-9) return null

  const turnOf = (ax: number, ay: number, bx: number, by: number): number =>
    Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by)))))
  const exitTurn = turnOf(exitTangentX, exitTangentY, linkDx, linkDy)
  const entryTurn = turnOf(linkDx, linkDy, firstChordDx, firstChordDy)
  // Skip the S only when BOTH ends are already tangent — a link with one
  // shallow end and one sharp end still needs the curve.
  if (exitTurn < (10 * Math.PI) / 180 && entryTurn < (10 * Math.PI) / 180) return null

  const result = tangentSLink(
    linkMove.from,
    { x: exitTangentX / exitTangentLen, y: exitTangentY / exitTangentLen },
    contour,
    tangentLink,
  )
  if (result === null) return null

  const z = linkMove.from.z
  const sMoves: ToolpathMove[] = []
  for (let index = 1; index < result.points.length; index += 1) {
    sMoves.push(sampledCutMove(result.points[index - 1], result.points[index], z))
  }
  if (sMoves.length === 0) return null

  moves.splice(linkIndex, 1, ...sMoves)
  const rotated = [...contour.slice(result.arrivalIndex), ...contour.slice(0, result.arrivalIndex)]
  return {
    cutMoves: toClosedCutMoves(rotated, z),
    nextPosition: sMoves[sMoves.length - 1].to,
  }
}

export function cutClosedContours(
  moves: ToolpathMove[],
  contours: Point[][],
  z: number,
  safeZ: number,
  maxLinkDistance: number,
  currentPosition: ToolpathPoint | null,
  preserveContourRotation = false,
  direction: CutDirection = 'conventional',
  safeLinkCheck?: SafeLinkCheck,
  entryPolicy?: EntryPolicy,
  tangentLink?: TangentLinkOptions,
  contoursAlreadyDirected = false,
  xyLead?: XyLeadContext,
  /**
   * Keep a requested ramp on the loop it enters (issue #990). Decided here
   * because the loops of one batch are reordered and re-seamed below, so only
   * this function knows which loop, from which start, an entry belongs to.
   */
  rampOnContour = false,
): ToolpathPoint | null {
  const directedContours = contoursAlreadyDirected
    ? contours
    : applyContourDirection(contours, direction)
  const start = currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null
  // The greedy order leaves a lone loop alone, but it too starts at the point
  // closest to the tool (#1491). That must not turn a lift into an unchecked
  // link at depth, so it links only where its own start point would have. A
  // helix or ramp needs room beside the start, so those loops stay as they are.
  const loneLoop = directedContours.length === 1 && !preserveContourRotation && !entryPolicy
    ? directedContours[0]
    : null
  const orderedContours = loneLoop
    ? [startLoopNearest(loneLoop, start)]
    : preserveContourRotation
      ? orderClosedContoursGreedyPreservingRotation(directedContours, start)
      : orderClosedContoursGreedy(directedContours, start)
  const linkCheck: SafeLinkCheck | undefined = loneLoop && !transitionLinksAtDepth(
    currentPosition, contourStartPoint(loneLoop, z), safeZ, maxLinkDistance, safeLinkCheck,
  ) ? () => false : safeLinkCheck

  let nextPosition = currentPosition
  for (const contour of orderedContours) {
    // XY lead-in (issue #695). A context arrives only for contours that define
    // a surface which survives into the part, and only a FULL entry is
    // retargeted: a contour reached by an at-depth link is already engaged, so
    // there is no plunge to move and the link stays the S-link's business.
    // The plan re-seams the contour at the vertex it can reach tangentially and
    // sends the descent to the arc's far end instead of onto the surface.
    const isFullEntry = !transitionLinksAtDepth(
      nextPosition,
      contourStartPoint(contour, z),
      safeZ,
      maxLinkDistance,
      linkCheck,
    )
    const leadPlan = planWallLeadIn(xyLead, contour, isFullEntry, nextPosition)
    const ring = rotateRingForLead(contour, leadPlan)
    const entryPoint = leadPlan
      ? { x: leadPlan.staging.x, y: leadPlan.staging.y, z }
      : contourStartPoint(contour, z)
    const linkStartIndex = moves.length
    nextPosition = transitionToCutEntry(
      moves,
      nextPosition,
      entryPoint,
      safeZ,
      maxLinkDistance,
      linkCheck,
      rampOnContour ? withEntryRampPath(entryPolicy, { points: ring, closed: true }) : entryPolicy,
    )
    if (leadPlan && xyLead) {
      nextPosition = emitXyLead(moves, nextPosition, leadPlan, z, xyLead.options, 'lead_in')
    }
    let cutMoves = toClosedCutMoves(ring, z)
    // A lead already arrives on the ring tangent-continuously and has already
    // chosen the seam; the S-link splice would re-seam the same ring against a
    // link that is no longer there.
    const tangentSplice = leadPlan
      ? null
      : spliceTangentSLink(moves, linkStartIndex, contour, cutMoves, tangentLink)
    if (tangentSplice) {
      cutMoves = tangentSplice.cutMoves
      nextPosition = tangentSplice.nextPosition
    }
    appendAll(moves, cutMoves)
    nextPosition = cutMoves.at(-1)?.to ?? nextPosition
    // Leave the surface along an arc too, and do it HERE rather than once at
    // the end of the level: emitting it per level departs every wall but the
    // last by simply stopping and travelling away, which rubs the finished
    // surface exactly as the plunge did on the way in (issue #695).
    const cutContour = closedContourFromMoves(cutMoves)
    if (cutContour !== null) {
      nextPosition = emitXyLeadOut(moves, nextPosition, cutContour, z, xyLead)
    }
  }

  return nextPosition
}

export interface OffsetRegionNode {
  region: ResolvedPocketRegion
  children: OffsetRegionNode[]
}

/**
 * Precompute the offset ring tree for a region. The successive insets depend
 * only on the region geometry and stepover — not on Z — so callers cutting
 * several step levels build the tree once and traverse it per level instead
 * of redoing the Clipper offsets at every level.
 */
export function buildOffsetRegionTree(
  region: ResolvedPocketRegion,
  stepoverDistance: number,
  units: Units,
  islandJoinType: number = ClipperLib.JoinType.jtMiter,
): OffsetRegionNode {
  const childRegions = buildInsetRegions(region, stepoverDistance, units, ClipperLib.JoinType.jtMiter, islandJoinType)
  return {
    region,
    children: childRegions.map((child) => buildOffsetRegionTree(child, stepoverDistance, units, islandJoinType)),
  }
}

/**
 * Give any leaf ring whose channel stops short of the middle one more guide.
 *
 * A contour pocket never needs this: it steps by the same width it cuts, so a
 * region too small for another step is already inside the last ring's sweep.
 * Trochoidal breaks that coupling — it steps by `channelWidth x stepover` but
 * each guide only sweeps `channelWidth / 2` either side. The tree stops when it
 * cannot inset a whole pitch, so the innermost guide can sit up to a full pitch
 * from the middle while reaching only half a channel in. Everything between is
 * never cut, and it is worst in the middle of the pocket, on the medial axis.
 *
 * Measured on `work/trochoidal-pocket-test.camj` (1/4 in cutter, 0.375 in
 * channel): at stepover 0.75 that left 2.6 % of the floor standing as a bar
 * along the pocket's centreline. It is not monotonic in stepover — it depends
 * on where the last ring happens to land — so a tighter stepover does not
 * avoid it and 0.85 merely made it smaller.
 *
 * The residual is measured, not guessed: the largest circle that fits inside
 * the leaf gives the deepest point the guide has to reach, and the extra guide
 * is inset by exactly that shortfall. Its own leftover is then at most half a
 * channel, so one guide always suffices and this never recurses.
 *
 * The half-channel is corrected by the orbit's sagitta bound, because the
 * emitted polyline sits inside the true orbit by up to `0.0022 x D` — the same
 * constant `trochoidalEdge.ts` holds its step count to. Sizing against the
 * nominal channel would leave a hairline ridge exactly where this is trying to
 * remove one.
 */
export function appendResidualCoreGuides(
  node: OffsetRegionNode,
  channelWidth: number,
  toolDiameter: number,
  units: Units,
  islandJoinType: number,
): void {
  if (node.children.length > 0) {
    for (const child of node.children) {
      appendResidualCoreGuides(child, channelWidth, toolDiameter, units, islandJoinType)
    }
    return
  }
  const sweptHalfWidth = channelWidth / 2 - toolDiameter * ORBIT_SAGITTA_FRACTION
  if (!(sweptHalfWidth > 0)) return
  const deepest = findLargestClearanceCircle([{ outer: node.region.outer, islands: node.region.islands }])
  if (!deepest) return
  const shortfall = deepest.radius - sweptHalfWidth
  if (!(shortfall > 0)) return
  const extra = buildInsetRegions(node.region, shortfall, units, ClipperLib.JoinType.jtMiter, islandJoinType)
  node.children = extra.map((region) => ({ region, children: [] }))
}

/**
 * Warn about floor a trochoidal channel cannot enter.
 *
 * The channel is a virtual tool of width `W`, but its guide has to sit
 * `W / 2 + allowance` from every wall so the orbit cannot nick one. A plain
 * cutter needs only its own radius. So a passage between an island and a wall
 * that comfortably fits the cutter — and that a contour pocket clears without
 * comment — may be a hair too narrow to hold a guide, and no ring is generated
 * in it at all.
 *
 * Nothing said so. Measured on work/trochoidal-pocket-test2.camj that was two
 * spots and 66 mm2 of stock left standing with no warning, which is the worst
 * way for this to fail: the program looks complete and the part is not.
 *
 * Detection compares two insets of the same region — where a guide can go,
 * grown back out by the half-channel it sweeps, against where the cutter could
 * reach at all. What is reachable but never swept is a tight spot, and each
 * disjoint one is named by its own location.
 *
 * This warns rather than refusing, and rather than cutting the leftover some
 * other way, because that is the rule this codebase already settled on for the
 * same situation on edge routes: "tight spots interrupt, they do not fail the
 * job" (planning/TROCHOIDAL_EDGE_DESIGN.md). Clearing a passage narrower than
 * the channel needs a pass at tool width with its own entry and linking, which
 * is a separate piece of work.
 */
function warnTrochoidalTightSpots(
  regions: readonly ResolvedPocketRegion[],
  guideInset: number,
  channelWidth: number,
  cutterInset: number,
  units: Units,
  warnings: ToolpathWarning[],
): void {
  const scale = DEFAULT_CLIPPER_SCALE
  const sweptPaths: ClipperPath[] = []
  for (const region of regions) {
    for (const guide of buildInsetRegions(region, guideInset, units)) {
      // The channel this guide sweeps: its own domain grown by the half-width.
      appendAll(sweptPaths, offsetPaths(
        [toClipperPath(normalizeWinding(guide.outer, false), scale)],
        (channelWidth / 2) * scale,
        units,
        ClipperLib.JoinType.jtRound,
      ))
    }
  }
  const reachablePaths: ClipperPath[] = []
  for (const region of regions) {
    for (const reachable of buildInsetRegions(region, cutterInset, units)) {
      reachablePaths.push(toClipperPath(normalizeWinding(reachable.outer, false), scale))
    }
  }
  if (reachablePaths.length === 0) return
  const swept = sweptPaths.length > 0 ? unionClipperPaths(sweptPaths) : []
  const leftover = polyTreeToRegions(executeDifference(reachablePaths, swept), [], [], scale)
  for (const piece of leftover) {
    if (piece.outer.length < 3) continue
    // Ignore slivers thinner than the Clipper tolerance: an exact difference of
    // two offsets always leaves hairlines along the shared boundary, and those
    // are an artefact of the comparison rather than uncut stock.
    if (buildInsetRegions(piece, MIN_TIGHT_SPOT_HALF_WIDTH, units).length === 0) continue
    let x = 0
    let y = 0
    for (const point of piece.outer) { x += point.x; y += point.y }
    appendUniqueWarning(warnings, {
      code: 'pocketTrochoidalTightSpot',
      params: { x: x / piece.outer.length, y: y / piece.outer.length, width: channelWidth },
    })
  }
}

/**
 * Half-width below which a leftover piece is a comparison artefact rather than
 * stock. Two offsets of the same boundary meet along hairlines; anything the
 * cutter could not enter anyway is not worth naming.
 */
const MIN_TIGHT_SPOT_HALF_WIDTH = 0.05

type RingPerimeterIndex = ReadonlyMap<string, number>

export interface WallCornerCleanupContext {
  enabled: boolean
  onFallback?: () => void
}

const directedSegmentKey = (from: Point, to: Point): string =>
  `${from.x},${from.y}->${to.x},${to.y}`

const broadPlans = new WeakMap<Point[], Map<string, ContourSmoothingPlan>>()

/** One ring's rounding. Each neighbouring ring asks for it again, so it is kept with the outline. */
function planBroadCorners(outer: Point[], direction: CutDirection, smoothRadius: number): ContourSmoothingPlan {
  let plans = broadPlans.get(outer)
  if (!plans) broadPlans.set(outer, plans = new Map())
  const key = `${direction}:${smoothRadius}`
  let plan = plans.get(key)
  if (!plan) {
    plan = planContourSmoothing(applyContourDirection([outer], direction)[0], smoothRadius, { broadCorners: true })
    plans.set(key, plan)
  }
  return plan
}

/**
 * Tool centrelines of the rings immediately either side of this one, as they
 * will actually be emitted.
 *
 * Deliberately excludes the ring's own outer path. Its broad arc does sweep
 * part of the tip it leaves, so crediting it would be legitimate, but a
 * neighbour-only answer is the conservative one and it is the claim worth
 * making: the tip is reached by a pass that would happen anyway.
 */
function neighbourCentrelines(
  node: OffsetRegionNode,
  parent: OffsetRegionNode | undefined,
  direction: CutDirection,
  smoothRadius: number,
): Point[][] {
  const lines: Point[][] = []
  const add = (region: ResolvedPocketRegion): void => {
    if (region.outer.length >= 3) {
      lines.push(planBroadCorners(region.outer, direction, smoothRadius).points)
    }
    // Island loops count as much as outer rings and are easy to forget. In a
    // sliver pinched between an island and a wall — which is precisely where
    // these starved corners live — the loop running along the island is the
    // pass that reaches the tip, and leaving it out declines every corner
    // there.
    appendAll(lines, region.islands.filter((island) => island.length >= 3))
  }
  if (parent) add(parent.region)
  for (const child of node.children) add(child.region)
  appendAll(lines, node.region.islands.filter((island) => island.length >= 3))
  return lines
}

export function prepareOffsetOuterContour(
  node: OffsetRegionNode,
  direction: CutDirection,
  smoothRadius: number | null | undefined,
  depth: number,
  wallCleanup: WallCornerCleanupContext | undefined,
  toolRadius: number | undefined,
  parent: OffsetRegionNode | undefined,
): { points: Point[]; cleanupFallback: boolean; preserveRotation: boolean } | null {
  if (node.region.outer.length < 3) return null
  const directed = applyContourDirection([node.region.outer], direction)[0]
  if (!smoothRadius) return { points: directed, cleanupFallback: false, preserveRotation: false }
  if (depth > 0) {
    // Interior rings. A corner reached through tessellation edges — the shape
    // an island's rounded offset leaves where it meets a straight wall — has
    // no straight edge to set back into, so the ordinary construction emits a
    // few percent of the requested radius and the ring stays visibly pointed.
    // Cut it with one full-radius arc instead.
    //
    // That arc leaves a tip of stock, and on an interior ring the neighbours
    // usually take it: they sit one stepover away and sweep a whole tool
    // radius, so wherever the stepover is comfortably inside the radius the
    // tip is already machined by a pass that happens anyway. Where it is not —
    // a stepover approaching the tool diameter — the corner keeps the
    // return-and-retrace loop, which costs motion but leaves nothing behind.
    const plan = planBroadCorners(node.region.outer, direction, smoothRadius)
    if (!plan.transitions.some((transition) => transition.cutsAcrossSource)) {
      return { points: plan.points, cleanupFallback: false, preserveRotation: false }
    }
    const domain = buildOffsetDomainCheck([node.region])
    const cleaned = buildWallCornerCleanupContour(plan, {
      isInsideDomain: domain,
      cleanup: 'cut-across',
    })
    if (!cleaned) {
      return { points: plan.points, cleanupFallback: false, preserveRotation: false }
    }
    // Most of those loops clear nothing another pass does not already clear:
    // the neighbouring rings are one stepover away and sweep a whole tool
    // radius. Dropping the redundant ones is what makes rounding cheaper than
    // not rounding, but redundancy is a question about the *material* a loop
    // removes, not about the span it retraces — asking the easier question left
    // stock behind. Each loop is measured against everything that would be cut
    // without it: the neighbours, and this ring with no loops at all. That is
    // the worst case, so a loop cleared here is safe whatever the others do.
    const redundant = new Set<ContourTurnTransition>()
    if (cleaned.loops.length > 0 && toolRadius !== undefined && toolRadius > 0) {
      const elsewhere = buildSweptCoverage(
        [...neighbourCentrelines(node, parent, direction, smoothRadius), plan.points],
        toolRadius,
        cleaned.loops.map((loop) => loop.path),
      )
      for (const loop of cleaned.loops) {
        if (sweptRegionIsCovered(loop.path, elsewhere, toolRadius, toolRadius / 12)) {
          redundant.add(loop.transition)
        }
      }
    }
    if (redundant.size === 0) {
      return { points: cleaned.points, cleanupFallback: false, preserveRotation: false }
    }
    if (redundant.size === cleaned.loops.length) {
      return { points: plan.points, cleanupFallback: false, preserveRotation: false }
    }
    const pruned = buildWallCornerCleanupContour({
      ...plan,
      transitions: plan.transitions.map((transition) => {
        if (!redundant.has(transition)) return transition
        const { spanPoints: _dropped, ...rest } = transition
        return { ...rest, cutsAcrossSource: false }
      }),
    }, { isInsideDomain: domain, cleanup: 'cut-across' })
    return {
      points: (pruned ?? cleaned).points,
      cleanupFallback: false,
      preserveRotation: false,
    }
  }
  if (!wallCleanup?.enabled) {
    return { points: directed, cleanupFallback: false, preserveRotation: false }
  }

  const isInsideDomain = buildOffsetDomainCheck([node.region])
  const plan = planContourSmoothing(directed, smoothRadius)
  const cleanup = buildWallCornerCleanupContour(plan, { isInsideDomain })
  // Warn whenever any corner turning into the pocket was skipped (either by
  // the planner or by cleanup). Corners that bulge into the pocket stay quiet
  // because rounding them would cut into the wall and they always decline.
  if (!cleanup) {
    return { points: directed, cleanupFallback: true, preserveRotation: false }
  }
  return {
    points: cleanup.points,
    cleanupFallback: hasWarnableSkippedWallCorner(plan.sourcePoints, cleanup.skippedCorners, isInsideDomain),
    preserveRotation: cleanup.cleanupCount > 0,
  }
}

/** Ring perimeter metadata is geometry-only and reusable across traversal orders. */
export function buildRingPerimeterIndex(
  regionTrees: OffsetRegionNode[],
  direction: CutDirection,
  smoothRadius: number | null,
  wallCleanupEnabled: boolean,
  toolRadius: number,
): RingPerimeterIndex {
  const perimeters = new Map<string, number>()
  const visit = (node: OffsetRegionNode, depth: number, parent: OffsetRegionNode | undefined): void => {
    const outer = prepareOffsetOuterContour(
      node,
      direction,
      smoothRadius,
      depth,
      wallCleanupEnabled ? { enabled: true } : undefined,
      toolRadius,
      parent,
    )
    const islands = applyContourDirection(
      node.region.islands.filter((island) => island.length >= 3),
      direction,
    )
    for (const contour of [...(outer ? [outer.points] : []), ...islands]) {
      let perimeter = 0
      for (let index = 0; index < contour.length; index += 1) {
        const next = contour[(index + 1) % contour.length]
        perimeter += Math.hypot(next.x - contour[index].x, next.y - contour[index].y)
      }
      for (let index = 0; index < contour.length; index += 1) {
        const next = contour[(index + 1) % contour.length]
        if (Math.hypot(next.x - contour[index].x, next.y - contour[index].y) <= 1e-9) continue
        perimeters.set(directedSegmentKey(contour[index], next), perimeter)
      }
    }
    for (const child of node.children) {
      visit(child, depth + 1, node)
    }
  }
  for (const tree of regionTrees) {
    visit(tree, 0, undefined)
  }
  return perimeters
}

/** Engagement classification for one exact offset-level traversal. */
export interface OffsetBandEngagementClassification {
  /**
   * Cached chunks for the cut at `cutIndex`. Coordinates are checked as well
   * as the index so a traversal mismatch is observable and resolves through
   * the caller's conservative cache-miss path.
   */
  chunksForMove(
    cutIndex: number,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
  ): {
    chunks: ReadonlyArray<{ t0: number; t1: number; engagement: number }>
    /** Perimeter of the ring contour this segment lies on, or null for a link. */
    ringPerimeter: number | null
  } | null
  /** Stored cell entries of every swept-material index the build created —
   * the per-distinct-traversal index-size proxy for cost assertions. */
  indexEntryCount: number
  /** Number of emitted cut segments classified. */
  segmentCount: number
  /** Exact index work performed while classifying this traversal. */
  queryStats: {
    capsulesScanned: number
    capsulesTrigTested: number
  }
}

/**
 * Build one exact emission-order classification. The generator caches this by
 * the level's ordered cut-segment signature, so identical levels reuse it and
 * a genuinely different traversal gets its own safe classification.
 */
export function buildOffsetBandEngagementClassification(
  moves: ToolpathMove[],
  startIndex: number,
  endIndex: number,
  options: {
    toolRadius: number
    ringPerimeters: RingPerimeterIndex
  },
): OffsetBandEngagementClassification {
  const { toolRadius, ringPerimeters } = options
  const toolDiameter = toolRadius * 2
  const baseStep = toolDiameter * ENGAGEMENT_SAMPLE_BASE_LENGTH
  const refinedStep = toolDiameter * ENGAGEMENT_SAMPLE_CORNER_LENGTH
  const refineSpan = toolDiameter * ENGAGEMENT_SAMPLE_CORNER_SPAN
  const priorIndex = new SweptMaterialIndex(toolRadius)

  interface CachedCut {
    from: Point
    to: Point
    chunks: Array<{ t0: number; t1: number; engagement: number }>
    ringPerimeter: number | null
  }

  const cachedCuts: CachedCut[] = []

  interface LevelCut {
    move: ToolpathMove
    dirX: number
    dirY: number
    length: number
    refinedStart: boolean
    refinedEnd: boolean
  }

  const cuts: LevelCut[] = []
  for (let moveIndex = startIndex; moveIndex < endIndex; moveIndex += 1) {
    const move = moves[moveIndex]
    if (move.kind !== 'cut') continue
    const dx = move.to.x - move.from.x
    const dy = move.to.y - move.from.y
    const length = Math.hypot(dx, dy)
    if (length <= 1e-9) continue
    cuts.push({
      move,
      dirX: dx / length,
      dirY: dy / length,
      length,
      refinedStart: false,
      refinedEnd: false,
    })
  }
  for (let cutIndex = 0; cutIndex < cuts.length; cutIndex += 1) {
    const cut = cuts[cutIndex]
    const junctionAngle = (other: LevelCut): number =>
      Math.acos(Math.min(1, Math.max(-1, cut.dirX * other.dirX + cut.dirY * other.dirY)))
    cut.refinedStart = cutIndex === 0 || junctionAngle(cuts[cutIndex - 1]) >= ENGAGEMENT_SAMPLE_CORNER_ANGLE
    cut.refinedEnd = cutIndex === cuts.length - 1 || junctionAngle(cuts[cutIndex + 1]) >= ENGAGEMENT_SAMPLE_CORNER_ANGLE
  }

  for (const cut of cuts) {
    const boundaries = engagementChunkBoundaries(
      cut.length,
      cut.refinedStart,
      cut.refinedEnd,
      baseStep,
      refinedStep,
      refineSpan,
    )
    const chunks: Array<{ t0: number; t1: number; engagement: number }> = []
    for (let boundary = 0; boundary + 1 < boundaries.length; boundary += 1) {
      const t0 = boundaries[boundary] / cut.length
      const t1 = boundaries[boundary + 1] / cut.length
      const chunkLength = (t1 - t0) * cut.length
      if (chunkLength <= 1e-12) continue
      let engagement = 0
      for (let point = 0; point < ENGAGEMENT_SAMPLE_POINTS_PER_CHUNK; point += 1) {
        const t = t0 + ((t1 - t0) * (point + 1)) / (ENGAGEMENT_SAMPLE_POINTS_PER_CHUNK + 1)
        const sample = priorIndex.engagementAt(
          cut.move.from.x + (cut.move.to.x - cut.move.from.x) * t,
          cut.move.from.y + (cut.move.to.y - cut.move.from.y) * t,
          cut.dirX,
          cut.dirY,
        )
        if (sample > engagement) engagement = sample
      }
      chunks.push({ t0, t1, engagement })
    }
    cachedCuts.push({
      from: cut.move.from,
      to: cut.move.to,
      chunks,
      ringPerimeter: ringPerimeters.get(directedSegmentKey(cut.move.from, cut.move.to)) ?? null,
    })
    priorIndex.addSweptSegment(
      cut.move.from.x,
      cut.move.from.y,
      cut.move.to.x,
      cut.move.to.y,
    )
  }

  return {
    chunksForMove(cutIndex, fromX, fromY, toX, toY) {
      const cached = cachedCuts[cutIndex]
      if (
        cached === undefined
        || cached.from.x !== fromX
        || cached.from.y !== fromY
        || cached.to.x !== toX
        || cached.to.y !== toY
      ) {
        return null
      }
      return { chunks: cached.chunks, ringPerimeter: cached.ringPerimeter }
    },
    indexEntryCount: priorIndex.storedEntryCount(),
    segmentCount: cachedCuts.length,
    queryStats: priorIndex.queryStats(),
  }
}

/** Exact ordered-cut identity used to reuse a safe classification. */
function engagementTraversalKey(moves: ToolpathMove[], startIndex: number, endIndex: number): string {
  const parts: string[] = []
  for (let moveIndex = startIndex; moveIndex < endIndex; moveIndex += 1) {
    const move = moves[moveIndex]
    if (move.kind !== 'cut') continue
    parts.push(directedSegmentKey(move.from, move.to))
  }
  return parts.join('|')
}

export function orderNodesGreedy(nodes: OffsetRegionNode[], start: Point | null): OffsetRegionNode[] {
  if (nodes.length <= 1 || start === null) {
    return nodes
  }
  const byRegion = new Map(nodes.map((node) => [node.region, node]))
  return orderRegionsGreedy(nodes.map((node) => node.region), start)
    .map((region) => byRegion.get(region) as OffsetRegionNode)
}

interface OffsetRingSection {
  node: OffsetRegionNode
  parent: OffsetRingSection | null
  depth: number
}

function nearestContourEntryPoint(
  contour: Point[],
  current: ToolpathPoint | null,
  z: number,
): ToolpathPoint | null {
  const first = contour[0]
  if (!first) return null
  if (current === null) return { x: first.x, y: first.y, z }

  let nearest = first
  let nearestDistance = xyDistanceSquared(current, first)
  for (let index = 1; index < contour.length; index += 1) {
    const candidate = contour[index]
    const distance = xyDistanceSquared(current, candidate)
    if (distance < nearestDistance) {
      nearest = candidate
      nearestDistance = distance
    }
  }
  return { x: nearest.x, y: nearest.y, z }
}

export function offsetSectionEntryPoint(
  section: OffsetRingSection,
  current: ToolpathPoint | null,
  z: number,
  direction: CutDirection,
  smoothRadius: number | null | undefined,
  wallCleanup: WallCornerCleanupContext | undefined,
  toolRadius: number,
): ToolpathPoint | null {
  if (section.node.children.length > 0) {
    const [child] = orderNodesGreedy(
      section.node.children,
      current ? { x: current.x, y: current.y } : null,
    )
    return offsetSectionEntryPoint(
      { node: child, parent: section, depth: section.depth + 1 },
      current,
      z,
      direction,
      smoothRadius,
      wallCleanup,
      toolRadius,
    )
  }
  const previewCleanup = wallCleanup ? { ...wallCleanup, onFallback: undefined } : undefined
  const outer = prepareOffsetOuterContour(
    section.node,
    direction,
    smoothRadius,
    section.depth,
    previewCleanup,
    toolRadius,
    section.parent?.node,
  )
  if (outer) {
    return outer.preserveRotation
      ? contourStartPoint(outer.points, z)
      : nearestContourEntryPoint(outer.points, current, z)
  }
  const island = applyContourDirection(section.node.region.islands, direction)[0]
  return island ? nearestContourEntryPoint(island, current, z) : null
}

/**
 * One schedulable offset work unit: a tree node whose children have all been
 * cut, carrying its precomputed entry geometry. Unit scheduling (issue #575)
 * lets offset branches compete with seed stacks after every completed cut
 * unit instead of draining a whole offset tree after its first selection.
 */
interface OffsetUnit {
  node: OffsetRegionNode
  parent: OffsetRegionNode | null
  depth: number
  /** Tree root the unit belongs to — the scope in which direct links are safe. */
  root: OffsetRegionNode
  /**
   * Precomputed nearest-entry search geometry: the node's prepared outer
   * contour, or its first directed island when the node has no outer. Entry
   * geometry is estimated without the wall-cleanup fallback callback so a
   * distance scan never spams the cleanup warning.
   */
  entryContour: Point[] | null
  preserveRotation: boolean
}

interface OffsetUnitFrontier {
  frontier: OffsetUnit[]
  pendingChildren: Map<OffsetRegionNode, number>
  unitByNode: Map<OffsetRegionNode, OffsetUnit>
}

/**
 * Flatten offset trees into a frontier of eligible ring units plus the
 * bookkeeping that keeps inner-first order: a unit is eligible immediately
 * only when it has no children (a leaf); every other node becomes eligible
 * exactly when its last child completes and is promoted through the per-node
 * map with its pending-children count at zero.
 */
export function buildOffsetUnitFrontier(
  regionTrees: readonly OffsetRegionNode[],
  direction: CutDirection,
  smoothRadius: number | null | undefined,
  wallCleanup: WallCornerCleanupContext | undefined,
  toolRadius: number,
): OffsetUnitFrontier {
  const frontier: OffsetUnit[] = []
  const pendingChildren = new Map<OffsetRegionNode, number>()
  const unitByNode = new Map<OffsetRegionNode, OffsetUnit>()
  const previewCleanup = wallCleanup ? { ...wallCleanup, onFallback: undefined } : undefined
  const visit = (node: OffsetRegionNode, parent: OffsetRegionNode | null, depth: number, root: OffsetRegionNode): void => {
    const outer = prepareOffsetOuterContour(
      node, direction, smoothRadius, depth, previewCleanup, toolRadius, parent ?? undefined,
    )
    const island = applyContourDirection(node.region.islands, direction)[0] ?? null
    const unit: OffsetUnit = {
      node,
      parent,
      depth,
      root,
      entryContour: outer?.points ?? island,
      preserveRotation: outer?.preserveRotation ?? false,
    }
    unitByNode.set(node, unit)
    pendingChildren.set(node, node.children.length)
    if (node.children.length === 0) {
      frontier.push(unit)
    }
    for (const child of node.children) {
      visit(child, node, depth + 1, root)
    }
  }
  for (const root of regionTrees) {
    visit(root, null, 0, root)
  }
  return { frontier, pendingChildren, unitByNode }
}

function offsetUnitEntryPoint(
  unit: OffsetUnit,
  current: ToolpathPoint | null,
  z: number,
): ToolpathPoint | null {
  if (unit.entryContour === null) return null
  return unit.preserveRotation
    ? contourStartPoint(unit.entryContour, z)
    : nearestContourEntryPoint(unit.entryContour, current, z)
}

/** Index of the candidate whose entry is closest to the tool. */
export function nearestEntryIndex<T>(
  candidates: readonly T[],
  entryPoint: (candidate: T, current: ToolpathPoint | null) => ToolpathPoint | null,
  current: ToolpathPoint | null,
): number {
  let best = 0
  let bestDistance = Number.POSITIVE_INFINITY
  if (current === null) return best
  for (let index = 0; index < candidates.length; index += 1) {
    const entry = entryPoint(candidates[index], current)
    if (!entry) continue
    const distance = xyDistanceSquared(current, entry)
    if (distance < bestDistance) {
      best = index
      bestDistance = distance
    }
  }
  return best
}

/** One part of a seeded level: a whole seed stack, or one offset unit. */
type SeededSection = SeedCirclePlan | OffsetUnit

/** Sections that stay together: a seed stack, or rings each inside the next. */
interface SeededRun {
  sections: SeededSection[]
  entry: Point
  exit: Point
  /** Ring around the last one: null for the outermost, absent for a seed stack. */
  parent?: OffsetRegionNode | null
}

/**
 * Hand out the seed stacks and offset units of one level in cutting order.
 * Nearest-first alone skips small corners and crosses the pocket for them at
 * the end, so a skipped piece is cut early where that shortens the travel. The
 * order is worked out again from where the tool really is after every run.
 */
export function* seededSections(
  seedPlans: readonly SeedCirclePlan[],
  { frontier, pendingChildren, unitByNode }: OffsetUnitFrontier,
  position: () => ToolpathPoint | null,
  z: number,
  stepover: number,
  direction: CutDirection,
): Generator<SeededSection> {
  const firstCircles = new Map(seedPlans.map((seed) => (
    [seed, applyContourDirection(seedCircleContours(seed, stepover), direction)[0]]
  )))
  const entryPoint = (section: SeededSection, from: ToolpathPoint | null): ToolpathPoint | null => (
    'node' in section
      ? offsetUnitEntryPoint(section, from, z)
      : nearestContourEntryPoint(firstCircles.get(section) ?? [], from, z)
  )
  /** Take a section out of `ready`, adding the ring its last child frees. */
  const take = (section: SeededSection, ready: SeededSection[], pending: Map<OffsetRegionNode, number>): void => {
    ready.splice(ready.indexOf(section), 1)
    if (!('node' in section) || section.parent === null) return
    const left = pending.get(section.parent)! - 1
    pending.set(section.parent, left)
    if (left === 0) ready.push(unitByNode.get(section.parent)!)
  }
  const ready: SeededSection[] = [...seedPlans, ...frontier]
  while (ready.length > 0) {
    const start = position()
    const runs = nearestFirstRuns(ready, pendingChildren, start, entryPoint, take)
    for (const section of nextSeededRun(runs, start).sections) {
      yield section
      take(section, ready, pendingChildren)
    }
  }
}

/** Everything still to cut, always taking the closest next. */
function nearestFirstRuns(
  readyNow: readonly SeededSection[],
  pendingNow: ReadonlyMap<OffsetRegionNode, number>,
  start: ToolpathPoint | null,
  entryPoint: (section: SeededSection, from: ToolpathPoint | null) => ToolpathPoint | null,
  take: (section: SeededSection, ready: SeededSection[], pending: Map<OffsetRegionNode, number>) => void,
): SeededRun[] {
  const ready = [...readyNow]
  const pending = new Map(pendingNow)
  const runs: SeededRun[] = []
  let position = start
  while (ready.length > 0) {
    const section = ready[nearestEntryIndex(ready, entryPoint, position)]
    const entry = entryPoint(section, position) ?? position ?? { x: 0, y: 0, z: 0 }
    const isUnit = 'node' in section
    const last = runs.at(-1)
    // Where the last lap of a stack ends is not known, so count from the middle.
    position = isUnit ? entry : { ...section.centre, z: entry.z }
    if (isUnit && last && last.parent === section.node) {
      last.sections.push(section)
      last.exit = position
      last.parent = section.parent
    } else {
      runs.push({ sections: [section], entry, exit: position, ...(isUnit ? { parent: section.parent } : {}) })
    }
    take(section, ready, pending)
  }
  return runs
}

/** Move runs to where they shorten the travel, then return the first one. */
function nextSeededRun(runs: SeededRun[], start: ToolpathPoint | null): SeededRun {
  // Without a start, the first run is the largest seed stack: keep it.
  if (start === null) return runs[0]
  // A ring waits for the rings inside it, and the outermost for the seed stacks.
  const goesBefore = (first: SeededRun, second: SeededRun): boolean => (
    first.parent
      ? second.sections.some((section) => 'node' in section && section.node === first.parent)
      : first.parent === undefined && second.parent === null
  )
  const hop = (from: SeededRun | undefined, to: SeededRun | undefined): number => {
    const a = from ? from.exit : start
    return to ? Math.hypot(a.x - to.entry.x, a.y - to.entry.y) : 0
  }
  for (let count = 0; count < runs.length; count += 1) {
    let best = { gain: 1e-6, from: 0, to: 0 }
    runs.forEach((run, from) => {
      const saved = hop(runs[from - 1], run) + hop(run, runs[from + 1]) - hop(runs[from - 1], runs[from + 1])
      if (saved <= best.gain) return
      for (const step of [-1, 1]) {
        for (let to = from + step; to >= 0 && to < runs.length; to += step) {
          const passed = runs[to]
          if (step < 0 ? goesBefore(passed, run) : goesBefore(run, passed)) break
          const [before, after] = step < 0 ? [runs[to - 1], passed] : [passed, runs[to + 1]]
          const gain = saved - hop(before, run) - hop(run, after) + hop(before, after)
          if (gain > best.gain) best = { gain, from, to }
        }
      }
    })
    if (best.from === best.to) break
    runs.splice(best.to, 0, ...runs.splice(best.from, 1))
  }
  return runs[0]
}

/**
 * Cut one offset node's own rings — its prepared outer contour plus its
 * islands — rotating each ring for the nearest entry from `fromPosition`.
 * The node's children are cut separately by the caller (before, for
 * inner-first, or after, for outer-first); this function cuts only the node
 * itself, so it serves both the recursive drain and the schedulable unit
 * frontier (issue #575).
 *
 * Outer (wall-side) and island (bump-side) rings are smoothed differently
 * because the tool relates to each corner oppositely:
 *
 *  - Outer ring: interior rings use broad contour-level transitions. A
 *    Pocket root ring may use the same transition only when it can return
 *    tangentially and immediately traverse the exact source span; if that
 *    contained cleanup loop cannot be built, it fails closed to sharp.
 *  - Island rings: the tool goes around convex material it can reach. Here
 *    the tight, smooth path is a rounded OFFSET (jtRound, applied when the
 *    region was built) — filleting the emitted polyline would instead pull
 *    the tool into the island and gouge it. So island loops are emitted
 *    as-is, already rounded (or mitered when the option is off).
 */
/**
 * Everything a ring traversal needs beyond the four values that change on every
 * call (`moves`, the node, the Z, and where the tool is). Collected into one
 * object for issue #622: `cutOffsetNodeRings` and `cutOffsetRegionNode` had
 * grown to seventeen positional parameters each, which made the next one --
 * the seam anchor -- unaddable without guessing at call sites. Optional fields
 * keep their previous defaults (`loops` 'all', `depth` 0).
 */
export interface OffsetRingOptions {
  direction: CutDirection
  safeLinkCheck?: SafeLinkCheck
  loops?: 'all' | 'outer'
  smoothRadius?: number
  depth?: number
  entryPolicy?: EntryPolicy
  tangentLink?: TangentLinkOptions
  wallCleanup?: WallCornerCleanupContext
  toolRadius?: number
  parent?: OffsetRegionNode
  /**
   * The tree being cut. `cutOffsetRegionNode` fills it in on the way down;
   * absent means the node is its own root. Trochoidal ring links (issue #790)
   * join only rings of one root and stay inside its region.
   */
  root?: OffsetRegionNode
  /** Level-scoped XY lead state (issue #695); absent = no leads. */
  xyLead?: XyLeadContext
  /** Trochoidal ring-orbit emission in place of direct contour tracing. */
  trochoidal?: TrochoidalRingOptions
}

/**
 * Everything the ring emitter needs to orbit a guide, resolved once per
 * operation. `budget` is shared across every band and level of the operation.
 */
export interface TrochoidalRingOptions {
  orbitRadius: number
  advance: number
  toolDiameter: number
  budget: TrochoidalOperationBudget
  operation: Operation
  /**
   * Height the helical entry starts its descent from, per level. XY travel
   * still happens at safe Z; this is only how far down the bore has to cut.
   * Defaults to safe Z, which is what a level with no cleared floor above it
   * gets.
   */
  entryStartZ?: number
}

// ── Trochoidal ring emission ────────────────────────────────────────

/**
 * A fresh per-operation trochoidal budget at the shared ceiling.
 *
 * It is created in `generatePocketToolpath` and threaded down, never created by
 * a band generator. The band loop runs it once per band and, under feature-first,
 * once per target: a budget created any deeper would be claimed in full by each
 * of them, which is the failure planning/TROCHOIDAL_EDGE_DESIGN.md § Machining
 * order records for edge routes. `TrochoidalOperationBudget` carries the path
 * store too, so levels whose guide is identical are charged for generation once.
 */
export function createPocketTrochoidalBudget(): TrochoidalOperationBudget {
  return {
    remainingPoints: DEFAULT_TROCHOIDAL_POINT_BUDGET,
    remainingMoves: DEFAULT_TROCHOIDAL_POINT_BUDGET,
    paths: createTrochoidalPathStore(),
  }
}

/**
 * Trochoidal pocket failures that must refuse the operation rather than trim it.
 *
 * A trochoidal ring that is skipped leaves its channel uncleared, and the next
 * Z level's orbit then descends into stock no orbit has cleared. There is no
 * safe partial answer, so every one of these is fatal — the same contract
 * `hasFatalTrochoidalWarning` holds for edge routes.
 */
export function hasFatalPocketTrochoidalWarning(warnings: readonly ToolpathWarning[]): boolean {
  return warnings.some((warning) => (
    warning.code === 'pocketTrochoidalInvalidGuide'
    || warning.code === 'pocketTrochoidalMoveBudget'
    || warning.code === 'pocketTrochoidalEntryBudget'
    || warning.code === 'pocketTrochoidalWidthTooSmall'
    || warning.code === 'pocketTrochoidalAdvanceDegenerate'
  ))
}

/**
 * A degenerate advance and an exhausted ceiling are different failures and get
 * different warnings — that separation is the point of issue #662, and folding
 * the advance case into the guide warning tells a user who typed a bad advance
 * to go looking at their geometry.
 */
function pocketTrochoidalWarningCode(
  error: TrochoidalContourError | undefined,
  overBudget: boolean,
): 'pocketTrochoidalInvalidGuide' | 'pocketTrochoidalMoveBudget' | 'pocketTrochoidalAdvanceDegenerate' {
  if (error === 'degenerate-advance') return 'pocketTrochoidalAdvanceDegenerate'
  if (error === 'move-budget' || overBudget) return 'pocketTrochoidalMoveBudget'
  return 'pocketTrochoidalInvalidGuide'
}

/**
 * Channel-width bounds, per operation. `W >= 1.15 x D` is the hard floor from
 * planning/TROCHOIDAL_EDGE_DESIGN.md § Cut width bounds: below it the orbit
 * degenerates toward a plain contour while still paying the full per-loop move
 * count, and at `W <= D` the orbit radius is not positive at all.
 *
 * Above `2 x D` the orbit radius exceeds the tool radius, so the helical entry
 * bore no longer overlaps its own centre and leaves a full-stepdown core for
 * the first advancing loops to plough through side-on. The channel width is the
 * user's call, so that one advises rather than refuses.
 */
function checkTrochoidalCutWidth(
  cutWidth: number,
  toolDiameter: number,
  warnings: ToolpathWarning[],
): boolean {
  if (!(cutWidth >= toolDiameter * TROCHOIDAL_MIN_WIDTH_RATIO)) {
    appendUniqueWarning(warnings, {
      code: 'pocketTrochoidalWidthTooSmall',
      params: {
        width: Number(cutWidth.toFixed(4)),
        minimum: Number((toolDiameter * TROCHOIDAL_MIN_WIDTH_RATIO).toFixed(4)),
      },
    })
    return false
  }
  if (cutWidth > toolDiameter * TROCHOIDAL_CORE_WIDTH_RATIO) {
    appendUniqueWarning(warnings, {
      code: 'pocketTrochoidalWidthLeavesCore',
      params: { width: Number(cutWidth.toFixed(4)) },
    })
  }
  return true
}

/**
 * Advise when the ring pitch is wide enough to leave material between rings.
 *
 * Advisory, not a refusal, and deliberately a flat threshold rather than a
 * derived one. What actually governs coverage is the sharpest corner in the
 * region: two consecutive rings sit `pitch` apart on a straight run but diverge
 * across a corner, so a sharp interior angle runs out of overlap at a lower
 * stepover than a right angle does. A bound derived from the corner angle is the
 * right answer and is not this: `pitch <= channel x sin(angle / 2)` predicts
 * failure at 0.71 for the right-angled case that measures clean at 0.85, so
 * shipping it would refuse ordinary work on arithmetic that is not calibrated.
 *
 * Measured on `work/trochoidal-pocket-test.camj`, a right-angled pocket:
 * clean through 0.85, 0.276 mm2 uncut at 0.86, 4.6 at 0.90, 53.0 at 1.00. The
 * threshold is that measurement, and the message says so rather than implying a
 * guarantee.
 *
 * **Known limitation, stated in the message:** a pocket with corners sharper
 * than a right angle leaves material *below* this threshold too — an arrowhead
 * with a ~53-degree notch measured 27 mm2 uncut at 0.85, and a contour pocket at
 * the same stepover measured 15 mm2, so this is ring clearing's behaviour rather
 * than the orbit's. The flat threshold cannot see it. It warns where it can and
 * names the case it cannot.
 */
function checkTrochoidalStepover(stepover: number, cutWidth: number, warnings: ToolpathWarning[]): void {
  if (!(stepover > TROCHOIDAL_MAX_COVERING_STEPOVER)) return
  appendUniqueWarning(warnings, {
    code: 'pocketTrochoidalStepoverHigh',
    params: {
      stepover,
      pitch: cutWidth * stepover,
      width: cutWidth,
      limit: TROCHOIDAL_MAX_COVERING_STEPOVER,
    },
  })
}

/**
 * What a clearing pass needs in order to orbit its rings instead of tracing
 * them. Every number here differs from the contour equivalent, and getting any
 * one of them from the contour formula is a silent wrong cut rather than an
 * error — which is exactly how issue #789 shipped.
 */
export interface TrochoidalClearingPlan {
  /** The virtual tool's width. Rings sweep this, not the cutter diameter. */
  readonly channelWidth: number
  /** Ring spacing: one channel width scaled by the operation's stepover. */
  readonly stepover: number
  /**
   * Guide inset, expressed against the SAME boundary the caller's regions are
   * measured from — see `regionsInsetBy`.
   */
  readonly inset: number
  /** Ring options for `cutOffsetNodeRings` / `cutOffsetRegionNode`. */
  readonly ringOptions: TrochoidalRingOptions | undefined
}

/**
 * Resolve one clearing pass's trochoidal geometry, and raise everything that
 * has to be said before it cuts.
 *
 * One definition with five callers: pocket's rough band and finish floor,
 * surface clean's rough band and finish floor, and rough surface's levels.
 * They had one between them when trochoidal shipped (#676) — `pocket.ts` — and
 * the other three kinds offered the pattern while silently tracing contours at
 * `toolDiameter x stepover` (#789). Ring spacing, guide inset, the width floor,
 * the pitch advisory and the tight-spot scan are the load-bearing five, so they
 * live together rather than being re-spelled per generator.
 *
 * Returns `null` when the channel is too narrow to orbit at all. That is a
 * refusal, not a trim: the caller must abandon the pass, because a ring that
 * does not orbit leaves its channel full and the next Z level descends into it.
 *
 * `regionsInsetBy` is the one thing callers genuinely disagree about. A pocket
 * band hands over raw region boundaries (0); the surface generators hand over a
 * domain `buildSurfaceCoverageRegionsAtLevel` has already eroded by the tool
 * radius. Both insets below are reduced by it so the guide lands in the same
 * physical place either way, instead of each caller doing that subtraction —
 * and getting it wrong — on its own.
 */
export function resolveTrochoidalClearing(params: {
  operation: Operation
  units: Units
  toolRadius: number
  radialLeave: number
  /** Regions to scan for tight spots, on the caller's own inset basis. */
  regions: readonly ResolvedPocketRegion[]
  /** How far the caller's regions are already inset from the raw boundary. */
  regionsInsetBy?: number
  /** The operation-wide budget. Absent means the caller cannot orbit. */
  budget: TrochoidalOperationBudget | null
  warnings: ToolpathWarning[]
}): TrochoidalClearingPlan | null {
  const { operation, units, toolRadius, radialLeave, regions, regionsInsetBy = 0, budget, warnings } = params
  const toolDiameter = toolRadius * 2
  const geometry = resolveTrochoidalGeometry(operation, toolDiameter)
  if (!checkTrochoidalCutWidth(geometry.cutWidth, toolDiameter, warnings)) return null
  checkTrochoidalStepover(operation.stepover, geometry.cutWidth, warnings)

  const rawGuideInset = geometry.cutWidth / 2 + toolDiameter * TROCHOIDAL_GUIDE_SAFETY_FRACTION + radialLeave
  const rawCutterInset = toolRadius + radialLeave
  const guideInset = rawGuideInset - regionsInsetBy
  warnTrochoidalTightSpots(
    regions,
    guideInset,
    geometry.cutWidth,
    rawCutterInset - regionsInsetBy,
    units,
    warnings,
  )
  // A region too narrow to hold a guide anywhere is a tight spot in its
  // entirety, and the scan above cannot report it: its own hairline bound is
  // wider than the shape, so every piece it finds is filtered out as an
  // artefact of comparing two offsets. Left there, the channel fits nowhere, not
  // a single ring is emitted, and the level comes back empty with nothing said —
  // the failure mode #609 and #789 each shipped once. Named per region, by the
  // same code and the same centre the scan uses.
  if (guideInset > 0 && regions.length > 0
    && regions.every((region) => buildInsetRegions(region, guideInset, units).length === 0)) {
    for (const region of regions) {
      if (region.outer.length < 3) continue
      let x = 0
      let y = 0
      for (const point of region.outer) { x += point.x; y += point.y }
      appendUniqueWarning(warnings, {
        code: 'pocketTrochoidalTightSpot',
        params: { x: x / region.outer.length, y: y / region.outer.length, width: geometry.cutWidth },
      })
    }
  }

  return {
    channelWidth: geometry.cutWidth,
    stepover: Math.max(geometry.cutWidth * operation.stepover, 1 / DEFAULT_CLIPPER_SCALE),
    inset: rawGuideInset - regionsInsetBy,
    ringOptions: budget
      ? {
        orbitRadius: geometry.orbitRadius,
        advance: geometry.advance,
        toolDiameter,
        budget,
        operation,
      }
      : undefined,
  }
}

/**
 * Emit trochoidal orbits for each ring contour (outer + islands) of one
 * offset-tree node at one Z level. Returns the position after the last ring.
 *
 * A ring that follows another of the same tree and orbit sense is joined to it
 * at depth by an orbited straight link (issue #790, `trochoidalRingLinks.ts`).
 * Every other ring — the first of a tree, an island loop after an outer ring,
 * a ring too far away — retracts to safe Z, rapids to its guide start and
 * helixes in.
 */
function cutTrochoidalRingMoves(
  moves: ToolpathMove[],
  node: OffsetRegionNode,
  z: number,
  safeZ: number,
  fromPosition: ToolpathPoint | null,
  options: TrochoidalRingOptions & { direction: CutDirection; loops?: 'all' | 'outer'; root: OffsetRegionNode },
  warnings: ToolpathWarning[],
): ToolpathPoint | null {
  const { direction, orbitRadius, advance, toolDiameter, budget, operation, loops = 'all', root } = options
  const pathStore = budget.paths
  // Never below safe Z's own guarantee, and never below the cut itself.
  const entryStartZ = Math.max(z, Math.min(safeZ, options.entryStartZ ?? safeZ))

  const outer = node.region.outer.length >= 3
    ? applyContourDirection([node.region.outer], direction)[0]
    : null
  const islandContours = loops === 'outer'
    ? []
    : applyContourDirection(
      node.region.islands.filter((island) => island.length >= 3),
      direction,
    )
  // A trochoid's engagement orientation comes from its guide winding and its
  // orbit sense TOGETHER, so the orbit is resolved from the same direction that
  // wound the guide, plus the side the retained material is on
  // (planning/TROCHOIDAL_EDGE_DESIGN.md § Load-bearing constraints, #4).
  //
  // The two rings of a pocket sit on opposite sides of their material: the tool
  // runs INSIDE an outer ring, with the wall outboard of it, and AROUND an
  // island, with the island inboard. They therefore take opposite orbit senses
  // from one cut direction. Deriving a single sense from `cutDirection` alone
  // gives every outer ring the external mapping and silently reverses
  // climb/conventional on the whole pocket — the failure edge.ts records at
  // `insideOrbitDirection`, and the one this shipped with.
  const contours: { points: Point[]; angularDirection: 1 | -1 }[] = [
    ...(outer ? [{ points: outer, angularDirection: helixAngularDirection(direction, 'internal') }] : []),
    ...islandContours.map((points) => ({
      points,
      angularDirection: helixAngularDirection(direction, 'external'),
    })),
  ]

  let nextPosition = fromPosition

  for (const { points: contour, angularDirection } of contours) {
    const pathParams: TrochoidalPathParams = { orbitRadius, advance, toolDiameter, angularDirection }
    const linked = appendLinkedTrochoidalRing(moves, contour, z, nextPosition, pathParams, root, budget)
    if (linked) {
      nextPosition = linked
      continue
    }

    const entryMoves = trochoidalEntryMoveCount(entryStartZ, z, orbitRadius, operation)
    if (entryMoves > MAX_TROCHOIDAL_ENTRY_MOVES || entryMoves + 3 >= budget.remainingMoves) {
      warnings.push({ code: 'pocketTrochoidalEntryBudget', params: { x: contour[0]?.x ?? 0, y: contour[0]?.y ?? 0 } })
      return nextPosition
    }

    const maxPoints = Math.min(budget.remainingPoints, budget.remainingMoves) - entryMoves - 3
    const { built, generated } = pathStore.resolve(
      contour,
      true,
      pathParams,
      () => buildTrochoidalContour(contour, {
        orbitRadius,
        advance,
        toolDiameter,
        angularDirection,
        closed: true,
        maxPoints,
      }),
    )
    const overBudget = built.points.length > maxPoints
    if (built.error || overBudget || built.points.length < 2 || !built.entryCenter) {
      warnings.push({
        code: pocketTrochoidalWarningCode(built.error, overBudget),
        params: { x: contour[0]?.x ?? 0, y: contour[0]?.y ?? 0 },
      })
      return nextPosition
    }

    const generatedPoints = entryMoves + 3 + (generated ? built.points.length : 0)
    const emittedPoints = entryMoves + 3 + built.points.length
    if (emittedPoints > budget.remainingMoves || generatedPoints > budget.remainingPoints) {
      warnings.push({ code: 'pocketTrochoidalMoveBudget', params: { x: contour[0]?.x ?? 0, y: contour[0]?.y ?? 0 } })
      return nextPosition
    }
    budget.remainingPoints -= generatedPoints
    budget.remainingMoves -= emittedPoints

    // Retract and rapid to the guide start: this ring starts a new chain.
    nextPosition = retractToSafe(moves, nextPosition, safeZ)
    const rapidTo: ToolpathPoint = { x: built.points[0].x, y: built.points[0].y, z: safeZ }
    // The first rapid is also a positioning directive for the postprocessor.
    moves.push({ kind: 'rapid', from: nextPosition ?? rapidTo, to: rapidTo, source: 'trochoidal-transition' })
    // XY travel stays at safe Z; only the descent starts lower. The drop is
    // through the footprint the level above already cleared, which is what
    // lets the bore skip it.
    let entryFrom = rapidTo
    if (entryStartZ < safeZ) {
      entryFrom = { x: rapidTo.x, y: rapidTo.y, z: entryStartZ }
      moves.push({ kind: 'rapid', from: rapidTo, to: entryFrom, source: 'trochoidal-transition' })
    }
    nextPosition = appendTrochoidalEntry(
      moves,
      entryFrom,
      built.points[0],
      built.entryCenter,
      z,
      orbitRadius,
      operation,
      angularDirection,
    )

    appendOrbitCuts(moves, built.points, z, toolDiameter, true)
    recordTrochoidalRingEnd(moves, root, built.entryCenter, pathParams)
    nextPosition = { x: built.points[built.points.length - 1].x, y: built.points[built.points.length - 1].y, z }
  }

  return nextPosition
}

export function cutOffsetNodeRings(
  moves: ToolpathMove[],
  node: OffsetRegionNode,
  z: number,
  safeZ: number,
  maxLinkDistance: number,
  fromPosition: ToolpathPoint | null,
  childAnchors: Point[],
  options: OffsetRingOptions,
  warnings?: ToolpathWarning[],
): ToolpathPoint | null {
  const {
    direction,
    safeLinkCheck,
    loops = 'all',
    smoothRadius,
    depth = 0,
    entryPolicy,
    tangentLink,
    wallCleanup,
    toolRadius,
    parent,
    xyLead,
    trochoidal,
  } = options

  // Trochoidal rings: orbit on the raw ring centrelines — no smoothing,
  // no corner cleanup, no rotation toward the entry. The orbit closes on
  // itself and the entry is a helix at the guide start.
  if (trochoidal) {
    // `loops === 'outer'` asks for the outer ring alone; the orbit emitter honours
    // it the same way the contour path below does, so the two cannot diverge on a
    // caller that wants island loops left to another pass.
    return cutTrochoidalRingMoves(
      moves, node, z, safeZ, fromPosition,
      { ...trochoidal, direction, loops, root: options.root ?? node },
      warnings ?? [],
    )
  }

  // Only the ROOT node's own rings define a surface that survives: its outer
  // ring is the wall, its island loops ride the island walls. Every deeper node
  // sits further inside and is cleared away by nothing, so it takes no lead
  // (issue #695).
  const wallRings = depth === 0 ? xyLead : undefined
  const outer = prepareOffsetOuterContour(
    node, direction, smoothRadius, depth, wallCleanup, toolRadius, parent,
  )
  if (outer?.cleanupFallback) wallCleanup?.onFallback?.()
  const islandContours = loops === 'outer'
    ? []
    : applyContourDirection(
      node.region.islands.filter((island) => island.length >= 3),
      direction,
    )
  const contours = [...(outer ? [outer.points] : []), ...islandContours]
  const preparedContours = contours.map((contour, index) =>
    index === 0 && outer?.preserveRotation
      ? contour
      : rotateContourToBestEntry(
          contour,
          fromPosition ? { x: fromPosition.x, y: fromPosition.y } : null,
          childAnchors,
        ))

  return cutClosedContours(
    moves,
    preparedContours,
    z,
    safeZ,
    maxLinkDistance,
    fromPosition,
    true,
    direction,
    safeLinkCheck,
    entryPolicy,
    tangentLink,
    true,
    wallRings,
  )
}

export function cutOffsetRegionNode(
  moves: ToolpathMove[],
  node: OffsetRegionNode,
  z: number,
  safeZ: number,
  maxLinkDistance: number,
  currentPosition: ToolpathPoint | null,
  traversalMode: OffsetTraversalMode,
  options: OffsetRingOptions,
  warnings?: ToolpathWarning[],
): ToolpathPoint | null {
  const { depth = 0 } = options
  // Outer-first cuts the outer rings from the wall inwards, then the island rings
  // from the farthest in to the island wall (#1545). An outer ring inside the
  // root one has open floor where a pocket's has stock, so it runs the other way
  // (#1544). A trochoid keeps its rings together: its orbit sets the direction.
  const islandsLast = traversalMode === 'outer-first' && !options.trochoidal && options.loops !== 'outer'
  let nextPosition = currentPosition
  if (traversalMode === 'outer-first') {
    const childAnchors = node.children
      .map((child) => child.region.outer)
      .filter((contour) => contour.length > 0)
      .map((contour) => contour[0])
    nextPosition = cutOffsetNodeRings(
      moves,
      node,
      z,
      safeZ,
      maxLinkDistance,
      nextPosition,
      childAnchors,
      islandsLast
        ? { ...options, loops: 'outer', direction: depth > 0 ? oppositeDirection(options.direction) : options.direction }
        : options,
      warnings,
    )
  }

  const remainingChildren = [...node.children]
  while (remainingChildren.length > 0) {
    const [childNode] = orderNodesGreedy(
      remainingChildren,
      nextPosition ? { x: nextPosition.x, y: nextPosition.y } : null,
    )
    nextPosition = cutOffsetRegionNode(
      moves,
      childNode,
      z,
      safeZ,
      maxLinkDistance,
      nextPosition,
      traversalMode,
      { ...options, depth: depth + 1, parent: node, root: options.root ?? node },
      warnings,
    )
    remainingChildren.splice(remainingChildren.indexOf(childNode), 1)
  }

  if (traversalMode === 'inner-first' || (islandsLast && node.region.islands.length > 0)) {
    nextPosition = cutOffsetNodeRings(
      moves,
      islandsLast ? { ...node, region: { ...node.region, outer: [] } } : node,
      z,
      safeZ,
      maxLinkDistance,
      nextPosition,
      [],
      options,
      warnings,
    )
  }

  return nextPosition
}

export function cutOffsetRegionRecursive(
  moves: ToolpathMove[],
  region: ResolvedPocketRegion,
  z: number,
  safeZ: number,
  stepoverDistance: number,
  units: Units,
  maxLinkDistance: number,
  currentPosition: ToolpathPoint | null,
  direction: CutDirection = 'conventional',
  safeLinkCheck?: SafeLinkCheck,
  traversalMode: OffsetTraversalMode = 'outer-first',
  smoothRadius?: number,
  islandJoinType: number = ClipperLib.JoinType.jtMiter,
  entryPolicy?: EntryPolicy,
  tangentLink?: TangentLinkOptions,
  wallCleanup?: WallCornerCleanupContext,
  toolRadius?: number,
  xyLead?: XyLeadContext,
): ToolpathPoint | null {
  return cutOffsetRegionNode(
    moves,
    buildOffsetRegionTree(region, stepoverDistance, units, islandJoinType),
    z,
    safeZ,
    maxLinkDistance,
    currentPosition,
    traversalMode,
    {
      direction,
      safeLinkCheck,
      loops: 'all',
      smoothRadius,
      depth: 0,
      entryPolicy,
      tangentLink,
      wallCleanup,
      toolRadius,
      xyLead,
    },
  )
}

export function toOpenCutMoves(points: Point[], z: number): ToolpathMove[] {
  if (points.length < 2) {
    return []
  }

  const moves: ToolpathMove[] = []
  for (let index = 0; index < points.length - 1; index += 1) {
    moves.push(sampledCutMove(points[index], points[index + 1], z))
  }

  return moves
}

/**
 * Every tool centreline an offset tree will cut: each node's outer ring plus
 * its island loops, root first.
 *
 * `smoothing` matters when the answer feeds a coverage question. With rounding
 * on, the emitter cuts each outer corner short, so the RAW contour claims a
 * corner tip the tool never sweeps — six samples' worth on a rounded 70x50
 * pocket, enough for the leftover probe to skip an excursion that was needed.
 * Passing the same smoothing the emitter uses removes the over-claim; the
 * wall-corner cleanup loops it still leaves out only ever ADD coverage, so the
 * result stays on the conservative side. Islands are emitted as-is either way
 * (`cutOffsetNodeRings`), so they are never smoothed here.
 */
export interface TreeContourSmoothing {
  direction: CutDirection
  smoothRadius: number | null | undefined
  toolRadius: number | undefined
}

export function treeCutContours(node: OffsetRegionNode, smoothing?: TreeContourSmoothing): Point[][] {
  const contours: Point[][] = []
  const visit = (current: OffsetRegionNode, parent: OffsetRegionNode | undefined, depth: number): void => {
    const prepared = smoothing
      ? prepareOffsetOuterContour(
        current, smoothing.direction, smoothing.smoothRadius, depth, undefined, smoothing.toolRadius, parent,
      )
      : null
    if (prepared) contours.push(prepared.points)
    else if (current.region.outer.length >= 3) contours.push(current.region.outer)
    for (const island of current.region.islands) {
      if (island.length >= 3) contours.push(island)
    }
    for (const child of current.children) visit(child, current, depth + 1)
  }
  visit(node, undefined, 0)
  return contours
}

/**
 * The pre-extension tree's contours, in cut direction — the candidate paths
 * the leftover probe (issue #576) trims into excursions.
 *
 * Built exactly the way the real tree is, down to stripping the root's seed
 * islands, so any contour the extension did not move comes back identical and
 * drops straight out of the probe against its own sweep.
 */
export function seedLeftoverCandidates(
  region: ResolvedPocketRegion,
  plans: readonly SeedCirclePlan[],
  stepover: number,
  units: Units,
  islandJoinType: number,
  direction: CutDirection,
): Point[][] {
  const baseline = buildOffsetRegionTree(
    {
      ...region,
      islands: [...region.islands, ...plans.map((plan) => seedBaselineIsland(plan, stepover))],
    },
    stepover,
    units,
    islandJoinType,
  )
  // Deepest first. The stock an enlarged island strands sits between the seed
  // disc and the innermost ring the extended tree still emits, so the deepest
  // candidates are the ones that hug it; probing them first lets them claim it
  // with the shortest paths and leaves the long outer candidates fully covered.
  return treeCutContours({ region, children: baseline.children })
    .reverse()
    .map((contour) => applyContourDirection([contour], direction)[0])
    .filter((contour) => contour !== undefined)
}

/**
 * Plan the leftover excursions for one seeded region, or nothing when no seed
 * stack got an extension.
 *
 * The gate is the extension itself: with `stockToLeaveRadial` at or beyond the
 * tool radius every island is the pre-#576 one, the tree is the shipped tree,
 * and there is nothing to recover — so the baseline tree is never built.
 */
export function planRegionSeedLeftovers(
  tree: OffsetRegionNode,
  plans: readonly SeedCirclePlan[],
  stepover: number,
  units: Units,
  toolRadius: number,
  islandJoinType: number,
  direction: CutDirection,
  smoothRadius?: number,
): SeedLeftoverExcursion[] {
  if (plans.length === 0) return []
  if (!plans.some((plan) => plan.islandRadius > plan.lastRadius)) return []
  return planSeedLeftovers(
    seedLeftoverCandidates(tree.region, plans, stepover, units, islandJoinType, direction),
    [
      ...plans.flatMap((plan) => seedCircleContours(plan, stepover)),
      ...treeCutContours(tree, { direction, smoothRadius, toolRadius }),
    ],
    toolRadius,
  )
}

/**
 * Emit the leftover excursions after a level's rings, nearest first.
 *
 * Each open excursion begins on a vertex whose swept disc is already empty, so
 * it travels at safe Z and drops straight in — the entry policy is spent on
 * work that cuts virgin stock, not on re-entering a cleared pocket. A closed
 * excursion is the case where the whole candidate loop was needed and no such
 * start exists; that one goes through the ordinary entry.
 *
 * The plain plunge is safe only because this runs AFTER the level's rings and
 * seed stacks. "Already empty" is measured against the envelope those cut at
 * THIS Z, so the plunge drops through the slot they just left rather than a
 * stepdown of stock. Move this call earlier in the level and that stops being
 * true.
 */
export function cutSeedLeftoverExcursions(
  moves: ToolpathMove[],
  excursions: readonly SeedLeftoverExcursion[],
  z: number,
  safeZ: number,
  from: ToolpathPoint | null,
  entryPolicy?: EntryPolicy,
): ToolpathPoint | null {
  let position = from
  const remaining = [...excursions]
  while (remaining.length > 0) {
    let bestIndex = 0
    if (position !== null) {
      let bestDistance = Number.POSITIVE_INFINITY
      for (let index = 0; index < remaining.length; index += 1) {
        const start = remaining[index].points[0]
        if (!start) continue
        const distance = xyDistanceSquared(position, start)
        if (distance < bestDistance) {
          bestIndex = index
          bestDistance = distance
        }
      }
    }
    const [excursion] = remaining.splice(bestIndex, 1)
    if (excursion.points.length < 2) continue
    position = retractToSafe(moves, position, safeZ)
    position = pushRapidAndPlunge(
      moves,
      position,
      contourStartPoint(excursion.points, z),
      safeZ,
      excursion.closed ? entryPolicy : undefined,
    )
    const cutMoves = excursion.closed
      ? toClosedCutMoves(excursion.points, z)
      : toOpenCutMoves(excursion.points, z)
    appendAll(moves, cutMoves)
    position = cutMoves.at(-1)?.to ?? position
  }
  return position
}

/** One rough band, ready to be cut level by level or area by area (#1491). */
interface RoughBandPlan {
  stepLevels: number[]
  /** Grows while the band is planned and cut. */
  warnings: ToolpathWarning[]
  /** The separate areas of one level. */
  areas(levelIndex: number): CutArea[]
  /** Cut one level, or only the `selected` areas of it. */
  cutLevel(moves: ToolpathMove[], levelIndex: number, from: ToolpathPoint | null, selected?: ReadonlySet<number>): ToolpathPoint | null
}

function planRoughBand(
  project: Project,
  band: ResolvedPocketBand,
  operation: Operation,
  safeZ: number,
  entryClearance: number,
  stepdown: number,
  toolRadius: number,
  stepoverDistance: number,
  maxLinkDistance: number,
  direction: CutDirection = 'conventional',
  telemetry: EngagementTelemetryAccumulator | null = null,
  regionMasked = false,
  trochoidalBudget: TrochoidalOperationBudget | null = null,
  modelSections: readonly ImportedModelSection[] = [],
  restDomain?: LinkedRestDomain,
  flatRadius?: number,
): RoughBandPlan {
  const nothing = (found: ToolpathWarning[]): RoughBandPlan => ({
    stepLevels: [], warnings: found, areas: () => [], cutLevel: (_moves, _levelIndex, from) => from,
  })
  const warnings: ToolpathWarning[] = []
  const effectiveBottom = resolveBandBottomZ(band, operation)
  if (effectiveBottom === null) {
    return nothing([{ code: 'surfaceBandNoRoughDepth', params: { topZ: band.topZ, bottomZ: band.bottomZ } }])
  }

  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  // What the stored pattern actually clears with (issue #609): the declared
  // table decides, so the raster branch below and the seed gate further down
  // can no longer disagree about which patterns exist.
  const roughCoverage = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern))
  const stepLevels = generateStepLevels(band.topZ, effectiveBottom, stepdown)
  const modelKeepOutsByLevel = buildCumulativeModelKeepOuts(modelSections, stepLevels, warnings)
  const minStepover = 1 / DEFAULT_CLIPPER_SCALE
  // Trochoidal ring spacing: rings are one channel-width apart, scaled by the
  // operation's stepover. The inset follows the same guide-offset formula as
  // edge routes (planning/TROCHOIDAL_EDGE_DESIGN.md). Band regions are raw
  // boundaries here, so no `regionsInsetBy` correction applies.
  const isTrochoidal = roughCoverage.trochoidal
  const trochoidalPlan = isTrochoidal
    ? resolveTrochoidalClearing({
      operation,
      units: project.meta.units,
      toolRadius,
      radialLeave,
      // Resolved against the band's own footprint, not the bar-clipped level:
      // whether a channel *fits* is a property of the pocket, and the clipped
      // level at the crown is narrower than the channel the depths below can
      // take. The per-level regions the orbits run in are still clipped.
      regions: stepLevels.length > 0
        ? pocketRegionsAtLevel(band, modelKeepOutsByLevel.get(stepLevels[0]) ?? [])
        : [],
      budget: trochoidalBudget,
      warnings,
    })
    : null
  if (isTrochoidal && !trochoidalPlan) return nothing(warnings)
  const initialInset = trochoidalPlan?.inset ?? toolRadius + radialLeave
  const effectiveStepover = trochoidalPlan?.stepover ?? Math.max(stepoverDistance, minStepover)
  const slotScale = resolveSlotFeedScale(operation)
  const slotDistance = Math.max(
    toolRadius * 2 * SLOT_FEED_ENGAGEMENT_FACTOR,
    effectiveStepover * SLOT_FEED_ADJACENCY_FACTOR,
  )
  /** The inset is the cutter radius or half the orbit channel, so growing by it covers every cut. */
  const areaOf = (region: ResolvedPocketRegion): CutArea => ({
    footprint: areaFootprint(regionAreaPaths([region]), initialInset),
    starts: region.outer,
  })
  const filterCentres = (z: number, eligible: ResolvedPocketRegion[], centres: ResolvedPocketRegion[]) => {
    if (!restDomain) return centres
    // Stock left on the walls on purpose is not left over (#1511).
    const wanted = radialLeave > 0
      ? eligible.flatMap((region) => buildInsetRegions(region, radialLeave, project.meta.units))
      : eligible
    const paths = restDomain.area(z, regionAreaPaths(wanted), regionAreaPaths(centres))
    return polyTreeToRegions(executeDifference(paths, []), band.targetFeatureIds, band.islandFeatureIds)
  }

  if (roughCoverage.rasterSegments) {
    // Raster clearing has no ring for a lead to join, so a request here is
    // answered rather than dropped (issue #695).
    warnXyLeadDeclined(operation, false, regionMasked, (warning) => appendUniqueWarning(warnings, warning))

    const buildRasterPlan = (levelIndex: number) => {
      const z = stepLevels[levelIndex]
      const levelRegions = pocketRegionsAtLevelClipped(project, band, z, modelKeepOutsByLevel.get(z) ?? [])
      const roughRegions = filterCentres(z, levelRegions,
        levelRegions.flatMap((region) => buildInsetRegions(region, initialInset, project.meta.units)))
      if (roughRegions.length === 0) {
        appendUniqueWarning(warnings, { code: 'pocketNoFloorRegion', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
        return null
      }

      const entryPolicy = withEntryHandoffFeedScale(
        createEntryPolicy(
          operation,
          toolRadius * 2,
          roughRegions,
          (warning) => appendUniqueWarning(warnings, warning),
        ),
        slotScale,
      )
      if (buildPocketParallelSegments(roughRegions, effectiveStepover, operation.pocketAngle).length === 0) {
        appendUniqueWarning(warnings, { code: 'pocketNoFloorSegments', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
        return null
      }
      const levelEntryPolicy = withEntryStartZ(
        entryPolicy,
        restDomain ? safeZ : levelIndex === 0
          // A bar's surface over this region is the highest material the first
          // entry has to reach, so it can start there instead of at the box top
          // (#1054 slice 3). `barEntryStartZ` is the stock top's own safe Z for
          // anything this does not cover, so a block takes the previous path.
          ? barEntryStartZ(project, z, regionLoops(roughRegions), entryClearance, safeZ, toolRadius)
          : Math.min(safeZ, stepLevels[levelIndex - 1] + entryClearance),
      )
      return { roughRegions, levelEntryPolicy }
    }
    const rasterPlans = new Map<number, ReturnType<typeof buildRasterPlan>>()
    const rasterPlanAt = (levelIndex: number): ReturnType<typeof buildRasterPlan> => {
      if (!rasterPlans.has(levelIndex)) rasterPlans.set(levelIndex, buildRasterPlan(levelIndex))
      return rasterPlans.get(levelIndex) ?? null
    }

    return {
      stepLevels,
      warnings,
      areas: (levelIndex) => (rasterPlanAt(levelIndex)?.roughRegions ?? []).map(areaOf),
      cutLevel(moves, levelIndex, from, selected) {
        const z = stepLevels[levelIndex]
        const plan = rasterPlanAt(levelIndex)
        if (!selected) rasterPlans.delete(levelIndex)
        if (!plan) return retractToSafe(moves, from, safeZ)
        const { levelEntryPolicy } = plan
        const roughRegions = plan.roughRegions.filter((_, index) => !selected || selected.has(index))
        let currentPosition = from
        const levelStartIndex = moves.length
        // These loops keep their own start points. The rows are ordered from
        // where the last loop ends, and a link between rows may cross stock, so
        // every level has to repeat the same path: a link that moved to a new
        // place lower down would cut there at full depth.
        const rowLink = buildRowLink(roughRegions, toolRadius, project.meta.units)
        const boundaryContours = applyContourDirection(buildContourLoops(roughRegions), direction)
        for (const contour of boundaryContours) {
          const entryPoint = contourStartPoint(contour, z)
          currentPosition = transitionToRow(
            moves,
            currentPosition,
            entryPoint,
            safeZ,
            maxLinkDistance,
            rowLink,
            levelEntryPolicy,
          )
          const cutMoves = toClosedCutMoves(contour, z)
          appendAll(moves, cutMoves)
          currentPosition = cutMoves.at(-1)?.to ?? currentPosition
        }

        const orderedSegments = orderOpenSegmentsGreedy(
          buildPocketParallelSegments(roughRegions, effectiveStepover, operation.pocketAngle),
          currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
        )

        for (const segment of orderedSegments) {
          const entryPoint = contourStartPoint(segment, z)
          currentPosition = transitionToRow(
            moves,
            currentPosition,
            entryPoint,
            safeZ,
            maxLinkDistance,
            rowLink,
            levelEntryPolicy,
          )
          const cutMoves = toOpenCutMoves(segment, z)
          appendAll(moves, cutMoves)
          currentPosition = cutMoves.at(-1)?.to ?? currentPosition
        }

        applyLevelFeed(
          moves,
          levelStartIndex,
          operation,
          slotScale,
          slotDistance,
          effectiveStepover * SLOT_FEED_OWN_TRAIL_FACTOR,
          toolRadius * 2,
          effectiveStepover,
          telemetry,
        )

        return retractToSafe(moves, currentPosition, safeZ)
      },
    }
  }

  // A model section can change the usable domain at each level, so all
  // path-planning state derived from the region belongs in this level plan.
  const islandJoinType = operation.roundOutsideCorners
    ? ClipperLib.JoinType.jtRound
    : ClipperLib.JoinType.jtMiter
  const seedStart = roughCoverage.seedCircles
    ? seedStartRadius(operation, toolRadius)
    : 0
  // Corner cleanup tests what the bottom actually covers. The outside radius
  // still owns the centre domain and all travel and wall-clearance checks.
  const floorReach = flatRadius ?? toolRadius
  const smoothRadius = cornerSmoothingRadius(operation.roundOutsideCorners, floorReach, effectiveStepover)
  const engagementCacheEnabled = telemetry !== null && operation.pocketFeedReduction === 'engagement'
  const wallCleanup = operation.kind === 'pocket' && operation.roundOutsideCorners
    && operation.cleanWallCorners === true
    ? {
        enabled: true,
        onFallback: (): void => appendUniqueWarning(warnings, {
          code: 'pocketWallCornerCleanupFallback',
        }),
      }
    : undefined
  const engagementCaches = new Map<string, OffsetBandEngagementClassification>()
  const buildOffsetPlan = (z: number) => {
    const eligible = pocketRegionsAtLevelClipped(project, band, z, modelKeepOutsByLevel.get(z) ?? [])
    const centreRegions = filterCentres(z, eligible, eligible
      .flatMap((region) => buildInsetRegions(region, initialInset, project.meta.units, ClipperLib.JoinType.jtMiter, islandJoinType)))
    const seedPlans = new Map<OffsetRegionNode, SeedCirclePlan[]>()
    const regionTrees = centreRegions.map((region) => {
      const plans = seedStart > 0
        ? planSeedCircles(region, seedStart, effectiveStepover, toolRadius * 2, radialLeave)
        : []
      if (plans.length === 0) {
        const tree = buildOffsetRegionTree(region, effectiveStepover, project.meta.units, islandJoinType)
        if (trochoidalPlan) {
          appendResidualCoreGuides(tree, trochoidalPlan.channelWidth, toolRadius * 2, project.meta.units, islandJoinType)
        }
        return tree
      }

      const seeded = buildOffsetRegionTree(
        { ...region, islands: [...region.islands, ...plans.map((plan) => plan.island)] },
        effectiveStepover,
        project.meta.units,
        islandJoinType,
      )
      const tree: OffsetRegionNode = { region, children: seeded.children }
      seedPlans.set(tree, plans)
      return tree
    })
    const seedLeftovers = regionTrees.map((tree) => planRegionSeedLeftovers(
      tree,
      seedPlans.get(tree) ?? [],
      effectiveStepover,
      project.meta.units,
      toolRadius,
      islandJoinType,
      direction,
      smoothRadius,
    ))
    const tangentLink = operation.kind === 'pocket'
      ? pocketTangentLinkOptions(
        operation.roundLinkCorners,
        toolRadius * 2,
        regionTrees.map((tree) => tree.region),
      )
      : undefined
    const ringPerimeters = engagementCacheEnabled
      ? buildRingPerimeterIndex(regionTrees, direction, smoothRadius ?? null, wallCleanup !== undefined, toolRadius)
      : null
    const entryPolicy = withEntryHandoffFeedScale(
      createEntryPolicy(
        operation,
        toolRadius * 2,
        regionTrees.map((tree) => tree.region),
        (warning) => appendUniqueWarning(warnings, warning),
      ),
      slotScale,
    )
    const xyLeadPassOptions = !roughingRingIsTheFinishedWall(operation)
      ? undefined
      : resolveXyLeadOptions(
        operation,
        toolRadius * 2,
        regionTrees.map((tree) => tree.region),
        regionMasked,
        (warning) => appendUniqueWarning(warnings, warning),
      )
    return { entryPolicy, regionTrees, seedLeftovers, seedPlans, tangentLink, ringPerimeters, xyLeadPassOptions }
  }
  // Legacy pockets reuse the immutable band plan at every level. Only a model
  // can change the domain as Z descends, so keep that established fast path
  // rather than paying to rebuild every ring tree for normal jobs.
  //
  // A round bar's section changes with Z too (#1054 slice 3): the crown is
  // narrow and the belly is not. Reuse is still safe when the *shallowest*
  // level already fits inside the section, because the section only grows as Z
  // descends — a pocket that fits at the top fits at every level below it.
  const staticPlanLevelRegions = stepLevels.length > 0
    ? pocketRegionsAtLevel(band, modelKeepOutsByLevel.get(stepLevels[0]) ?? [])
    : []
  const staticOffsetPlan = !restDomain && modelSections.length === 0
    && stepLevels.length > 0
    && !barClipChangesLevel(project, stepLevels[0], staticPlanLevelRegions)
    ? buildOffsetPlan(stepLevels[0])
    : null

  const offsetPlans = new Map<number, ReturnType<typeof buildOffsetPlan>>()
  const offsetPlanAt = (levelIndex: number): ReturnType<typeof buildOffsetPlan> => {
    if (staticOffsetPlan) return staticOffsetPlan
    const known = offsetPlans.get(levelIndex)
    if (known) return known
    const plan = buildOffsetPlan(stepLevels[levelIndex])
    offsetPlans.set(levelIndex, plan)
    return plan
  }
  let staticAreas: CutArea[] | null = null
  const areas = (levelIndex: number): CutArea[] => {
    if (staticAreas) return staticAreas
    const found = offsetPlanAt(levelIndex).regionTrees.map((tree) => areaOf(tree.region))
    if (staticOffsetPlan) staticAreas = found
    if (found.length === 0) {
      appendUniqueWarning(warnings, { code: 'surfaceNoOffsetContours', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
    }
    return found
  }

  // Keep XY travel at the global safe Z, but start the entry just above the
  // previous level's floor instead of at safe Z — otherwise a deep pocket
  // spends most of its helix cutting air. Safe because the ring tree above is
  // built once and reused, so every level clears the same XY footprint and the
  // level above has already emptied everything down to stepLevels[i - 1]. The
  // first level of each band has no cleared floor yet and starts at the bar's
  // surface over its region (#1054 slice 3) — the box top for anything that is
  // not a round bar.
  const cutLevel: RoughBandPlan['cutLevel'] = (moves, levelIndex, from, selected) => {
    const z = stepLevels[levelIndex]
    const plan = offsetPlanAt(levelIndex)
    if (!selected) offsetPlans.delete(levelIndex)
    const isSelected = (_: unknown, index: number): boolean => !selected || selected.has(index)
    const regionTrees = plan.regionTrees.filter(isSelected)
    const seedLeftovers = plan.seedLeftovers.filter(isSelected).flat()
    let currentPosition = from
    const levelEntryStartZ = restDomain ? safeZ : levelIndex === 0
      ? barEntryStartZ(
        project,
        z,
        plan.regionTrees.flatMap((tree) => [tree.region.outer, ...tree.region.islands]),
        entryClearance,
        safeZ,
        toolRadius,
      )
      : Math.min(safeZ, stepLevels[levelIndex - 1] + entryClearance)
    const levelEntryPolicy = withEntryStartZ(plan.entryPolicy, levelEntryStartZ)
    // The orbit entry takes the same start height as the contour entry above.
    // Helixing from the global safe Z on every level bores the full depth of
    // already-cleared air once per ring per level — on the 200 x 150 worked
    // example in #676 that is most of the entry cost, and it is the very waste
    // the comment above this loop exists to avoid.
    const levelTrochoidal = trochoidalPlan?.ringOptions
      ? { ...trochoidalPlan.ringOptions, entryStartZ: levelEntryStartZ }
      : undefined
    const levelXyLead = beginXyLeadLevel(
      plan.xyLeadPassOptions,
      (warning) => appendUniqueWarning(warnings, warning),
    )
    if (plan.regionTrees.length === 0) {
      warnings.push({ code: 'surfaceNoOffsetContours', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
      return retractToSafe(moves, currentPosition, safeZ)
    }

    const levelStartIndex = moves.length
    const remainingSeedPlans = regionTrees.flatMap((tree) => plan.seedPlans.get(tree) ?? [])
    // A seed stack is an independent section. Its links are safe only inside
    // the stack, so every cross-section transition retracts before the
    // nearest-entry choice moves in XY.
    const cutSeedStack = (seedPlan: SeedCirclePlan): void => {
      currentPosition = retractToSafe(moves, currentPosition, safeZ)
      const circles = applyContourDirection(
        seedCircleContours(seedPlan, effectiveStepover),
        direction,
      )
      // Re-seam every circle from the actual preceding endpoint. The first
      // circle makes this stack's entry comparable with every other shape;
      // later circles stay radially adjacent to their predecessor.
      let previousCircleEnd: ToolpathPoint | null = null
      for (const baseCircle of circles) {
        // A seed circle clears open floor; nothing it cuts survives into the
        // part, so it takes no lead (issue #695).
        const circle = rotateContourToNearestEntry(baseCircle, previousCircleEnd ?? currentPosition)
        const linkStartIndex = moves.length
        currentPosition = transitionToCutEntry(
          moves,
          currentPosition,
          contourStartPoint(circle, z),
          safeZ,
          maxLinkDistance,
          undefined,
          levelEntryPolicy,
        )
        let circleMoves = toClosedCutMoves(circle, z)
        const tangentSplice = spliceTangentSLink(
          moves,
          linkStartIndex,
          circle,
          circleMoves,
          plan.tangentLink,
        )
        if (tangentSplice) {
          circleMoves = tangentSplice.cutMoves
          currentPosition = tangentSplice.nextPosition
        }
        appendAll(moves, circleMoves)
        currentPosition = circleMoves.at(-1)?.to ?? currentPosition
        previousCircleEnd = currentPosition
      }
    }

    if (remainingSeedPlans.length === 0) {
      // Legacy schedule: each whole offset tree is one section competing on
      // its innermost entry. This is the plain `offset` path, and the
      // byte-identical fallback seeded_offset must keep when no seed fits.
      const remainingOffsetSections = regionTrees.map((node) => ({ node, parent: null, depth: 0 }))
      while (remainingOffsetSections.length > 0) {
        const index = nearestEntryIndex(
          remainingOffsetSections,
          (section, current) => offsetSectionEntryPoint(
            section, current, z, direction, smoothRadius, wallCleanup, floorReach,
          ),
          currentPosition,
        )
        const [section] = remainingOffsetSections.splice(index, 1)
        // A separately scheduled offset section never inherits a short
        // direct-cut link from the previous section. Its XY travel is
        // explicitly at safe Z before the configured entry resumes cutting.
        currentPosition = retractToSafe(moves, currentPosition, safeZ)
        currentPosition = cutOffsetRegionNode(
          moves,
          section.node,
          z,
          safeZ,
          maxLinkDistance,
          currentPosition,
          'inner-first',
          {
            direction,
            loops: 'all',
            smoothRadius,
            depth: section.depth,
            entryPolicy: levelEntryPolicy,
            tangentLink: plan.tangentLink,
            wallCleanup,
            toolRadius: floorReach,
            xyLead: levelXyLead,
            trochoidal: levelTrochoidal,
          },
          warnings,
        )
      }
    } else {
      // Seeded schedule (issue #575): offset work is a frontier of ring
      // units. A unit becomes eligible once its children are cut, which
      // preserves inner-first; after every seed stack or offset unit the next
      // entry is re-chosen globally from the actual endpoint, so seed stacks
      // and offset branches interleave instead of one whole tree draining
      // after its first selection. Links inside one tree stay direct (and
      // eligible for tangent S-curves); transitions from a seed stack or from
      // another tree travel at safe Z first, the same rule the legacy
      // section-to-section transitions used.
      const units = buildOffsetUnitFrontier(
        regionTrees,
        direction,
        smoothRadius,
        wallCleanup,
        toolRadius,
      )
      let previousUnitRoot: OffsetRegionNode | null = null
      for (const unit of seededSections(remainingSeedPlans, units, () => currentPosition, z, effectiveStepover, direction)) {
        if (!('node' in unit)) {
          cutSeedStack(unit)
          previousUnitRoot = null
          continue
        }

        if (previousUnitRoot !== unit.root) {
          currentPosition = retractToSafe(moves, currentPosition, safeZ)
        }
        currentPosition = cutOffsetNodeRings(
          moves,
          unit.node,
          z,
          safeZ,
          maxLinkDistance,
          currentPosition,
          [],
          {
            direction,
            loops: 'all',
            smoothRadius,
            depth: unit.depth,
            entryPolicy: levelEntryPolicy,
            tangentLink: plan.tangentLink,
            wallCleanup,
            toolRadius,
            parent: unit.parent ?? undefined,
            xyLead: levelXyLead,
            trochoidal: levelTrochoidal,
          },
          warnings,
        )
        previousUnitRoot = unit.root
      }
    }

    if (seedLeftovers.length > 0) {
      currentPosition = cutSeedLeftoverExcursions(
        moves,
        seedLeftovers,
        z,
        safeZ,
        currentPosition,
        levelEntryPolicy,
      )
    }

    const levelEndIndex = moves.length
    let engagementCache: OffsetBandEngagementClassification | null = null
    if (plan.ringPerimeters !== null) {
      const traversalKey = engagementTraversalKey(moves, levelStartIndex, levelEndIndex)
      engagementCache = engagementCaches.get(traversalKey) ?? null
      if (engagementCache === null) {
        engagementCache = buildOffsetBandEngagementClassification(
          moves,
          levelStartIndex,
          levelEndIndex,
          { toolRadius, ringPerimeters: plan.ringPerimeters },
        )
        engagementCaches.set(traversalKey, engagementCache)
        engagementBandCacheBuildCount += 1
      }
    }

    applyLevelFeed(
      moves,
      levelStartIndex,
      operation,
      slotScale,
      slotDistance,
      effectiveStepover * SLOT_FEED_OWN_TRAIL_FACTOR,
      toolRadius * 2,
      effectiveStepover,
      telemetry,
      engagementCache,
    )

    return retractToSafe(moves, currentPosition, safeZ)
  }

  return { stepLevels, warnings, areas, cutLevel }
}

/**
 * Wall contours this band shares with the band directly below it (#751 §5).
 *
 * A pocket wall runs from the stock top to the pocket floor. Where an island's
 * `z_top` sits below the pocket top, the resolver splits the pocket at that Z —
 * correctly, because the *outline* changes there — and the finish then ran a
 * full wall contour in each band. Measured: the pocket wall was traced twice,
 * once at the island top and once at the floor, 65 moves becoming 125, with a
 * witness line left at a height where the wall has no feature at all.
 *
 * A wall that continues into the band below is not finished by this band. Its
 * contour reappears there, identically, because both are `buildInsetRegions` of
 * the same shared boundary — so contour equality is the test, and it needs no
 * tolerance of its own: the two are the same construction over the same points.
 *
 * Compared as polygons rather than as point lists, so a loop that starts at a
 * different vertex still matches.
 */
function continuingWallContours(
  nextBandRegions: ResolvedPocketRegion[] | null,
  finishDelta: number,
  units: Units,
  rounded: boolean,
): ClipperPath[] {
  if (!nextBandRegions || nextBandRegions.length === 0) {
    return []
  }
  const scale = DEFAULT_CLIPPER_SCALE
  // Built by the *same* construction the band in use builds its own with, or the
  // comparison is between two different shapes and matches nothing it should.
  // The rounded branch mitres the outer and rounds the islands, and reads the
  // outer contours only; the plain branch mitres both and takes every loop.
  const contours = rounded
    ? buildOuterContours(nextBandRegions.flatMap((region) => buildInsetRegions(
      region,
      finishDelta,
      units,
      ClipperLib.JoinType.jtMiter,
      ClipperLib.JoinType.jtRound,
    )))
    : buildContourLoops(nextBandRegions.flatMap((region) => buildInsetRegions(region, finishDelta, units)))
  return contours.map((contour) => toClipperPath(normalizeWinding(contour, false), scale))
}

/** Does this contour describe the same area as one that continues below? */
function wallContinuesBelow(contour: Point[], continuing: ClipperPath[]): boolean {
  if (continuing.length === 0) {
    return false
  }
  const path = toClipperPath(normalizeWinding(contour, false), DEFAULT_CLIPPER_SCALE)
  return continuing.some((other) => (
    differenceClipperPaths([path], [other]).length === 0
    && differenceClipperPaths([other], [path]).length === 0
  ))
}

/**
 * Floor roots restricted to the material they have to cut (issue #757). With no
 * coverage — a band with nothing below it — the roots come back untouched, so a
 * single-band pocket runs exactly what it ran before.
 */
function restrictFloorRoots(
  roots: ResolvedPocketRegion[],
  coverage: ClipperPath[] | null,
  reach: number,
): ResolvedPocketRegion[] {
  if (coverage === null) {
    return roots
  }
  return roots.flatMap((root) => {
    const restriction = restrictFloorRoot(regionAreaPaths([root]), coverage, reach)
    if (restriction.kind === 'unchanged') {
      return [root]
    }
    return polyTreeToRegions(executeDifference(restriction.paths, []), root.targetFeatureIds, root.islandFeatureIds)
      .filter((region) => region.outer.length >= 3)
  })
}

function generateFinishBandMoves(
  project: Project,
  band: ResolvedPocketBand,
  operation: Operation,
  safeZ: number,
  stepdown: number,
  toolRadius: number,
  stepoverDistance: number,
  maxLinkDistance: number,
  nextBandRegions: ResolvedPocketRegion[] | null,
  direction: CutDirection = 'conventional',
  telemetry: EngagementTelemetryAccumulator | null = null,
  regionMasked = false,
  trochoidalBudget: TrochoidalOperationBudget | null = null,
  floorVoidBelow: ClipperPath[] | null = null,
  modelSections: readonly ImportedModelSection[] = [],
): { moves: ToolpathMove[]; stepLevels: number[]; warnings: ToolpathWarning[] } {
  const moves: ToolpathMove[] = []
  const warnings: ToolpathWarning[] = []
  const effectiveBottom = resolveBandBottomZ(band, operation)
  if (effectiveBottom === null) {
    return {
      moves,
      stepLevels: [],
      warnings: [{ code: 'surfaceBandNoFinishDepth', params: { topZ: band.topZ, bottomZ: band.bottomZ } }],
    }
  }

  if (!operation.finishWalls && !operation.finishFloor) {
    return {
      moves,
      stepLevels: [],
      warnings: [{ code: 'surfaceFinishBothDisabled' }],
    }
  }

  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  const finishLevels = generateStepLevels(band.topZ, effectiveBottom, stepdown)
  const modelKeepOutsByLevel = buildCumulativeModelKeepOuts(modelSections, finishLevels, warnings)
  const modelKeepOutPaths = modelKeepOutsByLevel.get(effectiveBottom) ?? []
  // The finish pass cuts at the floor, where the bar is at its widest, so the
  // clip is usually the identity; it still keeps a finish-only pocket from
  // tracing a floor the bar never had (#1054 slice 3).
  const regions = clipRegionsToBarSection(project, effectiveBottom, pocketRegionsAtLevel(band, modelKeepOutPaths))
  const protectedNextBandRegions = nextBandRegions === null
    ? null
    : clipRegionsToBarSection(
      project,
      band.bottomZ,
      subtractModelKeepOutsFromPocketRegions(
        nextBandRegions,
        modelKeepOutPaths,
        band.targetFeatureIds,
        band.islandFeatureIds,
      ),
    )
  const finishDelta = toolRadius + radialLeave
  const shouldRoundPocketWalls = operation.kind === 'pocket' && operation.finishWalls && operation.roundOutsideCorners
  const needsMiterFinishRegions = operation.finishFloor || operation.finishWalls
  const finishRegions = needsMiterFinishRegions
    ? regions.flatMap((region) => buildInsetRegions(region, finishDelta, project.meta.units))
    : []
  const slotScale = resolveSlotFeedScale(operation)
  const entryPolicy = withEntryHandoffFeedScale(
    createEntryPolicy(
      operation,
      toolRadius * 2,
      finishRegions,
      (warning) => appendUniqueWarning(warnings, warning),
    ),
    slotScale,
  )
  // The floor's first entry starts from the bar's surface over it rather than
  // from the box top (#1054 slice 3): a finish-only pocket would otherwise
  // descend through air the bar does not occupy. `safeZ` for a non-bar project.
  const levelEntryPolicy = withEntryStartZ(
    entryPolicy,
    barEntryStartZ(project, effectiveBottom, regionLoops(finishRegions), getOperationClearance(project), safeZ, toolRadius),
  )
  // XY leads on the wall contours (issue #695). This is the pass the feature
  // exists for: the wall contour IS the finished wall, and without a lead the
  // cutter reaches it by dropping onto it and starting the cut from the plunge
  // point, which rubs a witness line down the surface. The domain is the
  // finish region — the arc sweeps into the pocket, which roughing has cleared.
  const wallLeadOptions = operation.finishWalls
    ? resolveXyLeadOptions(
      operation,
      toolRadius * 2,
      finishRegions,
      regionMasked,
      (warning) => appendUniqueWarning(warnings, warning),
    )
    : undefined
  let wallContours: Point[][] = []
  let wallOuterContours: Point[][] = []
  let wallFinalContours: Point[][] = []
  let wallCleanupSegments: Point[][] = []
  if (operation.finishWalls) {
    if (shouldRoundPocketWalls) {
      const roundedWallRegions = regions.flatMap((region) => buildInsetRegions(
        region,
        finishDelta,
        project.meta.units,
        ClipperLib.JoinType.jtMiter,
        ClipperLib.JoinType.jtRound,
      ))
      const islandCleanupDelta = finishDelta + stepoverDistance
      wallOuterContours = buildOuterContours(roundedWallRegions)
      // Both island passes below are offset straight off the raw island, so
      // neither construction knows where the pocket wall is: where the cutter
      // does not fit between the two, the pass runs outside the pocket and
      // gouges the wall. Keep only what stays inside the wall's own tool-centre
      // domain, and say so rather than quietly leave the island wall
      // unfinished (issue #746).
      const wallCentreDomain = buildWallCentreDomain(regions, finishDelta, project.meta.units, ClipperLib.JoinType.jtMiter)
      const islandRings = passesInsideWallDomain(
        buildExpandedIslandContours(regions, finishDelta, project.meta.units, ClipperLib.JoinType.jtRound),
        wallCentreDomain,
        true,
      )
      const acuteCornerCleanup = passesInsideWallDomain(
        buildAcuteIslandCornerCleanupSegments(regions, islandCleanupDelta, project.meta.units),
        wallCentreDomain,
        false,
      )
      wallFinalContours = islandRings.kept
      wallCleanupSegments = acuteCornerCleanup.kept
      if (islandRings.dropped || acuteCornerCleanup.dropped) {
        appendUniqueWarning(warnings, { code: 'pocketFinishIslandWallTooTight' })
      }
    } else {
      wallContours = buildContourLoops(finishRegions)
    }
    // Drop the walls that carry on into the band below — they are finished
    // there, at their true bottom, in one pass (#751 §5).
    const continuing = continuingWallContours(protectedNextBandRegions, finishDelta, project.meta.units, shouldRoundPocketWalls === true)
    if (continuing.length > 0) {
      // Outer wall contours only. An island ring (`wallFinalContours`) is built
      // by `buildExpandedIslandContours`, a different construction again, and
      // comparing it against these would be the same mismatch one level down.
      // Islands are left alone until that is measured rather than assumed.
      wallContours = wallContours.filter((contour) => !wallContinuesBelow(contour, continuing))
      wallOuterContours = wallOuterContours.filter((contour) => !wallContinuesBelow(contour, continuing))
    }
  }
  // "Round wall corners" acts on the ring that defines the wall (issue #622).
  // In a finish pass that ring is the WALL CONTOUR, cut in its own block below
  // -- not the outermost floor ring, which is where this used to land. The
  // outermost floor ring sits one stepover inside the wall path, so rounding it
  // rounded nothing the wall is made of, while the wall contour itself stayed a
  // sharp mitered corner in every variant. The control's own tooltip says it
  // "rounds the ring that defines the wall, cleaning each corner immediately
  // afterwards so the wall keeps its full coverage" -- which is exactly what the
  // rough pass's wall ring already does through `planContourSmoothing` plus
  // `buildWallCornerCleanupContour`, and what the wall block now does too.
  const wallCornerCleanupEnabled = operation.kind === 'pocket' && operation.roundOutsideCorners
    && operation.cleanWallCorners === true
  const onWallCleanupFallback = (): void => appendUniqueWarning(warnings, {
    code: 'pocketWallCornerCleanupFallback',
  })
  // Round the wall contour and clean each corner immediately afterwards, the
  // same construction the rough wall ring uses: the arc gives up coverage in
  // the corner and the cleanup loop traverses the exact sharp source span to
  // put it back. A corner whose arc or return leaves the tool-centre domain
  // keeps its exact sharp geometry, so one reflex corner costs only itself.
  let wallRotationPreserved = false
  if (wallCornerCleanupEnabled && wallOuterContours.length > 0) {
    const wallSmoothRadius = cornerSmoothingRadius(true, toolRadius, stepoverDistance)
    if (wallSmoothRadius) {
      const isInsideDomain = buildOffsetDomainCheck(finishRegions)
      wallOuterContours = applyContourDirection(wallOuterContours, direction).map((directed) => {
        const plan = planContourSmoothing(directed, wallSmoothRadius)
        const cleaned = buildWallCornerCleanupContour(plan, { isInsideDomain })
        if (!cleaned) {
          onWallCleanupFallback()
          return directed
        }
        if (hasWarnableSkippedWallCorner(plan.sourcePoints, cleaned.skippedCorners, isInsideDomain)) {
          onWallCleanupFallback()
        }
        if (cleaned.cleanupCount > 0) wallRotationPreserved = true
        return cleaned.points
      })
    }
  }
  const finishCoverage = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern))
  const isParallelPocket = finishCoverage.rasterSegments
  // Trochoidal floor: rings become orbit guides, same as the rough pass, and on
  // the same operation-wide budget — a finish floor that claimed its own would
  // double what one operation may emit.
  const isTrochoidalFloor = finishCoverage.trochoidal && operation.finishFloor
  // Same five numbers as the rough pass, from the same resolver. A floor-only
  // finish never reaches the rough generator, so this is the only place they
  // get raised for it — including the tight-spot scan, which is why the
  // resolver owns that too rather than leaving it to a follow-up call here.
  const floorTrochoidalPlan = isTrochoidalFloor
    ? resolveTrochoidalClearing({
      operation,
      units: project.meta.units,
      toolRadius,
      radialLeave,
      regions,
      budget: trochoidalBudget,
      warnings,
    })
    : null
  if (isTrochoidalFloor && !floorTrochoidalPlan) return { moves, stepLevels: [], warnings }
  const floorTrochoidalRingOptions = floorTrochoidalPlan?.ringOptions
  // Offset floors are cut through the same inner-first ring traversal as the
  // rough pass (each disjoint floor area starts at its innermost loop and
  // works outward). The tree roots replicate buildPocketFloorContours'
  // geometry: a zero-inset Clipper round-trip, then one extra stepover inset
  // so the floor pass doesn't double as a wall-finish contour.
  const minFloorStepover = 1 / DEFAULT_CLIPPER_SCALE
  // The floor spaces its rings the same way the rough pass does. A trochoidal
  // floor steps by the CHANNEL, not the cutter: leaving this on
  // `toolDiameter x stepover` spaced a 9 mm channel's rings 3 mm apart on a
  // 6 mm cutter at 0.5 stepover — covered, but at three times the rings needed,
  // and the CAM panel's pitch readout said 4.5 mm while the program cut 3 mm.
  const floorStepover = floorTrochoidalPlan?.stepover ?? Math.max(stepoverDistance, minFloorStepover)
  const floorSmoothRadius = cornerSmoothingRadius(operation.roundOutsideCorners, toolRadius, floorStepover)
  // The island join mirrors the rough pass (issue #550): with rounding on,
  // island holes are grown with round joins so the island-side floor rings
  // wrap convex island corners smoothly at a true rounded offset, never
  // gouging the island. The island contours themselves are cut per node below
  // (loops 'all') — the ring the finish floor used to skip, which left the
  // corner lens between the wall contour and the floor rings uncut.
  const floorIslandJoin = operation.roundOutsideCorners
    ? ClipperLib.JoinType.jtRound
    : ClipperLib.JoinType.jtMiter
  // Seeded circle clearing on the finish floor (issue #579): the same phase 1
  // the rough pass runs (issue #554), planned against each region the floor
  // tree is actually built from so every circle fits whole. Each plan's last
  // circle is injected as an island so the rings offset around — but never
  // cut — the seed discs; the root keeps its original islands because the
  // seed stacks emit those exact laps separately.
  const floorSeedStart = finishCoverage.seedCircles
    ? seedStartRadius(operation, toolRadius)
    : 0
  // The floor cuts the ground that bears material, not the whole band (issue
  // #757). Where this band sits on another, the band below carries on through
  // part of it, and that part is open space at this Z: an island top below the
  // pocket top put a full floor pass across the pocket to skim one face. Each
  // root is restricted to that ground, so a ring meeting a void rides the
  // drop-off edge rather than insetting from it, and a root the restriction
  // would leave short of material its full pass reaches keeps the full pass.
  // Entries, links and the walls still use the whole band, voids included.
  const floorCoverageArea = operation.finishFloor && floorVoidBelow !== null && floorVoidBelow.length > 0
    ? floorCoverage(regions, floorVoidBelow)
    : null
  const floorSeedPlans = new Map<OffsetRegionNode, SeedCirclePlan[]>()
  const floorRoots = operation.finishFloor && !isParallelPocket
    ? finishRegions
      .flatMap((region) => buildInsetRegions(region, 0, project.meta.units))
      .flatMap((region) => buildInsetRegions(region, floorStepover, project.meta.units, ClipperLib.JoinType.jtMiter, floorIslandJoin))
    : []
  const floorReach = floorTrochoidalPlan ? floorTrochoidalPlan.channelWidth / 2 : toolRadius
  const floorTrees = restrictFloorRoots(floorRoots, floorCoverageArea, floorReach).flatMap((region) => {
    const plans = floorSeedStart > 0
      ? planSeedCircles(region, floorSeedStart, floorStepover, toolRadius * 2, radialLeave)
      : []
    if (plans.length === 0) {
      const tree = buildOffsetRegionTree(region, floorStepover, project.meta.units, floorIslandJoin)
      if (floorTrochoidalPlan) {
        appendResidualCoreGuides(tree, floorTrochoidalPlan.channelWidth, toolRadius * 2, project.meta.units, floorIslandJoin)
      }
      return [tree]
    }
    const seeded = buildOffsetRegionTree(
      { ...region, islands: [...region.islands, ...plans.map((plan) => plan.island)] },
      floorStepover,
      project.meta.units,
      floorIslandJoin,
    )
    const tree: OffsetRegionNode = { region, children: seeded.children }
    floorSeedPlans.set(tree, plans)
    return [tree]
  })
  // Leftover excursions on the floor tree (issue #576), same construction as
  // the rough band's.
  const floorSeedLeftovers = floorTrees.flatMap((tree) => planRegionSeedLeftovers(
    tree,
    floorSeedPlans.get(tree) ?? [],
    floorStepover,
    project.meta.units,
    toolRadius,
    floorIslandJoin,
    direction,
    floorSmoothRadius,
  ))
  // Tangential link junctions for the offset floor rings; the domain is the
  // wall-finish tool-centre path (finishRegions), which is the hard boundary
  // a floor-ring link may sweep up to.
  const floorTangentLink = operation.kind === 'pocket' && operation.finishFloor && !isParallelPocket
    ? pocketTangentLinkOptions(
      operation.roundLinkCorners,
      toolRadius * 2,
      finishRegions,
    )
    : undefined
  const floorSegments = operation.finishFloor && isParallelPocket
    ? buildPocketParallelSegments(
      finishRegions,
      stepoverDistance,
      operation.pocketAngle,
      floorCoverageArea ? coverageReachLoops(floorCoverageArea, toolRadius) : undefined,
    )
    : []
  if (
    wallContours.length === 0
    && wallOuterContours.length === 0
    && wallFinalContours.length === 0
    && wallCleanupSegments.length === 0
    && floorTrees.length === 0
    && floorSegments.length === 0
  ) {
    // A floor restricted to nothing met no material, and a band with nothing to
    // finish is not a band whose contours could not be built (issue #757).
    const floorMetNoMaterial = floorCoverageArea !== null && (isParallelPocket
      ? buildPocketParallelSegments(finishRegions, stepoverDistance, operation.pocketAngle).length > 0
      : floorRoots.length > 0)
    if (floorMetNoMaterial) {
      return { moves, stepLevels: [], warnings }
    }
    return {
      moves,
      stepLevels: [],
      // Carrying the accumulated warnings, not replacing them. A trochoidal
      // floor that found nothing to cut has usually already said something
      // specific about why — a channel too wide for the passage, say — and
      // discarding that leaves only "no contours", which explains nothing.
      warnings: [...warnings, { code: 'surfaceNoFinishContours', params: { topZ: band.topZ, bottomZ: band.bottomZ } }],
    }
  }

  const wallStepLevels = operation.finishWalls ? [effectiveBottom] : []
  const floorStepLevels = operation.finishFloor ? [effectiveBottom] : []
  let currentPosition: ToolpathPoint | null = null

  // Floor before walls: when roughing left axial stock, a wall pass at final
  // depth would slot through the uncleared floor skin at full feed. Cutting
  // the floor first removes that skin (with its first pass at the reduced
  // slot feed), so the wall pass only shaves the radial stock — and cutting
  // walls last leaves the cleanest final wall surface.
  // One feed classification for the whole band level, floor and walls together
  // (issue #622). The band is a single Z level -- `floorStepLevels` and
  // `wallStepLevels` hold at most one entry each -- and the wall pass cuts at
  // the same depth immediately after the floor. Classifying only the floor
  // block left every wall-finish and wall-cleanup cut at full feed however
  // engaged it was: on the shipped `purecutcnc` example that is 15.428 in of
  // cutting, including two full-width slots 1.81 in long where a one-diameter
  // corridor admits no floor ring at all. Running the classifier once from
  // here gives the wall block the floor's kerf as prior context, which is what
  // the geometry says -- a wall contour one stepover outside the outermost
  // floor ring is not slotting and keeps full feed, one with no floor ring
  // beside it is and does not.
  const levelStartIndex = moves.length
  for (const z of floorStepLevels) {

    const remainingSeedPlans = floorTrees.flatMap((tree) => floorSeedPlans.get(tree) ?? [])
    if (remainingSeedPlans.length === 0) {
      const orderedTrees = orderNodesGreedy(
        floorTrees,
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )
      for (const tree of orderedTrees) {
        currentPosition = cutOffsetRegionNode(
          moves,
          tree,
          z,
          safeZ,
          maxLinkDistance,
          currentPosition,
          'inner-first',
          {
            direction,
            loops: 'all',
            smoothRadius: floorSmoothRadius,
            depth: 0,
            entryPolicy: levelEntryPolicy,
            tangentLink: floorTangentLink,
            toolRadius,
            trochoidal: floorTrochoidalRingOptions,
          },
          warnings,
        )
      }
    } else {
      // Seeded schedule (issue #575 machinery, shared with the rough pass):
      // offset work is a frontier of ring units, and after every seed stack or
      // offset unit the next entry is re-chosen globally from the actual
      // endpoint. A seed stack is an independent section — its links are only
      // safe inside the stack — so every cross-section transition retracts
      // before the nearest-entry choice moves in XY.
      const units = buildOffsetUnitFrontier(
        floorTrees,
        direction,
        floorSmoothRadius,
        undefined,
        toolRadius,
      )
      let previousUnitRoot: OffsetRegionNode | null = null
      const cutSeedStack = (seedPlan: SeedCirclePlan): void => {
        currentPosition = retractToSafe(moves, currentPosition, safeZ)
        const circles = applyContourDirection(
          seedCircleContours(seedPlan, floorStepover),
          direction,
        )
        let previousCircleEnd: ToolpathPoint | null = null
        for (const baseCircle of circles) {
          const circle = rotateContourToNearestEntry(baseCircle, previousCircleEnd ?? currentPosition)
          const linkStartIndex = moves.length
          currentPosition = transitionToCutEntry(
            moves,
            currentPosition,
            contourStartPoint(circle, z),
            safeZ,
            maxLinkDistance,
            undefined,
            levelEntryPolicy,
          )
          let circleMoves = toClosedCutMoves(circle, z)
          const tangentSplice = spliceTangentSLink(
            moves,
            linkStartIndex,
            circle,
            circleMoves,
            floorTangentLink,
          )
          if (tangentSplice) {
            circleMoves = tangentSplice.cutMoves
            currentPosition = tangentSplice.nextPosition
          }
          appendAll(moves, circleMoves)
          currentPosition = circleMoves.at(-1)?.to ?? currentPosition
          previousCircleEnd = currentPosition
        }
      }
      for (const unit of seededSections(remainingSeedPlans, units, () => currentPosition, z, floorStepover, direction)) {
        if (!('node' in unit)) {
          cutSeedStack(unit)
          previousUnitRoot = null
          continue
        }

        if (previousUnitRoot !== unit.root) {
          currentPosition = retractToSafe(moves, currentPosition, safeZ)
        }
        currentPosition = cutOffsetNodeRings(
          moves,
          unit.node,
          z,
          safeZ,
          maxLinkDistance,
          currentPosition,
          [],
          {
            direction,
            loops: 'all',
            smoothRadius: floorSmoothRadius,
            depth: unit.depth,
            entryPolicy: levelEntryPolicy,
            tangentLink: floorTangentLink,
            toolRadius,
            parent: unit.parent ?? undefined,
            trochoidal: floorTrochoidalRingOptions,
          },
          warnings,
        )
        previousUnitRoot = unit.root
      }
    }

    if (floorSeedLeftovers.length > 0) {
      currentPosition = cutSeedLeftoverExcursions(
        moves,
        floorSeedLeftovers,
        z,
        safeZ,
        currentPosition,
        levelEntryPolicy,
      )
    }

    const orderedFloorSegments = orderOpenSegmentsGreedy(
      floorSegments,
      currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
    )
    const rowLink = buildRowLink(finishRegions, toolRadius, project.meta.units)
    for (const segment of orderedFloorSegments) {
      const entryPoint = contourStartPoint(segment, z)
      currentPosition = transitionToRow(
        moves,
        currentPosition,
        entryPoint,
        safeZ,
        maxLinkDistance,
        rowLink,
        levelEntryPolicy,
      )
      const cutMoves = toOpenCutMoves(segment, z)
      appendAll(moves, cutMoves)
      currentPosition = cutMoves.at(-1)?.to ?? currentPosition
    }

    currentPosition = retractToSafe(moves, currentPosition, safeZ)
  }

  for (const z of wallStepLevels) {
    const levelWallLead = beginXyLeadLevel(
      wallLeadOptions,
      (warning) => appendUniqueWarning(warnings, warning),
    )
    if (shouldRoundPocketWalls) {
      currentPosition = cutClosedContours(
        moves,
        wallOuterContours,
        z,
        safeZ,
        maxLinkDistance,
        currentPosition,
        wallRotationPreserved,
        direction,
        undefined,
        levelEntryPolicy,
        undefined,
        wallCornerCleanupEnabled,
        levelWallLead,
      )
      // The cleanup runs are open, so the closed-contour direction pass below
      // never reaches them; orient them here, after the greedy ordering has
      // chosen their sequence (issue #706).
      const orderedCleanupSegments = applyIslandCleanupRunDirection(
        orderOpenSegmentsGreedy(
          wallCleanupSegments,
          currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
        ),
        direction,
      )
      for (const segment of orderedCleanupSegments) {
        // The acute-island cleanup runs are open, so there is no seam to slide:
        // the arc either reaches the run's own start tangentially or there is
        // no lead (issue #695).
        const isFullEntry = !transitionLinksAtDepth(
          currentPosition,
          contourStartPoint(segment, z),
          safeZ,
          maxLinkDistance,
        )
        const leadPlan = planOpenWallLeadIn(levelWallLead, segment, isFullEntry)
        currentPosition = transitionToCutEntry(
          moves,
          currentPosition,
          leadPlan ? { x: leadPlan.staging.x, y: leadPlan.staging.y, z } : contourStartPoint(segment, z),
          safeZ,
          maxLinkDistance,
          undefined,
          levelEntryPolicy,
        )
        if (leadPlan && levelWallLead) {
          currentPosition = emitXyLead(moves, currentPosition, leadPlan, z, levelWallLead.options, 'lead_in')
        }
        const cutMoves = toOpenCutMoves(segment, z)
        appendAll(moves, cutMoves)
        currentPosition = cutMoves.at(-1)?.to ?? currentPosition
        currentPosition = emitOpenWallLeadOut(moves, currentPosition, segment, z, levelWallLead)
      }
      currentPosition = cutClosedContours(
        moves,
        wallFinalContours,
        z,
        safeZ,
        maxLinkDistance,
        currentPosition,
        false,
        direction,
        undefined,
        levelEntryPolicy,
        undefined,
        false,
        levelWallLead,
      )
    } else {
      currentPosition = cutClosedContours(
        moves,
        wallContours,
        z,
        safeZ,
        maxLinkDistance,
        currentPosition,
        false,
        direction,
        undefined,
        levelEntryPolicy,
        undefined,
        false,
        levelWallLead,
      )
    }

    currentPosition = retractToSafe(moves, currentPosition, safeZ)
  }

  const slotDistance = Math.max(
    toolRadius * 2 * SLOT_FEED_ENGAGEMENT_FACTOR,
    floorStepover * SLOT_FEED_ADJACENCY_FACTOR,
  )
  applyLevelFeed(
    moves,
    levelStartIndex,
    operation,
    slotScale,
    slotDistance,
    floorStepover * SLOT_FEED_OWN_TRAIL_FACTOR,
    toolRadius * 2,
    floorStepover,
    telemetry,
  )

  return {
    moves,
    stepLevels: [...new Set([...wallStepLevels, ...floorStepLevels])].sort((a, b) => b - a),
    warnings,
  }
}

/**
 * Clipper join type this pocket pass uses for its islands when offsetting to the
 * tool-centre wall path.
 *
 * Corner relief locates its descend point on the pass's own tool-centre path, so
 * this has to agree exactly with what the band generators pass to
 * `buildInsetRegions` — a rounded island join moves the path, and a descend point
 * that is not on the emitted path is rejected by the guard.
 */
function pocketWallIslandJoinType(operation: Operation): number {
  const roundsIslands = operation.pass === 'finish'
    // generateFinishBandMoves' shouldRoundPocketWalls
    ? operation.kind === 'pocket' && operation.finishWalls && operation.roundOutsideCorners === true
    // generateRoughBandMoves rounds islands for the offset ring tree only; the
    // parallel pattern builds its boundary contours with plain miter joins.
    : operation.roundOutsideCorners === true
      && !areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern)).rasterSegments
  return roundsIslands ? ClipperLib.JoinType.jtRound : ClipperLib.JoinType.jtMiter
}

/**
 * Append the corner-relief pass for every band the operation actually cut.
 *
 * Runs after the whole main path so the descend guard reads the complete emitted
 * move stream: a deeper band that already cut through a corner position has
 * genuinely opened that column, and it is the emitted moves — not the settings —
 * that decide whether a corner is relieved.
 */
function appendPocketCornerRelief(
  allMoves: ToolpathMove[],
  warnings: ToolpathWarning[],
  bands: Array<{ band: ResolvedPocketBand; effectiveBottom: number }>,
  operation: Operation,
  toolRadius: number,
  units: Units,
  reliefStepdown: number,
  safeZ: number,
): void {
  const style = operation.cornerRelief ?? 'none'
  if (style === 'none' || bands.length === 0) return

  const radialLeave = Math.max(0, operation.stockToLeaveRadial ?? 0)
  const wallInset = toolRadius + radialLeave
  const islandJoinType = pocketWallIslandJoinType(operation)
  const slotScale = resolveSlotFeedScale(operation)
  const mainPathMoves = [...allMoves]
  const reliefMoves: ToolpathMove[] = []
  let position: ToolpathPoint | null = null

  for (const { band, effectiveBottom } of bands) {
    const levels = generateStepLevels(band.topZ, effectiveBottom, reliefStepdown)
    if (levels.length === 0) continue

    // The cleared region is the nominal region eroded by the radial stock this
    // pass leaves, so the relief is sized to the wall this pass really produces.
    const clearedRegions = radialLeave > 0
      ? band.regions.flatMap((region) => buildInsetRegions(region, radialLeave, units))
      : band.regions
    const clearedLoops: ReliefLoop[] = clearedRegions.flatMap((region) => [
      { points: region.outer, clearedInside: true },
      // An island is a hole in the cleared region: its reflex corners (an
      // L-shaped island's notch) trap a cutter exactly like a boundary corner,
      // while its convex corners are wrapped and need nothing.
      ...region.islands.map((island) => ({ points: island, clearedInside: false })),
    ])
    const wallLoops = buildContourLoops(band.regions.flatMap((region) => buildInsetRegions(
      region,
      wallInset,
      units,
      ClipperLib.JoinType.jtMiter,
      islandJoinType,
    )))

    const found = collectReliefCorners({
      style,
      toolRadius,
      clearedLoops,
      wallLoops,
    })
    found.warnings.forEach((warning) => appendUniqueWarning(warnings, warning))

    const pass = generateCornerReliefPass(position, {
      corners: found.corners,
      levels,
      safeZ,
      mainPathMoves,
      ...(slotScale !== null ? { feedScale: slotScale } : {}),
      ...(operation.debugToolpath ? { source: 'cornerRelief' } : {}),
    })
    pass.warnings.forEach((warning) => appendUniqueWarning(warnings, warning))
    appendAll(reliefMoves, pass.moves)
    position = pass.endPosition
  }

  retractToSafe(reliefMoves, position, safeZ)
  appendAll(allMoves, reliefMoves)
}

export function bowlTrayPocketAdvisories(
  operation: Operation,
  tool: { diameter: number; bowlTray?: { flatRadius: number } },
): ToolpathWarning[] {
  if (operation.kind !== 'pocket' || !tool.bowlTray || (operation.pass === 'finish' && !operation.finishFloor)) return []
  const warnings: ToolpathWarning[] = []
  const flatWidth = 2 * tool.bowlTray.flatRadius
  if (!isTrochoidalPocket(operation) && tool.diameter * operation.stepover > flatWidth + 1e-9) {
    warnings.push({ code: 'bowlTrayStepover', params: { maxPercent: (100 * flatWidth / tool.diameter).toFixed(2) } })
  }
  if (operation.entryStrategy && operation.entryStrategy !== 'plunge') {
    warnings.push({ code: 'bowlTrayPocketEntry' })
  }
  return warnings
}

export function generatePocketToolpath(project: Project, operation: Operation, restDomain?: LinkedRestDomain,
  resolvedOverride?: ResolvedPocketResult,
): PocketToolpathResult {
  const profileWarning = cutterProfileToolError(project, operation)
  if (profileWarning) {
    return { operationId: operation.id, moves: [], warnings: [profileWarning], bounds: null, stepLevels: [] }
  }
  if (resolvedOverride) return generatePocketToolpathSingle(project, operation, undefined, undefined, restDomain, resolvedOverride)
  if (isFeatureFirst(operation)) {
    const parts = perFeatureOperations(operation, project)
    const sharedTelemetry = createSharedEngagementTelemetry(project, operation)
    // The ceiling is what ONE operation may emit, so every per-feature target
    // draws on the same budget. Created here rather than per target for the
    // reason planning/TROCHOIDAL_EDGE_DESIGN.md § Machining order gives.
    const isTrochoidal = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern)).trochoidal
    const sharedTrochoidalBudget = isTrochoidal ? createPocketTrochoidalBudget() : null
    const results = parts.map((subOp) =>
      generatePocketToolpathSingle(project, subOp, sharedTelemetry, sharedTrochoidalBudget, restDomain))
    // `mergePocketToolpathResults` concatenates parts and flattens warnings with
    // no failure check, so a target that failed closed would be silently skipped
    // while its neighbours were cut. Multi-target trochoidal stays atomic.
    if (isTrochoidal) {
      const fatal = results.filter((part) => hasFatalPocketTrochoidalWarning(part.warnings))
      if (fatal.length > 0) {
        return {
          operationId: operation.id,
          moves: [],
          warnings: results.flatMap((part) => part.warnings),
          bounds: null,
          stepLevels: [],
          ...(sharedTelemetry ? { engagementTelemetry: sharedTelemetry.toTelemetry() } : {}),
        }
      }
    }
    const merged = mergePocketToolpathResults(operation.id, results, { orderBlocks: 'nearest' })
    return sharedTelemetry
      ? { ...merged, engagementTelemetry: sharedTelemetry.toTelemetry() }
      : merged
  }
  return generatePocketToolpathSingle(project, operation, undefined, undefined, restDomain)
}

/** Shared engagement telemetry for feature-first clearing: one accumulator fed
 * by every per-feature part so the merged result reports operation totals.
 * Mirrors generatePocketToolpathSingle's tool/stepover validation; when the
 * operation could not cut anyway there is nothing to measure. */
export function createSharedEngagementTelemetry(
  project: Project,
  operation: Operation,
): EngagementTelemetryAccumulator | null {
  if (!(clearingControlApplies(operation.kind, 'engagementMode') && operation.pocketFeedReduction === 'engagement')) return null
  const toolRecord = findOperationTool(project, operation)
  if (!toolRecord) return null
  const tool = normalizeToolForProject(toolRecord, project)
  if (!(tool.diameter > 0)) return null
  if (!(operation.stepover > 0 && operation.stepover <= 1)) return null
  return new EngagementTelemetryAccumulator(
    nominalEngagement(
      Math.max(engagementRadialDepth(operation, tool.diameter), 1 / DEFAULT_CLIPPER_SCALE),
      tool.radius,
    ),
  )
}

function generatePocketToolpathSingle(
  project: Project,
  operation: Operation,
  sharedTelemetry?: EngagementTelemetryAccumulator | null,
  sharedTrochoidalBudget?: TrochoidalOperationBudget | null,
  restDomain?: LinkedRestDomain,
  resolvedOverride?: ResolvedPocketResult,
): PocketToolpathResult {
  const resolved = resolvedOverride
    ? { ...resolvedOverride, bands: resolvedOverride.bands.map((band) => ({ ...band })) }
    : resolvePocketRegions(project, operation)
  const regionMask = operation.target.source === 'features'
    ? buildRegionMask(splitFeatureTargets(project, operation.target.featureIds).regionFeatures)
    : null
  const toolRecord = findOperationTool(project, operation)

  if (!toolRecord) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...resolved.warnings, { code: 'noToolAssigned' }],
      bounds: null,
      stepLevels: [],
    }
  }

  const tool = normalizeToolForProject(toolRecord, project)
  if (!(tool.diameter > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...resolved.warnings, { code: 'toolDiameterPositive' }],
      bounds: null,
      stepLevels: [],
    }
  }

  if (!(operation.stepdown > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...resolved.warnings, { code: 'stepdownPositive' }],
      bounds: null,
      stepLevels: [],
    }
  }

  if (!(operation.stepover > 0 && operation.stepover <= 1)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...resolved.warnings, { code: 'operationStepoverRatioRange' }],
      bounds: null,
      stepLevels: [],
    }
  }

  const safeZ = getOperationSafeZ(project)
  const entryClearance = getOperationClearance(project)
  const stepoverDistance = tool.diameter * operation.stepover
  const maxLinkDistance = tool.diameter
  const engagementMode = operation.kind === 'pocket' && operation.pocketFeedReduction === 'engagement'
  const telemetry = sharedTelemetry ?? (engagementMode
    ? new EngagementTelemetryAccumulator(
      nominalEngagement(
        Math.max(engagementRadialDepth(operation, tool.diameter), 1 / DEFAULT_CLIPPER_SCALE),
        tool.radius,
      ),
    )
    : null)
  const direction = operation.cutDirection ?? 'conventional'
  const centreInset = tool.radius + Math.max(0, operation.stockToLeaveRadial ?? 0)
  const modelSections = resolvePocketModelSections(project, operation, tool.radius)
  const allMoves: ToolpathMove[] = []
  const warnings = [...resolved.warnings, ...bowlTrayPocketAdvisories(operation, tool)]
  const maxBandDepth = resolved.bands.reduce((max, band) => Math.max(max, Math.abs(band.topZ - band.bottomZ)), 0)
  const depthWarning = checkMaxCutDepthWarning(tool, maxBandDepth)
  if (depthWarning) {
    warnings.push(depthWarning)
  }
  const allStepLevels = new Set<number>()
  // Bands whose main path was actually generated, for the corner-relief pass.
  // Skipped bands are left out so a band that produced no moves at all does not
  // also produce one "corner never cut" warning per corner.
  const reliefBands: Array<{ band: ResolvedPocketBand; effectiveBottom: number }> = []
  // Corner relief cannot run on a trochoidal pocket: the pass descends on the
  // tool-centre path where it turns the corner, and an orbit never traces that
  // corner. Left to run it finds no corner cut and emits one
  // `cornerReliefCornerNotCut` per corner — four warnings naming geometry the
  // user cannot act on, and no relief either way. The CAM panel withholds the
  // row, so this only catches a project saved before that, and it says the one
  // thing worth saying rather than repeating itself per corner.
  const reliefRequested = (operation.cornerRelief ?? 'none') !== 'none'
  const reliefUnsupported = reliefRequested && isTrochoidalPocket(operation)
  if (reliefUnsupported) {
    warnings.push({ code: 'pocketTrochoidalCornerReliefUnsupported', params: { style: operation.cornerRelief ?? 'none' } })
  }
  const reliefStyle = reliefUnsupported ? 'none' : operation.cornerRelief ?? 'none'
  const reliefStepdown = reliefStyle === 'none' ? null : resolveReliefStepdown(tool)
  if (reliefStyle !== 'none' && reliefStepdown === null) {
    warnings.push({ code: 'cornerReliefNoStepdown', params: { tool: tool.name } })
  }

  const formatZ = (value: number) => Number(value.toFixed(6)).toString()
  const formatFeatureSpan = (featureId: string) => {
    const feature = resolveFeatureInstance(project, featureId)
    if (!feature) {
      return `${featureId} [missing]`
    }

    const span = resolveFeatureZSpan(project, feature)
    return `${feature.name} (${feature.id}) [${formatZ(span.max)} -> ${formatZ(span.min)}]`
  }

  const formatIslandSpan = (id: string) => {
    const feature = resolveFeatureInstance(project, id)
    if (feature) {
      const span = resolveFeatureZSpan(project, feature)
      return `${feature.name} (${feature.id}) [${formatZ(span.max)} -> ${formatZ(span.min)}]`
    }

    const tab = project.tabs.find((entry) => entry.id === id)
    if (tab) {
      return `${tab.name} (${tab.id}) [${formatZ(Math.max(tab.z_top, tab.z_bottom))} -> ${formatZ(Math.min(tab.z_top, tab.z_bottom))}]`
    }

    return `${id} [missing]`
  }

  // One budget for the whole operation. Feature-first hands the same object to
  // every target, so N targets share one ceiling instead of claiming N of them.
  const trochoidalBudget = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern)).trochoidal
    ? sharedTrochoidalBudget ?? createPocketTrochoidalBudget()
    : null

  if (operation.debugToolpath) {
    const resolvedBandSummary = resolved.bands
      .map((band) => `${formatZ(band.topZ)} -> ${formatZ(band.bottomZ)}`)
      .join(', ')

    if (resolved.bands.length > 0) {
      warnings.push({ code: 'debug', params: { text: `Debug: resolved pocket bands = ${resolvedBandSummary}` } })
    }
  }

  // Rest passes always finish one area before the next; other pockets do it when
  // Machining order is Feature first (#1491).
  const areaFirst = operation.pass !== 'finish'
    && (restDomain !== undefined || operation.machiningOrder === 'feature_first')
  const areaBands: Array<{ band: ResolvedPocketBand; plan: RoughBandPlan }> = []
  const lastPosition = (): ToolpathPoint | null => allMoves.at(-1)?.to ?? null
  /** Record a band that has been cut. False means the operation has to stop. */
  const finishBand = (
    { band, stepLevels, warnings: bandWarnings }: { band: ResolvedPocketBand; stepLevels: number[]; warnings: ToolpathWarning[] },
    hasMoves: boolean,
  ): boolean => {
    stepLevels.forEach((level) => allStepLevels.add(level))
    appendUniqueWarnings(warnings, bandWarnings)
    if (trochoidalBudget && operation.debugToolpath) {
      // The remaining ceiling after each band, so the operation-wide budget is
      // observable: a band that started over at the full ceiling would report
      // the same number twice.
      warnings.push({ code: 'debug', params: { text: `Debug: band ${formatZ(band.topZ)} -> ${formatZ(band.bottomZ)} trochoidal budget left = ${trochoidalBudget.remainingMoves}` } })
    }
    // A trochoidal ring that could not be emitted leaves its channel uncleared,
    // and every band below would descend into stock no orbit has cleared. Stop
    // at the first one and refuse below rather than banking the bands that fit.
    if (trochoidalBudget && hasFatalPocketTrochoidalWarning(bandWarnings)) return false
    if (reliefStepdown !== null && hasMoves) {
      const reliefBottom = resolveBandBottomZ(band, operation)
      if (reliefBottom !== null) {
        reliefBands.push({ band, effectiveBottom: reliefBottom })
      }
    }
    if (operation.debugToolpath) {
      warnings.push({ code: 'debug', params: { text: `Debug: band ${formatZ(band.topZ)} -> ${formatZ(band.bottomZ)} cut levels = ${
          stepLevels.length > 0 ? stepLevels.map((level) => formatZ(level)).join(', ') : 'none'
        }` } })
      warnings.push({ code: 'debug', params: { text: `Debug: band ${formatZ(band.topZ)} -> ${formatZ(band.bottomZ)} targets = ${
          band.targetFeatureIds.length > 0 ? band.targetFeatureIds.map((id) => formatFeatureSpan(id)).join('; ') : 'none'
        }` } })
      warnings.push({ code: 'debug', params: { text: `Debug: band ${formatZ(band.topZ)} -> ${formatZ(band.bottomZ)} islands = ${
          band.islandFeatureIds.length > 0 ? band.islandFeatureIds.map((id) => formatIslandSpan(id)).join('; ') : 'none'
        }` } })
    }
    return true
  }

  for (const band of resolved.bands) {
    const clampKeepOut = clampKeepOutPaths(project, { z: band.bottomZ, expansion: 0 })
    if (regionMask || clampKeepOut.length > 0) {
      const scale = DEFAULT_CLIPPER_SCALE
      const outerPaths = band.regions.map((r) => toClipperPath(normalizeWinding(r.outer, false), scale))
      const bandDomain = resolvedOverride ? regionAreaPaths(band.regions) : unionClipperPaths(outerPaths)
      if (bandDomain.length === 0) continue

      // Clamps constrain the domain the same way an exclude region does, but they
      // are not user-orderable geometry: they are subtracted last, after the mask
      // has composed, so no ordering of regions can put material back under a
      // clamp. `expansion: 0` because `resolveRegionDomainArea`'s contract holds
      // here — the generator erodes the whole domain by `centreInset` next, and
      // that erosion is what carries the tool radius.
      const regionDomain = resolveRegionDomainArea(bandDomain, regionMask, centreInset)
      let maskedDomain = regionDomain
      if (clampKeepOut.length > 0) {
        appendClampBlockedWarnings(
          warnings,
          clampsBlockingArea(project, regionDomain, { z: band.bottomZ, expansion: 0 }),
        )
        maskedDomain = differenceClipperPaths(regionDomain, clampKeepOut)
      }
      if (maskedDomain.length === 0) continue

      const islandPaths = band.regions.flatMap((r) =>
        r.islands.map((island) => toClipperPath(normalizeWinding(island, false), scale)),
      )
      const polyTree = executeDifference(maskedDomain, resolvedOverride ? [] : islandPaths)
      band.regions = polyTreeToRegions(polyTree, band.targetFeatureIds, band.islandFeatureIds, scale)
      if (band.regions.length === 0) continue
    }

    // Every band starting at this one's floor, not just the first. A restricted
    // subtract's band overlaps the main bands in Z (#751 §5), so more than one
    // can begin here — and taking only the first picked the small restricted
    // band over the pocket itself, which made the floor below look empty and
    // put a full-pocket air pass at the island's Z while the island top went
    // unmachined.
    const bandsBelow = resolved.bands.filter((candidate) => (
      candidate !== band && Math.abs(candidate.topZ - band.bottomZ) < 1e-9
    ))
    const nextBandRegions = bandsBelow.length > 0
      ? bandsBelow.flatMap((candidate) => candidate.regions)
      : null
    // What the floor may fly over but has nothing to cut (issue #757). A clamp
    // footprint never counts as void: the rough kept out from under it, so what
    // stands there is still material at this floor.
    const floorVoidBelow = operation.pass === 'finish' && operation.finishFloor && nextBandRegions !== null
      ? differenceClipperPaths(regionAreaPaths(nextBandRegions), clampKeepOutPaths(project, { expansion: 0 }))
      : null
    if (operation.pass === 'finish') {
      const { moves, stepLevels, warnings: bandWarnings } = generateFinishBandMoves(
        project,
        band,
        operation,
        safeZ,
        operation.stepdown,
        tool.radius,
        stepoverDistance,
        maxLinkDistance,
        nextBandRegions,
        direction,
        telemetry,
        regionMask !== null,
        trochoidalBudget,
        floorVoidBelow,
        modelSections,
      )
      appendAll(allMoves, moves)
      if (!finishBand({ band, stepLevels, warnings: bandWarnings }, moves.length > 0)) break
      continue
    }

    const plan = planRoughBand(
      project,
      band,
      operation,
      safeZ,
      entryClearance,
      operation.stepdown,
      tool.radius,
      stepoverDistance,
      maxLinkDistance,
      direction,
      telemetry,
      regionMask !== null,
      trochoidalBudget,
      modelSections,
      restDomain,
      tool.bowlTray?.flatRadius,
    )
    if (areaFirst) {
      areaBands.push({ band, plan })
      continue
    }
    const moves: ToolpathMove[] = []
    let position = lastPosition()
    for (let levelIndex = 0; levelIndex < plan.stepLevels.length; levelIndex += 1) {
      position = plan.cutLevel(moves, levelIndex, position)
    }
    appendAll(allMoves, moves)
    if (!finishBand({ band, ...plan }, moves.length > 0)) break
  }

  if (areaBands.length > 0) {
    // All bands together: an area can carry on from one band into the next.
    const cutBands = new Set<ResolvedPocketBand>()
    const levels = areaBands.flatMap(({ band, plan }) => plan.stepLevels.map((_, levelIndex): AreaLevel => ({
      areas: plan.areas(levelIndex),
      cut(selected, from) {
        const before = allMoves.length
        const end = plan.cutLevel(allMoves, levelIndex, from, selected)
        if (allMoves.length > before) cutBands.add(band)
        return end
      },
    })))
    cutAreaByArea(levels, null, () => trochoidalBudget !== null
      && areaBands.some(({ plan }) => hasFatalPocketTrochoidalWarning(plan.warnings)))
    for (const { band, plan } of areaBands) {
      if (!finishBand({ band, ...plan }, cutBands.has(band))) break
    }
  }

  if (reliefStepdown !== null) {
    appendPocketCornerRelief(
      allMoves,
      warnings,
      reliefBands,
      operation,
      tool.radius,
      project.meta.units,
      reliefStepdown,
      safeZ,
    )
  }

  // Fail closed. A trochoidal pocket that could not emit every ring has left
  // channels uncleared, and the levels below them were generated as if it had
  // not — so there is no safe subset of this path to hand the machine
  // (planning/TROCHOIDAL_EDGE_DESIGN.md § Budgets).
  if (trochoidalBudget && hasFatalPocketTrochoidalWarning(warnings)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings,
      bounds: null,
      stepLevels: [],
      ...(telemetry ? { engagementTelemetry: telemetry.toTelemetry() } : {}),
    }
  }

  let bounds: ToolpathBounds | null = null
  for (const move of allMoves) {
    bounds = updateBounds(bounds, move.from)
    bounds = updateBounds(bounds, move.to)
  }

  return {
    operationId: operation.id,
    moves: allMoves,
    warnings,
    bounds,
    // Deliberately not extended with the relief pass's own levels: stepLevels
    // reports the main path's cut levels, which rest-machining and the level
    // readout are built around. The relief pass derives its levels from the tool.
    stepLevels: [...allStepLevels].sort((a, b) => b - a),
    ...(telemetry ? { engagementTelemetry: telemetry.toTelemetry() } : {}),
  }
}
