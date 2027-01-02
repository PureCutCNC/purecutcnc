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
import type { ToolpathWarning } from './warningCodes'
import { appendUniqueWarning } from './warningDedup'
import type { Operation, Point, Project, SketchFeature, Tab } from '../../types/project'
import type { Units } from '../../utils/units'
import { isTrochoidalEdgeRoughing, tabShape } from '../../types/project'
import { expandFeatureGeometry, featureHasClosedGeometry } from '../../text'
import type { ClipperPath, ResolvedPocketRegion, ToolpathBounds, ToolpathMove, ToolpathPoint, ToolpathResult } from './types'
import {
  DEFAULT_CLIPPER_SCALE,
  applyContourDirection,
  checkMaxCutDepthWarning,
  flattenProfile,
  fromClipperPath,
  getOperationSafeZ,
  normalizeToolForProject,
  normalizeWinding,
  offsetKeepOutPaths,
  resolveFeatureZSpan,
  signedArea,
  toClipperPath,
  samePointXY,
} from './geometry'
import {
  collectReliefCorners,
  generateCornerReliefPass,
  resolveReliefStepdown,
  type ReliefLoop,
} from './cornerRelief'
import { appendClampBlockedWarnings, clampKeepOuts, differenceClipperPaths, unionClipperPaths } from './modelProtection'
import { edgeLevelRuns, edgeTargetCutAt } from './edgeLevelRuns'
import { cutAreaByArea, movesFootprint, takeNearest, type CutArea } from './areaOrder'
import { isFeatureFirst, mergeToolpathResults, perFeatureOperations } from './multiFeature'
import {
  buildInsetRegions,
  buildOuterContours,
  contourStartPoint,
  cutClosedContours,
  generateStepLevels,
  pushRapidAndPlunge,
  resolveBandBottomZ,
  retractToSafe,
  startLoopNearest,
  toClosedCutMoves,
  toOpenCutMoves,
  transitionLinksAtDepth,
  transitionToCutEntry,
} from './pocket'
import { buildMaskFromClipperPaths, buildRegionMask, type RegionMask, splitFeatureTargets } from './regions'
import { resolveInsideEdgeRegions } from './resolver'
import { significantSilhouettePaths } from './silhouette'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { planContinuousRamp } from './continuousRamp'
import {
  createEntryPolicy,
  MAX_ENTRY_DESCENT_MOVES,
  operationRampAngle,
  resolvedEntryStrategy,
  withEntryRampPath,
  withEntryStartZ,
  type EntryClearanceRegion,
  type EntryPolicy,
  helixAngularDirection,
} from './entry'
import {
  appendOrbitCuts,
  appendTrochoidalEntry,
  MAX_TROCHOIDAL_ENTRY_MOVES,
  type TrochoidalOperationBudget,
  trochoidalEntryMoveCount,
  trochoidalEntryPoints,
  trochoidalEntryStrategy,
} from './trochoidalPath'
import { splitClosedGuideByForbiddenPaths, type ClosedGuideFragment } from './guideFragments'
import { guideFragmentsBlockedBy, resolveRegionDomainCurve, splitGuideFragmentsOutside } from './regionDomain'
import { buildTrochoidalContour, DEFAULT_TROCHOIDAL_POINT_BUDGET, type TrochoidalContourError } from './trochoidalEdge'
import { createTrochoidalPathStore } from './trochoidalLevelPaths'
import type { TrochoidalPathParams } from './trochoidalLevelPaths'
import { expandedTabFootprints } from './tabs'
import {
  beginXyLeadLevel,
  closedContourFromMoves,
  domainOutsideLoops,
  emitOpenWallLeadOut,
  emitXyLead,
  emitXyLeadOut,
  planOpenWallLeadIn,
  planWallLeadIn,
  resolveXyLeadOptions,
  rotateRingForLead,
  roughingRingIsTheFinishedWall,
  withKeepOut,
  type XyLeadContext,
  type XyLeadOptions,
} from './xyLead'
import { appendAll } from './appendAll'
import { overcutBottomZ, resolveVerticalOvercut, STOCK_BOTTOM_Z, verticalOvercutWarning } from './verticalOvercut'
import { edgeRouteOvercutApplies } from './verticalOvercutTargets'

const TROCHOIDAL_GUIDE_SAFETY_FRACTION = 0.01

const pointInPolygon = (ClipperLib.Clipper as unknown as {
  PointInPolygon(point: { X: number; Y: number }, path: ClipperPath): number
}).PointInPolygon

interface PreparedSafetyRegion {
  outer: ClipperPath
  islands: ClipperPath[]
}

const offsetPaths = offsetKeepOutPaths
const unionPaths = unionClipperPaths

/**
 * How far past the retained loops an outside route's tool-centre domain runs,
 * in tool diameters.
 *
 * One constant for both consumers, because both reason about the same open air
 * and two separately tuned numbers would drift into disagreeing about what
 * fits: the XY lead's own length budget is 2.5 x D (`xyLeadOptions`), and a
 * ramp entry's run is capped at 3 x D (`MAX_RAMP_RUN_DIAMETERS`). The boundary
 * exists only to bound the containment test, so it is deliberately generous —
 * far enough that neither can be rejected by the box rather than by the part.
 */
const OUTSIDE_DOMAIN_REACH_DIAMETERS = 3.5

/**
 * How much the wall the route follows is held back from the outside domain's
 * keep-out, in project units.
 *
 * The tool centre is MEANT to sit on the wall path — that is where the cut is —
 * so a point exactly on it is legal, and this expresses that in floating point.
 * Without it an entry target can be refused by a rounding error: the wall path
 * and the keep-out are the same curve produced by two Clipper calls, and a
 * region-clip intersection landed 29 nm on the wrong side of it, which was
 * enough for `pointInRegion` to declare the entry unplaceable and drop the
 * whole route back to a full-depth plunge with only a fallback warning.
 *
 * At 1 micron it is ten Clipper quanta (`DEFAULT_CLIPPER_SCALE` is 10 000 per
 * unit) and four orders of magnitude below `entryBoundarySafety`, which is what
 * actually keeps the cutter off the finished wall. It applies ONLY to the wall
 * the route follows: retained obstacles are things to stay away from entirely,
 * no entry target lies on one, and they keep the full clearance.
 */
const WALL_PATH_TOUCH_TOLERANCE = 0.001

/**
 * Can this route afford to stage a lead off the wall?
 *
 * Only where the descent at the staging point is ramped, and the reason is
 * measured rather than cautious. A rough edge route clears a channel of exactly
 * `2r` — the finish tool's own diameter — so there is NO radial room for the
 * finish tool to step sideways and stay in cut air. Staging a lead off the wall
 * therefore moves the descent out of that channel and into virgin stock. On a
 * 6 mm cutter round a 15 mm boss, after a rough pass leaving 0.5 mm:
 *
 *   direct    tool centre 3.00 mm from the part, 0.50 mm of the plunge engaged (8%)
 *   arc lead  tool centre 9.93 mm from the part, 6.00 mm of the plunge engaged (100%)
 *
 * That trades a witness line for a full-width full-depth plunge — 0.75 in of
 * it on a typical part, which breaks cutters. No arc radius escapes it: the
 * staging point sits at perpendicular distance about R from the wall path, so
 * the widest rung is worst and the narrowest still lands near 17%.
 *
 * A helix or ramp makes the axial bite per revolution small, at which point
 * full radial engagement is ordinary slotting rather than a plunge. So the lead
 * and the entry want the same thing — the lead already stages the cutter in
 * open, domain-validated space clear of the finished wall, which is exactly the
 * clearance a helix needs — and neither is safe alone here (issues #695, #708).
 *
 * The REQUEST is what gates this, not the placement: an entry that cannot be
 * placed falls back through `synthesizeEntry` and says so with
 * `entryStrategyFallback`, rather than silently withdrawing the lead as well.
 */
function descentCanAffordALead(operation: Operation): boolean {
  return wantsRampedEntry(operation)
}

/** Has this operation asked for anything other than the legacy straight plunge? */
function wantsRampedEntry(operation: Operation): boolean {
  return (operation.entryStrategy ?? 'plunge') !== 'plunge'
}

/**
 * The same entry policy with `keepOut` also forbidden.
 *
 * A helix or ramp is emitted as `lead_in` moves, and the tab pass that runs
 * after generation only lifts PURE VERTICAL moves and splits planar `cut`
 * moves — it never sees a `lead_in`. An entry placed over a tab would therefore
 * drive straight into it with nothing downstream to correct that, exactly as an
 * XY lead would (which is why `withKeepOut` exists for the lead). Tabs stand
 * only below their own tops, so callers compose this per level.
 *
 * Keep-out loops arrive already grown by the cutter's own clearance, so they go
 * in as islands: `pointInRegion` counts a point strictly inside an island as
 * outside the region, and riding the boundary is tangency rather than a hit.
 */
function withEntryKeepOut(
  policy: EntryPolicy | undefined,
  keepOut: Point[][],
): EntryPolicy | undefined {
  if (!policy || keepOut.length === 0) return policy
  const loops = keepOut.filter((loop) => loop.length >= 3)
  if (loops.length === 0) return policy
  return {
    ...policy,
    clearanceRegions: policy.clearanceRegions.map((region) => ({
      ...region,
      islands: [...region.islands, ...loops],
    })),
  }
}

function updateBounds(bounds: ToolpathBounds | null, point: ToolpathPoint): ToolpathBounds {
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

function featureSilhouettePaths(feature: SketchFeature): Point[][] {
  if (feature.kind === 'stl' && feature.stl?.silhouettePaths?.length) {
    return significantSilhouettePaths(feature.stl.silhouettePaths)
  }

  const flattened = flattenProfile(feature.sketch.profile)
  return [flattened.points]
}

function featureToClipperPaths(feature: SketchFeature): ClipperPath[] {
  // Clipper normalises closed paths to CCW in Y-up (its outer-polygon convention) regardless
  // of the winding supplied here, so the input orientation does not affect offset output.
  return featureSilhouettePaths(feature).map((path) =>
    toClipperPath(normalizeWinding(path, true), DEFAULT_CLIPPER_SCALE),
  )
}

function isEdgeRouteTargetFeature(feature: SketchFeature, operation: Operation): boolean {
  if (feature.operation === 'region') return true
  if (operation.kind === 'edge_route_inside') return feature.operation === 'subtract'
  return feature.operation === 'add' || feature.operation === 'model'
}

/** The features whose walls an edge route cuts: a text's counters for an inside route, its glyphs for an outside one. */
function edgeRouteTargetFeatures(selectedFeatures: SketchFeature[], operation: Operation): SketchFeature[] {
  return selectedFeatures
    .flatMap((feature) => (feature.operation === 'model' ? [feature] : expandFeatureGeometry(feature)))
    .filter((feature) => isEdgeRouteTargetFeature(feature, operation))
}

/**
 * The walls an edge route is asked to cut, as closed outlines (issue #916).
 *
 * Tabs are project-wide, so this is how a route tells its own tabs from the
 * rest: a tab it should cross is one that sits on one of these walls. They
 * come from the targets, not from the generated path, so a wall the route
 * failed to cut still counts — which is what keeps `tabNoIntersect` honest
 * when a wall goes unrouted (#914) or is too narrow for the tool.
 */
export function edgeRouteTargetWalls(project: Project, operation: Operation): Point[][] {
  if (operation.target.source !== 'features') return []
  return edgeRouteTargetFeatures(splitFeatureTargets(project, operation.target.featureIds).machiningFeatures, operation)
    .filter((feature) => feature.operation !== 'region' && featureHasClosedGeometry(feature))
    .flatMap((feature) => featureSilhouettePaths(feature))
    .filter((wall) => wall.length >= 2)
}

/** An axis-aligned box in model units. */
interface RouteFrame {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

/**
 * A retained feature an outside route may have to steer around, resolved once
 * per operation rather than once per target (issue #909): under feature-first
 * ordering every target is its own sub-operation, and rebuilding the list for
 * each one made a nested sheet of N parts cost N² expansions.
 */
interface RouteObstacleCandidate {
  featureId: string
  paths: ClipperPath[]
  minZ: number
  maxZ: number
  frame: RouteFrame | null
  /** Place in project feature order, the order `buildBooleanModel` folds in. */
  order: number
  /** An `add` piece. An STL silhouette is never carved: CSG cuts its mesh, not its footprint. */
  carvable: boolean
}

/**
 * What an outside route can meet, resolved once per operation: the solids it
 * steers around, and the subtracts that may open holes in them (issue #914).
 */
interface RouteObstacleCandidates {
  solids: RouteObstacleCandidate[]
  subtracts: RouteObstacleCandidate[]
}

function clipperPathsFrame(paths: ClipperPath[]): RouteFrame | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const path of paths) {
    for (const point of path) {
      if (point.X < minX) minX = point.X
      if (point.X > maxX) maxX = point.X
      if (point.Y < minY) minY = point.Y
      if (point.Y > maxY) maxY = point.Y
    }
  }
  if (!(minX <= maxX)) return null
  return {
    minX: minX / DEFAULT_CLIPPER_SCALE,
    minY: minY / DEFAULT_CLIPPER_SCALE,
    maxX: maxX / DEFAULT_CLIPPER_SCALE,
    maxY: maxY / DEFAULT_CLIPPER_SCALE,
  }
}

function pointsFrame(loops: Point[][]): RouteFrame | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const loop of loops) {
    for (const point of loop) {
      if (point.x < minX) minX = point.x
      if (point.x > maxX) maxX = point.x
      if (point.y < minY) minY = point.y
      if (point.y > maxY) maxY = point.y
    }
  }
  return minX <= maxX ? { minX, minY, maxX, maxY } : null
}

function growFrame(frame: RouteFrame, by: number): RouteFrame {
  return { minX: frame.minX - by, minY: frame.minY - by, maxX: frame.maxX + by, maxY: frame.maxY + by }
}

function framesOverlap(a: RouteFrame, b: RouteFrame): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY
}

/**
 * Obstacle paths all wound the same way (issue #909). The mask and the domain
 * offset feature and clamp obstacles in ONE `ClipperOffset` call, and Clipper
 * orients the whole set by its topmost path: a path wound against that one is
 * taken for a hole and offset inward. Features arrive clockwise
 * (`featureToClipperPaths`) and clamps counter-clockwise, so depending on which
 * stood highest either every neighbouring part or every clamp shrank instead of
 * growing. Each obstacle is a solid, so each is wound as an outer boundary.
 */
function solidPaths(paths: ClipperPath[]): ClipperPath[] {
  return paths.map((path) => (ClipperLib.Clipper.Area(path) >= 0 ? path : [...path].reverse()))
}

/**
 * The subtracts that can open a hole in `solid` (issue #914): later in project
 * order (an add after a subtract fills back in what it carved — see
 * `planning/BAND_RESOLVER_SEMANTICS.md`), overlapping its box, and reaching
 * its top. A subtract that stops below the top leaves material over it that
 * the cutter's shank would pass through, so it opens nothing.
 */
function obstacleHoles(
  solid: RouteObstacleCandidate & { frame: RouteFrame },
  subtracts: RouteObstacleCandidate[],
): { paths: ClipperPath[], minZ: number }[] {
  return subtracts
    .filter((subtract) => subtract.order > solid.order
      && subtract.maxZ >= solid.maxZ - OBSTACLE_HOLE_Z_EPSILON
      && subtract.frame !== null
      && framesOverlap(subtract.frame, solid.frame))
    .map(({ paths, minZ }) => ({ paths, minZ }))
}

/** Tolerance on "the subtract reaches the solid's top", in project units. */
const OBSTACLE_HOLE_Z_EPSILON = 1e-6

/** Tolerance on "this level is that target's top", in project units. */
const TARGET_TOP_EPSILON = 1e-6

/**
 * An obstacle's material from `z` up: its paths less every hole open down to
 * `z` (issue #914). A text part's outline without this was solid across its
 * counters, so a part nested in one had its whole wall path masked away.
 *
 * The difference leaves holes wound against their outer loop, which is what
 * the nonzero offset and union downstream need to keep them open; an obstacle
 * with no hole open here is returned as it always was.
 */
function obstacleMaterial(obstacle: { paths: ClipperPath[], holes: { paths: ClipperPath[], minZ: number }[] }, z: number): ClipperPath[] {
  const open = obstacle.holes.filter((hole) => hole.minZ <= z + OBSTACLE_HOLE_Z_EPSILON)
  if (open.length === 0) return obstacle.paths
  return differenceClipperPaths(obstacle.paths, open.flatMap(({ paths }) => paths))
}

function routeObstacleCandidates(project: Project): RouteObstacleCandidates {
  const candidates = resolvedProjectFeatures(project)
    .flatMap((feature) => (feature.operation === 'model' ? [feature] : expandFeatureGeometry(feature)))
    .map((feature, order) => ({ feature, order }))
    .filter(({ feature }) => (
      feature.operation === 'add' || feature.operation === 'model' || feature.operation === 'subtract'
    ) && featureHasClosedGeometry(feature))
    .map(({ feature, order }): RouteObstacleCandidate & { operation: SketchFeature['operation'], kind: SketchFeature['kind'] } => {
      const span = resolveFeatureZSpan(project, feature)
      const paths = solidPaths(featureToClipperPaths(feature))
      return {
        featureId: feature.id,
        paths,
        minZ: span.min,
        maxZ: span.max,
        frame: clipperPathsFrame(paths),
        order,
        carvable: feature.operation === 'add',
        operation: feature.operation,
        kind: feature.kind,
      }
    })
  return {
    solids: candidates.filter(({ operation }) => operation !== 'subtract'),
    // An STL subtract is cut from its mesh, so its footprint proves nothing is gone.
    subtracts: candidates.filter(({ operation, kind }) => operation === 'subtract' && kind !== 'stl'),
  }
}

/**
 * The final bottom an edge route cuts a target to: its Z bottom raised by the
 * axial stock to leave. A target that cuts through to the stock bottom with a
 * vertical overcut instead goes to the stock bottom less the overcut, whatever
 * the leave (issue #834). The overcut only moves the final level down; the
 * stepdown levels above it, the entry and the retract are planned from this
 * bottom exactly as before.
 */
function resolveEffectiveBottom(feature: SketchFeature, project: Project, operation: Operation): number | null {
  const bottom = resolveNominalEffectiveBottom(feature, project, operation)
  if (bottom === null) return null
  const span = resolveFeatureZSpan(project, feature)
  // Only a target cut downward has a bottom for the overcut to deepen.
  return span.bottom < span.top
    ? overcutBottomZ(span.bottom, bottom, resolveVerticalOvercut(project, operation), STOCK_BOTTOM_Z)
    : bottom
}

function resolveNominalEffectiveBottom(feature: SketchFeature, project: Project, operation: Operation): number | null {
  const span = resolveFeatureZSpan(project, feature)
  const descending = span.bottom < span.top
  const axialLeave = Math.max(0, operation.stockToLeaveAxial)
  const effectiveBottom = descending
    ? span.bottom + axialLeave
    : span.bottom - axialLeave

  if (descending && effectiveBottom >= span.top) {
    return null
  }

  if (!descending && effectiveBottom <= span.top) {
    return null
  }

  return effectiveBottom
}

function toClipperPoint(point: Point): { X: number; Y: number } {
  return {
    X: Math.round(point.x * DEFAULT_CLIPPER_SCALE),
    Y: Math.round(point.y * DEFAULT_CLIPPER_SCALE),
  }
}

function prepareSafetyRegions(regions: ResolvedPocketRegion[]): PreparedSafetyRegion[] {
  return regions.map((region) => ({
    outer: toClipperPath(region.outer, DEFAULT_CLIPPER_SCALE),
    islands: region.islands.map((island) => toClipperPath(island, DEFAULT_CLIPPER_SCALE)),
  }))
}

function pointInsideSafeRegions(point: Point, regions: PreparedSafetyRegion[]): boolean {
  const candidate = toClipperPoint(point)
  return regions.some((region) => {
    if (pointInPolygon(candidate, region.outer) === 0) return false
    return region.islands.every((island) => pointInPolygon(candidate, island) !== 1)
  })
}

function pointOutsideForbiddenPaths(point: Point, paths: ClipperPath[]): boolean {
  const candidate = toClipperPoint(point)
  return paths.every((path) => pointInPolygon(candidate, path) !== 1)
}

function orientation(a: { X: number; Y: number }, b: { X: number; Y: number }, c: { X: number; Y: number }): number {
  const cross = (b.X - a.X) * (c.Y - a.Y) - (b.Y - a.Y) * (c.X - a.X)
  return Math.sign(cross)
}

function pointOnSegment(
  point: { X: number; Y: number },
  from: { X: number; Y: number },
  to: { X: number; Y: number },
): boolean {
  return point.X >= Math.min(from.X, to.X) && point.X <= Math.max(from.X, to.X)
    && point.Y >= Math.min(from.Y, to.Y) && point.Y <= Math.max(from.Y, to.Y)
}

function segmentsIntersect(
  a: { X: number; Y: number },
  b: { X: number; Y: number },
  c: { X: number; Y: number },
  d: { X: number; Y: number },
): boolean {
  const abC = orientation(a, b, c)
  const abD = orientation(a, b, d)
  const cdA = orientation(c, d, a)
  const cdB = orientation(c, d, b)
  if (abC !== abD && cdA !== cdB) return true
  return (abC === 0 && pointOnSegment(c, a, b))
    || (abD === 0 && pointOnSegment(d, a, b))
    || (cdA === 0 && pointOnSegment(a, c, d))
    || (cdB === 0 && pointOnSegment(b, c, d))
}

function segmentIntersectsPath(from: Point, to: Point, path: ClipperPath): boolean {
  const a = toClipperPoint(from)
  const b = toClipperPoint(to)
  for (let index = 0; index < path.length; index += 1) {
    if (segmentsIntersect(a, b, path[index], path[(index + 1) % path.length])) return true
  }
  return false
}

function segmentInsideSafeRegions(from: Point, to: Point, regions: PreparedSafetyRegion[]): boolean {
  return regions.some((region) => (
    pointInsideSafeRegions(from, [region])
    && pointInsideSafeRegions(to, [region])
    && !segmentIntersectsPath(from, to, region.outer)
    && region.islands.every((island) => !segmentIntersectsPath(from, to, island))
  ))
}

function segmentOutsideForbiddenPaths(from: Point, to: Point, paths: ClipperPath[]): boolean {
  return pointOutsideForbiddenPaths(from, paths)
    && pointOutsideForbiddenPaths(to, paths)
    && paths.every((path) => !segmentIntersectsPath(from, to, path))
}

/**
 * `segmentOutsideForbiddenPaths` for a unioned obstacle set, which can have
 * holes (issue #914): a point is inside when an odd number of loops strictly
 * contain it, so the open air in a counter or a closed ring is outside. Riding
 * any loop is tangency, as it is for the solid test. Only a union can be read
 * this way — overlapping solids (tab footprints) would cancel out.
 */
function pointOutsideObstaclePaths(point: Point, paths: ClipperPath[]): boolean {
  const candidate = toClipperPoint(point)
  let inside = false
  for (const path of paths) {
    const result = pointInPolygon(candidate, path)
    if (result === -1) return true
    if (result === 1) inside = !inside
  }
  return !inside
}

function segmentOutsideObstaclePaths(from: Point, to: Point, paths: ClipperPath[]): boolean {
  return pointOutsideObstaclePaths(from, paths)
    && pointOutsideObstaclePaths(to, paths)
    && paths.every((path) => !segmentIntersectsPath(from, to, path))
}

function trochoidalPathIsSafe(points: Point[], isSegmentSafe: (from: Point, to: Point) => boolean): boolean {
  return points.length > 1 && points.slice(1).every((point, index) => isSegmentSafe(points[index], point))
}

// Tab footprint geometry lives in tabs.ts so the shared tab pass and trochoidal
// guide fragmentation cannot drift apart on shape or offset tolerance.
const expandedTabPaths = expandedTabFootprints

/** True when no segment of an open polyline touches any forbidden path. */
function polylineOutsideForbiddenPaths(points: Point[], paths: ClipperPath[]): boolean {
  if (paths.length === 0) return true
  return points.slice(1).every((point, index) => segmentOutsideForbiddenPaths(points[index], point, paths))
}

function polylineLength(points: Point[]): number {
  return points.slice(1).reduce((length, point, index) => (
    length + Math.hypot(point.x - points[index].x, point.y - points[index].y)
  ), 0)
}

export interface TrochoidalGuideFragment {
  points: Point[]
  z: number
  closed: boolean
  entryStartZ: number
}

export type TrochoidalFragmentPlanner = (
  contour: Point[],
  z: number,
  previousZ: number,
  orbitRadius: number,
) => TrochoidalGuideFragment[] | null

const TROCHOIDAL_TAB_EPSILON = 1e-9

function pointInAnyPath(point: Point, paths: ClipperPath[]): boolean {
  const candidate = toClipperPoint(point)
  return paths.some((path) => pointInPolygon(candidate, path) !== 0)
}

function appendUniqueTrochoidalWarning(warnings: ToolpathWarning[], warning: ToolpathWarning): void {
  const existing = warnings.some((entry) => (
    entry.code === warning.code
      && entry.params?.x === warning.params?.x
      && entry.params?.y === warning.params?.y
  ))
  if (!existing) warnings.push(warning)
}

function validateTrochoidalTabs(tabs: Tab[], warnings: ToolpathWarning[]): boolean {
  const invalid = tabs.find((tab) => (
    !(tab.w > 0)
      || !(tab.h > 0)
      || !(tab.z_top > tab.z_bottom)
  ))
  if (!invalid) return true
  appendUniqueTrochoidalWarning(warnings, {
    code: 'edgeTrochoidalTabUnsafe',
    params: { x: invalid.x, y: invalid.y },
  })
  return false
}

/**
 * Report every smooth tab that a trochoidal Edge Route will machine as
 * rectangular instead.
 *
 * Trochoidal roughing builds its own tab motion in the guide domain — it
 * fragments the guide around each tab before an orbit exists, cuts the local
 * tab-top interval, and helically re-enters afterwards. There is no single cut
 * chain crossing the footprint for a smooth profile to be measured along, so the
 * shared ramp cannot be applied here without inventing an unproven vertical
 * re-entry into stock (see `applyEdgeRouteTabs` and
 * `planning/TROCHOIDAL_EDGE_DESIGN.md`).
 *
 * Falling back to the rectangular hold is the safe answer — it leaves more
 * material, not less. Saying so is the required part: a user who picked Smooth
 * must never be left believing the machine is ramping when it is stepping.
 */
function reportTrochoidalSmoothTabFallback(tabs: Tab[], warnings: ToolpathWarning[]): void {
  for (const tab of tabs) {
    if (tabShape(tab) !== 'smooth') continue
    warnings.push({ code: 'edgeTrochoidalSmoothTabFallback', params: { name: tab.name } })
  }
}

function activeTabsAtZ(tabs: Tab[], z: number): Tab[] {
  return tabs.filter((tab) => z < tab.z_top - TROCHOIDAL_TAB_EPSILON)
}

function tabCutterPathsAtZ(tabs: Tab[], z: number, cutterClearance: number, units: Units): ClipperPath[] {
  return expandedTabPaths(activeTabsAtZ(tabs, z), cutterClearance, units)
}

function tabTopForGuideFragment(fragment: Point[], tabs: Tab[], tabGuideClearance: number, units: Units): number | null {
  const length = polylineLength(fragment)
  if (!(length > 0)) return null
  let remainingLength = length / 2
  let probe: Point | undefined
  for (let index = 1; index < fragment.length; index += 1) {
    const from = fragment[index - 1]
    const to = fragment[index]
    const segmentLength = Math.hypot(to.x - from.x, to.y - from.y)
    if (remainingLength <= segmentLength) {
      const t = remainingLength / segmentLength
      probe = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
      break
    }
    remainingLength -= segmentLength
  }
  if (!probe) return null
  const covered = tabs.filter((tab) => pointInAnyPath(probe, expandedTabPaths([tab], tabGuideClearance, units)))
  return covered.length > 0 ? Math.max(...covered.map((tab) => tab.z_top)) : null
}

/**
 * Every interruption is planned against the guide itself before trochoids are
 * emitted. Post-clipping a generated orbit would manufacture an unproven
 * re-entry, so these short spans are independent, helix-entered toolpaths.
 *
 * Exported so the level-sharing tests can drive the real planner rather than a
 * hand-written stand-in: what those tests assert is that a tab crossing
 * `z_top` yields a different fragmentation signature, and a stand-in planner
 * would only assert that about itself.
 */
export function createTrochoidalFragmentPlanner(
  tabs: Tab[],
  staticForbiddenPaths: ClipperPath[],
  tabGuideClearance: number,
  toolDiameter: number,
  units: Units,
  operation: Operation,
  warnings: ToolpathWarning[],
  regionMask: RegionMask | null = null,
  regionIncludeClearance = 0,
  regionExcludeClearance = 0,
): TrochoidalFragmentPlanner {
  return (contour, z, previousZ, orbitRadius) => {
    const activeTabs = activeTabsAtZ(tabs, z)
    const tabPaths = expandedTabPaths(activeTabs, tabGuideClearance, units)
    const forbidden = unionPaths([...staticForbiddenPaths, ...tabPaths])
    let depthFragments = splitClosedGuideByForbiddenPaths(contour, forbidden)

    // Apply the region mask after tab/obstacle fragmentation so the guide is
    // kept inside include regions and outside exclude regions.  The include
    // offset is usually negative (erosion) so the tool centre reaches the
    // region boundary; the exclude offset is a dilation so the tool body stays
    // clear.  The guard checks mask existence, not offset sign — an erosion
    // request must not be suppressed.
    if (regionMask) {
      depthFragments = depthFragments.flatMap((fragment) =>
        resolveRegionDomainCurve(fragment.points, fragment.closed, regionMask, regionIncludeClearance, regionExcludeClearance))
    }

    const hasOpenDepthFragment = depthFragments.some((fragment) => !fragment.closed)
    if (hasOpenDepthFragment && trochoidalEntryStrategy(operation) !== 'helix') {
      appendUniqueTrochoidalWarning(warnings, {
        code: activeTabs.length > 0 ? 'edgeTrochoidalTabsRequireHelix' : 'edgeTrochoidalEntryStrategyUnsupported',
      })
      return null
    }

    const minimumSpanLength = Math.max(toolDiameter, orbitRadius * 2)
    const planned: TrochoidalGuideFragment[] = []
    for (const fragment of depthFragments) {
      if (!fragment.closed && polylineLength(fragment.points) < minimumSpanLength) {
        appendUniqueTrochoidalWarning(warnings, {
          code: 'edgeTrochoidalSkippedSpan',
          params: { x: fragment.points[0]?.x ?? 0, y: fragment.points[0]?.y ?? 0 },
        })
        continue
      }
      planned.push({
        points: fragment.points,
        z,
        closed: fragment.closed,
        entryStartZ: previousZ,
      })
    }

    if (planned.length === 0) {
      appendUniqueTrochoidalWarning(warnings, {
        code: 'edgeTrochoidalNoSurvivingSpan',
        params: { x: contour[0]?.x ?? 0, y: contour[0]?.y ?? 0 },
      })
      return null
    }

    // A tab is crossed only once: when this descending level first passes its
    // top. The pass at z_top is deliberately local, while every lower level
    // stays in the outside fragments above.
    const crossingTabs = tabs.filter((tab) => (
      previousZ >= tab.z_top - TROCHOIDAL_TAB_EPSILON
        && z < tab.z_top - TROCHOIDAL_TAB_EPSILON
    ))
    if (crossingTabs.length === 0) return planned

    const shallowFragments = splitClosedGuideByForbiddenPaths(
      contour,
      expandedTabPaths(crossingTabs, tabGuideClearance, units),
      'inside',
    )
    const regionFilteredShallow = regionMask
      ? shallowFragments.flatMap((fragment) =>
        resolveRegionDomainCurve(fragment.points, fragment.closed, regionMask, regionIncludeClearance, regionExcludeClearance))
      : shallowFragments
    for (const fragment of regionFilteredShallow) {
      // Height comes from EVERY tab covering the span, not just the crossing
      // ones. Where a short tab overlaps a taller one, the taller top wins —
      // taking the crossing tab's own top would machine the taller tab away
      // across the overlap.
      const tabTop = tabTopForGuideFragment(fragment.points, tabs, tabGuideClearance, units)
      if (tabTop === null || polylineLength(fragment.points) < minimumSpanLength) {
        appendUniqueTrochoidalWarning(warnings, {
          code: 'edgeTrochoidalSkippedSpan',
          params: { x: fragment.points[0]?.x ?? 0, y: fragment.points[0]?.y ?? 0 },
        })
        continue
      }
      // Raising the span to the tallest covering top can still leave part of it
      // inside a tab that is a keep-out at that height (staggered overlapping
      // tabs). Skip those spans with their location rather than emitting a cut
      // that the verification backstop would then fail the whole operation on:
      // a tight spot interrupts the cut, it does not cancel the job.
      const blocking = expandedTabPaths(activeTabsAtZ(tabs, tabTop), tabGuideClearance, units)
      if (!polylineOutsideForbiddenPaths(fragment.points, blocking)) {
        appendUniqueTrochoidalWarning(warnings, {
          code: 'edgeTrochoidalSkippedSpan',
          params: { x: fragment.points[0]?.x ?? 0, y: fragment.points[0]?.y ?? 0 },
        })
        continue
      }
      planned.push({
        points: fragment.points,
        z: tabTop,
        closed: false,
        entryStartZ: tabTop,
      })
    }
    return planned
  }
}

/**
 * Did splitting `before` lose any of it? Read off the split's own result rather
 * than re-measured, so asking costs nothing on the unblocked path: a closed
 * guide survives whole only as one closed fragment, and an open one only as a
 * single fragment of the same length.
 */
function guideWasShortened(before: ClosedGuideFragment, after: ClosedGuideFragment[]): boolean {
  if (before.closed) return !(after.length === 1 && after[0].closed)
  return after.length !== 1
    || Math.abs(polylineLength(after[0].points) - polylineLength(before.points)) > 1 / DEFAULT_CLIPPER_SCALE
}

/** One level of a wall route. Its areas are the spans cut at that level. */
interface WallLevel {
  areas(): CutArea[]
  cut(from: ToolpathPoint | null, selected?: ReadonlySet<number>): ToolpathPoint | null
}

/** Emit one span of a wall and return where the tool ends. */
type WallSpanCutter = (moves: ToolpathMove[], fragment: ClosedGuideFragment, from: ToolpathPoint | null) => ToolpathPoint | null

/**
 * The ground each span touches, read off the moves it makes on its own. That
 * includes the entry, which can sit well beside the span. It holds for any
 * cutting order because a Rest span with a ramped entry keeps its start point.
 */
function wallAreas(fragments: ClosedGuideFragment[], cutSpan: WallSpanCutter, cutterRadius: number): CutArea[] {
  return fragments.map((fragment) => {
    const alone: ToolpathMove[] = []
    cutSpan(alone, fragment, null)
    return {
      footprint: movesFootprint(alone, cutterRadius),
      starts: fragment.closed ? fragment.points : fragment.points.slice(0, 1),
    }
  })
}

/** Cut a wall route level by level, or area by area for a Rest pass (#1491). */
function cutWallLevels(levels: Iterable<WallLevel>, from: ToolpathPoint | null, areaFirst: boolean): ToolpathPoint | null {
  if (areaFirst) {
    return cutAreaByArea([...levels].map((level) => ({
      areas: level.areas(),
      cut: (selected, position) => level.cut(position, selected),
    })), from)
  }
  let position = from
  for (const level of levels) position = level.cut(position)
  return position
}

/** Does the segment pass through any loop, other than touching one at its ends? */
function segmentCrossesLoops(from: Point, to: Point, loops: Point[][]): boolean {
  const side = (a: Point, b: Point, p: Point): number => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)
  const onEnd = (p: Point): boolean => samePointXY(p, from) || samePointXY(p, to)
  if (loops.some((loop) => loop.some((a, index) => {
    const b = loop[(index + 1) % loop.length]
    if (onEnd(a) || onEnd(b)) return false
    return side(a, b, from) * side(a, b, to) <= 0 && side(from, to, a) * side(from, to, b) <= 0
  }))) return true
  // A chord between two corners of one loop crosses no edge of it.
  return loops.some((loop) => loop.some((p) => samePointXY(p, from)) && loop.some((p) => samePointXY(p, to)))
}

/**
 * Fragment contours through the region mask and (per level) the obstacle set,
 * then emit closed or open cut moves with safe transitions, closest span first.
 * A span is never reversed: that would swap climb and conventional.
 *
 * The contour guide is already the tool-centre path — `resolveContourPaths`
 * offset by `tool.radius + stockToLeaveRadial` — so a region bounds it directly:
 * both clearances are 0 and the cut sweeps a tool radius past the region line,
 * exactly as a pocket's does. Offsetting either polarity would stop include and
 * exclude spans of the same region from tiling.
 */
function* fragmentedContourLevels(
  moves: ToolpathMove[],
  contours: Point[][],
  /** Every loop of the route, cut here or not. No link at depth may cross one. */
  routeLoops: Point[][],
  levels: number[],
  safeZ: number,
  toolDiameter: number,
  regionMask: RegionMask | null,
  obstacleMaskForZ: (z: number) => RegionMask | null,
  leadForLevel: (z: number) => XyLeadContext | undefined,
  entryForLevel: (z: number) => EntryPolicy | undefined,
  onObstacleBlocked: ((z: number, fragment: ClosedGuideFragment) => void) | undefined,
  constrainRampToCutPath: boolean,
  restDomain?: LinkedRestDomain,
): Generator<WallLevel> {
  // Fragment by region mask once — region is Z-independent.
  const regionFragments = contours.flatMap((c) =>
    resolveRegionDomainCurve(c, true, regionMask, 0))
  if (regionFragments.length === 0) return

  for (const z of levels) {
    const obsMask = obstacleMaskForZ(z)
    // XY leads (issue #695) and the Z entry (issue #708). Both are resolved per
    // level, because the tab footprints they have to stay out of stand only
    // below their own tops.
    const levelLead = leadForLevel(z)
    const entry = entryForLevel(z)
    const levelEntry = restDomain ? withEntryStartZ(entry, safeZ) : entry
    const fragments = regionFragments.flatMap((frag) => {
      const finalFragments = splitGuideFragmentsOutside([frag], obsMask?.paths ?? [])
      if (onObstacleBlocked && obsMask && guideWasShortened(frag, finalFragments)) onObstacleBlocked(z, frag)
      if (finalFragments.length === 0) return []
      return restDomain?.curves(z, finalFragments) ?? finalFragments
    }).filter((fragment) => fragment.points.length >= 2)

    // Starting close to the tool makes short links between two loops more
    // likely, so a link must not pass through a part or an obstacle.
    const linkIsClear = (from: ToolpathPoint, to: ToolpathPoint): boolean => (
      !segmentCrossesLoops(from, to, routeLoops)
        && (!obsMask || segmentOutsideObstaclePaths(from, to, obsMask.paths))
    )
    // A helix or ramp needs room beside its start point, and the point closest
    // to the tool is often in a corner, so those loops keep their own start.
    const keepsStart = levelEntry !== undefined

    const cutSpan: WallSpanCutter = (target, ff, from) => {
      // A requested outside ramp may only follow this fragment's own cut
      // polyline (issue #1084). The constraint is per FRAGMENT, because the
      // actual adjacent segment differs for every region/clamp/tab cut; the
      // level's tab keep-outs already live in `levelEntry`. A fragment whose
      // adjacent segment is too short or blocked leaves the constrained
      // placement unavailable, so the entry falls back with a warning rather
      // than returning to the broad domain.
      const fragmentEntry = constrainRampToCutPath
        ? withEntryRampPath(levelEntry, { points: ff.points, closed: ff.closed })
        : levelEntry
      let position = from
      if (ff.closed) {
        const loop = keepsStart ? ff.points : startLoopNearest(ff.points, position)
        // The route follows the wall itself, so every contour here is a
        // surface that survives into the part. The plan re-seams the loop at
        // the point it can reach tangentially and moves the descent to the
        // far end of the arc; without it the cutter lands on the wall and
        // starts cutting from a standstill.
        const isFullEntry = !transitionLinksAtDepth(
          position, contourStartPoint(loop, z), safeZ, toolDiameter, linkIsClear,
        )
        const leadPlan = planWallLeadIn(levelLead, loop, isFullEntry, position)
        const points = rotateRingForLead(loop, leadPlan)
        const start = leadPlan
          ? { x: leadPlan.staging.x, y: leadPlan.staging.y, z }
          : contourStartPoint(points, z)
        position = transitionToCutEntry(
          target, position, start, safeZ, toolDiameter, linkIsClear, fragmentEntry,
        )
        if (leadPlan && levelLead) {
          position = emitXyLead(target, position, leadPlan, z, levelLead.options, 'lead_in')
        }
        const cutMoves = toClosedCutMoves(points, z)
        appendAll(target, cutMoves)
        position = cutMoves.at(-1)?.to ?? position
        const cutRing = closedContourFromMoves(cutMoves)
        return cutRing ? emitXyLeadOut(target, position, cutRing, z, levelLead) : position
      }
      return cutOpenWallSpan(target, ff.points, z, position, safeZ, levelLead, fragmentEntry)
    }

    yield {
      areas: () => wallAreas(fragments, cutSpan, toolDiameter / 2),
      cut(from, selected) {
        const remaining = fragments.filter((_, index) => !selected || selected.has(index))
        let position = from
        while (remaining.length > 0) {
          const next = takeNearest(
            remaining,
            ({ points, closed }) => closed && !keepsStart ? points : points.slice(0, 1),
            position,
          )
          position = cutSpan(moves, next, position)
        }
        return position
      },
    }
  }
}

/** Open span: retract to safe Z, rapid to the start, descend, cut, retract. */
function cutOpenWallSpan(
  moves: ToolpathMove[],
  points: Point[],
  z: number,
  from: ToolpathPoint | null,
  safeZ: number,
  levelLead: XyLeadContext | undefined,
  entryPolicy: EntryPolicy | undefined,
): ToolpathPoint | null {
  const openLead = planOpenWallLeadIn(levelLead, points, true)
  const head = openLead ? openLead.staging : points[0]
  let position = retractToSafe(moves, from, safeZ)
  position = pushRapidAndPlunge(moves, position, { x: head.x, y: head.y, z }, safeZ, entryPolicy)
  if (openLead && levelLead) {
    position = emitXyLead(moves, position, openLead, z, levelLead.options, 'lead_in')
  }
  appendAll(moves, toOpenCutMoves(points, z))
  position = moves.at(-1)?.to ?? position
  position = emitOpenWallLeadOut(moves, position, points, z, levelLead)
  return retractToSafe(moves, position, safeZ)
}

function hasFatalTrochoidalWarning(warnings: ToolpathWarning[]): boolean {
  return warnings.some((warning) => (
    warning.code === 'edgeTrochoidalInvalidGuide'
    || warning.code === 'edgeTrochoidalAdvanceDegenerate'
    || warning.code === 'edgeTrochoidalParametersInvalid'
    || warning.code === 'edgeTrochoidalMoveBudget'
    || warning.code === 'edgeTrochoidalEntryBudget'
    || warning.code === 'edgeTrochoidalEntryStrategyUnsupported'
    || warning.code === 'edgeTrochoidalTabsRequireHelix'
    || warning.code === 'edgeTrochoidalTabUnsafe'
    || warning.code === 'edgeTrochoidalNoSurvivingSpan'
    || warning.code === 'edgeTrochoidalSafetyCheck'
    || warning.code === 'edgeTrochoidalWidthTooSmall'
    || warning.code === 'edgeTrochoidalAdvanceRange'
    || warning.code === 'targetsMissingOrWrongRole'
    || warning.code === 'edgeClosedProfilesOnly'
    || warning.code === 'edgeBandNoCutDepth'
    || warning.code === 'edgeNoInsideContour'
    || warning.code === 'edgeFeatureNoCutDepth'
    || warning.code === 'edgeNoContourForFeature'
  ))
}

/**
 * A degenerate advance and an exhausted ceiling are different failures and get
 * different warnings — that separation is the point of issue #662. `overBudget`
 * covers a reused path, which never entered the generator's own check.
 */
function trochoidalGuideWarningCode(
  error: TrochoidalContourError | undefined,
  overBudget: boolean,
): 'edgeTrochoidalAdvanceDegenerate' | 'edgeTrochoidalMoveBudget' | 'edgeTrochoidalInvalidGuide' {
  if (error === 'degenerate-advance') return 'edgeTrochoidalAdvanceDegenerate'
  if (error === 'move-budget' || overBudget) return 'edgeTrochoidalMoveBudget'
  return 'edgeTrochoidalInvalidGuide'
}

interface PreparedTrochoidalPath {
  built: ReturnType<typeof buildTrochoidalContour>
  z: number
  entryStartZ: number
  closed: boolean
}

/**
 * Prepare every level before appending moves. This preserves all-target atomicity:
 * a bad guide, unsafe cutter segment, or budget overflow cannot leave a partial cut.
 *
 * Exported for `trochoidalLevelSharing.test.ts`. The level-sharing contract is
 * that a shared path is still checked at every level's own Z, and
 * `isSegmentSafe` is derived inside `generateEdgeRouteToolpathSingle` from wall
 * and obstacle geometry — there is no fixture that makes it fail at one level
 * and pass at its neighbours while leaving the fragmentation identical, which
 * is exactly the case the contract is about. Driving this directly is the only
 * way to assert it.
 */
export function appendTrochoidalContoursAtLevels(
  moves: ToolpathMove[],
  currentPosition: ToolpathPoint | null,
  contours: Point[][],
  levels: number[],
  topZ: number,
  safeZ: number,
  operation: Operation,
  toolDiameter: number,
  angularDirection: 1 | -1,
  warnings: ToolpathWarning[],
  isSegmentSafe: (from: Point, to: Point, z: number) => boolean,
  budget: TrochoidalOperationBudget,
  fragmentPlanner: TrochoidalFragmentPlanner | null = null,
): ToolpathPoint | null {
  const cutWidth = operation.trochoidalCutWidth ?? toolDiameter * 1.5
  const orbitRadius = (cutWidth - toolDiameter) / 2
  const advance = (operation.trochoidalAdvance ?? 0.1) * toolDiameter
  const pathParams: TrochoidalPathParams = { orbitRadius, advance, toolDiameter, angularDirection }
  const prepared: PreparedTrochoidalPath[] = []
  let remainingPoints = budget.remainingPoints
  let remainingMoves = budget.remainingMoves

  for (const contour of contours) {
    let previousZ = topZ
    for (const z of levels) {
      let fragments: TrochoidalGuideFragment[]
      if (fragmentPlanner) {
        const planned = fragmentPlanner(contour, z, previousZ, orbitRadius)
        if (planned === null) return currentPosition
        fragments = planned
      } else {
        fragments = [{ points: contour, z, closed: true, entryStartZ: previousZ }]
      }
      for (const fragment of fragments) {
        const entryMoves = trochoidalEntryMoveCount(fragment.entryStartZ, fragment.z, orbitRadius, operation)
        if (entryMoves > MAX_TROCHOIDAL_ENTRY_MOVES || entryMoves + 3 >= remainingMoves) {
          warnings.push({ code: 'edgeTrochoidalEntryBudget', params: { x: fragment.points[0]?.x ?? 0, y: fragment.points[0]?.y ?? 0 } })
          return currentPosition
        }
        // Levels whose planner produced this exact guide share one generated
        // path (issue #661). The store keys on the planned geometry, so a tab,
        // an obstacle or a region mask that changed the fragmentation is a
        // different key and cannot reuse anything.
        const maxPoints = Math.min(remainingPoints, remainingMoves) - entryMoves - 3
        const { built, generated } = budget.paths.resolve(
          fragment.points,
          fragment.closed,
          pathParams,
          () => buildTrochoidalContour(fragment.points, {
            orbitRadius,
            advance,
            toolDiameter,
            angularDirection,
            closed: fragment.closed,
            maxPoints,
          }),
        )
        // A reused path never entered the generator, so it never met the
        // generator's own budget check. Apply it here, or a hit and a miss
        // refuse in different places and report it differently.
        const overBudget = built.points.length > maxPoints
        if (built.error || overBudget || built.points.length < 2 || !built.entryCenter) {
          warnings.push({
            code: trochoidalGuideWarningCode(built.error, overBudget),
            params: { x: fragment.points[0]?.x ?? 0, y: fragment.points[0]?.y ?? 0 },
          })
          return currentPosition
        }
        // Sharing the path must not share the check. The backstop runs for
        // every level that uses this path, at that level's own Z — a reused
        // path is not a path already proven safe here.
        if (!trochoidalPathIsSafe(built.points, (from, to) => isSegmentSafe(from, to, fragment.z))) {
          warnings.push({ code: 'edgeTrochoidalSafetyCheck', params: { x: fragment.points[0]?.x ?? 0, y: fragment.points[0]?.y ?? 0 } })
          return currentPosition
        }
        const entryAtStart = { x: built.points[0].x, y: built.points[0].y, z: fragment.entryStartZ }
        const entryPoints = trochoidalEntryPoints(
          entryAtStart,
          built.points[0],
          built.entryCenter,
          fragment.z,
          orbitRadius,
          operation,
          angularDirection,
        )
        let previousEntryPoint = entryAtStart
        for (const entryPoint of entryPoints) {
          if (!isSegmentSafe(previousEntryPoint, entryPoint, fragment.z)) {
            warnings.push({
              code: 'edgeTrochoidalSafetyCheck',
              params: { x: fragment.points[0]?.x ?? 0, y: fragment.points[0]?.y ?? 0 },
            })
            return currentPosition
          }
          previousEntryPoint = entryPoint
        }
        // Generation is charged once, when the path is actually built; emission
        // is charged for every level, because every level is cut. The emission
        // account carries the pre-#661 arithmetic, so an operation refuses at
        // exactly the depth it always did — sharing a path must not turn a
        // refusal into a nine-million-move toolpath.
        const generatedPoints = entryMoves + 3 + (generated ? built.points.length : 0)
        const emittedPoints = entryMoves + 3 + built.points.length
        if (emittedPoints > remainingMoves || generatedPoints > remainingPoints) {
          warnings.push({ code: 'edgeTrochoidalMoveBudget' })
          return currentPosition
        }
        remainingPoints -= generatedPoints
        remainingMoves -= emittedPoints
        prepared.push({ built, z: fragment.z, entryStartZ: fragment.entryStartZ, closed: fragment.closed })
      }
      previousZ = z
    }
  }
  budget.remainingPoints = remainingPoints
  budget.remainingMoves = remainingMoves

  let nextPosition = currentPosition
  for (const path of prepared) {
    const { built, z, entryStartZ, closed } = path
    const entry = built.points[0]
    const sameEntry = closed && nextPosition
      && Math.abs(nextPosition.x - entry.x) <= 1e-9
      && Math.abs(nextPosition.y - entry.y) <= 1e-9
    if (!sameEntry) {
      nextPosition = retractToSafe(moves, nextPosition, safeZ)
      const rapidFrom = nextPosition ?? { x: entry.x, y: entry.y, z: safeZ }
      const rapidTo = { x: entry.x, y: entry.y, z: safeZ }
      if (!nextPosition || rapidFrom.x !== rapidTo.x || rapidFrom.y !== rapidTo.y) {
        moves.push({ kind: 'rapid', from: rapidFrom, to: rapidTo, source: 'trochoidal-transition' })
      }
      nextPosition = rapidTo
      if (entryStartZ < safeZ) {
        const surfacePoint = { x: entry.x, y: entry.y, z: entryStartZ }
        moves.push({ kind: 'plunge', from: nextPosition, to: surfacePoint, source: 'trochoidal-transition' })
        nextPosition = surfacePoint
      }
    }
    if (Math.abs((nextPosition as ToolpathPoint).z - z) > 1e-9) {
      nextPosition = appendTrochoidalEntry(
        moves,
        nextPosition as ToolpathPoint,
        entry,
        built.entryCenter as Point,
        z,
        orbitRadius,
        operation,
        angularDirection,
      )
    }
    // The orbit sampler includes the seam for closed rings.
    appendOrbitCuts(moves, built.points, z, toolDiameter, closed)
    nextPosition = moves.at(-1)?.to ?? nextPosition
  }
  return nextPosition
}

/**
 * One span of an edge route that corner relief can act on: the boundary of the
 * region it clears, the tool-centre path around that boundary, and the Z range.
 *
 * Collected as the main path is generated and consumed once afterwards, so the
 * descend guard sees the whole emitted move stream and a target that generated
 * nothing contributes no spurious per-corner warnings.
 */
interface EdgeReliefSpan {
  clearedLoops: ReliefLoop[]
  wallLoops: Point[][]
  topZ: number
  bottomZ: number
}

/**
 * Boundary loops of the region an *outside* route clears — the material outside
 * the part.
 *
 * Always taken through one Clipper offset, even at zero radial stock, because
 * that normalises winding: the source may be a raw flattened profile of either
 * orientation, and after the round trip outers are CCW and enclosed voids CW, so
 * which side the cleared material lies on follows from the signed area. The
 * relieved corners then come out as the concave corners of the part outline
 * without this code ever naming the operation kind.
 */
function outsideClearedLoops(paths: ClipperPath[], radialLeave: number, units: Units): ReliefLoop[] {
  return offsetPaths(paths, Math.max(0, radialLeave) * DEFAULT_CLIPPER_SCALE, units, ClipperLib.JoinType.jtMiter)
    .map((path) => fromClipperPath(path))
    .filter((points) => points.length >= 3)
    .map((points) => ({ points, clearedInside: signedArea(points) < 0 }))
}

/** The tool-centre path an outside route follows, as plain loops. */
function outsideWallLoops(paths: ClipperPath[], wallOffset: number, units: Units, joinType: number): Point[][] {
  return offsetPaths(paths, wallOffset * DEFAULT_CLIPPER_SCALE, units, joinType)
    .map((path) => fromClipperPath(path))
    .filter((points) => points.length >= 3)
}

/**
 * Append the corner-relief pass for an edge route.
 *
 * Tab footprints are passed as keep-outs rather than left to the emitted-move
 * guard: `applyEdgeRouteTabs` runs on this result *after* generation, so at this
 * point the contour still reads as cut at full depth right through a tab.
 */
function appendEdgeCornerRelief(
  moves: ToolpathMove[],
  warnings: ToolpathWarning[],
  spans: EdgeReliefSpan[],
  operation: Operation,
  toolRadius: number,
  units: Units,
  reliefStepdown: number,
  safeZ: number,
  tabs: Tab[],
  radialLeave: number,
): void {
  const style = operation.cornerRelief ?? 'none'
  if (style === 'none' || spans.length === 0) return

  const keepOut = expandedTabFootprints(tabs, toolRadius + radialLeave, units)
    .map((path) => fromClipperPath(path))
    .filter((points) => points.length >= 3)
  const mainPathMoves = [...moves]
  const reliefMoves: ToolpathMove[] = []
  let position: ToolpathPoint | null = null

  for (const span of spans) {
    const levels = generateStepLevels(span.topZ, span.bottomZ, reliefStepdown)
    if (levels.length === 0) continue

    const found = collectReliefCorners({
      style,
      toolRadius,
      clearedLoops: span.clearedLoops,
      wallLoops: span.wallLoops,
    })
    found.warnings.forEach((warning) => appendUniqueWarning(warnings, warning))

    const pass = generateCornerReliefPass(position, {
      corners: found.corners,
      levels,
      safeZ,
      mainPathMoves,
      keepOut,
      ...(operation.debugToolpath ? { source: 'cornerRelief' } : {}),
    })
    pass.warnings.forEach((warning) => appendUniqueWarning(warnings, warning))
    appendAll(reliefMoves, pass.moves)
    position = pass.endPosition
  }

  retractToSafe(reliefMoves, position, safeZ)
  appendAll(moves, reliefMoves)
}

export function generateEdgeRouteToolpath(project: Project, operation: Operation, restDomain?: LinkedRestDomain): ToolpathResult {
  if (operation.kind !== 'edge_route_inside' && operation.kind !== 'edge_route_outside') {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'edgeRouteWrongKind' }],
      bounds: null,
    }
  }

  // A vertical overcut that is negative, non-finite or past the project's
  // spoilboard limit refuses the whole operation (issue #834): no motion is
  // safer than a clamped depth nobody asked for. A valid one is announced once
  // for the operation, however many targets it is split into — and only when
  // a target cuts through to the stock bottom, the only place it is applied.
  const overcut = resolveVerticalOvercut(project, operation)
  const overcutWarning = overcut.kind === 'ok' && !edgeRouteOvercutApplies(project, operation)
    ? null
    : verticalOvercutWarning(project, operation, overcut)
  if (overcut.kind === 'invalid') {
    return {
      operationId: operation.id,
      moves: [],
      warnings: overcutWarning ? [overcutWarning] : [],
      bounds: null,
    }
  }
  const result = generateEdgeRouteToolpathUnchecked(project, operation, restDomain)
  return overcutWarning && result.moves.length > 0
    ? { ...result, warnings: [overcutWarning, ...result.warnings] }
    : result
}

function generateEdgeRouteToolpathUnchecked(project: Project, operation: Operation, restDomain?: LinkedRestDomain): ToolpathResult {
  const isTrochoidal = isTrochoidalEdgeRoughing(operation)
  if (isFeatureFirst(operation)) {
    // Trochoidal needs two things the contour path gets for free.
    //
    // The point budget is per operation, not per target: one budget is created
    // here and threaded through every sub-operation, so N features share
    // `DEFAULT_TROCHOIDAL_POINT_BUDGET` rather than quietly claiming N of it.
    const sharedBudget: TrochoidalOperationBudget | undefined = isTrochoidal
      ? {
          remainingPoints: DEFAULT_TROCHOIDAL_POINT_BUDGET,
          remainingMoves: DEFAULT_TROCHOIDAL_POINT_BUDGET,
          paths: createTrochoidalPathStore(),
        }
      : undefined
    // Only an outside route steers around retained features; see
    // RouteObstacleCandidate for why the list is built here, once.
    const obstacleCandidates = operation.kind === 'edge_route_outside'
      ? routeObstacleCandidates(project)
      : undefined
    const parts = perFeatureOperations(operation, project).map((subOp) =>
      generateEdgeRouteToolpathSingle(project, subOp, sharedBudget, obstacleCandidates, restDomain),
    )
    // And multi-target generation stays atomic: mergeToolpathResults would
    // happily emit the targets that succeeded alongside one that failed closed,
    // which for an entry-bearing strategy means cutting some parts and skipping
    // another with only a warning to say so. Refuse the whole operation instead.
    if (isTrochoidal) {
      const fatal = parts.filter((part) => hasFatalTrochoidalWarning(part.warnings))
      if (fatal.length > 0) {
        return {
          operationId: operation.id,
          moves: [],
          warnings: parts.flatMap((part) => part.warnings),
          bounds: null,
        }
      }
    }
    return mergeToolpathResults(operation.id, parts, { orderBlocks: 'nearest' })
  }
  return generateEdgeRouteToolpathSingle(project, operation, undefined, undefined, restDomain)
}

function generateEdgeRouteToolpathSingle(
  project: Project,
  operation: Operation,
  sharedTrochoidalBudget?: TrochoidalOperationBudget,
  sharedObstacleCandidates?: RouteObstacleCandidates,
  restDomain?: LinkedRestDomain,
): ToolpathResult {
  if (operation.kind !== 'edge_route_inside' && operation.kind !== 'edge_route_outside') {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'edgeRouteWrongKind' }],
      bounds: null,
    }
  }

  if (operation.target.source !== 'features' || operation.target.featureIds.length === 0) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'edgeRouteNoTargets' }],
      bounds: null,
    }
  }

  const toolRecord = findOperationTool(project, operation)

  if (!toolRecord) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'noToolAssigned' }],
      bounds: null,
    }
  }

  const tool = normalizeToolForProject(toolRecord, project)
  if (!(tool.diameter > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'toolDiameterPositive' }],
      bounds: null,
    }
  }
  // Refused upstream in generateEdgeRouteToolpath when invalid (issue #834).
  const overcut = resolveVerticalOvercut(project, operation)

  if (!(operation.stepdown > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'stepdownPositive' }],
      bounds: null,
    }
  }

  const isTrochoidal = isTrochoidalEdgeRoughing(operation)
  const trochoidalCutWidth = operation.trochoidalCutWidth ?? tool.diameter * 1.5
  const trochoidalAdvance = operation.trochoidalAdvance ?? 0.1
  if (isTrochoidal && !(trochoidalCutWidth >= tool.diameter * 1.15)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'edgeTrochoidalWidthTooSmall' }],
      bounds: null,
    }
  }
  if (isTrochoidal && !(trochoidalAdvance > 0 && trochoidalAdvance <= 1)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'edgeTrochoidalAdvanceRange' }],
      bounds: null,
    }
  }
  if (isTrochoidal && (!(operation.feed > 0) || !(operation.plungeFeed > 0) || !(operation.rpm > 0))) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'edgeTrochoidalParametersInvalid' }],
      bounds: null,
    }
  }
  // A stored continuous ramp is read as a helix (issue #1612).
  if (isTrochoidal && operation.entryStrategy === 'ramp') {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'edgeTrochoidalEntryStrategyUnsupported' }],
      bounds: null,
    }
  }

  const splitTargets = splitFeatureTargets(project, operation.target.featureIds)
  const selectedFeatures = splitTargets.machiningFeatures
  const regionMask = buildRegionMask(splitTargets.regionFeatures)

  const targetFeatures = edgeRouteTargetFeatures(selectedFeatures, operation)

  const warnings: ToolpathWarning[] = []
  const trochoidalTabs = isTrochoidal ? project.tabs : []
  if (isTrochoidal && !validateTrochoidalTabs(trochoidalTabs, warnings)) {
    return { operationId: operation.id, moves: [], warnings, bounds: null }
  }
  if (isTrochoidal) {
    reportTrochoidalSmoothTabFallback(trochoidalTabs, warnings)
  }
  if (isTrochoidal && trochoidalCutWidth < tool.diameter * 1.25) {
    warnings.push({ code: 'edgeTrochoidalWidthNarrow' })
  }
  // Past 2x D the orbit radius exceeds the tool radius, so the helical entry
  // bore no longer overlaps its own centre and leaves a full-stepdown core that
  // the first advancing loops then hit side-on. entry.ts caps pocket helixes at
  // the tool radius for exactly this reason; here the channel width is the
  // user's call, so warn rather than clamp.
  if (isTrochoidal && trochoidalCutWidth > tool.diameter * 2) {
    warnings.push({ code: 'edgeTrochoidalWidthLeavesCore' })
  }
  const maxFeatureDepth = targetFeatures.reduce((max, feature) => {
    const span = resolveFeatureZSpan(project, feature)
    return Math.max(max, span.height)
  }, 0)
  const depthWarning = checkMaxCutDepthWarning(tool, maxFeatureDepth)
  if (depthWarning) {
    warnings.push(depthWarning)
  }

  if (splitTargets.missingFeatureIds.length > 0 || targetFeatures.length < selectedFeatures.length) {
    warnings.push({
      code: 'targetsMissingOrWrongRole',
      params: { roles: operation.kind === 'edge_route_inside' ? 'subtract/region' : 'add/model/region' },
    })
  }

  const closedTargetFeatures = targetFeatures.filter((feature) => featureHasClosedGeometry(feature))
  if (closedTargetFeatures.length !== targetFeatures.length) {
    warnings.push({ code: 'edgeClosedProfilesOnly' })
  }

  if (isTrochoidal && hasFatalTrochoidalWarning(warnings)) {
    return { operationId: operation.id, moves: [], warnings, bounds: null }
  }

  if (closedTargetFeatures.length === 0) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...warnings, { code: 'edgeRouteNoValidTargets' }],
      bounds: null,
    }
  }

  const safeZ = getOperationSafeZ(project)
  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  // XY leads (issue #695). An edge route cuts nothing BUT wall contours, so a
  // finish pass always qualifies, and a roughing pass qualifies exactly when it
  // leaves no radial stock for a finish pass to take the mark away.
  //
  // Trochoidal roughing is excluded on the measured ground that it has no
  // descent to move: it enters through its own helical entry away from the
  // wall and reaches the wall by widening orbits, so a fixture that plunges
  // onto the wall three times as a contour route produces zero such descents
  // as a trochoidal one. There is no mark here for a lead to prevent.
  const wallQualifiesForLead = !isTrochoidal
    && (operation.pass === 'finish' || roughingRingIsTheFinishedWall(operation))
  const carriesWallLead = wallQualifiesForLead && descentCanAffordALead(operation)
  /**
   * A kerf-bound ramp may only follow the operation's own cut polyline, so an
   * XY lead would stage the descent off that wall and outside the kerf the
   * level cut removes. The lead is omitted and reported. Requested helix
   * entries and their ramp fallback keep their existing placement and lead.
   *
   * Every OUTSIDE ramp is kerf-bound (issue #1084), and the finish-wall
   * witness mark that trades away is accepted: the alternative cut uncut stock
   * beside the part. INSIDE only a rough ramp is (issue #990). An inside finish
   * ramp stays in the cavity, where it does not rub back and forth on the
   * finished wall.
   */
  const entryStrategy = resolvedEntryStrategy(operation)
  const rampOnCutPath = !isTrochoidal
    && (entryStrategy === 'ramp' || entryStrategy === 'continuous_ramp')
    && (operation.kind === 'edge_route_outside' || operation.pass === 'rough')
  // The ARRIVAL is safe because a helix bores its staging point before the arc
  // reaches it. The DEPARTURE has no such thing: it drives out of the finished
  // slot into whatever stands beside it and then retracts vertically out of the
  // blind pocket it just cut. One stepdown deep that is ordinary slotting; on a
  // finish pass, which cuts the whole depth in one go, it is not.
  //
  // Measured on `work/edge-in-test-exit-cut.camj` (1/4" cutter, 0.75" stock,
  // roughing leaving 0.040"): the cleared band runs 0.040" to 0.290" out from
  // the wall, and the finish exit arc drove to 0.500" — 0.21" into untouched
  // slug at full depth. A narrower arc does not rescue it either: the room a
  // finish pass has is exactly the radial stock roughing left, and the narrowest
  // rung of the ladder (0.25 x D = 0.0625") is already wider than that 0.040".
  const wallLeadDepartsAlongAnArc = operation.pass !== 'finish'
  if (wallQualifiesForLead && !carriesWallLead && operation.xyLeadStrategy === 'arc') {
    appendUniqueWarning(warnings, { code: 'xyLeadNeedsRampedEntry' })
  }
  // This is the one guide clearance used to keep the complete orbit and cutter
  // off the retained wall. Reusing the same value in every guide calculation is
  // load-bearing: separate approximations can turn a visual seam into a gouge.
  const trochoidalGuideOffset = radialLeave
    + trochoidalCutWidth / 2
    + tool.diameter * TROCHOIDAL_GUIDE_SAFETY_FRACTION
  // A region bounds the GUIDE — the orbit centre — in both polarities, so both
  // clearances are zero. An include span runs until the orbit centre reaches the
  // region boundary; an exclude span stops when it does. The orbit still swings
  // the cutter a further half cut width either side, exactly as a pocket's tool
  // sweeps a radius past the region line it was clipped to.
  //
  // Deliberately NOT offset by the orbit radius. Offsetting shortens include
  // spans and lengthens exclude ones by the same amount, so a region used as an
  // include on one pass and an exclude on another would leave an uncut band
  // between them instead of tiling exactly.
  //
  // These are separate from trochoidalGuideOffset, which keeps the orbit off the
  // retained wall, obstacles and tabs and is unchanged.
  const trochoidalRegionIncludeClearance = 0
  const trochoidalRegionExcludeClearance = 0
  // Keep guide-fragment endpoints one extra epsilon away from the tab's
  // cutter footprint. The orbit closes in place at each fragment endpoint;
  // a merely tangent endpoint is therefore an intersection, not safe margin.
  const trochoidalTabGuideClearance = trochoidalCutWidth / 2
    + tool.diameter * TROCHOIDAL_GUIDE_SAFETY_FRACTION * 2
  const trochoidalTabCutterClearance = tool.radius
    + tool.diameter * TROCHOIDAL_GUIDE_SAFETY_FRACTION
  const offsetDistance =
    operation.kind === 'edge_route_inside'
      ? -(isTrochoidal ? trochoidalGuideOffset : tool.radius + radialLeave)
      : isTrochoidal ? trochoidalGuideOffset : tool.radius + radialLeave

  // A lead runs at cut depth, and the tab pass that comes after generation only
  // lifts vertical moves and splits cuts — it never touches a lead — so a lead
  // planned through a tab would plough straight into it. The keep-out therefore
  // has to include the tabs standing at THIS level, which is why the domain is
  // rebuilt per level rather than once per pass. `expandedTabFootprints` is the
  // same footprint the tab pass itself uses, grown by the same clearance.
  //
  // Framed and memoised (issue #916). Only tabs that can reach `frame`, the box
  // the lead and entry domain lives in, are offset and unioned: a tab loop
  // disjoint from the domain changes no point test and, since any segment from
  // an interior point to it crosses the domain boundary first, no clearance
  // distance either. On a nested sheet that is what stops every part paying for
  // every other part's tabs. Levels share the union until a tab top is passed.
  const tabKeepOutClearance = tool.radius + radialLeave
  const tabKeepOutWithin = (frame: RouteFrame | null): ((z: number) => Point[][]) => {
    const nearbyTabs = frame === null
      ? project.tabs
      : project.tabs.filter((tab) => framesOverlap(
        growFrame({ minX: tab.x, minY: tab.y, maxX: tab.x + tab.w, maxY: tab.y + tab.h }, tabKeepOutClearance),
        frame,
      ))
    const indexOfTab = new Map(nearbyTabs.map((tab, index) => [tab, index]))
    const byActiveSet = new Map<string, Point[][]>()
    return (z: number): Point[][] => {
      const active = activeTabsAtZ(nearbyTabs, z)
      const key = active.map((tab) => indexOfTab.get(tab)).join(',')
      let loops = byActiveSet.get(key)
      if (!loops) {
        loops = expandedTabPaths(active, tabKeepOutClearance, project.meta.units).map((path) => fromClipperPath(path))
        byActiveSet.set(key, loops)
      }
      return loops
    }
  }

  const moves: ToolpathMove[] = []
  // Shared across sub-operations under feature-first ordering; a fresh budget
  // only when this call *is* the whole operation. The budget is per operation.
  const trochoidalBudget: TrochoidalOperationBudget = sharedTrochoidalBudget ?? {
    remainingPoints: DEFAULT_TROCHOIDAL_POINT_BUDGET,
    remainingMoves: DEFAULT_TROCHOIDAL_POINT_BUDGET,
    paths: createTrochoidalPathStore(),
  }
  let currentPosition: ToolpathPoint | null = null
  /** A Rest pass plans every level first, then cuts area by area (#1491). */
  const restLevels: WallLevel[] = []
  const maxLinkDistance = tool.diameter
  const direction = operation.cutDirection ?? 'conventional'
  // Clipper's ClipperOffset always normalises closed-polygon paths to CCW in machine
  // Y-up coords (isClockwise=false) before applying the delta, so the output is always
  // CCW regardless of input winding.  CCW in Y-up = conventional for INSIDE cuts but
  // = climb for OUTSIDE cuts (where conventional requires CW in Y-up, isClockwise=true).
  // Invert the requested direction for outside so applyContourDirection maps correctly.
  const outsideDirection = (direction === 'conventional' ? 'climb' : 'conventional') as typeof direction

  // A trochoid's engagement orientation is set by its guide winding and its
  // orbit sense together, so both must come from the SAME resolved direction.
  // Deriving the orbit from operation.cutDirection while the guide is wound
  // from outsideDirection double-applies the Y-up inversion above and silently
  // reverses climb/conventional on every outside route.
  const insideOrbitDirection = helixAngularDirection(direction, 'internal')
  const outsideOrbitDirection = helixAngularDirection(outsideDirection, 'external')

  // Corner relief steps down at the tool's own stepdown, never at
  // operation.stepdown — which the panel hides and generation ignores on a
  // finish pass, so it can hold a stale value. See resolveReliefStepdown.
  const reliefStyle = operation.cornerRelief ?? 'none'
  const reliefStepdown = reliefStyle === 'none' ? null : resolveReliefStepdown(tool)
  if (reliefStyle !== 'none' && reliefStepdown === null) {
    warnings.push({ code: 'cornerReliefNoStepdown', params: { tool: tool.name } })
  }
  const reliefSpans: EdgeReliefSpan[] = []
  // The tool-centre path an outside route follows always sits at r + radial
  // stock from the part — the trochoidal guide offset is a different distance,
  // and relief has to descend on the wall path, not on the orbit centre line.
  const reliefWallOffset = tool.radius + radialLeave

  const targetFeatureIdSet = new Set(closedTargetFeatures.map((feature) => feature.id))
  /**
   * Something the cutter must stay off, in RAW space: every consumer below
   * offsets it by the clearance its own geometry needs, so nothing here carries
   * a tool radius.
   */
  /**
   * An obstacle blocks every level from its top down, not only the levels
   * inside its own span (issue #179): the cutter is a cylinder, so material
   * standing above the tip is cut even where the tip is below its bottom.
   * `minZ` is where its material ends, which decides only which holes are open.
   */
  interface RouteObstacle {
    paths: ClipperPath[]
    minZ: number
    maxZ: number
    /** Subtracts that open holes in it; see `obstacleMaterial`. */
    holes: RouteObstacleHole[]
    /**
     * Set on a target of this route: at a level where its wall is being cut it
     * is routed, not steered around. Everywhere else it stands like any part.
     */
    cutAt?: (z: number) => boolean
  }
  /**
   * Does `obstacle` stand in the cutter's way at level `z`? A target at a
   * level on its own top does not: the tip only touches that face, and the
   * wall of the target being cut stands above it and has to be reached.
   */
  const obstacleBlocksAt = (obstacle: RouteObstacle, z: number): boolean => obstacle.cutAt
    ? z < obstacle.maxZ - TARGET_TOP_EPSILON && !obstacle.cutAt(z)
    : z <= obstacle.maxZ
  /** The material of `obstacle` standing at or above level `z`. */
  const obstacleMaterialAbove = (obstacle: RouteObstacle, z: number): ClipperPath[] =>
    obstacleMaterial(obstacle, Math.max(z, obstacle.minZ))
  interface RouteObstacleHole {
    paths: ClipperPath[]
    minZ: number
  }
  /**
   * The route's frame (issue #909): the furthest from its targets any consumer
   * of the obstacle set can ask about. The wall path sits `|offsetDistance|`
   * out; a lead (2.5 x D budget), ramp (3 x D) or helix is confined to the
   * outside domain, whose box reaches `OUTSIDE_DOMAIN_REACH_DIAMETERS` past the
   * wall (see `outsideDomain`); and a trochoidal orbit swings its cut width
   * past its guide.
   *
   * An obstacle matters only if, grown by the largest clearance any consumer
   * offsets it by, it reaches that frame. Anything further can change no
   * answer, so it is dropped — which is what keeps a nested sheet linear
   * instead of every part paying for every other part. The margins are
   * generous on purpose: an obstacle wrongly kept costs time, one wrongly
   * dropped costs a gouge.
   */
  const routeFrame = operation.kind === 'edge_route_outside'
    ? closedTargetFeatures
      .map((feature) => clipperPathsFrame(featureToClipperPaths(feature)))
      .filter((frame): frame is RouteFrame => frame !== null)
      .reduce<RouteFrame | null>((union, frame) => (union === null ? frame : {
        minX: Math.min(union.minX, frame.minX),
        minY: Math.min(union.minY, frame.minY),
        maxX: Math.max(union.maxX, frame.maxX),
        maxY: Math.max(union.maxY, frame.maxY),
      }), null)
    : null
  const routeReach = Math.abs(offsetDistance)
    + tool.diameter * OUTSIDE_DOMAIN_REACH_DIAMETERS
    + (isTrochoidal ? trochoidalCutWidth : 0)
  const obstacleReach = Math.max(tool.radius + radialLeave, isTrochoidal ? trochoidalGuideOffset : 0)
    + tool.diameter
  // `outsideDomain` boxes its region at the wall's frame plus the reach, which
  // `routeReach` already covers, so no lead or entry can ask about a tab past it.
  const outsideTabKeepOutAtZ = tabKeepOutWithin(routeFrame === null ? null : growFrame(routeFrame, routeReach))
  const obstacleCandidates = routeFrame === null
    ? null
    : sharedObstacleCandidates ?? routeObstacleCandidates(project)
  const reachesRoute = (candidate: RouteObstacleCandidate): candidate is RouteObstacleCandidate & { frame: RouteFrame } =>
    routeFrame !== null && candidate.frame !== null
      && framesOverlap(growFrame(candidate.frame, obstacleReach), growFrame(routeFrame, routeReach))
  const nearbySubtracts = obstacleCandidates?.subtracts.filter(reachesRoute) ?? []
  // A route's other targets are parts too (issue #179). With mixed depth spans
  // one is still standing at levels where another is cut: a rough pass passes
  // its bottom, or a finish pass reaches another target's bottom first.
  const targetCutAt = new Map(closedTargetFeatures.map((feature) => {
    const effectiveBottom = resolveEffectiveBottom(feature, project, operation)
    const target = { topZ: resolveFeatureZSpan(project, feature).top, bottomZ: effectiveBottom ?? 0 }
    const cutAt = (z: number): boolean => effectiveBottom !== null && edgeTargetCutAt(target, operation.pass, z)
    return [feature.id, cutAt] as const
  }))
  // A lone target cannot stand in its own way: every level it is routed at
  // cuts it. Leaving it out keeps a single-target route's work what it was.
  const targetsCanBlock = closedTargetFeatures.length > 1
  // A model this route's target encloses cannot be in the way (issue #1225):
  // the part being routed already claims everything inside its own outline, so
  // the model inside it is not material the cutter has to steer around. Left
  // whole, a model whose outline is the target's wall put the zero-stock finish
  // contour exactly on the keep-out edge and masked the wall path away. Only
  // models are clipped: an `add` obstacle's footprint is material beside the
  // route, and a model that sticks out past the target keeps that part of its
  // outline, so a real neighbour is still protected.
  const targetOutlinePaths = solidPaths(closedTargetFeatures.flatMap((feature) => featureToClipperPaths(feature)))
  const clipModelToTargets = (candidate: RouteObstacleCandidate): RouteObstacleCandidate => {
    // A model that is one of this route's own targets is left whole: its own
    // outline is in the union, so clipping it would erase it and drop it out of
    // the target-cut-at set (#179), where it still has to stand in another
    // target's way at levels it is not being cut (a 6 mm cutter came 1 mm from
    // a deeper model's wall that way). `cutAt` already keeps its own wall
    // reachable, which is the case this issue fixes for an enclosed model.
    if (candidate.carvable
      || targetFeatureIdSet.has(candidate.featureId)
      || targetOutlinePaths.length === 0) return candidate
    const paths = differenceClipperPaths(candidate.paths, targetOutlinePaths)
    return { ...candidate, paths, frame: clipperPathsFrame(paths) }
  }
  const allAdditiveObstacles: RouteObstacle[] = (obstacleCandidates?.solids ?? [])
    .filter((candidate) => targetsCanBlock || !targetFeatureIdSet.has(candidate.featureId))
    .map(clipModelToTargets)
    .filter(reachesRoute)
    .map((candidate) => ({
      paths: candidate.paths,
      minZ: candidate.minZ,
      maxZ: candidate.maxZ,
      holes: candidate.carvable ? obstacleHoles(candidate, nearbySubtracts) : [],
      ...(targetFeatureIdSet.has(candidate.featureId) ? { cutAt: targetCutAt.get(candidate.featureId) } : {}),
    }))

  /**
   * Clamps are obstacles in the same sense the retained features are, and they
   * join the same set so every clearance already derived here applies to them
   * unchanged — `tool.radius` for the contour guide, `trochoidalGuideOffset` for
   * an orbit guide, `tool.radius + radialLeave` for the lead and entry domain.
   * Deriving a separate clamp clearance is exactly the mistake #458 is about: a
   * keep-out sized for one strategy silently becomes wrong under another.
   *
   * A clamp stands on the table, so it blocks every level below its required
   * clearance and none above it.
   */
  const clampObstacles: RouteObstacle[] = clampKeepOuts(project, { expansion: 0 })
    .map((keepOut) => ({
      paths: solidPaths(keepOut.paths),
      minZ: Number.NEGATIVE_INFINITY,
      maxZ: keepOut.requiredZ,
      holes: [],
    }))
  const allObstacles: RouteObstacle[] = [...allAdditiveObstacles, ...clampObstacles]

  function maskForZ(
    cache: Map<string, ReturnType<typeof buildMaskFromClipperPaths>>,
    obstacles: RouteObstacle[],
    z: number,
  ) {
    const key = z.toFixed(9)
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const activePaths = obstacles
      .filter((obstacle) => obstacleBlocksAt(obstacle, z))
      .flatMap((obstacle) => obstacleMaterialAbove(obstacle, z))
    let mask: ReturnType<typeof buildMaskFromClipperPaths> = null
    if (activePaths.length > 0) {
      // `jtRound`, as the lead and entry domain use: the cutter centre must stay
      // a radius off a convex corner, and no further. A mitre pushed a sharp
      // corner out to twice that, so a neighbour's wall path passing a glyph's
      // tip was cut short where the cutter fits — 24 of the 90 routes on a
      // nested letter sheet lost a span per level, silently (issue #914).
      mask = buildMaskFromClipperPaths(offsetPaths(
        activePaths,
        tool.radius * DEFAULT_CLIPPER_SCALE,
        project.meta.units,
        ClipperLib.JoinType.jtRound,
      ))
    }
    cache.set(key, mask)
    return mask
  }

  const obstacleMaskCache = new Map<string, ReturnType<typeof buildMaskFromClipperPaths>>()
  const obstacleMaskForZ = (z: number) => maskForZ(obstacleMaskCache, allObstacles, z)

  /**
   * Clamps only. An INSIDE route has no obstacle set — the retained features an
   * outside route steers around are the cavity walls it is cutting — so it takes
   * this rather than `obstacleMaskForZ`, which would newly steer it around
   * geometry it is meant to reach.
   */
  const clampMaskCache = new Map<string, ReturnType<typeof buildMaskFromClipperPaths>>()
  const clampMaskForZ = (z: number) => maskForZ(clampMaskCache, clampObstacles, z)

  /**
   * Say when other parts, not clamps, cut an outside route's wall path short
   * (issue #914). Before it a part nested where the cutter could not reach was
   * skipped with no word at all. A clamp names itself (`clampBlockedCut`), so
   * a blocked span is checked again against the parts alone — only where a
   * clamp stands at that level, and only until the route has warned once.
   */
  const partMaskCache = new Map<string, ReturnType<typeof buildMaskFromClipperPaths>>()
  const clampFrames = clampObstacles.map((clamp) => ({ clamp, frame: clipperPathsFrame(clamp.paths) }))
  /** Could a clamp standing in `minZ..maxZ` reach a guide in `loops`, `clearance` away? */
  function clampNear(loops: Point[][], minZ: number, maxZ: number, clearance: number): boolean {
    const guide = pointsFrame(loops)
    if (guide === null) return false
    const reach = growFrame(guide, clearance + tool.diameter)
    return clampFrames.some(({ clamp, frame }) => clamp.maxZ >= minZ && clamp.minZ <= maxZ
      && (frame === null || framesOverlap(frame, reach)))
  }
  function warnPartsBlockingRoute(name: string): ((z: number, fragment: ClosedGuideFragment) => void) | undefined {
    if (allAdditiveObstacles.length === 0) return undefined
    let warned = false
    return (z, fragment) => {
      if (warned) return
      // With no clamp near the span at this level the mask that blocked it
      // held parts alone, and the split already answered the question.
      if (clampNear([fragment.points], z, z, tool.radius)) {
        const partMask = maskForZ(partMaskCache, allAdditiveObstacles, z)
        if (!partMask || !guideFragmentsBlockedBy([fragment], partMask.paths)) return
      }
      warned = true
      appendUniqueWarning(warnings, { code: 'edgeRouteBlockedByParts', params: { name } })
    }
  }

  /**
   * The same warning for a trochoidal guide, which is fragmented over its whole
   * span at once. `guideObstacles` is the set the guide is fragmented by; it is
   * the parts alone unless a clamp stands in the span.
   */
  function warnPartsBlockingGuide(
    contours: Point[][],
    topZ: number,
    bottomZ: number,
    guideObstacles: ClipperPath[],
    name: string,
  ): void {
    if (allAdditiveObstacles.length === 0) return
    const fragments: ClosedGuideFragment[] = contours.map((points) => ({ points, closed: true }))
    const minZ = Math.min(topZ, bottomZ)
    const maxZ = Math.max(topZ, bottomZ)
    const parts = clampNear(contours, minZ, maxZ, trochoidalGuideOffset)
      ? obstaclePathsForSpan(allAdditiveObstacles, topZ, bottomZ, trochoidalGuideOffset)
      : guideObstacles
    if (guideFragmentsBlockedBy(fragments, parts)) {
      appendUniqueWarning(warnings, { code: 'edgeRouteBlockedByParts', params: { name } })
    }
  }

  /**
   * Other retained features standing anywhere in this Z span, grown by
   * `clearance`. Serves both the trochoidal guide, which must keep a whole
   * orbit off them, and the XY lead's outside domain, which must keep the arc
   * off them — hence the caller-supplied clearance rather than a fixed one.
   */
  function obstaclePathsForSpan(
    obstacles: RouteObstacle[],
    topZ: number,
    bottomZ: number,
    clearance: number,
  ): ClipperPath[] {
    // Every consumer asks about one span with one set of targets cut through
    // it, so the deepest level answers whether a target is cut or standing.
    const minZ = Math.min(topZ, bottomZ)
    const activePaths = obstacles
      .filter((obstacle) => obstacleBlocksAt(obstacle, minZ))
      .flatMap((obstacle) => obstacleMaterialAbove(obstacle, minZ))
    return unionPaths(offsetPaths(
      activePaths,
      clearance * DEFAULT_CLIPPER_SCALE,
      project.meta.units,
      ClipperLib.JoinType.jtRound,
    ))
  }

  const retainedObstaclePathsForSpan = (topZ: number, bottomZ: number, clearance: number) =>
    obstaclePathsForSpan(allObstacles, topZ, bottomZ, clearance)

  /**
   * Name each clamp that actually shortens this route's guide.
   *
   * `clearance` is the distance from the guide to the far edge of the cutter —
   * `tool.radius` for a contour, `trochoidalGuideOffset` for an orbit — so the
   * warning is decided against the same footprint the fragmentation used, and
   * a clamp that merely stands nearby stays quiet.
   */
  function warnClampsBlockingGuide(contours: Point[][], bottomZ: number, clearance: number): void {
    if (clampObstacles.length === 0) return
    const fragments: ClosedGuideFragment[] = contours.map((points) => ({ points, closed: true }))
    appendClampBlockedWarnings(
      warnings,
      clampKeepOuts(project, { z: bottomZ, expansion: clearance })
        .filter((keepOut) => guideFragmentsBlockedBy(fragments, keepOut.paths)),
    )
  }

  /** Clamps only, for the inside route — see {@link clampMaskForZ}. */
  const clampPathsForSpan = (topZ: number, bottomZ: number, clearance: number) =>
    obstaclePathsForSpan(clampObstacles, topZ, bottomZ, clearance)

  /** Lead options for this route, or undefined when this pass carries no lead. */
  function wallLeadOptions(domain: () => EntryClearanceRegion[]): XyLeadOptions | undefined {
    if (!carriesWallLead) return undefined
    if (rampOnCutPath) {
      // The ramp and the lead want opposite things here: #695 staged the lead
      // in open, domain-validated air off the wall, while a kerf-bound ramp
      // must stay on the wall path. Keeping the lead would put the descent
      // back in the uncut stock beside the profile, which is the #1084 defect.
      // Omit it and say so rather than silently ignoring the request.
      if (operation.xyLeadStrategy === 'arc') {
        appendUniqueWarning(warnings, { code: 'xyLeadNoViablePath' })
      }
      return undefined
    }
    return resolveXyLeadOptions(
      operation,
      tool.diameter,
      domain(),
      regionMask !== null,
      (warning) => appendUniqueWarning(warnings, warning),
    )
  }

  /**
   * Cut the loops that can take it as one continuous ramp each (issue #1612),
   * to full depth one after the other, and return the loops still to be cut in
   * levels. Every other entry choice gets all of its loops back.
   *
   * A loop qualifies only if no region, clamp or part interrupts it at any of
   * `levels`. What stands in the way at one depth stands in it at every depth
   * below, so the levels answer for the sloped laps between them too.
   */
  function cutContinuousRamps(
    contours: Point[][],
    topZ: number,
    levels: number[],
    obstaclesAtZ: (z: number) => RegionMask | null,
  ): Point[][] {
    const bottomZ = levels[levels.length - 1]
    const startZ = Math.min(safeZ, topZ)
    if (entryStrategy !== 'continuous_ramp' || restDomain || !(startZ > bottomZ)) return contours

    const isWhole = (loop: Point[]): boolean => {
      const guide: ClosedGuideFragment = { points: loop, closed: true }
      return !guideWasShortened(guide, resolveRegionDomainCurve(loop, true, regionMask, 0))
        && levels.every((z) => !guideWasShortened(
          guide, splitGuideFragmentsOutside([guide], obstaclesAtZ(z)?.paths ?? []),
        ))
    }
    // A loop that lies outside the regions is not cut at all.
    const wanted = contours.filter((loop) => resolveRegionDomainCurve(loop, true, regionMask, 0).length > 0)
    const inLevels = new Set(wanted.filter((loop) => !isWhole(loop)))
    if (inLevels.size > 0) appendUniqueWarning(warnings, { code: 'edgeContinuousRampInterrupted' })

    const remaining = wanted.filter((loop) => !inLevels.has(loop))
    while (remaining.length > 0) {
      const loop = takeNearest(remaining, (points) => points, currentPosition)
      const laps = planContinuousRamp(startLoopNearest(loop, currentPosition), {
        topZ: startZ,
        bottomZ,
        stepdown: operation.stepdown,
        rampAngle: operationRampAngle(operation),
        cutFeed: operation.feed,
        plungeFeed: operation.plungeFeed,
      }, Math.max(MAX_ENTRY_DESCENT_MOVES, loop.length * (levels.length + 1)))
      if (!laps) {
        inLevels.add(loop)
        appendUniqueWarning(warnings, { code: 'entryStrategyFallback', params: { requested: 'continuous_ramp', fallback: 'ramp' } })
        continue
      }
      pushRapidAndPlunge(moves, retractToSafe(moves, currentPosition, safeZ), laps.descent[0].from, safeZ)
      appendAll(moves, laps.descent)
      appendAll(moves, toClosedCutMoves(laps.flatLap, bottomZ))
      // Lifted at once: the next cut starts higher up, where a link at depth would cut stock.
      currentPosition = retractToSafe(moves, moves[moves.length - 1].to, safeZ)
    }
    return wanted.filter((loop) => inLevels.has(loop))
  }

  if (operation.kind === 'edge_route_inside') {
    const resolved = resolveInsideEdgeRegions(project, operation)
    appendAll(warnings, resolved.warnings)
    const insideInset = isTrochoidal ? trochoidalGuideOffset : tool.radius + radialLeave

    for (const band of resolved.bands) {
      const bandBottom = resolveBandBottomZ(band, operation)
      // Only a band cut downward has a bottom for the overcut to deepen (#834).
      const effectiveBottom = bandBottom !== null && band.bottomZ < band.topZ
        ? overcutBottomZ(band.bottomZ, bandBottom, overcut, STOCK_BOTTOM_Z)
        : bandBottom
      if (effectiveBottom === null) {
        warnings.push({ code: 'edgeBandNoCutDepth', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
        continue
      }

      const insetRegions = band.regions.flatMap((region) => buildInsetRegions(region, insideInset, project.meta.units))
      // An inside route shares the pocket's domain: the tool-centre region the
      // contour was inset from. The arc sweeps into the cavity, which is the
      // material this route is removing.
      const bandLeadOptions = wallLeadOptions(() => insetRegions)
      // The band's own inset regions ARE the lead and entry domain, and they can
      // run past the targets when a non-target subtract folds in (#526), so the
      // tab keep-out is framed by them rather than by the targets.
      const bandTabKeepOutAtZ = tabKeepOutWithin(pointsFrame(insetRegions.map((region) => region.outer)))
      const insideLeadForLevel = (z: number): XyLeadContext | undefined => beginXyLeadLevel(
        bandLeadOptions && withKeepOut(bandLeadOptions, bandTabKeepOutAtZ(z)),
        (warning) => appendUniqueWarning(warnings, warning),
        wallLeadDepartsAlongAnArc,
      )
      // The Z entry (issue #708) takes the SAME domain as the lead, for the
      // same reason: the cavity is where the cutter may be without touching a
      // surface that stays. `cutSide: 'internal'` matches the pocket's, so a
      // climb helix turns the same way it does there.
      //
      // Trochoidal roughing is excluded because it already has an entry: it
      // helixes in away from the wall and reaches the wall by widening orbits.
      // Its inset here is the guide offset, not the tool-centre path, so this
      // domain would not describe its cutter anyway.
      //
      // A rough ramp follows the cut path, which is this domain's own boundary.
      // It needs no `WALL_PATH_TOUCH_TOLERANCE`: the path is that same Clipper
      // result, not a second one, and region and clamp cuts interpolate on it.
      const bandEntryPolicy = isTrochoidal
        ? undefined
        : createEntryPolicy(
          operation,
          tool.diameter,
          insetRegions,
          (warning) => appendUniqueWarning(warnings, warning),
          'internal',
        )
      const insideEntryForLevel = (z: number): EntryPolicy | undefined =>
        bandEntryPolicy && withEntryKeepOut(bandEntryPolicy, bandTabKeepOutAtZ(z))
      const rawContours = buildOuterContours(insetRegions)
      if (rawContours.length === 0) {
        warnings.push({ code: 'edgeNoInsideContour', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
        continue
      }

      const contours = applyContourDirection(rawContours, direction)
      warnClampsBlockingGuide(contours, effectiveBottom, isTrochoidal ? trochoidalGuideOffset : tool.radius)
      const levels =
        operation.pass === 'finish'
          ? [effectiveBottom]
          : generateStepLevels(band.topZ, effectiveBottom, operation.stepdown)

      if (reliefStepdown !== null) {
        // An inside route follows only the outer boundary of each region — it
        // never travels around an island — so only boundary corners are offered.
        // The wall path is the tool-centre offset, which for trochoidal roughing
        // is not the guide the orbits were built from.
        const clearedRegions = radialLeave > 0
          ? band.regions.flatMap((region) => buildInsetRegions(region, radialLeave, project.meta.units))
          : band.regions
        reliefSpans.push({
          clearedLoops: clearedRegions
            .map((region) => region.outer)
            .filter((points) => points.length >= 3)
            .map((points) => ({ points, clearedInside: true })),
          wallLoops: isTrochoidal
            ? buildOuterContours(band.regions.flatMap((region) => buildInsetRegions(region, reliefWallOffset, project.meta.units)))
            : rawContours,
          topZ: band.topZ,
          bottomZ: effectiveBottom,
        })
      }

      if (isTrochoidal) {
        const safeRegions = prepareSafetyRegions(band.regions.flatMap((region) => buildInsetRegions(
          region,
          tool.radius + radialLeave,
          project.meta.units,
        )))
        // The orbit centre has to keep a whole cut width off a clamp, and the
        // link moves between orbits have to keep the cutter off it. Same two
        // clearances the outside route already uses for a retained wall.
        const clampGuidePaths = clampPathsForSpan(band.topZ, effectiveBottom, trochoidalGuideOffset)
        const clampCutterPaths = clampPathsForSpan(band.topZ, effectiveBottom, tool.radius + radialLeave)
        currentPosition = appendTrochoidalContoursAtLevels(
          moves,
          currentPosition,
          contours,
          levels,
          band.topZ,
          safeZ,
          operation,
          tool.diameter,
          insideOrbitDirection,
          warnings,
          (from, to, z) => segmentInsideSafeRegions(from, to, safeRegions)
            && segmentOutsideForbiddenPaths(from, to, clampCutterPaths)
            && segmentOutsideForbiddenPaths(
              from,
              to,
              tabCutterPathsAtZ(trochoidalTabs, z, trochoidalTabCutterClearance, project.meta.units),
            ),
          trochoidalBudget,
          createTrochoidalFragmentPlanner(
            trochoidalTabs,
            clampGuidePaths,
            trochoidalTabGuideClearance,
            tool.diameter,
            project.meta.units,
            operation,
            warnings,
            regionMask,
            trochoidalRegionIncludeClearance,
            trochoidalRegionExcludeClearance,
          ),
        )
        if (hasFatalTrochoidalWarning(warnings)) break
      } else {
        // Fragment the band contours through the region mask. Both offsets are 0:
        // the band contours are already tool-centre paths, so a region bounds them
        // directly and the cut sweeps a tool radius past the line, as a pocket's
        // does. Offsetting either polarity would break include/exclude tiling.
        const levelContours = cutContinuousRamps(contours, band.topZ, levels, clampMaskForZ)
        const regionFragments = levelContours.flatMap((c) =>
          resolveRegionDomainCurve(c, true, regionMask, 0))

        for (const z of levels) {
          const levelLead = insideLeadForLevel(z)
          const entry = insideEntryForLevel(z)
          const levelEntry = restDomain ? withEntryStartZ(entry, safeZ) : entry
          // Clamps are the one obstacle an inside route has: everything else it
          // could hit is the cavity wall it is cutting. Resolved per level
          // because a clamp stops constraining a level once the cut is above it.
          const allowed = splitGuideFragmentsOutside(regionFragments, clampMaskForZ(z)?.paths ?? [])
          const fragments = restDomain?.curves(z, allowed) ?? allowed
          // Every contour an inside route cuts is a wall of the cavity, so
          // the lead context goes straight in — the same call the pocket's
          // own wall block makes, through the same function. Every argument
          // between the position and the entry policy is the default this
          // call already relied on, spelled out only to reach the later ones.
          const cutLoops = (target: ToolpathMove[], loops: Point[][], from: ToolpathPoint | null) => cutClosedContours(
            target, loops, z, safeZ, maxLinkDistance, from,
            restDomain !== undefined && levelEntry !== undefined,
            'conventional', undefined, levelEntry, undefined, false, levelLead, rampOnCutPath,
          )
          const cutSpan: WallSpanCutter = (target, { points, closed }, from) => closed
            ? cutLoops(target, [points], from)
            : cutOpenWallSpan(
              target, points, z, from, safeZ, levelLead,
              rampOnCutPath ? withEntryRampPath(levelEntry, { points, closed: false }) : levelEntry,
            )
          const level: WallLevel = {
            areas: () => wallAreas(fragments, cutSpan, tool.radius),
            cut(from, selected) {
              const spans = fragments.filter((_, index) => !selected || selected.has(index))
              const loops = spans.filter(({ closed }) => closed).map(({ points }) => points)
              const open = spans.filter(({ closed }) => !closed)
              let position = loops.length > 0 ? cutLoops(moves, loops, from) : from
              while (open.length > 0) {
                const next = takeNearest(open, ({ points }) => points.slice(0, 1), position)
                position = cutSpan(moves, next, position)
              }
              return position
            },
          }
          if (restDomain) restLevels.push(level)
          else currentPosition = level.cut(currentPosition)
        }
      }
    }
    currentPosition = cutWallLevels(restLevels, currentPosition, true)

    if (isTrochoidal && hasFatalTrochoidalWarning(warnings)) {
      return { operationId: operation.id, moves: [], warnings, bounds: null }
    }

    currentPosition = retractToSafe(moves, currentPosition, safeZ)

    if (reliefStepdown !== null) {
      appendEdgeCornerRelief(
        moves,
        warnings,
        reliefSpans,
        operation,
        tool.radius,
        project.meta.units,
        reliefStepdown,
        safeZ,
        project.tabs,
        radialLeave,
      )
    }

    let bounds: ToolpathBounds | null = null
    for (const move of moves) {
      bounds = updateBounds(bounds, move.from)
      bounds = updateBounds(bounds, move.to)
    }

    return {
      operationId: operation.id,
      moves,
      warnings,
      bounds,
    }
  }

  const routableTargets = closedTargetFeatures
    .map((feature) => {
      const effectiveBottom = resolveEffectiveBottom(feature, project, operation)
      if (effectiveBottom === null) {
        warnings.push({ code: 'edgeFeatureNoCutDepth', params: { name: feature.name } })
        return null
      }

      const span = resolveFeatureZSpan(project, feature)
      return {
        feature,
        contourPaths: featureToClipperPaths(feature),
        topZ: span.top,
        bottomZ: effectiveBottom,
      }
    })
    .filter((entry): entry is { feature: SketchFeature; contourPaths: ClipperPath[]; topZ: number; bottomZ: number } => entry !== null)

  if (routableTargets.length === 0) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...warnings, { code: 'edgeRouteNoValidTargets' }],
      bounds: null,
    }
  }

  const outsideJoinType = operation.roundOutsideCorners
    ? ClipperLib.JoinType.jtRound
    : ClipperLib.JoinType.jtMiter

  function resolveContourPaths(paths: ClipperPath[]): Point[][] {
    const offset = offsetPaths(paths, offsetDistance * DEFAULT_CLIPPER_SCALE, project.meta.units, outsideJoinType)
    return offset.map((entry) => fromClipperPath(entry)).filter((points) => points.length >= 3)
  }

  /**
   * Everything an OUTSIDE route's cutter centre must stay out of around
   * `targetPaths`: the wall it follows and every other retained feature
   * standing in this Z span, each grown to tool-centre distance.
   *
   * `jtRound` on purpose: an arc or a helix has to clear a convex corner of the
   * part on the diagonal, which a mitre would let it cut.
   *
   * `wall` is returned apart because it alone frames the domain (issue #909).
   */
  function outsideKeepOutLoops(
    targetPaths: ClipperPath[],
    topZ: number,
    bottomZ: number,
  ): { wall: Point[][], all: Point[][] } {
    const wall = unionPaths(offsetPaths(
      targetPaths,
      Math.max(0, tool.radius + radialLeave - WALL_PATH_TOUCH_TOLERANCE) * DEFAULT_CLIPPER_SCALE,
      project.meta.units,
      ClipperLib.JoinType.jtRound,
    )).map((path) => fromClipperPath(path))
    const obstacles = retainedObstaclePathsForSpan(topZ, bottomZ, tool.radius + radialLeave)
      .map((path) => fromClipperPath(path))
    return { wall, all: [...wall, ...obstacles] }
  }

  /**
   * The tool-centre-safe domain outside `targetPaths`, built at most ONCE and
   * only if something asks for it.
   *
   * An outside route has no cavity to sweep into: the safe side is open air,
   * bounded only by what must survive. So the domain is built the other way up
   * — the complement of the keep-out loops, inside a box that exists only to
   * bound the containment test. The XY lead and the Z entry share it because
   * they are asking the same question of the same space; each also has its own
   * reason to decline first, and a plunging route with no lead must not pay a
   * Clipper offset and union for an answer nobody reads.
   *
   * The box is set by the wall alone, never by the obstacles (issue #909). Boxing
   * every keep-out loop made one part's domain span the whole sheet once it was
   * nested, and the helix placement search, which grids that box, then both
   * paid for every other part and shifted with them. Framed by its own wall, a
   * route's leads and entries do not depend on anything outside its frame.
   */
  function outsideDomain(
    targetPaths: ClipperPath[],
    topZ: number,
    bottomZ: number,
  ): () => EntryClearanceRegion[] {
    let cached: EntryClearanceRegion[] | null = null
    return () => {
      if (cached) return cached
      const loops = outsideKeepOutLoops(targetPaths, topZ, bottomZ)
      cached = domainOutsideLoops(loops.all, tool.diameter * OUTSIDE_DOMAIN_REACH_DIAMETERS, loops.wall)
      return cached
    }
  }

  /**
   * The Z entry policy for an outside route (issue #708).
   *
   * `cutSide: 'external'` is the case `entry.ts` already models — the helix
   * turns the other way round a boss than it does inside a pocket, which is
   * what keeps a climb cut climbing. Trochoidal roughing is excluded: it has
   * its own helical entry, and its guide is offset differently from the
   * tool-centre path this domain is built for.
   */
  function outsideEntryPolicy(domain: () => EntryClearanceRegion[]): EntryPolicy | undefined {
    if (isTrochoidal || !wantsRampedEntry(operation)) return undefined
    return createEntryPolicy(
      operation,
      tool.diameter,
      domain(),
      (warning) => appendUniqueWarning(warnings, warning),
      'external',
    )
  }

  const outsideLeadForLevel = (options: XyLeadOptions | undefined) => (z: number): XyLeadContext | undefined =>
    beginXyLeadLevel(
      options && withKeepOut(options, outsideTabKeepOutAtZ(z)),
      (warning) => appendUniqueWarning(warnings, warning),
      wallLeadDepartsAlongAnArc,
    )

  const outsideEntryForLevel = (policy: EntryPolicy | undefined) => (z: number): EntryPolicy | undefined =>
    policy && withEntryKeepOut(policy, outsideTabKeepOutAtZ(z))

  const shouldAttemptCombinedOutside = operation.kind === 'edge_route_outside' && routableTargets.length > 1
  if (shouldAttemptCombinedOutside) {
    // One outline per run of levels that cut the same targets (issue #179).
    // Targets that share a depth span make a single run, cut as they always were.
    for (const run of edgeLevelRuns(routableTargets, operation.pass, operation.stepdown)) {
      const combinedPaths = unionPaths(run.targets.flatMap((target) => target.contourPaths))
      const rawContours = resolveContourPaths(combinedPaths)

      if (rawContours.length === 0) {
        appendUniqueWarning(warnings, { code: 'edgeNoCombinedContour' })
      } else {
        const contours = applyContourDirection(rawContours, outsideDirection)
        warnClampsBlockingGuide(
          contours, run.bottomZ, isTrochoidal ? trochoidalGuideOffset : tool.radius,
        )
        const levels = run.levels

        if (reliefStepdown !== null) {
          reliefSpans.push({
            clearedLoops: outsideClearedLoops(combinedPaths, radialLeave, project.meta.units),
            wallLoops: outsideWallLoops(combinedPaths, reliefWallOffset, project.meta.units, outsideJoinType),
            topZ: run.topZ,
            bottomZ: run.bottomZ,
          })
        }

        if (isTrochoidal) {
          const retainedWall = offsetPaths(
            combinedPaths,
            (tool.radius + radialLeave) * DEFAULT_CLIPPER_SCALE,
            project.meta.units,
            ClipperLib.JoinType.jtRound,
          )
          const obstacles = retainedObstaclePathsForSpan(
            run.topZ,
            run.bottomZ,
            tool.radius + radialLeave,
          )
          const guideObstacles = retainedObstaclePathsForSpan(
            run.topZ,
            run.bottomZ,
            trochoidalGuideOffset,
          )
          warnPartsBlockingGuide(
            contours, run.topZ, run.bottomZ, guideObstacles,
            run.targets.map((target) => target.feature.name).join(', '),
          )
          currentPosition = appendTrochoidalContoursAtLevels(
            moves,
            currentPosition,
            contours,
            levels,
            run.topZ,
            safeZ,
            operation,
            tool.diameter,
            outsideOrbitDirection,
            warnings,
            (from, to, z) => segmentOutsideForbiddenPaths(from, to, retainedWall)
              && segmentOutsideObstaclePaths(from, to, obstacles)
              && segmentOutsideForbiddenPaths(
                from,
                to,
                tabCutterPathsAtZ(trochoidalTabs, z, trochoidalTabCutterClearance, project.meta.units),
              ),
            trochoidalBudget,
            createTrochoidalFragmentPlanner(
              trochoidalTabs,
              guideObstacles,
              trochoidalTabGuideClearance,
              tool.diameter,
              project.meta.units,
              operation,
              warnings,
              regionMask,
              trochoidalRegionIncludeClearance,
              trochoidalRegionExcludeClearance,
            ),
          )
        } else {
          const combinedDomain = outsideDomain(
            combinedPaths, run.topZ, run.bottomZ,
          )
          const levelContours = cutContinuousRamps(contours, run.topZ, levels, obstacleMaskForZ)
          const wallLevels = fragmentedContourLevels(
            moves, levelContours, contours, levels, safeZ, tool.diameter,
            regionMask, obstacleMaskForZ,
            outsideLeadForLevel(wallLeadOptions(combinedDomain)),
            outsideEntryForLevel(outsideEntryPolicy(combinedDomain)),
            warnPartsBlockingRoute(run.targets.map((target) => target.feature.name).join(', ')),
            rampOnCutPath,
            restDomain,
          )
          if (restDomain) appendAll(restLevels, [...wallLevels])
          else currentPosition = cutWallLevels(wallLevels, currentPosition, false)
        }
      }
      if (isTrochoidal && hasFatalTrochoidalWarning(warnings)) break
    }
  }

  currentPosition = cutWallLevels(restLevels.splice(0), currentPosition, true)

  if (moves.length === 0 && !(isTrochoidal && hasFatalTrochoidalWarning(warnings))) {
    // The combined attempt above can register a relief span and still emit no
    // moves (every contour masked out, say). Per-target generation replaces it
    // rather than adding a second span over the same corners.
    reliefSpans.length = 0
    for (const target of routableTargets) {
      const rawContours = resolveContourPaths(target.contourPaths)
      if (rawContours.length === 0) {
        warnings.push({ code: 'edgeNoContourForFeature', params: { name: target.feature.name } })
        continue
      }

      const contours = applyContourDirection(rawContours, outsideDirection)
      warnClampsBlockingGuide(contours, target.bottomZ, isTrochoidal ? trochoidalGuideOffset : tool.radius)
      const levels =
        operation.pass === 'finish'
          ? [target.bottomZ]
          : generateStepLevels(target.topZ, target.bottomZ, operation.stepdown)

      if (reliefStepdown !== null) {
        reliefSpans.push({
          clearedLoops: outsideClearedLoops(target.contourPaths, radialLeave, project.meta.units),
          wallLoops: outsideWallLoops(target.contourPaths, reliefWallOffset, project.meta.units, outsideJoinType),
          topZ: target.topZ,
          bottomZ: target.bottomZ,
        })
      }

      if (isTrochoidal) {
        const retainedWall = offsetPaths(
          target.contourPaths,
          (tool.radius + radialLeave) * DEFAULT_CLIPPER_SCALE,
          project.meta.units,
          ClipperLib.JoinType.jtRound,
        )
        const obstacles = retainedObstaclePathsForSpan(
          target.topZ,
          target.bottomZ,
          tool.radius + radialLeave,
        )
        const guideObstacles = retainedObstaclePathsForSpan(
          target.topZ,
          target.bottomZ,
          trochoidalGuideOffset,
        )
        warnPartsBlockingGuide(contours, target.topZ, target.bottomZ, guideObstacles, target.feature.name)
        currentPosition = appendTrochoidalContoursAtLevels(
          moves,
          currentPosition,
          contours,
          levels,
          target.topZ,
          safeZ,
          operation,
          tool.diameter,
          outsideOrbitDirection,
          warnings,
          (from, to, z) => segmentOutsideForbiddenPaths(from, to, retainedWall)
            && segmentOutsideObstaclePaths(from, to, obstacles)
            && segmentOutsideForbiddenPaths(
              from,
              to,
              tabCutterPathsAtZ(trochoidalTabs, z, trochoidalTabCutterClearance, project.meta.units),
            ),
          trochoidalBudget,
          createTrochoidalFragmentPlanner(
            trochoidalTabs,
            guideObstacles,
            trochoidalTabGuideClearance,
            tool.diameter,
            project.meta.units,
            operation,
            warnings,
            regionMask,
            trochoidalRegionIncludeClearance,
            trochoidalRegionExcludeClearance,
          ),
        )
        if (hasFatalTrochoidalWarning(warnings)) break
      } else {
        const targetDomain = outsideDomain(target.contourPaths, target.topZ, target.bottomZ)
        const levelContours = cutContinuousRamps(contours, target.topZ, levels, obstacleMaskForZ)
        const wallLevels = fragmentedContourLevels(
          moves, levelContours, contours, levels, safeZ, tool.diameter,
          regionMask, obstacleMaskForZ,
          outsideLeadForLevel(wallLeadOptions(targetDomain)),
          outsideEntryForLevel(outsideEntryPolicy(targetDomain)),
          warnPartsBlockingRoute(target.feature.name),
          rampOnCutPath,
          restDomain,
        )
        if (restDomain) appendAll(restLevels, [...wallLevels])
        else currentPosition = cutWallLevels(wallLevels, currentPosition, false)
      }
    }
    currentPosition = cutWallLevels(restLevels, currentPosition, true)
  }

  if (isTrochoidal && hasFatalTrochoidalWarning(warnings)) {
    return { operationId: operation.id, moves: [], warnings, bounds: null }
  }

  currentPosition = retractToSafe(moves, currentPosition, safeZ)

  if (reliefStepdown !== null) {
    appendEdgeCornerRelief(
      moves,
      warnings,
      reliefSpans,
      operation,
      tool.radius,
      project.meta.units,
      reliefStepdown,
      safeZ,
      project.tabs,
      radialLeave,
    )
  }

  let bounds: ToolpathBounds | null = null
  for (const move of moves) {
    bounds = updateBounds(bounds, move.from)
    bounds = updateBounds(bounds, move.to)
  }

  return {
    operationId: operation.id,
    moves,
    warnings,
    bounds,
  }
}
