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

import type { Operation, OperationTarget, Point, Project, SketchFeature } from '../../types/project'
import { getEffectiveStockProfile } from '../../types/project'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { expandFeatureGeometry } from '../../text'
import { DEFAULT_CLIPPER_SCALE, flattenProfile, fromClipperPath, normalizeWinding, resolveFeatureZSpan, toClipperPath } from './geometry'
import { wrappedConeScale, type FlatBottomAround } from './flatBottomVCarveAround'
import { flatBottomFloor, scaleAcross, scaleAroundPaths, type FlatBottomWall } from './flatBottomVCarveGeometry'
import { differenceClipperPaths, featureFootprintPaths, intersectClipperPaths, unionClipperPaths } from './modelProtection'
import { executeDifference, polyTreeToRegions } from './pocket'
import { resolvePocketRegions } from './resolver'
import { protectedMaterialPaths, protectedMaterialSections, solidFootprint, type SolidFootprint, type SurfaceSolidFeature } from './surface'
import type { ClipperPath, ResolvedPocketRegion, ResolvedPocketResult } from './types'
import type { ToolpathWarning } from './warningCodes'

const GRID = 1 / DEFAULT_CLIPPER_SCALE

interface Outline {
  feature: SketchFeature
  paths: ClipperPath[]
}

export interface FlatBottomTargetWall extends FlatBottomWall {
  id: string
  name: string
  selectable: boolean
}

export interface FlatBottomWallSection {
  topZ: number
  floorZ: number
  opening: ClipperPath[]
  regions: ResolvedPocketRegion[]
  walls: FlatBottomTargetWall[]
}

export interface FlatBottomTarget extends FlatBottomWallSection {
  wallSections: FlatBottomWallSection[]
  regionFeatures: SketchFeature[]
  clearance: { kind: 'pocket'; resolved: ResolvedPocketResult } | {
    kind: 'surface'
    paths: ClipperPath[]
    supportFeatureIds: string[]
  }
}

type FlatBottomTargetResult = { target: FlatBottomTarget } | { warning: ToolpathWarning }

export function pathsForRegions(regions: readonly ResolvedPocketRegion[]): ClipperPath[] {
  return regions.flatMap(({ outer, islands }) => [
    toClipperPath(normalizeWinding(outer, false)),
    ...islands.map((island) => toClipperPath(normalizeWinding(island, true))),
  ])
}

export function regionsForPaths(paths: ClipperPath[]): ResolvedPocketRegion[] {
  return polyTreeToRegions(executeDifference(paths, []), [], [])
}

function sameContour(paths: ClipperPath[], path: ClipperPath): boolean {
  return paths.length === 1 && differenceClipperPaths([path], paths).length === 0
    && differenceClipperPaths(paths, [path]).length === 0
}

function contourId(path: ClipperPath): string {
  // Do not bind an exclusion to the array index of a Clipper output contour.
  // The same contour can start at a different vertex after a neighboring edit.
  const ids = path.map(({ X, Y }) => `${X},${Y}`).sort()
  return `contour:${ids.join(';')}`
}

/** Prisms in project order, as Surface Clean folds them into standing material. */
function solidsForOutlines(project: Project, outlines: readonly Outline[]): {
  adds: SurfaceSolidFeature[]
  subtracts: SolidFootprint[]
} {
  const solids = outlines.map(({ feature }, order) => {
    const span = resolveFeatureZSpan(project, feature)
    return { feature, top: span.max, span, order }
  })
  return {
    adds: solids.filter(({ feature }) => feature.operation === 'add'),
    subtracts: solids.filter(({ feature }) => feature.operation === 'subtract' && feature.kind !== 'stl').map(solidFootprint),
  }
}

/**
 * The edges of the selected raised material at every height above the floor.
 * Imported letters keep their holes as separate subtracts that cannot be
 * selected with the raised outline, so the hole edges come from the material
 * and not from the selection (issue #1537).
 */
function raisedContours(
  project: Project,
  outlines: readonly Outline[],
  selectedIds: ReadonlySet<string>,
  floorZ: number,
): ClipperPath[] {
  const { adds, subtracts } = solidsForOutlines(project, outlines)
  const raised = adds.filter(({ feature, top }) => selectedIds.has(feature.id) && top > floorZ + GRID)
  return protectedMaterialSections(raised, subtracts, floorZ).sections.flat()
    .map((path) => toClipperPath(normalizeWinding(fromClipperPath(path), false)))
}

function resolvedWall(
  points: Point[],
  outlines: Outline[],
  selectedIds: ReadonlySet<string>,
  raisedEdges: readonly ClipperPath[],
  explicitDefault: boolean,
  excludedIds: ReadonlySet<string>,
): FlatBottomTargetWall {
  const path = toClipperPath(normalizeWinding(points, false))
  const outline = outlines.find((candidate) => sameContour(candidate.paths, path))
  const id = outline?.feature.id ?? contourId(path)
  const selectable = explicitDefault || selectedIds.has(id) || raisedEdges.some((edge) => sameContour([edge], path))
  return {
    id,
    name: outline?.feature.name ?? '',
    bevel: selectable && !excludedIds.has(id),
    selectable,
    points,
  }
}

function pocketWallSections(
  resolved: ResolvedPocketResult,
  topZ: number,
  floorZ: number,
  makeWall: (loop: Point[]) => FlatBottomTargetWall,
): { opening: ClipperPath[]; wallSections: FlatBottomWallSection[] } {
  const levels = [...new Set([topZ, floorZ, ...resolved.bands.flatMap((band) => [band.topZ, band.bottomZ])])]
    .sort((a, b) => b - a)
  const bands = resolved.bands.map((band) => ({ ...band, paths: pathsForRegions(band.regions) }))
  const walls = new Map<string, { topZ: number; section: FlatBottomWallSection; wall: FlatBottomTargetWall }>()
  let common: ClipperPath[] | undefined
  for (let i = 1; i < levels.length; i += 1) {
    const top = levels[i - 1]
    const floor = levels[i]
    const middle = (top + floor) / 2
    const active = unionClipperPaths(bands
      .filter((band) => band.topZ >= middle && band.bottomZ <= middle)
      .flatMap((band) => band.paths))
    // Every finish must be reachable from above. Intersect each new level
    // with the higher openings, but retain contours that stop at a shelf.
    common = common === undefined ? active : intersectClipperPaths(common, active)
    if (common.length === 0) break
    const regions = regionsForPaths(common)
    const section = { topZ: top, floorZ: floor, opening: common, regions, walls: [] }
    for (const { outer, islands } of regions) {
      for (const points of [outer, ...islands]) {
        const key = contourId(toClipperPath(points))
        const previous = walls.get(key)
        const wall = previous ? { ...previous.wall, points } : makeWall(points)
        walls.set(key, { topZ: previous?.topZ ?? top, section, wall })
      }
    }
  }
  const sectionsBySpan = new Map<string, FlatBottomWallSection>()
  for (const { topZ, section, wall } of walls.values()) {
    const key = `${topZ}:${section.floorZ}`
    const group = sectionsBySpan.get(key) ?? { ...section, topZ, walls: [] }
    group.walls.push(wall)
    sectionsBySpan.set(key, group)
  }
  return { opening: common ?? [], wallSections: [...sectionsBySpan.values()] }
}

function openSurfaceOpening(
  project: Project,
  outlines: Outline[],
  raised: ClipperPath[],
  selectedIds: ReadonlySet<string>,
  raisedBase: number,
  topZ: number,
  stockTop: number,
): { opening: ClipperPath[]; floorZ: number; paths: ClipperPath[]; supportFeatureIds: string[] } | null {
  const stock = getEffectiveStockProfile(project.stock)
  const stockPaths = [toClipperPath(normalizeWinding(flattenProfile(stock).points, false))]
  const supports = outlines.filter(({ feature, paths }) => {
    if (feature.operation !== 'add' || selectedIds.has(feature.id)) return false
    const { max } = resolveFeatureZSpan(project, feature)
    return max >= raisedBase - GRID && max <= topZ + GRID
      && differenceClipperPaths(raised, paths).length === 0
  })
  const smallest = supports.find(({ paths }) => (
    supports.every((other) => differenceClipperPaths(paths, other.paths).length === 0)
  ))
  if (supports.length > 0 && !smallest) return null
  const support = smallest ? resolveFeatureZSpan(project, smallest.feature) : { min: 0, max: stockTop }
  // Proud text ends at the surface it stands on. Text with a rim flush
  // with the face acquires its relief by clearing down to its modeled base.
  const floorZ = support.max < topZ - GRID ? support.max : raisedBase
  if (floorZ < support.min - GRID || floorZ < raisedBase - GRID
    || floorZ > project.stock.thickness + GRID) return null
  const surface = smallest ? intersectClipperPaths(stockPaths, smallest.paths) : stockPaths
  if (differenceClipperPaths(raised, surface).length > 0) return null

  // Use the material Surface Clean protects, so the plan opens exactly the
  // letter holes that the clearance cuts (issue #1537).
  const supportIds = new Set(supports.map(({ feature }) => feature.id))
  const { adds, subtracts } = solidsForOutlines(project, outlines)
  const protectedPaths = [
    ...protectedMaterialPaths(
      adds.filter(({ feature, top }) => top > floorZ + GRID && !supportIds.has(feature.id)), subtracts, floorZ,
    ),
    ...outlines.filter(({ feature }) => feature.operation === 'model'
      && resolveFeatureZSpan(project, feature).max > floorZ + GRID).flatMap(({ paths }) => paths),
  ]
  return {
    opening: differenceClipperPaths(surface, protectedPaths),
    floorZ,
    paths: surface,
    supportFeatureIds: supports.map(({ feature }) => feature.id),
  }
}

export function flatBottomEnclosingPockets(
  project: Project,
  target: OperationTarget,
): SketchFeature[] {
  if (target.source !== 'features') return []
  const ids = new Set(target.featureIds)
  const features = resolvedProjectFeatures(project)
  const selected = features.filter((feature) => ids.has(feature.id) && feature.operation !== 'region')
  if (selected.length === 0 || !selected.every((feature) => feature.operation === 'add')) return []
  const raised = unionClipperPaths(selected.flatMap((feature) => expandFeatureGeometry(feature)
    .filter((part) => part.operation === 'add').flatMap(featureFootprintPaths)))
  if (raised.length === 0) return []
  return features.filter((feature) => !ids.has(feature.id) && feature.operation === 'subtract'
    && differenceClipperPaths(raised, featureFootprintPaths(feature)).length === 0)
}

export function flatBottomTarget(
  project: Project,
  root: Operation,
  around?: FlatBottomAround,
): FlatBottomTargetResult {
  const settings = root.flatBottomVCarve
  const invalid = (): FlatBottomTargetResult => ({ warning: { code: 'flatBottomTargetUnavailable' } })
  if (!settings || root.target.source !== 'features') return invalid()

  const features = resolvedProjectFeatures(project)
  const selection = new Set(root.target.featureIds)
  const regionFeatures = features.filter((feature) => feature.operation === 'region' && selection.has(feature.id))
  const selected = features.filter((feature) => feature.operation !== 'region' && selection.has(feature.id))
  if (selected.length === 0 || selected.length + regionFeatures.length !== selection.size) return invalid()
  const raised = selected.every((feature) => feature.operation === 'add')
  if (!raised && !selected.every((feature) => feature.operation === 'subtract' || feature.operation === 'line')) return invalid()
  const selectedParts = new Set(selected.flatMap((feature) => expandFeatureGeometry(feature).map(({ id }) => id)))
  const outlines = features.flatMap((feature) => expandFeatureGeometry(feature, false)).flatMap((feature): Outline[] => {
    const paths = featureFootprintPaths(feature)
    return paths.length ? [{ feature, paths }] : []
  })
  const raisedPaths = raised
    ? unionClipperPaths(outlines.filter(({ feature }) => selectedParts.has(feature.id) && feature.operation === 'add')
      .flatMap(({ paths }) => paths))
    : []
  if (raised && raisedPaths.length === 0) return invalid()

  const enclosing = raised ? flatBottomEnclosingPockets(project, root.target) : []
  const enclosingOwner = settings.enclosingPocketId
    ? enclosing.find(({ id }) => id === settings.enclosingPocketId)
    : enclosing.length === 1 ? enclosing[0] : undefined
  if (!enclosingOwner && (enclosing.length > 1 || settings.enclosingPocketId)) {
    return { warning: { code: 'flatBottomAmbiguousPocket' } }
  }
  const supported = enclosingOwner ? [enclosingOwner] : selected
  const spans = supported.map((feature) => resolveFeatureZSpan(project, feature))
  const topZ = spans[0].max
  const commonFloor = spans[0].min
  if (spans.some(({ max, min }) => !Number.isFinite(max) || !Number.isFinite(min)
    || Math.abs(topZ - max) > GRID || Math.abs(commonFloor - min) > GRID)) return invalid()

  let opening: ClipperPath[]
  let floorZ = commonFloor
  let clearance: FlatBottomTarget['clearance']
  let wallSections: FlatBottomWallSection[]
  const excluded = new Set(settings.excludedWallIds ?? [])
  let raisedEdges: ClipperPath[] = []
  const makeWall = (loop: Point[]) => resolvedWall(loop, outlines, selectedParts, raisedEdges, !raised, excluded)
  if (raised && !enclosingOwner) {
    if (around && !around.surface) return invalid()
    const stockTop = around?.surface?.topZ ?? project.stock.thickness
    const surface = openSurfaceOpening(project, outlines, raisedPaths, selectedParts, commonFloor, topZ, stockTop)
    if (!surface) return invalid()
    opening = surface.opening
    floorZ = surface.floorZ
    raisedEdges = raisedContours(project, outlines, selectedParts, floorZ)
    clearance = { kind: 'surface', paths: surface.paths, supportFeatureIds: surface.supportFeatureIds }
    const regions = regionsForPaths(opening)
    const walls = regions.flatMap(({ outer, islands }) => [makeWall(outer), ...islands.map(makeWall)])
    wallSections = [{ topZ, floorZ, opening, regions, walls }]
  } else {
    const targetIds = supported.map(({ id }) => id)
    // Children do not own separate subtracts. In particular, the finish's
    // raised-letter target must not remove its counters from clearance.
    const domainProject = {
      ...project,
      operations: project.operations.filter((pass) => pass.chainLink?.rootId !== root.id),
    }
    const resolved = resolvePocketRegions(domainProject, {
      ...root,
      kind: supported.some((feature) => feature.operation === 'line') ? 'v_carve_medial' : 'pocket',
      target: { source: 'features', featureIds: targetIds },
    })
    const bands = resolved.bands.flatMap((band) => {
      const top = Math.min(topZ, band.topZ)
      const bottom = Math.max(floorZ, band.bottomZ)
      return top - bottom > GRID ? [{ ...band, topZ: top, bottomZ: bottom }] : []
    })
    const warnings = resolved.warnings.filter(({ code, params }) => (
      code !== 'bandEmptySubject' || typeof params?.topZ !== 'number' || params.topZ > floorZ + GRID
    ))
    clearance = { kind: 'pocket', resolved: { ...resolved, bands, warnings } }
    if (raised) raisedEdges = raisedContours(project, outlines, selectedParts, floorZ)
    const pocket = pocketWallSections(clearance.resolved, topZ, floorZ, makeWall)
    opening = pocket.opening
    wallSections = pocket.wallSections
  }
  if (around && floorZ <= 0) return { warning: { code: 'aroundCutReachesCentreline', params: { operation: root.name } } }
  if (floorZ < 0 || topZ - floorZ <= GRID || wallSections.length === 0) return invalid()

  const regions = regionsForPaths(opening)
  const walls = wallSections.flatMap((section) => section.walls)
  if (raised && !walls.some((wall) => wall.selectable)) return invalid()
  return { target: { topZ, floorZ, opening, regions, walls, wallSections, regionFeatures, clearance } }
}

export function flatBottomFloorForSection(
  target: FlatBottomWallSection, width: number, slope: number, around?: FlatBottomAround,
): ClipperPath[] {
  if (width === 0 || !target.walls.some(({ bevel }) => bevel)) return target.opening
  // An inset from a selected counter must stay in that counter's connected
  // void. It does not reserve material beyond the opposite side of the letter.
  const byLoop = new Map(target.walls.map((wall) => [wall.points, wall]))
  return unionClipperPaths(target.regions.flatMap((region) => {
    const walls = [region.outer, ...region.islands].flatMap((loop) => {
      const wall = byLoop.get(loop)
      return wall ? [wall] : []
    })
    const paths = pathsForRegions([region])
    if (!around) return flatBottomFloor(paths, walls, width)
    const { axis, radius } = around
    const scale = wrappedConeScale(radius, target.topZ, target.floorZ, slope)
    const scaled = flatBottomFloor(scaleAroundPaths(paths, axis, scale),
      walls.map((wall) => ({ ...wall, points: wall.points.map((point) => scaleAcross(point, axis, scale)) })), width)
    return scaleAroundPaths(scaled, axis, 1 / scale)
  }))
}

export interface FlatBottomBevelReservation {
  topZ: number
  floorZ: number
  paths: ClipperPath[]
}

export function pocketWithBevelReservation(
  resolved: ResolvedPocketResult,
  reservations: FlatBottomBevelReservation[],
): ResolvedPocketResult {
  // Use Pocket's own bands, including upper cuts across a lower island.
  // Apply only the bevel reservation to each band.
  const bands = resolved.bands.flatMap((band) => {
    const reserved = unionClipperPaths(reservations
      .filter(({ topZ, floorZ }) => topZ > band.bottomZ + GRID && floorZ < band.topZ - GRID)
      .flatMap(({ paths }) => paths))
    if (reserved.length === 0) return [band]
    const remaining = differenceClipperPaths(pathsForRegions(band.regions), reserved)
    const regions = polyTreeToRegions(executeDifference(remaining, []), band.targetFeatureIds, band.islandFeatureIds)
    return regions.length > 0 ? [{ ...band, regions }] : []
  })
  return { ...resolved, bands }
}
