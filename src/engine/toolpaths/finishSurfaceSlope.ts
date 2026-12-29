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

import ClipperLib from 'clipper-lib'
import type { Operation, Point } from '../../types/project'
import { addOpenSubject, openPathsFromPolyTree } from '../clipperOpenPaths'
import { indexClipperPath, indexedEdgeBoundsOverlap, pointInIndexedPath, type IndexedClipperPath } from './clipperPathIndex'
import type { HeightMap } from './finishSurfaceParallel'
import { DEFAULT_CLIPPER_SCALE } from './geometry'
import { pointInClipperPaths, unionClipperPaths } from './modelProtection'
import { resolveRegionDomainCentre } from './regionDomain'
import type { ClipperPath, FinishRestArea } from './types'
import type { ToolpathWarning } from './warningCodes'

export interface SurfaceSlopeRange { min: number; max: number }

/** Missing bounds disable filtering; one missing bound means 0 or 90 degrees.
 * Do not coerce malformed saved values (including null) into unrestricted cuts. */
export function surfaceSlopeRange(operation: Operation): SurfaceSlopeRange | null | 'invalid' {
  if (operation.finishSlopeMin === undefined && operation.finishSlopeMax === undefined) return null
  const min = operation.finishSlopeMin === undefined ? 0 : operation.finishSlopeMin
  const max = operation.finishSlopeMax === undefined ? 90 : operation.finishSlopeMax
  return typeof min === 'number' && typeof max === 'number'
    && Number.isFinite(min) && Number.isFinite(max) && min >= 0 && max <= 90 && min <= max
    ? { min, max } : 'invalid'
}

// A checkerboard slope mask must not expand a bounded height map into millions
// of polygon objects. Refuse visibly rather than drop pieces of its domain.
const MAX_SLOPE_RECTANGLES = 50_000

/** CL-surface slope at cell centres. Use the larger one-sided derivative on
 * each axis so opposite slopes at a ridge cannot cancel into a false flat.
 * One-sided differences at the map perimeter are valid; a missing interior
 * neighbour is unknown, not a zero gradient. Boundaries have one-cell spatial
 * resolution; no cutter-radius dilation or inferred seam overlap is applied. */
export function buildSurfaceSlopeDomain(
  operation: Operation,
  heightMap: HeightMap,
  toolTipZAt: (x: number, y: number) => number,
  warnings: ToolpathWarning[],
): ClipperPath[] | null {
  const range = surfaceSlopeRange(operation)
  if (range === null) return null
  if (range === 'invalid') {
    warnings.push({ code: 'finishSlopeInvalid' })
    return []
  }
  const { width, height, cellSize, originX, originY } = heightMap
  const cl = new Float64Array(width * height).fill(NaN)
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const at = row * width + col
      if (Number.isFinite(heightMap.data[at])) {
        cl[at] = toolTipZAt(originX + (col + 0.5) * cellSize, originY + (row + 0.5) * cellSize)
      }
    }
  }
  const derivative = (at: number, position: number, size: number, stride: number): number => {
    if (size < 2 || !Number.isFinite(cl[at])) return NaN
    const left = position > 0 ? Math.abs(cl[at] - cl[at - stride]) / cellSize : 0
    const right = position + 1 < size ? Math.abs(cl[at + stride] - cl[at]) / cellSize : 0
    return Math.max(left, right)
  }
  const eligible = (col: number, row: number): boolean => {
    const at = row * width + col
    const dx = derivative(at, col, width, 1)
    const dy = derivative(at, row, height, width)
    const degrees = Math.atan(Math.hypot(dx, dy)) * 180 / Math.PI
    return Number.isFinite(degrees) && degrees >= range.min - 1e-8 && degrees <= range.max + 1e-8
  }
  const rectangles = gridAreaPaths(heightMap, (at) => eligible(at % width, Math.floor(at / width)), MAX_SLOPE_RECTANGLES)
  if (rectangles === null) {
    warnings.push({ code: 'finishSlopeTooComplex' })
    return []
  }
  if (rectangles.length === 0) warnings.push({ code: 'finishSlopeEmpty' })
  return rectangles
}

/** The marked cells of a height map as areas, or `null` past `mostRectangles`. */
export function gridAreaPaths(
  { width, height, cellSize, originX, originY }: HeightMap,
  marked: (cell: number) => boolean,
  mostRectangles = Infinity,
): ClipperPath[] | null {
  const rectangles: ClipperPath[] = []
  let previous = new Map<string, ClipperPath>()
  const sx = (col: number): number => Math.round((originX + col * cellSize) * DEFAULT_CLIPPER_SCALE)
  const sy = (row: number): number => Math.round((originY + row * cellSize) * DEFAULT_CLIPPER_SCALE)
  for (let row = 0; row < height; row += 1) {
    const next = new Map<string, ClipperPath>()
    for (let col = 0; col < width;) {
      if (!marked(row * width + col)) { col += 1; continue }
      const start = col
      while (col < width && marked(row * width + col)) col += 1
      const key = `${start}:${col}`
      const prior = previous.get(key)
      if (prior) {
        prior[2].Y = sy(row + 1)
        prior[3].Y = sy(row + 1)
        next.set(key, prior)
      } else {
        if (rectangles.length >= mostRectangles) return null
        const path = [
          { X: sx(start), Y: sy(row) }, { X: sx(col), Y: sy(row) },
          { X: sx(col), Y: sy(row + 1) }, { X: sx(start), Y: sy(row + 1) },
        ]
        rectangles.push(path)
        next.set(key, path)
      }
    }
    previous = next
  }
  return unionClipperPaths(rectangles)
}

/**
 * Where a finish may cut: the slope range, the spots of a Rest pass (#1588), or
 * both. `null` leaves it the whole surface.
 */
export function buildSurfaceCutLimit(
  operation: Operation,
  heightMap: HeightMap,
  toolTipZAt: (x: number, y: number) => number,
  warnings: ToolpathWarning[],
  rest: FinishRestArea | null,
): ClipperPath[] | null {
  const slope = buildSurfaceSlopeDomain(operation, heightMap, toolTipZAt, warnings)
  if (rest === null || slope?.length === 0) return slope
  if (slope === null) return rest.spots
  const limit = intersectSurfaceSlopeDomain(rest.spots, slope)
  if (limit.length === 0) warnings.push({ code: 'finishSlopeEmpty' })
  return limit
}

/** Where a Rest pass may move between its spots, out of everywhere its cutter may go. */
export function restLinkDomain(legal: ClipperPath[], rest: FinishRestArea): ClipperPath[] {
  return rest.links === null ? legal : intersectSurfaceSlopeDomain(legal, rest.links)
}

/** The slope mask is already in tool-centre space, so its inset is zero. */
export function intersectSurfaceSlopeDomain(domain: ClipperPath[], slope: ClipperPath[]): ClipperPath[] {
  if (slope.length === 0) return []
  return resolveRegionDomainCentre(domain, {
    paths: slope, hasIncludeRegions: true, excludePaths: [], boundaryPaths: slope,
    entries: [{ mode: 'include', paths: slope }], baseIncludesSubject: false,
    containsPoint: (point) => pointInClipperPaths(slope, point),
  }, 0)
}

interface IntegerBounds { minX: number; minY: number; maxX: number; maxY: number }

interface IndexedDomainPath {
  path: ClipperPath
  index: IndexedClipperPath
}

function boundsOverlap(a: IntegerBounds, b: IntegerBounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY
}

const toClipperPoint = (point: Point): { X: number; Y: number } =>
  ({ X: Math.round(point.x * DEFAULT_CLIPPER_SCALE), Y: Math.round(point.y * DEFAULT_CLIPPER_SCALE) })

export interface SurfaceDomainCheck {
  /** `pointInClipperPaths(paths, point)`, answered from the edge index. */
  containsPoint: (point: Point) => boolean
  /** The part of `linkInside` that does not depend on the endpoints: true when
   *  a segment whose endpoints are both inside stays inside. Lets a caller
   *  walking a polyline test each vertex once rather than once per edge. */
  segmentStaysInside: (from: Point, to: Point) => boolean
  /** Both endpoints inside and the segment never leaves the domain. */
  linkInside: (from: Point, to: Point) => boolean
}

/** Build the exact domain predicates once per generated operation (issue
 * #922). Every answer is the one the brute-force Clipper scan gave: the edge
 * index (`clipperPathIndex.ts`) only skips edges that cannot change it. Path
 * and edge bounds reject the common case without constructing Clipper state;
 * a link that can touch any boundary still uses an exact open-path difference. */
export function createSurfaceDomainCheck(paths: ClipperPath[]): SurfaceDomainCheck {
  const indexedPaths: IndexedDomainPath[] = paths.filter((path) => path.length >= 3)
    .map((path) => ({ path, index: indexClipperPath(path) }))

  // Even-odd over every path, as `pointInClipperPaths` counts it. Scanning all
  // paths rather than only those whose bounds meet a segment changes nothing:
  // Clipper answers 0 for a point outside a closed path's bounds.
  const containsPoint = (point: Point): boolean => {
    const { X, Y } = toClipperPoint(point)
    let inside = false
    for (const { index } of indexedPaths) {
      if (pointInIndexedPath(index, X, Y) !== 0) inside = !inside
    }
    return inside
  }

  const segmentStaysInside = (from: Point, to: Point): boolean => {
    const a = toClipperPoint(from)
    const b = toClipperPoint(to)
    if (a.X === b.X && a.Y === b.Y) return true
    const segmentBounds = {
      minX: Math.min(a.X, b.X), minY: Math.min(a.Y, b.Y),
      maxX: Math.max(a.X, b.X), maxY: Math.max(a.Y, b.Y),
    }
    const candidates: ClipperPath[] = []
    let mayCrossBoundary = false
    for (const { path, index } of indexedPaths) {
      if (!boundsOverlap(index, segmentBounds)) continue
      candidates.push(path)
      if (!mayCrossBoundary && indexedEdgeBoundsOverlap(
        index, segmentBounds.minX, segmentBounds.minY, segmentBounds.maxX, segmentBounds.maxY,
      )) {
        mayCrossBoundary = true
      }
    }
    if (!mayCrossBoundary) return true
    const clipper = new ClipperLib.Clipper()
    addOpenSubject(clipper, [a, b])
    clipper.AddPaths(candidates, ClipperLib.PolyType.ptClip, true)
    const tree = new ClipperLib.PolyTree()
    clipper.Execute(ClipperLib.ClipType.ctDifference, tree,
      ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftEvenOdd)
    return openPathsFromPolyTree(tree).length === 0
  }

  return {
    containsPoint,
    segmentStaysInside,
    linkInside: (from, to) => containsPoint(from) && containsPoint(to) && segmentStaysInside(from, to),
  }
}

/** The exact link predicate alone, for callers that only join separate points. */
export function createSurfaceDomainLinkCheck(paths: ClipperPath[]): (from: Point, to: Point) => boolean {
  return createSurfaceDomainCheck(paths).linkInside
}
