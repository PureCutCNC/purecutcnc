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

import type { ManifoldToplevel } from 'manifold-3d'
import { findOperationTool } from '../../toolPolicy'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { expandFeatureGeometry } from '../../text'
import type { FeatureDefinition, Operation, Point, Project, SetupFace } from '../../types/project'
import { flatBottomVCarveChain } from '../operations/operationChains'
import { withoutUnreachableSubtracts } from '../setupTargets'
import { DEFAULT_CLIPPER_SCALE, normalizeToolForProject, normalizeWinding, resolveFeatureZSpan, toClipperPath } from '../toolpaths/geometry'
import { unionClipperPaths } from '../toolpaths/modelProtection'
import { executeDifference, polyTreeToRegions } from '../toolpaths/pocket'
import { resolveRegionDomainArea } from '../toolpaths/regionDomain'
import { buildRegionMask, splitFeatureTargets } from '../toolpaths/regions'
import { resolvePocketRegions } from '../toolpaths/resolver'
import type { ResolvedPocketRegion } from '../toolpaths/types'
import { rasterModelProjectHeightsChunked } from './modelTarget'
import type { SimulationGrid } from './types'

const VERIFY_VCARVE_CELL_SLICE = 65_536

export interface VCarveYieldBudget {
  tick(work?: number): boolean
  yieldNow(): Promise<boolean>
  aborted(): boolean
}

export interface VCarveModelTargetResult {
  /** Plain `v_carve` / `v_carve_medial` operation IDs handled by this pass. */
  plainVCarveOps: ReadonlySet<string>
  /** Per-operation axial allowance for offset `v_carve` centreline ridges (`2 * stepover / slope`). */
  ridgeAllowanceByOp: ReadonlyMap<string, number>
}

interface BoundsXY {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

const EMPTY_SET: ReadonlySet<string> = new Set()
const EMPTY_MAP: ReadonlyMap<string, number> = new Map()
const EMPTY_RESULT: VCarveModelTargetResult = {
  plainVCarveOps: EMPTY_SET,
  ridgeAllowanceByOp: EMPTY_MAP,
}

function isPlainVCarveKind(kind: Operation['kind']): boolean {
  return kind === 'v_carve' || kind === 'v_carve_medial'
}

function isFlatBottomLinkedPass(operations: readonly Operation[], op: Operation, flatBottomPasses: ReadonlySet<string>): boolean {
  if (flatBottomPasses.has(op.id)) return true
  const rootId = op.chainLink?.rootId
  if (!rootId) return false
  const root = operations.find((candidate) => candidate.id === rootId)
  if (!root?.flatBottomVCarve) return false
  return flatBottomVCarveChain(operations, root)?.some(({ id }) => id === op.id) ?? false
}

function loopBounds(points: readonly Point[]): BoundsXY | null {
  if (points.length === 0) return null
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x
    if (pt.y < minY) minY = pt.y
    if (pt.x > maxX) maxX = pt.x
    if (pt.y > maxY) maxY = pt.y
  }
  return { minX, minY, maxX, maxY }
}

function expandBounds(target: BoundsXY | null, addition: BoundsXY | null): BoundsXY | null {
  if (!addition) return target
  if (!target) return { ...addition }
  target.minX = Math.min(target.minX, addition.minX)
  target.minY = Math.min(target.minY, addition.minY)
  target.maxX = Math.max(target.maxX, addition.maxX)
  target.maxY = Math.max(target.maxY, addition.maxY)
  return target
}

function boundsOverlap(a: BoundsXY, b: BoundsXY): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY
}

function profileBounds(feature: ReturnType<typeof expandFeatureGeometry>[number]): BoundsXY | null {
  if (feature.kind === 'stl' && feature.stl) {
    return {
      minX: Number.NEGATIVE_INFINITY,
      minY: Number.NEGATIVE_INFINITY,
      maxX: Number.POSITIVE_INFINITY,
      maxY: Number.POSITIVE_INFINITY,
    }
  }
  const { start, segments } = feature.sketch.profile
  let current = start
  let minX = start.x
  let minY = start.y
  let maxX = start.x
  let maxY = start.y
  for (const seg of segments) {
    const pts: Point[] = [seg.to]
    if (seg.type === 'arc' || seg.type === 'circle') {
      const r = Math.hypot(current.x - seg.center.x, current.y - seg.center.y)
      pts.push(
        { x: seg.center.x - r, y: seg.center.y - r },
        { x: seg.center.x + r, y: seg.center.y + r },
      )
    } else if (seg.type === 'bezier') {
      pts.push(seg.control1, seg.control2)
    }
    for (const pt of pts) {
      if (pt.x < minX) minX = pt.x
      if (pt.y < minY) minY = pt.y
      if (pt.x > maxX) maxX = pt.x
      if (pt.y > maxY) maxY = pt.y
    }
    current = seg.type === 'circle' ? start : seg.to
  }
  return { minX, minY, maxX, maxY }
}

/**
 * Rebuild `project` with the given expanded subtract feature IDs removed,
 * preserving every other feature (including the `add` counters of a text
 * feature whose outer subtract loops are excluded) in exact feature order.
 */
function projectWithoutSubtracts(project: Project, excludeIds: ReadonlySet<string>): Project {
  const definitions: Record<string, FeatureDefinition> = { ...project.featureDefinitions }
  const features: Project['features'] = []
  const rawById = new Map(project.features.map((f) => [f.id, f]))

  for (const resolved of resolvedProjectFeatures(project)) {
    const expanded = expandFeatureGeometry(resolved, false)
    const hasExcluded = expanded.some((item) => item.operation === 'subtract' && excludeIds.has(item.id))
    if (!hasExcluded) {
      const raw = rawById.get(resolved.id)
      if (raw) features.push(raw)
      continue
    }
    if (expanded.length === 1) continue
    for (const item of expanded) {
      if (item.operation === 'subtract' && excludeIds.has(item.id)) continue
      const defId = `vcarve-ceiling:${item.id}`
      definitions[defId] = {
        id: defId,
        kind: item.kind,
        profile: item.sketch.profile,
        dimensions: item.sketch.dimensions,
        text: item.text ?? null,
        canned: item.canned ?? null,
        stl: item.stl ?? null,
        operation: item.operation,
        regionMaskMode: item.regionMaskMode,
      }
      features.push({
        id: item.id,
        name: item.name,
        definitionId: defId,
        transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
        textLayout: null,
        constraints: [],
        z_top: item.z_top,
        z_bottom: item.z_bottom,
        authoringFace: item.authoringFace ?? 'top',
        folderId: item.folderId,
        visible: item.visible,
        locked: item.locked,
      })
    }
  }

  return { ...project, featureDefinitions: definitions, features }
}

/**
 * True when any feature outside `exclusiveSubtractIds` could lower the model
 * surface below `stockTopZ` inside `vcarveBounds` (e.g. a pocket cut over or
 * under the V-carve, a shared pocket+V-carve target, an STL subtract, or a
 * stepped add block).
 */
function hasOverlappingModelSurface(
  project: Project,
  exclusiveSubtractIds: ReadonlySet<string>,
  vcarveBounds: BoundsXY,
  stockTopZ: number,
): boolean {
  for (const resolved of resolvedProjectFeatures(project)) {
    for (const item of expandFeatureGeometry(resolved, false)) {
      if (item.operation === 'region' || item.operation === 'line') continue
      if (item.operation === 'subtract' && exclusiveSubtractIds.has(item.id)) continue
      if (item.operation === 'add' && resolveFeatureZSpan(project, item).max >= stockTopZ - 1e-6) continue
      const bounds = profileBounds(item)
      if (bounds && boundsOverlap(bounds, vcarveBounds)) return true
    }
  }
  return false
}

function collectExpandedIds(project: Project, featureIds: readonly string[], role: 'subtract' | 'line'): Set<string> {
  const wanted = new Set(featureIds)
  const ids = new Set<string>()
  for (const resolved of resolvedProjectFeatures(project)) {
    if (!wanted.has(resolved.id)) continue
    for (const item of expandFeatureGeometry(resolved)) {
      if (item.operation === role) ids.add(item.id)
    }
  }
  return ids
}

/**
 * Rasterize the ideal sloped V-carve heights for one resolved region directly
 * from its `outer` and `islands` boundary edges (never from a toolpath or
 * medial skeleton).
 */
async function rasterVCarveRegionChunked(
  grid: SimulationGrid,
  region: ResolvedPocketRegion,
  topZ: number,
  bottomZ: number,
  slope: number,
  dst: Float32Array,
  budget: VCarveYieldBudget,
): Promise<boolean> {
  const depth = topZ - bottomZ
  if (!(depth > 0)) return true
  const bounds = loopBounds(region.outer)
  if (!bounds) return true

  const { rows, cols, originX, originY, cellSize } = grid
  const half = cellSize / 2
  const firstRow = Math.max(0, Math.floor((bounds.minY - originY) / cellSize))
  const lastRow = Math.min(rows - 1, Math.floor((bounds.maxY - originY) / cellSize))
  const firstCol = Math.max(0, Math.floor((bounds.minX - originX) / cellSize))
  const lastCol = Math.min(cols - 1, Math.floor((bounds.maxX - originX) / cellSize))
  if (firstRow > lastRow || firstCol > lastCol) return true

  const localRows = lastRow - firstRow + 1
  const localCols = lastCol - firstCol + 1
  const maxReach = depth * slope
  const diagonal = Math.hypot(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY)
  const reach = Math.min(maxReach, diagonal)
  const maxReachSq = maxReach * maxReach
  const distSq = new Float32Array(localRows * localCols).fill(maxReachSq)

  const loops = [region.outer, ...region.islands]
  for (const loop of loops) {
    const n = loop.length
    if (n < 2) continue
    for (let i = 0; i < n; i += 1) {
      const a = loop[i]
      const b = loop[(i + 1) % n]
      const dx = b.x - a.x
      const dy = b.y - a.y
      const lengthSq = dx * dx + dy * dy
      if (lengthSq === 0) continue

      const segFirstRow = Math.max(firstRow, Math.floor((Math.min(a.y, b.y) - reach - originY) / cellSize))
      const segLastRow = Math.min(lastRow, Math.floor((Math.max(a.y, b.y) + reach - originY) / cellSize))
      const segFirstCol = Math.max(firstCol, Math.floor((Math.min(a.x, b.x) - reach - originX) / cellSize))
      const segLastCol = Math.min(lastCol, Math.floor((Math.max(a.x, b.x) + reach - originX) / cellSize))
      if (segFirstRow > segLastRow || segFirstCol > segLastCol) continue

      let work = 0
      for (let row = segFirstRow; row <= segLastRow; row += 1) {
        const y = originY + row * cellSize + half
        const localRowOffset = (row - firstRow) * localCols - firstCol
        for (let col = segFirstCol; col <= segLastCol; col += 1) {
          const x = originX + col * cellSize + half
          const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSq))
          const ex = x - a.x - t * dx
          const ey = y - a.y - t * dy
          const dSq = ex * ex + ey * ey
          const localIdx = localRowOffset + col
          if (dSq < distSq[localIdx]) distSq[localIdx] = dSq
        }
        work += segLastCol - segFirstCol + 1
      }
      if (budget.tick(work) && !(await budget.yieldNow())) return false
    }
  }

  // Scanline even-odd fill across [outer, ...islands] to classify cell centres
  // inside the carved region without per-cell edge loops.
  const crossings: number[] = []
  for (let row = firstRow; row <= lastRow; row += 1) {
    const y = originY + row * cellSize + half
    crossings.length = 0
    for (const loop of loops) {
      const n = loop.length
      if (n < 3) continue
      for (let i = 0; i < n; i += 1) {
        const a = loop[i]
        const b = loop[(i + 1) % n]
        if ((b.y > y) !== (a.y > y)) {
          crossings.push(((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x)
        }
      }
    }
    if (crossings.length >= 2) {
      crossings.sort((left, right) => left - right)
      const localRowOffset = (row - firstRow) * localCols - firstCol
      const gridRowOffset = row * cols
      for (let k = 0; k + 1 < crossings.length; k += 2) {
        const xStart = crossings[k]
        const xEnd = crossings[k + 1]
        // Cell centre x = originX + col * cellSize + half satisfies xStart < x <= xEnd.
        const colStart = Math.max(firstCol, Math.floor((xStart - originX - half) / cellSize) + 1)
        const colEnd = Math.min(lastCol, Math.floor((xEnd - originX - half) / cellSize))
        for (let col = colStart; col <= colEnd; col += 1) {
          const d = Math.sqrt(distSq[localRowOffset + col])
          const wallZ = Math.max(bottomZ, topZ - d / slope)
          const cell = gridRowOffset + col
          if (wallZ < dst[cell]) dst[cell] = wallZ
        }
      }
    }
    if (budget.tick(localCols) && !(await budget.yieldNow())) return false
  }

  return true
}

/**
 * Project plain `v_carve` and `v_carve_medial` operations onto the CAD model
 * verification target (issue #1566).
 *
 * - Strictly outline-based: computes exact distance `d` from each cell centre
 *   inside the resolved region (`outer` + `islands`) to the nearest edge, with
 *   wall height `Math.max(band.bottomZ, band.topZ - d / slope)`.
 * - Does not raise the target for `maxCarveDepth` or `tool.radius / slope`, so
 *   under-cut wide features remain visible as leftover.
 * - Across overlapping plain V-carve ops, keeps the deepest surface (`min`).
 * - When a plain V-carve `subtract` feature overlaps a different `subtract`
 *   feature (or shares one with a non-V-carve op such as a pocket), never
 *   raises the target above the rest of the model's surface (e.g. a pocket
 *   floor beneath V-carved text).
 * - Closed `line` targets (not subtracted from the CSG solid) lower the
 *   target down to the V-groove.
 * - Region-limited V-carve ops apply the same `resolveRegionDomainArea`
 *   contract as generation (`centreInset = maxCarveDepth * slope`) without
 *   clamp keep-out masking.
 */
export async function applyVCarveModelTargetChunked(
  module: ManifoldToplevel,
  grid: SimulationGrid,
  target: Float32Array,
  localProject: Project,
  face: Exclude<SetupFace, 'around'>,
  operationIds: readonly string[],
  flatBottomPasses: ReadonlySet<string>,
  budget: VCarveYieldBudget,
  signal?: AbortSignal,
): Promise<VCarveModelTargetResult | null> {
  const uniqueOpIds = [...new Set(operationIds)]
  const opById = new Map(localProject.operations.map((op) => [op.id, op]))
  const hasCandidate = uniqueOpIds.some((id) => {
    const op = opById.get(id)
    return op !== undefined && isPlainVCarveKind(op.kind) && !isFlatBottomLinkedPass(localProject.operations, op, flatBottomPasses)
  })
  if (!hasCandidate) return EMPTY_RESULT

  const project = withoutUnreachableSubtracts(localProject, face)
  const nonVCarveTargetIds = new Set<string>()
  for (const id of uniqueOpIds) {
    const op = opById.get(id)
    if (!op || op.target.source !== 'features') continue
    if (isPlainVCarveKind(op.kind) && !isFlatBottomLinkedPass(localProject.operations, op, flatBottomPasses)) continue
    for (const expandedId of collectExpandedIds(project, op.target.featureIds, 'subtract')) {
      nonVCarveTargetIds.add(expandedId)
    }
  }

  const plainVCarveOps = new Set<string>()
  const ridgeAllowanceByOp = new Map<string, number>()
  const exclusiveVCarveSubtractIds = new Set<string>()
  const count = target.length
  const subtractZ = new Float32Array(count).fill(Number.POSITIVE_INFINITY)
  const lineZ = new Float32Array(count).fill(Number.POSITIVE_INFINITY)
  let anySubtract = false
  let anyLine = false
  let subtractBounds: BoundsXY | null = null

  for (const id of uniqueOpIds) {
    const op = opById.get(id)
    if (!op || !isPlainVCarveKind(op.kind)) continue
    if (isFlatBottomLinkedPass(localProject.operations, op, flatBottomPasses)) continue
    const toolRecord = findOperationTool(project, op)
    if (!toolRecord) continue
    const tool = normalizeToolForProject(toolRecord, project)
    if (tool.type !== 'v_bit') continue
    const angle = tool.vBitAngle ?? 0
    if (!(angle > 0 && angle < 180)) continue
    const slope = Math.tan((angle * Math.PI) / 360)
    if (!(slope > 1e-9)) continue

    plainVCarveOps.add(op.id)
    if (op.kind === 'v_carve' && op.stepover > 0) {
      ridgeAllowanceByOp.set(op.id, (2 * op.stepover) / slope)
    }

    if (op.target.source !== 'features') continue
    const resolved = resolvePocketRegions(project, op)
    if (resolved.bands.length === 0) continue

    const opSubtractIds = collectExpandedIds(project, op.target.featureIds, 'subtract')
    const opLineIds = collectExpandedIds(project, op.target.featureIds, 'line')
    for (const fid of opSubtractIds) {
      if (!nonVCarveTargetIds.has(fid)) exclusiveVCarveSubtractIds.add(fid)
    }

    const regionMask = buildRegionMask(splitFeatureTargets(project, op.target.featureIds).regionFeatures)
    const centreInset = Math.max(0, op.maxCarveDepth) * slope

    for (const band of resolved.bands) {
      if (!(band.topZ > band.bottomZ)) continue
      let regions = band.regions
      if (regionMask) {
        const outerPaths = regions.map((r) => toClipperPath(normalizeWinding(r.outer, false), DEFAULT_CLIPPER_SCALE))
        const bandDomain = unionClipperPaths(outerPaths)
        if (bandDomain.length === 0) continue
        const regionDomain = resolveRegionDomainArea(bandDomain, regionMask, centreInset)
        if (regionDomain.length === 0) continue
        const islandPaths = regions.flatMap((r) => (
          r.islands.map((island) => toClipperPath(normalizeWinding(island, false), DEFAULT_CLIPPER_SCALE))
        ))
        const polyTree = executeDifference(regionDomain, islandPaths)
        regions = polyTreeToRegions(polyTree, band.targetFeatureIds, band.islandFeatureIds, DEFAULT_CLIPPER_SCALE)
        if (regions.length === 0) continue
      }

      const bandHasSubtract = band.targetFeatureIds.some((fid) => opSubtractIds.has(fid))
      const bandHasLine = band.targetFeatureIds.some((fid) => opLineIds.has(fid))
      const dst = bandHasSubtract ? subtractZ : lineZ
      if (bandHasSubtract) anySubtract = true
      else if (bandHasLine) anyLine = true
      else continue

      for (const region of regions) {
        if (bandHasSubtract) subtractBounds = expandBounds(subtractBounds, loopBounds(region.outer))
        if (!(await rasterVCarveRegionChunked(grid, region, band.topZ, band.bottomZ, slope, dst, budget))) {
          return null
        }
      }
    }
  }

  if (!anySubtract && !anyLine) {
    return { plainVCarveOps, ridgeAllowanceByOp }
  }

  // If any plain V-carve subtract target shares or overlaps another model
  // surface (e.g. a pocket floor above the carved text's bottom, like op0018
  // inside f0002 in public/examples/purecutcnc.camj, or a shared pocket
  // target), compute the exact model ceiling without the exclusive plain
  // V-carve subtract features so target never rises above that surface.
  let ceiling: Float32Array | null = null
  if (anySubtract && subtractBounds) {
    const needsCeiling = hasOverlappingModelSurface(project, exclusiveVCarveSubtractIds, subtractBounds, grid.stockTopZ)
    if (needsCeiling) {
      const stripped = projectWithoutSubtracts(project, exclusiveVCarveSubtractIds)
      ceiling = await rasterModelProjectHeightsChunked(module, grid, stripped, {
        ...(signal ? { signal } : {}),
        yieldNow: async () => { await budget.yieldNow() },
      })
      if (!ceiling || budget.aborted()) return null
    }
  }

  for (let start = 0; start < count; start += VERIFY_VCARVE_CELL_SLICE) {
    const end = Math.min(count, start + VERIFY_VCARVE_CELL_SLICE)
    for (let i = start; i < end; i += 1) {
      const sZ = subtractZ[i]
      const lZ = lineZ[i]
      if (sZ === Number.POSITIVE_INFINITY && lZ === Number.POSITIVE_INFINITY) continue
      const candidate = sZ < lZ ? sZ : lZ
      // Use grid.topZ as the fallback: non-shaped sourceFeatureId profile stock
      // masks outside-profile cells to 0 in grid.topZ without setting initialTopZ.
      const maxSurface = grid.initialTopZ?.[i] ?? grid.topZ[i]
      if (sZ < Number.POSITIVE_INFINITY) {
        const cap = ceiling ? Math.min(maxSurface, ceiling[i]) : maxSurface
        target[i] = Math.max(grid.stockBottomZ, Math.min(cap, candidate))
      } else {
        target[i] = Math.max(grid.stockBottomZ, Math.min(target[i], candidate))
      }
    }
    if (budget.tick(end - start) && !(await budget.yieldNow())) return null
  }

  return { plainVCarveOps, ridgeAllowanceByOp }
}
