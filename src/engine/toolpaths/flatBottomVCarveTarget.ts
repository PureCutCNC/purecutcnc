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
import { DEFAULT_CLIPPER_SCALE, flattenProfile, normalizeWinding, resolveFeatureZSpan, toClipperPath } from './geometry'
import { flatBottomFloor, type FlatBottomWall } from './flatBottomVCarveGeometry'
import { differenceClipperPaths, featureFootprintPaths, intersectClipperPaths, unionClipperPaths } from './modelProtection'
import { executeDifference, polyTreeToRegions } from './pocket'
import { resolvePocketRegions } from './resolver'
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

export interface FlatBottomTarget {
  topZ: number
  floorZ: number
  opening: ClipperPath[]
  regions: ResolvedPocketRegion[]
  walls: FlatBottomTargetWall[]
  regionFeatures: SketchFeature[]
}

type FlatBottomTargetResult = { target: FlatBottomTarget } | { warning: ToolpathWarning }

function pathsForRegions(regions: readonly ResolvedPocketRegion[]): ClipperPath[] {
  return regions.flatMap(({ outer, islands }) => [
    toClipperPath(normalizeWinding(outer, false)),
    ...islands.map((island) => toClipperPath(normalizeWinding(island, true))),
  ])
}

export function regionsForPaths(paths: ClipperPath[]): ResolvedPocketRegion[] {
  return polyTreeToRegions(executeDifference(paths, []), [], [])
}

function matchesContour(outline: Outline, path: ClipperPath): boolean {
  if (outline.paths.length !== 1) return false
  return differenceClipperPaths([path], outline.paths).length === 0
    && differenceClipperPaths(outline.paths, [path]).length === 0
}

function contourId(path: ClipperPath): string {
  // Do not bind an exclusion to the array index of a Clipper output contour.
  // The same contour can start at a different vertex after a neighboring edit.
  const ids = path.map(({ X, Y }) => `${X},${Y}`).sort()
  return `contour:${ids.join(';')}`
}

function resolvedWall(
  points: Point[],
  outlines: Outline[],
  selectedIds: ReadonlySet<string>,
  explicitDefault: boolean,
  excludedIds: ReadonlySet<string>,
): FlatBottomTargetWall {
  const path = toClipperPath(normalizeWinding(points, false))
  const outline = outlines.find((candidate) => matchesContour(candidate, path))
  const id = outline?.feature.id ?? contourId(path)
  const selectable = explicitDefault || selectedIds.has(id)
  return {
    id,
    name: outline?.feature.name ?? '',
    bevel: selectable && !excludedIds.has(id),
    selectable,
    points,
  }
}

function pocketOpening(
  resolved: ResolvedPocketResult,
  topZ: number,
  floorZ: number,
): ClipperPath[] {
  const spans = resolved.bands.filter((band) => band.topZ > floorZ + GRID && band.bottomZ < topZ - GRID)
  const levels = [...new Set([topZ, floorZ, ...spans.flatMap(({ topZ, bottomZ }) => [topZ, bottomZ])])]
    .filter((z) => z <= topZ && z >= floorZ)
    .sort((a, b) => b - a)
  let common: ClipperPath[] | undefined
  for (let i = 1; i < levels.length; i += 1) {
    const middle = (levels[i - 1] + levels[i]) / 2
    const active = unionClipperPaths(spans
      .filter((band) => band.topZ >= middle && band.bottomZ <= middle)
      .flatMap((band) => pathsForRegions(band.regions)))
    common = common === undefined ? active : intersectClipperPaths(common, active)
    if (common.length === 0) return []
  }
  return common ?? []
}

function openSurfaceOpening(
  project: Project,
  outlines: Outline[],
  raised: ClipperPath[],
  selectedIds: ReadonlySet<string>,
  raisedBase: number,
  topZ: number,
): { opening: ClipperPath[]; floorZ: number } | null {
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
  const support = smallest ? resolveFeatureZSpan(project, smallest.feature) : { min: 0, max: project.stock.thickness }
  // Proud text ends at the surface it stands on. Text with a rim flush
  // with the face acquires its relief by clearing down to its modeled base.
  const floorZ = support.max < topZ - GRID ? support.max : raisedBase
  if (floorZ < support.min - GRID || floorZ < raisedBase - GRID
    || floorZ > project.stock.thickness + GRID) return null
  const surface = smallest ? intersectClipperPaths(stockPaths, smallest.paths) : stockPaths
  if (differenceClipperPaths(raised, surface).length > 0) return null

  let protectedPaths: ClipperPath[] = []
  for (const { feature, paths } of outlines) {
    const span = resolveFeatureZSpan(project, feature)
    if (supports.some((candidate) => candidate.feature.id === feature.id)) continue
    if ((feature.operation === 'add' || feature.operation === 'model')
      && span.max > floorZ + GRID) {
      protectedPaths = unionClipperPaths([...protectedPaths, ...paths])
    } else if (feature.operation === 'subtract' && selectedIds.has(feature.id)
      && span.max >= topZ - GRID && span.min <= floorZ + GRID) {
      // A raised letter's counters are real openings in its protected material.
      protectedPaths = differenceClipperPaths(protectedPaths, paths)
    }
  }
  return { opening: differenceClipperPaths(surface, protectedPaths), floorZ }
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
  if (raised && !enclosingOwner) {
    const surface = openSurfaceOpening(project, outlines, raisedPaths, selectedParts, commonFloor, topZ)
    if (!surface) return invalid()
    opening = surface.opening
    floorZ = surface.floorZ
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
    opening = pocketOpening(resolved, topZ, floorZ)
  }
  if (floorZ < 0 || topZ - floorZ <= GRID || opening.length === 0) return invalid()

  const regions = regionsForPaths(opening)
  const excluded = new Set(settings.excludedWallIds ?? [])
  const walls = regions.flatMap(({ outer, islands }) => [outer, ...islands]).map((loop) => (
    resolvedWall(loop, outlines, selectedParts, !raised, excluded)
  ))
  if (raised && !walls.some((wall) => selectedParts.has(wall.id))) return invalid()
  return { target: { topZ, floorZ, opening, regions, walls, regionFeatures } }
}

export function flatBottomFloorForTarget(target: FlatBottomTarget, width: number): ClipperPath[] {
  // An inset from a selected counter must stay in that counter's connected
  // void. It does not reserve material beyond the opposite side of the letter.
  const byLoop = new Map(target.walls.map((wall) => [wall.points, wall]))
  return unionClipperPaths(target.regions.flatMap((region) => {
    const walls = [region.outer, ...region.islands].flatMap((loop) => {
      const wall = byLoop.get(loop)
      return wall ? [wall] : []
    })
    return flatBottomFloor(pathsForRegions([region]), walls, width)
  }))
}

export function floorPocketRegions(
  project: Project,
  root: Operation,
  target: FlatBottomTarget,
  floor: ClipperPath[],
): ResolvedPocketResult {
  return {
    operationId: root.id,
    units: project.meta.units,
    warnings: [],
    bands: [{
      topZ: target.topZ,
      bottomZ: target.floorZ,
      targetFeatureIds: root.target.source === 'features' ? root.target.featureIds : [],
      islandFeatureIds: [],
      regions: regionsForPaths(floor),
    }],
  }
}
