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
 * Unreached-only 3D rest region computation for linked `rough_surface ->
 * rough_surface` rest chains (#1478).
 *
 * Separates **where** the rest pass cuts (areas the preceding cutter's
 * physical lower envelope could not reach, ignoring flat Z-steps and stepover
 * scallops) from **how deep** it steps inside that region (governed by the
 * in-process stock map from `priorPasses` and the operation's own pattern /
 * `followModelSurface` setting).
 */

import { effectiveToolTipRadius } from '../../taperedBallGeometry'
import { isBarStock } from '../../types/barStock'
import type { Operation, Point, Project } from '../../types/project'
import { buildExactCutterSupport } from './exactCutterSupport'
import { prepareSurfaceDomainAndSupport } from './finishSurface'
import { queryHeightMapTopZ, safeToolTipZAt, smoothToolTipZAt, type HeightMap } from './finishSurfaceParallel'
import { fromClipperPath } from './geometry'
import { intersectClipperPaths, offsetClipperPaths, pointInClipperPaths, safeSubtractBottomZAtPoint, unionClipperPaths } from './modelProtection'
import { extractSuperlevelClipperPaths, inflateToolForRadialLeave } from './roughSurfaceFollow'
import { resolve3DSurfaceStepdown } from './surfaceStepdown3d'
import { buildSurfaceInProcessStockMap, type SurfaceStockSourcePass } from './surfaceStockMap'
import type { ClipperPath, GeneratedRestRegion, NormalizedTool } from './types'

export interface SurfaceRestInput {
  readonly priorPasses: readonly SurfaceStockSourcePass[]
  readonly previousPass?: {
    readonly operation: Operation
    readonly tool: NormalizedTool
  }
  readonly hasPrecedingRough: boolean
}

export interface RoughSurfaceRestRegions {
  readonly restClipperPaths: ClipperPath[]
  readonly generatedRestRegions: GeneratedRestRegion[]
}

/** Exact 1D-separable squared Euclidean distance transform (Felzenszwalb-Huttenlocher). */
function edt1d(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array): void {
  let k = 0
  v[0] = 0
  z[0] = Number.NEGATIVE_INFINITY
  z[1] = Number.POSITIVE_INFINITY
  for (let q = 1; q < n; q += 1) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    while (k > 0 && s <= z[k]) {
      k -= 1
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    }
    k += 1
    v[k] = q
    z[k] = s
    z[k + 1] = Number.POSITIVE_INFINITY
  }
  k = 0
  for (let q = 0; q < n; q += 1) {
    while (z[k + 1] < q) k += 1
    const diff = q - v[k]
    d[q] = diff * diff + f[v[k]]
  }
}

function dilateMaskByRadiusCells(mask: Uint8Array, width: number, height: number, radiusCells: number): Uint8Array {
  if (!(radiusCells > 0)) return mask
  const total = width * height
  const inf = 1e20
  const maxDim = Math.max(width, height)
  const f = new Float64Array(maxDim)
  const d = new Float64Array(maxDim)
  const v = new Int32Array(maxDim)
  const z = new Float64Array(maxDim + 1)
  const grid = new Float64Array(total)

  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) {
      f[y] = mask[y * width + x] ? 0 : inf
    }
    edt1d(f, height, d, v, z)
    for (let y = 0; y < height; y += 1) {
      grid[y * width + x] = d[y]
    }
  }

  const out = new Uint8Array(total)
  const radiusSq = radiusCells * radiusCells
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * width
    for (let x = 0; x < width; x += 1) {
      f[x] = grid[rowBase + x]
    }
    edt1d(f, width, d, v, z)
    for (let x = 0; x < width; x += 1) {
      if (d[x] <= radiusSq) out[rowBase + x] = 1
    }
  }
  return out
}

function pruneIsolatedCells(mask: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(mask.length)
  for (let r = 0; r < height; r += 1) {
    const r0 = Math.max(0, r - 1)
    const r1 = Math.min(height - 1, r + 1)
    for (let c = 0; c < width; c += 1) {
      const idx = r * width + c
      if (!mask[idx]) continue
      let neighbors = 0
      const c0 = Math.max(0, c - 1)
      const c1 = Math.min(width - 1, c + 1)
      for (let nr = r0; nr <= r1; nr += 1) {
        const base = nr * width
        for (let nc = c0; nc <= c1; nc += 1) {
          if (nr === r && nc === c) continue
          if (mask[base + nc]) neighbors += 1
        }
      }
      if (neighbors >= 1) out[idx] = 1
    }
  }
  return out
}

function unionEnvelopePaths(levels: ReadonlyArray<{ envelopeInsetPaths?: ClipperPath[] }>): ClipperPath[] {
  const collected: ClipperPath[] = []
  for (const level of levels) {
    if (!level.envelopeInsetPaths) continue
    for (const path of level.envelopeInsetPaths) collected.push(path)
  }
  return collected.length > 0 ? unionClipperPaths(collected) : []
}

function rasterizeClipperMask(
  paths: ClipperPath[],
  width: number,
  height: number,
  originX: number,
  originY: number,
  cellSize: number,
): Uint8Array {
  const mask = new Uint8Array(width * height)
  if (paths.length === 0) return mask
  for (let r = 0; r < height; r += 1) {
    const y = originY + (r + 0.5) * cellSize
    const rowBase = r * width
    for (let c = 0; c < width; c += 1) {
      const x = originX + (c + 0.5) * cellSize
      if (pointInClipperPaths(paths, { x, y })) mask[rowBase + c] = 1
    }
  }
  return mask
}

/**
 * Compute 2D tool-center rest regions covering only surface areas the previous
 * cutter's physical geometry could not reach (and where real stock remains
 * above the current cutter's target allowance surface).
 */
export function computeRoughSurfaceRestRegions(
  project: Project,
  operation: Operation,
  surfaceRest: SurfaceRestInput,
): RoughSurfaceRestRegions {
  const prevPass = surfaceRest.previousPass
  if (!prevPass) return { restClipperPaths: [], generatedRestRegions: [] }

  const curStepdown = resolve3DSurfaceStepdown(project, operation, {
    operationLabel: 'Rough surface',
    includeEnvelopeRegions: true,
  })
  const prevStepdown = resolve3DSurfaceStepdown(project, prevPass.operation, {
    operationLabel: 'Rough surface',
    includeEnvelopeRegions: true,
  })
  if (!curStepdown.ok || !prevStepdown.ok) {
    return { restClipperPaths: [], generatedRestRegions: [] }
  }

  const curEnvelope = unionEnvelopePaths(curStepdown.resolved.levels)
  const prevEnvelope = unionEnvelopePaths(prevStepdown.resolved.levels)
  if (curEnvelope.length === 0) return { restClipperPaths: [], generatedRestRegions: [] }

  const curTool = curStepdown.resolved.tool
  const prevTool = prevPass.tool
  const curRadialLeave = Math.max(0, operation.stockToLeaveRadial)
  const curAxialLeave = Math.max(0, operation.stockToLeaveAxial)
  const prevRadialLeave = Math.max(0, prevPass.operation.stockToLeaveRadial)
  const prevAxialLeave = Math.max(0, prevPass.operation.stockToLeaveAxial)
  const roughCellCap = project.meta.units === 'inch' ? 0.02 : 0.5

  const prepared = prepareSurfaceDomainAndSupport(project, operation, {
    missingTargetCode: 'surface3dNotMesh',
    noMeshCode: 'surface3dNotMesh',
    noDepthCode: 'surface3dNoDepthInPocket',
    radialLeave: curRadialLeave,
    transformSupportTool: inflateToolForRadialLeave,
    buildDomainAndSupport: true,
    boundsPadding: 2 * Math.max(prevTool.radius, curTool.radius) + Math.max(prevRadialLeave, curRadialLeave),
    requestedCellSize: (t, op) => {
      const tipR = effectiveToolTipRadius(t)
      const sp = Math.max(op.stepover * (2 * tipR), 1e-3)
      return Math.max(1e-6, Math.min(tipR / 3, sp * 0.5, roughCellCap))
    },
  })
  if (!prepared.ok || !prepared.data.heightMap) {
    return { restClipperPaths: [], generatedRestRegions: [] }
  }

  const {
    surface, modelTopZ, stockFloor, effectiveBottom, cutCeiling,
    relatedSubtracts, minCutZAtPoint, retainedCheck, heightMap, support: curSupport,
  } = prepared.data
  const { width, height, originX, originY, cellSize } = heightMap
  const total = width * height

  const prevInflatedTool = inflateToolForRadialLeave(prevTool, prevRadialLeave)
  const curInflatedTool = inflateToolForRadialLeave(curTool, curRadialLeave)
  const prevSupport = buildExactCutterSupport(surface.mesh, heightMap, prevInflatedTool)

  const curDomainMask = rasterizeClipperMask(offsetClipperPaths(curEnvelope, 0.75 * cellSize), width, height, originX, originY, cellSize)
  const prevDomainMask = rasterizeClipperMask(offsetClipperPaths(prevEnvelope, 0.75 * cellSize), width, height, originX, originY, cellSize)

  const stockTop = !isBarStock(project.stock) && project.stock.thickness > 0
    ? Math.max(modelTopZ, project.stock.thickness)
    : modelTopZ
  const initialStockZ = Math.min(cutCeiling, stockTop)
  const stockMap = buildSurfaceInProcessStockMap({
    heightMap,
    initialStockZ,
    passes: surfaceRest.priorPasses,
    stockFloorZ: Number.isFinite(stockFloor) ? stockFloor : Number.NEGATIVE_INFINITY,
  })

  const roughFloorAtPoint = (point: Point, leaveAxial: number): number => {
    const subBottom = safeSubtractBottomZAtPoint(relatedSubtracts, point)
    const baseFloor = subBottom !== null
      ? Math.max(stockFloor, subBottom + leaveAxial)
      : Math.max(effectiveBottom, Number.isFinite(stockFloor) ? stockFloor : Number.NEGATIVE_INFINITY)
    const tabOrSubFloor = minCutZAtPoint(point)
    const retainedZ = retainedCheck ? retainedCheck.requiredTipZ(point.x, point.y) : Number.NEGATIVE_INFINITY
    return Math.max(baseFloor, tabOrSubFloor, retainedZ)
  }

  const negPrevTipData = new Float32Array(total)
  const negCurTipData = new Float32Array(total)
  negPrevTipData.fill(Number.NEGATIVE_INFINITY)
  negCurTipData.fill(Number.NEGATIVE_INFINITY)

  for (let r = 0; r < height; r += 1) {
    const cy = originY + (r + 0.5) * cellSize
    const rowBase = r * width
    for (let c = 0; c < width; c += 1) {
      const idx = rowBase + c
      const cx = originX + (c + 0.5) * cellSize
      const topZ = queryHeightMapTopZ(heightMap, cx, cy)
      if (prevDomainMask[idx]) {
        const prevFloor = roughFloorAtPoint({ x: cx, y: cy }, prevAxialLeave)
        const prevMapped = smoothToolTipZAt(cx, cy, heightMap, prevInflatedTool)
        const prevDropped = prevSupport ? prevSupport.tipZAt(cx, cy, prevMapped) : prevMapped
        const prevSurface = Math.max(topZ ?? Number.NEGATIVE_INFINITY, prevDropped)
        const prevTipZ = Number.isFinite(prevSurface)
          ? Math.max(prevSurface + prevAxialLeave, prevFloor)
          : prevFloor
        if (prevTipZ <= cutCeiling + 1e-9) {
          negPrevTipData[idx] = -Math.min(initialStockZ, prevTipZ)
        }
      }
      if (curDomainMask[idx]) {
        const curFloor = roughFloorAtPoint({ x: cx, y: cy }, curAxialLeave)
        const curMapped = smoothToolTipZAt(cx, cy, heightMap, curInflatedTool)
        const curDropped = curSupport ? curSupport.tipZAt(cx, cy, curMapped) : curMapped
        const curSurface = Math.max(topZ ?? Number.NEGATIVE_INFINITY, curDropped)
        const curTipZ = Number.isFinite(curSurface)
          ? Math.max(curSurface + curAxialLeave, curFloor)
          : curFloor
        if (curTipZ <= cutCeiling + 1e-9) {
          negCurTipData[idx] = -Math.min(initialStockZ, curTipZ)
        }
      }
    }
  }

  const negPrevGrid: HeightMap = { data: negPrevTipData, width, height, originX, originY, cellSize }
  const negCurGrid: HeightMap = { data: negCurTipData, width, height, originX, originY, cellSize }
  const isInch = project.meta.units === 'inch'
  const minResidual = Math.max(isInch ? 0.0025 : 0.06, 0.04 * effectiveToolTipRadius(curTool))

  const rawMask = new Uint8Array(total)
  let rawCount = 0
  for (let r = 0; r < height; r += 1) {
    const cy = originY + (r + 0.5) * cellSize
    const rowBase = r * width
    for (let c = 0; c < width; c += 1) {
      const idx = rowBase + c
      const cx = originX + (c + 0.5) * cellSize
      if (!Number.isFinite(heightMap.data[idx])) continue
      const negCur = safeToolTipZAt(cx, cy, negCurGrid, curInflatedTool)
      if (!Number.isFinite(negCur)) continue
      const curTargetSurfaceZ = Math.min(initialStockZ, -negCur)
      const negPrev = safeToolTipZAt(cx, cy, negPrevGrid, prevInflatedTool)
      const prevClearedSurfaceZ = Number.isFinite(negPrev) ? Math.min(initialStockZ, -negPrev) : initialStockZ
      if (prevClearedSurfaceZ - curTargetSurfaceZ <= minResidual) continue
      if (stockMap.stockZ[idx] - curTargetSurfaceZ <= minResidual) continue
      rawMask[idx] = 1
      rawCount += 1
    }
  }
  if (rawCount === 0) return { restClipperPaths: [], generatedRestRegions: [] }

  const cleaned = pruneIsolatedCells(rawMask, width, height)
  const blendOverlap = Math.max(cellSize, 0.25 * curTool.radius)
  const dilationRadius = curTool.radius + curRadialLeave + blendOverlap
  const dilated = dilateMaskByRadiusCells(cleaned, width, height, dilationRadius / cellSize)

  const field = new Float32Array(total)
  for (let i = 0; i < total; i += 1) field[i] = dilated[i]
  const rawContours = extractSuperlevelClipperPaths(field, width, height, originX, originY, cellSize, 0.5)
  const restClipperPaths = rawContours.length > 0 ? intersectClipperPaths(rawContours, curEnvelope) : []
  if (restClipperPaths.length === 0) return { restClipperPaths: [], generatedRestRegions: [] }

  const previewZ = curStepdown.resolved.levels.at(-1)?.z ?? (Number.isFinite(stockFloor) ? stockFloor : 0)
  const loops = restClipperPaths.map((path) => fromClipperPath(path)).filter((loop) => loop.length >= 3)
  const generatedRestRegions: GeneratedRestRegion[] = loops.length > 0 ? [{ z: previewZ, loops }] : []
  return { restClipperPaths, generatedRestRegions }
}
