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

import type { SketchFeature } from '../../types/project'
import { convertLength, type Units } from '../../utils/units'
import type { STLTransformedData } from '../csg'
import type { ClipperPath } from './types'
import type { ToolpathWarning } from './warningCodes'
import { appendAll } from './appendAll'
import { appendUniqueWarning } from './warningDedup'
import {
  DEFAULT_CLIPPER_SCALE,
  flattenProfile,
  normalizeWinding,
  toClipperPath,
} from './geometry'
import { simplifyClosedRing } from './arcReconstruction'
import { getMeshSliceIndex, sliceMeshAtZDetailed } from './meshSlicing'
import { differenceClipperPaths, offsetClipperPaths, unionClipperPaths, unionClipperPathsEvenOdd } from './modelProtection'
import { rasterOutlinePaths } from './rasterOutline'
import { significantSilhouettePaths } from './silhouette'

type Vec3 = { x: number; y: number; z: number }

export interface ModelSection {
  paths: ClipperPath[]
  /** Greatest contour deviation introduced by decimation. */
  deviation: number
  /** Unclosed chains at the requested section, if any. */
  openChainCount: number
}

/** Imported-model data needed to protect 2.5D clearing at individual Z levels. */
export interface ImportedModelSection {
  featureId: string
  geometry: STLTransformedData | null
  silhouettePaths: ClipperPath[]
  decimationTolerance: number
  units?: Units
}

/**
 * One top-down model-section pass. Consumers that need the raw section as
 * well as its cumulative keep-out share the same mesh slice rather than
 * resolving it twice.
 */
export interface CumulativeModelKeepOutPlan {
  keepOutsByLevel: ReadonlyMap<number, ClipperPath[]>
  sectionsByLevel: ReadonlyMap<number, ReadonlyMap<string, ModelSection>>
  /**
   * Every slab undercut the keep-outs took in, as added: grown past the true
   * shadow. Empty for a model without one. A consumer that measures a band
   * from an outline of its own widens that outline by these, or the growth
   * comes out of the band.
   */
  undercutPaths: ClipperPath[]
}

const EMPTY_MODEL_SECTION: ModelSection = {
  paths: [],
  deviation: 0,
  openChainCount: 0,
}

/** Mesh-slice decimation bound shared by model-protection consumers (issue #1378). */
const SLICE_DECIMATION_TOLERANCE_FRACTION = 0.01
const MIN_SLICE_DECIMATION_TOLERANCE_MM = 0.002
const MAX_SLICE_DECIMATION_TOLERANCE_MM = 0.02

export function sliceDecimationTolerance(toolRadius: number, units: Units = 'mm'): number {
  const minTolerance = convertLength(MIN_SLICE_DECIMATION_TOLERANCE_MM, 'mm', units)
  const maxTolerance = convertLength(MAX_SLICE_DECIMATION_TOLERANCE_MM, 'mm', units)
  if (!Number.isFinite(toolRadius) || toolRadius <= 0) {
    return minTolerance
  }
  return Math.min(
    maxTolerance,
    Math.max(minTolerance, toolRadius * SLICE_DECIMATION_TOLERANCE_FRACTION),
  )
}

/**
 * Converts a model silhouette into a Clipper keep-out. A model without an
 * imported silhouette retains the legacy sketch-profile fallback.
 */
export function modelSilhouetteClipperPaths(modelFeature: SketchFeature): ClipperPath[] {
  if (modelFeature.kind === 'stl' && modelFeature.stl?.silhouettePaths?.length) {
    return significantSilhouettePaths(modelFeature.stl.silhouettePaths)
      .map((path) => toClipperPath(normalizeWinding(path, true), DEFAULT_CLIPPER_SCALE))
  }

  const modelProfile = flattenProfile(modelFeature.sketch.profile)
  return [toClipperPath(modelProfile.points)]
}

/**
 * Resolves the closed part of one transformed model section.  A sample just
 * above the requested level avoids horizontal triangle degeneracies while
 * retaining the section's true Z semantics. Open chains deliberately remain
 * separate from closed paths so callers can fall back to the whole silhouette
 * only when no usable cross-section exists (issue #781).
 */
export function resolveClosedModelSection(
  model: STLTransformedData,
  z: number,
  decimationTolerance: number,
): ModelSection {
  const index = getMeshSliceIndex(model)
  const sampleEpsilon = Math.max(Math.abs(index.maxZ - index.minZ) * 1e-6, 1e-6)
  const withinModel = z <= index.maxZ - sampleEpsilon && z >= index.minZ - sampleEpsilon
  if (!withinModel) return EMPTY_MODEL_SECTION

  const sampleZ = Math.min(
    index.maxZ - sampleEpsilon,
    Math.max(index.minZ + sampleEpsilon, z + sampleEpsilon),
  )
  const slice = sliceMeshAtZDetailed(index, sampleZ)
  let deviation = 0
  const paths = slice.polygons
    .filter((polygon) => polygon.length >= 3)
    .map((polygon) => {
      const simplified = simplifyClosedRing(polygon.map(([x, y]) => ({ x, y })), decimationTolerance)
      if (simplified.deviation > deviation) deviation = simplified.deviation
      return toClipperPath(normalizeWinding(simplified.points, false), DEFAULT_CLIPPER_SCALE)
    })

  return {
    paths: unionClipperPathsEvenOdd(paths),
    deviation,
    openChainCount: slice.openChainCount,
  }
}

/**
 * Returns one imported-model section at a machining level. Only an unresolved
 * open slice uses the conservative whole silhouette.
 */
function modelPathsAtLevel(
  modelSections: readonly ImportedModelSection[],
  z: number,
  warnings: ToolpathWarning[],
  sectionsByFeatureId?: Map<string, ModelSection>,
  growByDeviation = false,
): ClipperPath[] {
  return modelSections.flatMap(({ featureId, geometry, silhouettePaths, decimationTolerance }) => {
    // `modelSilhouetteClipperPaths` normalizes outlines clockwise for direct
    // offsetting. The cumulative union keeps outer rings counter-clockwise;
    // mixing those orientations cancels a repeated fallback silhouette under
    // Clipper's non-zero fill rule.
    const cumulativeSilhouettePaths = silhouettePaths.map((path) => [...path].reverse())
    if (!geometry) {
      if (silhouettePaths.length > 0) {
        appendUniqueWarning(warnings, { code: 'surface3dLoadFailed' })
      }
      return cumulativeSilhouettePaths
    }

    const section = resolveClosedModelSection(geometry, z, decimationTolerance)
    sectionsByFeatureId?.set(featureId, section)
    if (section.paths.length > 0) {
      // The simplified ring lies within `deviation` of the exact one on either
      // side; grown by it, it contains the exact section (issue #1307).
      return growByDeviation && section.deviation > 0
        ? offsetClipperPaths(section.paths, section.deviation)
        : section.paths
    }
    if (section.openChainCount > 0) {
      if (silhouettePaths.length > 0) {
        appendUniqueWarning(warnings, { code: 'surface3dOpenMesh' })
      }
      return cumulativeSilhouettePaths
    }
    return []
  })
}

/** Least margin in mm for {@link modelSlabUndercutPaths}, when sections are not decimated. */
const MIN_UNDERCUT_MARGIN_MM = 0.001
/**
 * Floor in integer Clipper units for {@link modelSlabUndercutPaths}. Converting
 * `MIN_UNDERCUT_MARGIN_MM` to inches falls below a single Clipper grid unit at
 * `DEFAULT_CLIPPER_SCALE`, where the keep-out grow and `-margin / 2` opening
 * round to zero and leave phantom 1-unit undercut rings on vertical/tapered walls
 * (issue #1378).
 */
const MIN_UNDERCUT_CLIPPER_UNITS = 4
/** Most raster cells one slab may use; past it the cells grow to fit. */
const MAX_UNDERCUT_RASTER_CELLS = 16_000_000

/**
 * The two rasters a slab marks, reused by the slabs of one keep-out plan: a
 * slab of a large model rasterises up to {@link MAX_UNDERCUT_RASTER_CELLS}
 * cells, and allocating two of them per slab per model is mostly garbage
 * collection. The plan owns it, so it is released with the plan rather than
 * held for the life of the worker.
 */
export interface UndercutRasterScratch {
  buffers: { marked: Uint8Array; covered: Uint8Array } | null
}

/** Two zeroed rasters of `cells` cells from `scratch`, grown when too small. */
function rasterBuffers(scratch: UndercutRasterScratch, cells: number): { marked: Uint8Array; covered: Uint8Array } {
  const held = scratch.buffers
  if (!held || held.marked.length < cells) {
    const buffers = { marked: new Uint8Array(cells), covered: new Uint8Array(cells) }
    scratch.buffers = buffers
    return buffers
  }
  held.marked.fill(0, 0, cells)
  held.covered.fill(0, 0, cells)
  return held
}

const modelPlanBounds = new WeakMap<STLTransformedData, { minX: number; minY: number; maxX: number; maxY: number }>()

function planBounds(model: STLTransformedData): { minX: number; minY: number; maxX: number; maxY: number } {
  let bounds = modelPlanBounds.get(model)
  if (!bounds) {
    bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
    const { positions } = model
    for (let i = 0; i < positions.length; i += 3) {
      if (positions[i] < bounds.minX) bounds.minX = positions[i]
      if (positions[i] > bounds.maxX) bounds.maxX = positions[i]
      if (positions[i + 1] < bounds.minY) bounds.minY = positions[i + 1]
      if (positions[i + 1] > bounds.maxY) bounds.maxY = positions[i + 1]
    }
    modelPlanBounds.set(model, bounds)
  }
  return bounds
}

/**
 * What a slab of the model adds to `keepOut` (issue #1292): the plan shadow of
 * the model's material strictly above `zLow` and up to `zHigh`, where it lies
 * beyond the keep-out — an undercut lip — grown outward by `margin`.
 *
 * The sections at the two levels bound only material that crosses a level; a
 * lip lying wholly between them is in neither, yet a flat endmill at `zLow`
 * would pass under it and cut it away. A column of material that starts and
 * ends inside the slab is bounded by triangles inside it, so their projection
 * covers it whatever the mesh's winding or closure.
 *
 * The shadow is rasterised conservatively at half of `margin` per cell — every
 * cell a clipped triangle touches — so a slab of a large mesh is not a union of
 * thousands of triangles. A cell whose centre the keep-out already holds lies
 * within a third of `margin` of it and is skipped: everything within `margin`
 * of the keep-out is discarded below anyway. What is left is opened by half the
 * margin, which drops slivers thinner than the sections place their own outline
 * to, then grown by one and a half, so it stays outside the true shadow. Where
 * the model has no undercut nothing is left and the keep-out is unchanged.
 */
export function modelSlabUndercutPaths(
  model: STLTransformedData,
  zLow: number,
  zHigh: number,
  keepOut: ClipperPath[],
  decimationTolerance: number,
  scratch: UndercutRasterScratch = { buffers: null },
  units: Units = 'mm',
): ClipperPath[] {
  const index = getMeshSliceIndex(model)
  const epsilon = Math.max(Math.abs(index.maxZ - index.minZ) * 1e-6, 1e-6)
  const low = zLow + epsilon
  const high = Math.min(zHigh, index.maxZ)
  if (!(high > low)) return []
  const minMargin = Math.max(
    convertLength(MIN_UNDERCUT_MARGIN_MM, 'mm', units),
    MIN_UNDERCUT_CLIPPER_UNITS / DEFAULT_CLIPPER_SCALE,
  )
  let margin = Math.max(minMargin, decimationTolerance)
  const bounds = planBounds(model)
  const spanX = bounds.maxX - bounds.minX
  const spanY = bounds.maxY - bounds.minY
  let cell = margin / 2
  if (((spanX / cell) + 2) * ((spanY / cell) + 2) > MAX_UNDERCUT_RASTER_CELLS) {
    cell = Math.sqrt(((spanX + 2 * cell) * (spanY + 2 * cell)) / MAX_UNDERCUT_RASTER_CELLS)
    // Keep the half-margin cell invariant when the cell cap coarsens the grid;
    // otherwise boundary cells exceed `margin` and survive subtraction and
    // opening as phantom staircase rings (issue #1378).
    margin = Math.max(margin, cell * 2)
  }
  const originX = bounds.minX - cell
  const originY = bounds.minY - cell
  const cols = Math.ceil(spanX / cell) + 3
  const rows = Math.ceil(spanY / cell) + 3
  const scale = DEFAULT_CLIPPER_SCALE

  // The keep-out's cells (centre inside, non-zero), skipped only while a cell
  // is small enough to lie within `margin` of it.
  const { marked, covered: coveredBuffer } = rasterBuffers(scratch, cols * rows)
  const covered = cell * Math.SQRT1_2 < margin
    ? rasterCellCentres(keepOut, originX, originY, cell, cols, rows, coveredBuffer)
    : null
  // The first and last marked column of each row, so the scan below reads only
  // the span a row uses rather than every cell of a raster that may hold 16 million.
  const rowFirst = new Int32Array(rows).fill(cols)
  const rowLast = new Int32Array(rows).fill(-1)
  let any = false
  for (const triangle of index.triangles) {
    if (triangle.maxZ <= low || triangle.minZ >= high) continue
    let polygon = [triangle.p0, triangle.p1, triangle.p2]
    if (triangle.minZ < low) polygon = clipPolygonAtZ(polygon, low, true)
    if (triangle.maxZ > high) polygon = clipPolygonAtZ(polygon, high, false)
    if (polygon.length < 3) continue
    if (markConvexPolygon(polygon, originX, originY, cell, cols, rows, marked, covered, rowFirst, rowLast)) any = true
  }
  if (!any) return []

  // The outline of the marked cells, traced along their edges (the same
  // region as a union of one rectangle per cell, without the polygon sweep),
  // then the staircase of cell edges straightened within half the margin: the
  // growth below keeps the result outside the true shadow all the same.
  const outline = rasterOutlinePaths({ marked, cols, rows, rowFirst, rowLast }, { originX, originY, cell, scale })
  const shadow = smoothRings(outline, margin / 2)
  const outside = keepOut.length > 0 ? differenceClipperPaths(shadow, offsetClipperPaths(keepOut, margin)) : shadow
  if (outside.length === 0) return []
  const opened = offsetClipperPaths(outside, -margin / 2)
  return opened.length > 0 ? offsetClipperPaths(opened, margin * 1.5) : []
}

/** Each ring simplified within `tolerance` (model units), its winding kept. */
function smoothRings(paths: ClipperPath[], tolerance: number): ClipperPath[] {
  const scale = DEFAULT_CLIPPER_SCALE
  return paths.flatMap((path) => {
    const ring = simplifyClosedRing(path.map(({ X, Y }) => ({ x: X / scale, y: Y / scale })), tolerance).points
    return ring.length >= 3 ? [ring.map(({ x, y }) => ({ X: Math.round(x * scale), Y: Math.round(y * scale) }))] : []
  })
}

/** Per cell, 1 when its centre is inside `paths` (Clipper units, non-zero). */
function rasterCellCentres(
  paths: ClipperPath[], originX: number, originY: number, cell: number, cols: number, rows: number,
  inside: Uint8Array,
): Uint8Array {
  const scale = DEFAULT_CLIPPER_SCALE
  const crossings: Array<Array<[number, number]>> = Array.from({ length: rows }, () => [])
  for (const path of paths) {
    for (let i = 0, j = path.length - 1; i < path.length; j = i, i += 1) {
      const ay = path[j].Y / scale, by = path[i].Y / scale
      if (ay === by) continue
      const ax = path[j].X / scale, bx = path[i].X / scale
      const direction = by > ay ? 1 : -1
      const first = Math.max(0, Math.ceil((Math.min(ay, by) - originY) / cell - 0.5))
      const last = Math.min(rows - 1, Math.ceil((Math.max(ay, by) - originY) / cell - 0.5) - 1)
      for (let row = first; row <= last; row += 1) {
        const y = originY + (row + 0.5) * cell
        crossings[row].push([ax + (bx - ax) * (y - ay) / (by - ay), direction])
      }
    }
  }
  for (let row = 0; row < rows; row += 1) {
    const list = crossings[row].sort((p, q) => p[0] - q[0])
    let winding = 0
    for (let k = 0; k < list.length - 1; k += 1) {
      winding += list[k][1]
      if (winding === 0) continue
      const from = Math.max(0, Math.ceil((list[k][0] - originX) / cell - 0.5))
      const to = Math.min(cols - 1, Math.ceil((list[k + 1][0] - originX) / cell - 0.5) - 1)
      if (to >= from) inside.fill(1, row * cols + from, row * cols + to + 1)
    }
  }
  return inside
}

/**
 * Mark every cell a convex `polygon` touches, but those `covered` holds.
 * Whether any cell was marked.
 */
function markConvexPolygon(
  polygon: Vec3[], originX: number, originY: number, cell: number, cols: number, rows: number,
  marked: Uint8Array, covered: Uint8Array | null, rowFirst: Int32Array, rowLast: Int32Array,
): boolean {
  let minY = Infinity, maxY = -Infinity
  for (const point of polygon) {
    if (point.y < minY) minY = point.y
    if (point.y > maxY) maxY = point.y
  }
  const firstRow = Math.max(0, Math.floor((minY - originY) / cell))
  const lastRow = Math.min(rows - 1, Math.floor((maxY - originY) / cell))
  let any = false
  for (let row = firstRow; row <= lastRow; row += 1) {
    const y0 = Math.max(minY, originY + row * cell)
    const y1 = Math.min(maxY, originY + (row + 1) * cell)
    let minX = Infinity, maxX = -Infinity
    for (let i = 0; i < polygon.length; i += 1) {
      const a = polygon[i]
      const b = polygon[(i + 1) % polygon.length]
      if (a.y >= y0 && a.y <= y1) {
        if (a.x < minX) minX = a.x
        if (a.x > maxX) maxX = a.x
      }
      if ((a.y - y0) * (b.y - y0) < 0) {
        const x = a.x + (b.x - a.x) * (y0 - a.y) / (b.y - a.y)
        if (x < minX) minX = x
        if (x > maxX) maxX = x
      }
      if ((a.y - y1) * (b.y - y1) < 0) {
        const x = a.x + (b.x - a.x) * (y1 - a.y) / (b.y - a.y)
        if (x < minX) minX = x
        if (x > maxX) maxX = x
      }
    }
    if (!(maxX >= minX)) continue
    const firstCol = Math.max(0, Math.floor((minX - originX) / cell))
    const lastCol = Math.min(cols - 1, Math.floor((maxX - originX) / cell))
    for (let col = firstCol; col <= lastCol; col += 1) {
      const at = row * cols + col
      if (covered && covered[at]) continue
      marked[at] = 1
      if (col < rowFirst[row]) rowFirst[row] = col
      if (col > rowLast[row]) rowLast[row] = col
      any = true
    }
  }
  return any
}

const modelUndercutChecks = new WeakMap<STLTransformedData, boolean>()

/**
 * Whether `model` can have an undercut above `floorZ`: material with air under
 * it, which the sections at a set of levels can miss and only
 * {@link modelSlabUndercutPaths} finds. That raster is not free, so a consumer
 * that otherwise protects with sections alone asks this first.
 *
 * Every vertical line through a closed mesh that passes through material leaves
 * it through at least one face that is not on the model's bottom plane, so the
 * plan area of those faces, taken without sign, is at least the area of the
 * model's shadow, and equals the area of the section resting on the bottom
 * exactly when every column of material is one run standing on it. A lip, a
 * slot cut in from below or a chamfered bottom edge each put two more faces
 * over their own shadow. Neither figure depends on the winding. The slack is
 * one Clipper unit along the section's outline, which is what rounding that
 * section can cost; an undercut whose shadow is smaller than half of that is
 * below what the keep-outs resolve anyway.
 *
 * A model that floats above `floorZ` has air under all of it. A mesh that is
 * not closed is only caught when its undercuts outweigh its missing faces: a
 * tube with no caps reads as having none, which is the protection it had
 * before.
 */
export function modelMayHaveUndercut(model: STLTransformedData, floorZ: number): boolean {
  const index = getMeshSliceIndex(model)
  const epsilon = Math.max(Math.abs(index.maxZ - index.minZ) * 1e-6, 1e-6)
  if (index.minZ > floorZ + epsilon) return true
  const cached = modelUndercutChecks.get(model)
  if (cached !== undefined) return cached

  let raisedFaceArea = 0
  for (const { p0, p1, p2, maxZ } of index.triangles) {
    if (maxZ <= index.minZ + epsilon) continue
    raisedFaceArea += Math.abs((p1.x - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (p1.y - p0.y)) / 2
  }
  const slice = sliceMeshAtZDetailed(index, Math.min(index.maxZ - epsilon, index.minZ + epsilon))
  const base = unionClipperPathsEvenOdd(slice.polygons
    .filter((polygon) => polygon.length >= 3)
    .map((polygon) => toClipperPath(polygon.map(([x, y]) => ({ x, y })), DEFAULT_CLIPPER_SCALE)))
  let twiceBaseArea = 0
  let baseOutline = 0
  for (const path of base) {
    for (let i = 0, j = path.length - 1; i < path.length; j = i, i += 1) {
      twiceBaseArea += path[j].X * path[i].Y - path[i].X * path[j].Y
      baseOutline += Math.hypot(path[i].X - path[j].X, path[i].Y - path[j].Y)
    }
  }
  const scale = DEFAULT_CLIPPER_SCALE
  const baseArea = Math.abs(twiceBaseArea) / 2 / (scale * scale)
  const slack = baseOutline / (scale * scale)
  const mayHaveUndercut = slice.openChainCount > 0 || raisedFaceArea > baseArea + slack
  modelUndercutChecks.set(model, mayHaveUndercut)
  return mayHaveUndercut
}

/** `polygon` cut by the plane `z = level`, keeping the part above it (`above`) or below it. */
function clipPolygonAtZ(polygon: Vec3[], level: number, above: boolean): Vec3[] {
  const out: Vec3[] = []
  const inside = (point: Vec3): boolean => (above ? point.z >= level : point.z <= level)
  for (let i = 0; i < polygon.length; i += 1) {
    const current = polygon[i]
    const next = polygon[(i + 1) % polygon.length]
    const currentIn = inside(current)
    if (currentIn) out.push(current)
    if (currentIn !== inside(next)) {
      const t = (level - current.z) / (next.z - current.z)
      out.push({ x: current.x + (next.x - current.x) * t, y: current.y + (next.y - current.y) * t, z: level })
    }
  }
  return out
}

/**
 * A flat endmill removes a vertical column above its tip, so a cut at a lower
 * Z must avoid every model section already encountered above it — and, since
 * the sections are only samples, the shadow of the model between them
 * ({@link modelSlabUndercutPaths}, issue #1292). The levels arrive
 * top-to-bottom, matching the 3D surface generators' cumulative protection
 * invariant.
 *
 * Each section is simplified (#674), which can pull its outline inside the
 * model by up to the measured deviation. With `growByDeviation` each section is
 * grown by its own deviation first, so the keep-out contains the exact section
 * (issue #1307). The 3D rough calls this directly without it: it re-expands its
 * own keep-out by the measured deviation (`appliedDecimation`).
 */
export function buildCumulativeModelKeepOutPlan(
  modelSections: readonly ImportedModelSection[],
  levels: readonly number[],
  warnings: ToolpathWarning[],
  growByDeviation = false,
): CumulativeModelKeepOutPlan {
  const keepOutsByLevel = new Map<number, ClipperPath[]>()
  const sectionsByLevel = new Map<number, ReadonlyMap<string, ModelSection>>()
  const undercutPaths: ClipperPath[] = []
  let protectedAbovePaths: ClipperPath[] = []
  let previousZ = Number.POSITIVE_INFINITY
  const rasterScratch: UndercutRasterScratch = { buffers: null }

  for (const z of levels) {
    const sectionsAtLevel = new Map<string, ModelSection>()
    const pathsAtLevel = modelPathsAtLevel(modelSections, z, warnings, sectionsAtLevel, growByDeviation)
    if (pathsAtLevel.length > 0) {
      protectedAbovePaths = unionClipperPaths([
        ...protectedAbovePaths,
        ...pathsAtLevel,
      ])
    }
    const undercuts = modelSections.flatMap(({ featureId, geometry, decimationTolerance, units }) => {
      const section = sectionsAtLevel.get(featureId)
      // A model that fell back to its whole silhouette is already fully covered,
      // and a model with no undercut above `z` cannot add anything outside its
      // own section at `z`.
      if (!geometry || !section || (section.paths.length === 0 && section.openChainCount > 0)) return []
      if (!modelMayHaveUndercut(geometry, z)) return []
      const zHigh = previousZ > z ? previousZ : Number.POSITIVE_INFINITY
      return modelSlabUndercutPaths(geometry, z, zHigh, protectedAbovePaths, decimationTolerance, rasterScratch, units ?? 'mm')
    })
    previousZ = z
    if (undercuts.length > 0) {
      protectedAbovePaths = unionClipperPaths([...protectedAbovePaths, ...undercuts])
      appendAll(undercutPaths, undercuts)
    }
    keepOutsByLevel.set(z, protectedAbovePaths)
    sectionsByLevel.set(z, sectionsAtLevel)
  }

  return { keepOutsByLevel, sectionsByLevel, undercutPaths }
}

/**
 * A flat endmill removes a vertical column above its tip, so a cut at a lower
 * Z must avoid every model section already encountered above it. Surface clean
 * and pocket around a model protect with this directly, so each section is
 * grown by its simplification deviation (issue #1307).
 */
export function buildCumulativeModelKeepOuts(
  modelSections: readonly ImportedModelSection[],
  levels: readonly number[],
  warnings: ToolpathWarning[],
): ReadonlyMap<number, ClipperPath[]> {
  return buildCumulativeModelKeepOutPlan(modelSections, levels, warnings, true).keepOutsByLevel
}
