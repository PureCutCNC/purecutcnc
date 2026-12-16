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

/**
 * Pure tolerance-driven 2.5D heightfield-to-watertight-mesh triangulator.
 *
 * Zero Three.js / DOM dependencies so it runs safely inside `vectric.worker.ts`
 * and Node unit tests. Uses a 2:1 balanced adaptive quadtree over the heightfield
 * so smooth or flat regions coarsen locally up to 64×64 cells while detailed
 * relief features and transparent `0x4B18967F` silhouette boundaries refine
 * locally to stay strictly within `surfaceTolerance`, with crack-free shared
 * midpoint vertices, outward-wound vertical skirts, and a flat bottom cap.
 */

import type { FlatFace } from '../../types/project'
import type { ImportedMeshBounds } from '../../engine/persistedMeshCodec'
import { TRANSPARENT_RELIEF_SENTINEL, type DecodedReliefGrid } from './clip3d'
import { isTransparentHeight } from './compositor'
import { VectricImportError } from './errors'

/** Default triangle cap matching `MAX_STEP_TRIANGLES` in `stepImportClient.ts` without pulling Three.js into the worker. */
const DEFAULT_MAX_TRIANGLES = 2_000_000

const TOLERANCE_RELAX_LADDER = [0.001, 0.002, 0.003, 0.005, 0.01, 0.02, 0.03, 0.05, 0.1, 0.25, 0.5, 1.0] as const

/** Maximum quadtree subdivision level (`size = 1 << 6 = 64` unit quads per leaf). */
const MAX_QUAD_LEVEL = 6
const MAX_QUAD_SIZE = 1 << MAX_QUAD_LEVEL
const EMPTY_LEVEL = 255

export interface RawMeshBuffers {
  positions: Float32Array
  index: Uint32Array
  triangleCount: number
  vertexCount: number
  appliedTolerance: number
}

export interface HeightfieldIslandMesh extends RawMeshBuffers {
  /** Closed boundary loops in Y-up world coordinates (`[x0, y0, x1, y1, ...]`), largest outer loop first. */
  silhouetteLoops: Float32Array[]
  topViewRgba: Uint8ClampedArray
  topViewWidth: number
  topViewHeight: number
}

export interface TriangulateReliefOptions {
  /** Maximum vertical surface deflection in `grid.units` (`> 0`). */
  surfaceTolerance: number
  /** Triangle budget; defaults to `MAX_STEP_TRIANGLES` (`2_000_000`). */
  maxTriangles?: number
  /** When true, automatically relax `surfaceTolerance` if `maxTriangles` is exceeded. */
  autoRelaxTolerance?: boolean
  /** Optional world-space X translation in `grid.units` (e.g. `-sheet.x0 + sheetOffsetXIn`). */
  worldShiftX?: number
  /** Optional world-space Y translation in `grid.units` (e.g. `-sheet.y1`). */
  worldShiftY?: number
  /**
   * Optional stock thickness in `grid.units` used when seating negative-Z
   * recessed reliefs (`zMax <= 0`) into canonical `[0, stockThickness]` Z space.
   */
  stockThicknessInGridUnits?: number
  /**
   * Optional base floor Z in `grid.units` (e.g. double-sided modeling plane Z)
   * so reliefs on one side do not extend down to Z = 0 through the opposite face.
   */
  baseFloorZ?: number
}

/**
 * Evaluate exact barycentric height at `(px, py)` on triangle `(x0,y0,z0)-(x1,y1,z1)-(x2,y2,z2)`.
 */
function evalTriZ(
  px: number,
  py: number,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
): number {
  const dx1 = x1 - x0
  const dy1 = y1 - y0
  const dx2 = x2 - x0
  const dy2 = y2 - y0
  const det = dx1 * dy2 - dx2 * dy1
  const qx = px - x0
  const qy = py - y0
  const w1 = (qx * dy2 - dx2 * qy) / det
  const w2 = (dx1 * qy - qx * dy1) / det
  return z0 + w1 * (z1 - z0) + w2 * (z2 - z0)
}

function popcount4(mask: number): number {
  let c = 0
  if (mask & 1) c += 1
  if (mask & 2) c += 1
  if (mask & 4) c += 1
  if (mask & 8) c += 1
  return c
}

/**
 * Growable typed-array list of `(x0, y0)` leaf origins packed as `y0 * cellsX + x0`.
 */
class IntQueue {
  data: Int32Array
  length = 0

  constructor(initialCapacity = 1024) {
    this.data = new Int32Array(initialCapacity)
  }

  push(val: number): void {
    if (this.length >= this.data.length) {
      const next = new Int32Array(this.data.length * 2)
      next.set(this.data)
      this.data = next
    }
    this.data[this.length] = val
    this.length += 1
  }

  clear(): void {
    this.length = 0
  }
}

/**
 * Convert a 2.5D `DecodedReliefGrid` into an outward-wound watertight triangle
 * mesh (`positions`, `index`) in right-handed Y-up world coordinates.
 */
export function triangulateReliefGrid(
  grid: DecodedReliefGrid,
  options: TriangulateReliefOptions,
): RawMeshBuffers {
  const { surfaceTolerance, maxTriangles = DEFAULT_MAX_TRIANGLES, autoRelaxTolerance = false } = options
  if (!Number.isFinite(surfaceTolerance) || surfaceTolerance <= 0) {
    throw new VectricImportError({ code: 'invalid-tolerance' })
  }

  const { nx: rawNx, ny: rawNy, heights: rawHeights, xMin, yMin, xMax, yMax, ox, oy } = grid
  if (rawNx <= 0 || rawNy <= 0 || rawHeights.length < rawNx * rawNy) {
    throw new VectricImportError({ code: 'no-geometry', detail: 'Empty relief grid' })
  }

  const shiftX = options.worldShiftX ?? 0
  const shiftY = options.worldShiftY ?? 0

  // Determine canonical Z shift so the relief sits cleanly above `floorZ >= 0`
  let rawMinZ = Infinity
  let rawMaxZ = -Infinity
  for (let i = 0; i < rawNx * rawNy; i += 1) {
    const z = rawHeights[i]
    if (!isTransparentHeight(z)) {
      if (z < rawMinZ) rawMinZ = z
      if (z > rawMaxZ) rawMaxZ = z
    }
  }
  if (!Number.isFinite(rawMinZ) || !Number.isFinite(rawMaxZ)) {
    throw new VectricImportError({
      code: 'no-geometry',
      detail: 'Relief heightfield contains only transparent sentinel pixels',
    })
  }

  let zOffset = 0
  if (rawMaxZ <= 1e-5 && rawMinZ < 0) {
    // Recessed carving below Z=0 top-of-block datum
    const refThickness = options.stockThicknessInGridUnits ?? Math.abs(rawMinZ)
    zOffset = Math.max(Math.abs(rawMinZ), refThickness)
  } else if (rawMinZ < 0) {
    zOffset = -rawMinZ
  }

  const shiftedMinZ = rawMinZ + zOffset
  const shiftedMaxZ = rawMaxZ + zOffset
  const minSolidDepth = Math.max(1e-3, surfaceTolerance * 2)
  const requestedFloorZ =
    options.baseFloorZ !== undefined && Number.isFinite(options.baseFloorZ) && options.baseFloorZ > 0
      ? Math.min(options.baseFloorZ, shiftedMinZ)
      : 0
  let floorZ =
    shiftedMinZ >= requestedFloorZ + minSolidDepth
      ? requestedFloorZ
      : Math.max(0, shiftedMinZ - minSolidDepth)
  if (shiftedMaxZ - floorZ < minSolidDepth) {
    // Ensure flat `Z = 0` plateaus still form a non-degenerate 3D solid
    zOffset += minSolidDepth - (shiftedMaxZ - floorZ)
    floorZ = requestedFloorZ
  }

  // Pad degenerate 1-pixel wide/tall grids to 2 samples so at least one unit quad exists.
  const nx = Math.max(2, rawNx)
  const ny = Math.max(2, rawNy)
  const vertexZ = new Float32Array(nx * ny)
  for (let iy = 0; iy < ny; iy += 1) {
    const srcY = Math.min(rawNy - 1, iy)
    const srcRow = srcY * rawNx
    const dstRow = iy * nx
    for (let ix = 0; ix < nx; ix += 1) {
      const srcX = Math.min(rawNx - 1, ix)
      const z = rawHeights[srcRow + srcX]
      vertexZ[dstRow + ix] = isTransparentHeight(z) ? Number.NaN : z + zOffset
    }
  }

  const cellsX = nx - 1
  const cellsY = ny - 1
  const totalCells = cellsX * cellsY
  const activeMask = new Uint8Array(totalCells)
  let activeCellCount = 0

  for (let cy = 0; cy < cellsY; cy += 1) {
    const vRow0 = cy * nx
    const vRow1 = (cy + 1) * nx
    const cRow = cy * cellsX
    for (let cx = 0; cx < cellsX; cx += 1) {
      if (
        !Number.isNaN(vertexZ[vRow0 + cx])
        && !Number.isNaN(vertexZ[vRow0 + cx + 1])
        && !Number.isNaN(vertexZ[vRow1 + cx])
        && !Number.isNaN(vertexZ[vRow1 + cx + 1])
      ) {
        activeMask[cRow + cx] = 1
        activeCellCount += 1
      }
    }
  }

  // Fallback for ultra-thin 1-pixel slivers with opaque samples but no full 2x2 opaque block
  if (activeCellCount === 0) {
    for (let cy = 0; cy < cellsY; cy += 1) {
      const vRow0 = cy * nx
      const vRow1 = (cy + 1) * nx
      const cRow = cy * cellsX
      for (let cx = 0; cx < cellsX; cx += 1) {
        const corners = [vRow0 + cx, vRow0 + cx + 1, vRow1 + cx, vRow1 + cx + 1]
        let sum = 0
        let count = 0
        for (const vi of corners) {
          if (!Number.isNaN(vertexZ[vi])) {
            sum += vertexZ[vi]
            count += 1
          }
        }
        if (count > 0) {
          const avg = sum / count
          for (const vi of corners) {
            if (Number.isNaN(vertexZ[vi])) vertexZ[vi] = avg
          }
          activeMask[cRow + cx] = 1
          activeCellCount += 1
        }
      }
    }
  }

  if (activeCellCount === 0) {
    throw new VectricImportError({
      code: 'no-geometry',
      detail: 'No active relief cells remained after filtering transparent pixels',
    })
  }

  // Heal any 2x2 diagonal-only checkerboard saddles so no corner vertex or vertical
  // edge is shared by two diagonally touching shells (strict 2-manifold guarantee).
  const ensureCellCornersFinite = (cx: number, cy: number): void => {
    const v00 = cy * nx + cx
    const v10 = cy * nx + cx + 1
    const v01 = (cy + 1) * nx + cx
    const v11 = (cy + 1) * nx + cx + 1
    let sum = 0
    let cnt = 0
    if (!Number.isNaN(vertexZ[v00])) { sum += vertexZ[v00]; cnt += 1 }
    if (!Number.isNaN(vertexZ[v10])) { sum += vertexZ[v10]; cnt += 1 }
    if (!Number.isNaN(vertexZ[v01])) { sum += vertexZ[v01]; cnt += 1 }
    if (!Number.isNaN(vertexZ[v11])) { sum += vertexZ[v11]; cnt += 1 }
    const fill = cnt > 0 ? sum / cnt : floorZ
    if (Number.isNaN(vertexZ[v00])) vertexZ[v00] = fill
    if (Number.isNaN(vertexZ[v10])) vertexZ[v10] = fill
    if (Number.isNaN(vertexZ[v01])) vertexZ[v01] = fill
    if (Number.isNaN(vertexZ[v11])) vertexZ[v11] = fill
  }

  let healedSaddle = true
  while (healedSaddle) {
    healedSaddle = false
    for (let cy = 0; cy + 1 < cellsY; cy += 1) {
      const row0 = cy * cellsX
      const row1 = (cy + 1) * cellsX
      for (let cx = 0; cx + 1 < cellsX; cx += 1) {
        const i00 = row0 + cx
        const i10 = row0 + cx + 1
        const i01 = row1 + cx
        const i11 = row1 + cx + 1
        const a00 = activeMask[i00]
        const a10 = activeMask[i10]
        const a01 = activeMask[i01]
        const a11 = activeMask[i11]
        if (a00 === 1 && a11 === 1 && a10 === 0 && a01 === 0) {
          activeMask[i10] = 1
          ensureCellCornersFinite(cx + 1, cy)
          healedSaddle = true
        } else if (a10 === 1 && a01 === 1 && a00 === 0 && a11 === 0) {
          activeMask[i00] = 1
          ensureCellCornersFinite(cx, cy)
          healedSaddle = true
        }
      }
    }
  }

  // O(1) active-cell count queries over any rectangle via 2D prefix sum
  const psW = cellsX + 1
  const prefixSum = new Int32Array(psW * (cellsY + 1))
  for (let cy = 0; cy < cellsY; cy += 1) {
    const cRow = cy * cellsX
    const pRow = cy * psW
    const pNext = (cy + 1) * psW
    let rowSum = 0
    for (let cx = 0; cx < cellsX; cx += 1) {
      rowSum += activeMask[cRow + cx]
      prefixSum[pNext + cx + 1] = prefixSum[pRow + cx + 1] + rowSum
    }
  }

  const activeRectSum = (x0: number, y0: number, x1: number, y1: number): number => {
    const cx1 = x1 < cellsX ? x1 : cellsX
    const cy1 = y1 < cellsY ? y1 : cellsY
    if (x0 >= cx1 || y0 >= cy1) return 0
    return (
      prefixSum[cy1 * psW + cx1]
      - prefixSum[y0 * psW + cx1]
      - prefixSum[cy1 * psW + x0]
      + prefixSum[y0 * psW + x0]
    )
  }

  // `leafLevel[cy * cellsX + cx]` stores the quadtree level `0..MAX_QUAD_LEVEL`
  // of the leaf covering cell `(cx, cy)`, or `EMPTY_LEVEL` for transparent cells.
  const leafLevel = new Uint8Array(totalCells)
  const levelQueues: IntQueue[] = Array.from({ length: MAX_QUAD_LEVEL + 1 }, () => new IntQueue(256))
  const topVertMap = new Int32Array(nx * ny)

  const isEmptyCell = (cx: number, cy: number): boolean => {
    if (cx < 0 || cx >= cellsX || cy < 0 || cy >= cellsY) return true
    return leafLevel[cy * cellsX + cx] === EMPTY_LEVEL
  }

  const runQuadtreePass = (tol: number): {
    leafOrigins: Int32Array
    leafMeta: Uint8Array
    leafWrite: number
    triangleCount: number
    sharedCornerCount: number
  } => {
    leafLevel.fill(EMPTY_LEVEL)
    for (let k = 0; k <= MAX_QUAD_LEVEL; k += 1) {
      levelQueues[k].clear()
    }

    const fillLeaf = (x0: number, y0: number, level: number): void => {
      const s = 1 << level
      for (let dy = 0; dy < s; dy += 1) {
        const row = (y0 + dy) * cellsX + x0
        leafLevel.fill(level, row, row + s)
      }
      levelQueues[level].push(y0 * cellsX + x0)
    }

    const quadExceedsTwoTriTolerance = (x0: number, y0: number, size: number): boolean => {
      const x1 = x0 + size
      const y1 = y0 + size
      const z00 = vertexZ[y0 * nx + x0]
      const z10 = vertexZ[y0 * nx + x1]
      const z11 = vertexZ[y1 * nx + x1]
      const z01 = vertexZ[y1 * nx + x0]
      const invS = 1 / size
      const dz10 = z10 - z00
      const dz11_10 = z11 - z10
      const dz11_01 = z11 - z01
      const dz01 = z01 - z00

      // Fast-reject probes at center and edge midpoints before full scan
      const half = size >> 1
      if (Math.abs(vertexZ[(y0 + half) * nx + (x0 + half)] - 0.5 * (z00 + z11)) > tol) return true
      if (Math.abs(vertexZ[y0 * nx + (x0 + half)] - 0.5 * (z00 + z10)) > tol) return true
      if (Math.abs(vertexZ[y1 * nx + (x0 + half)] - 0.5 * (z01 + z11)) > tol) return true
      if (Math.abs(vertexZ[(y0 + half) * nx + x0] - 0.5 * (z00 + z01)) > tol) return true
      if (Math.abs(vertexZ[(y0 + half) * nx + x1] - 0.5 * (z10 + z11)) > tol) return true

      for (let dy = 0; dy <= size; dy += 1) {
        const row = (y0 + dy) * nx + x0
        // Lower-right triangle `(00, 10, 11)`: `dx >= dy`
        const baseLR = z00 + dy * dz11_10 * invS
        const stepLR = dz10 * invS
        for (let dx = dy; dx <= size; dx += 1) {
          if (Math.abs(vertexZ[row + dx] - (baseLR + dx * stepLR)) > tol) return true
        }
        // Upper-left triangle `(00, 11, 01)`: `dx < dy`
        const baseUL = z00 + dy * dz01 * invS
        const stepUL = dz11_01 * invS
        for (let dx = 0; dx < dy; dx += 1) {
          if (Math.abs(vertexZ[row + dx] - (baseUL + dx * stepUL)) > tol) return true
        }
      }
      return false
    }

    const buildSubtree = (x0: number, y0: number, level: number): void => {
      const s = 1 << level
      const sum = activeRectSum(x0, y0, x0 + s, y0 + s)
      if (sum === 0) return

      if (level === 0) {
        leafLevel[y0 * cellsX + x0] = 0
        levelQueues[0].push(y0 * cellsX + x0)
        return
      }

      if (sum === s * s && !quadExceedsTwoTriTolerance(x0, y0, s)) {
        fillLeaf(x0, y0, level)
        return
      }

      const childLevel = level - 1
      const half = s >> 1
      buildSubtree(x0, y0, childLevel)
      if (x0 + half < cellsX) buildSubtree(x0 + half, y0, childLevel)
      if (y0 + half < cellsY) buildSubtree(x0, y0 + half, childLevel)
      if (x0 + half < cellsX && y0 + half < cellsY) buildSubtree(x0 + half, y0 + half, childLevel)
    }

    const tilesX = Math.ceil(cellsX / MAX_QUAD_SIZE)
    const tilesY = Math.ceil(cellsY / MAX_QUAD_SIZE)
    for (let ty = 0; ty < tilesY; ty += 1) {
      for (let tx = 0; tx < tilesX; tx += 1) {
        buildSubtree(tx * MAX_QUAD_SIZE, ty * MAX_QUAD_SIZE, MAX_QUAD_LEVEL)
      }
    }

    const splitLeaf = (x0: number, y0: number, level: number): void => {
      const childLevel = level - 1
      const half = 1 << childLevel
      fillLeaf(x0, y0, childLevel)
      fillLeaf(x0 + half, y0, childLevel)
      fillLeaf(x0, y0 + half, childLevel)
      fillLeaf(x0 + half, y0 + half, childLevel)
    }

    // Enforce 2:1 neighbor balance in one bottom-up pass (`k = 0 .. MAX_QUAD_LEVEL - 2`)
    const balanceNeighborCell = (ncx: number, ncy: number, maxAllowedLevel: number): void => {
      if (ncx < 0 || ncx >= cellsX || ncy < 0 || ncy >= cellsY) return
      const idx = ncy * cellsX + ncx
      while (true) {
        const nLev = leafLevel[idx]
        if (nLev === EMPTY_LEVEL || nLev <= maxAllowedLevel) return
        const ns = 1 << nLev
        const mask = ~(ns - 1)
        splitLeaf(ncx & mask, ncy & mask, nLev)
      }
    }

    const enforceTwoToOneBalance = (): void => {
      for (let k = 0; k <= MAX_QUAD_LEVEL - 2; k += 1) {
        const s = 1 << k
        const maxNb = k + 1
        const q = levelQueues[k]
        for (let i = 0; i < q.length; i += 1) {
          const packed = q.data[i]
          if (leafLevel[packed] !== k) continue
          const y0 = Math.floor(packed / cellsX)
          const x0 = packed - y0 * cellsX
          balanceNeighborCell(x0 - 1, y0, maxNb)
          balanceNeighborCell(x0 + s, y0, maxNb)
          balanceNeighborCell(x0, y0 - 1, maxNb)
          balanceNeighborCell(x0, y0 + s, maxNb)
        }
      }
    }

    enforceTwoToOneBalance()

    const isFinerNeighbor = (cx: number, cy: number, myLevel: number): boolean => {
      if (cx < 0 || cx >= cellsX || cy < 0 || cy >= cellsY) return false
      const lev = leafLevel[cy * cellsX + cx]
      return lev !== EMPTY_LEVEL && lev < myLevel
    }

    const edgeSplitMask = (x0: number, y0: number, level: number): number => {
      if (level === 0) return 0
      const s = 1 << level
      const half = s >> 1
      let mask = 0
      if (isFinerNeighbor(x0, y0 - 1, level) || isFinerNeighbor(x0 + half, y0 - 1, level)) mask |= 1
      if (isFinerNeighbor(x0 + s, y0, level) || isFinerNeighbor(x0 + s, y0 + half, level)) mask |= 2
      if (isFinerNeighbor(x0, y0 + s, level) || isFinerNeighbor(x0 + half, y0 + s, level)) mask |= 4
      if (isFinerNeighbor(x0 - 1, y0, level) || isFinerNeighbor(x0 - 1, y0 + half, level)) mask |= 8
      return mask
    }

    const quadExceedsFanTolerance = (x0: number, y0: number, size: number, mask: number): boolean => {
      const half = size >> 1
      const x1 = x0 + size
      const y1 = y0 + size
      const xm = x0 + half
      const ym = y0 + half

      const z00 = vertexZ[y0 * nx + x0]
      const z10 = vertexZ[y0 * nx + x1]
      const z11 = vertexZ[y1 * nx + x1]
      const z01 = vertexZ[y1 * nx + x0]
      const zC = vertexZ[ym * nx + xm]
      const zMS = (mask & 1) !== 0 ? vertexZ[y0 * nx + xm] : 0.5 * (z00 + z10)
      const zME = (mask & 2) !== 0 ? vertexZ[ym * nx + x1] : 0.5 * (z10 + z11)
      const zMN = (mask & 4) !== 0 ? vertexZ[y1 * nx + xm] : 0.5 * (z11 + z01)
      const zMW = (mask & 8) !== 0 ? vertexZ[ym * nx + x0] : 0.5 * (z01 + z00)

      const hasMidS = (mask & 1) !== 0
      const hasMidE = (mask & 2) !== 0
      const hasMidN = (mask & 4) !== 0
      const hasMidW = (mask & 8) !== 0

      for (let dy = 0; dy <= size; dy += 1) {
        const ry = dy - half
        const absRy = Math.abs(ry)
        const row = (y0 + dy) * nx + x0
        for (let dx = 0; dx <= size; dx += 1) {
          const rx = dx - half
          const absRx = Math.abs(rx)
          let interp: number
          if (ry <= -absRx) {
            if (!hasMidS) interp = evalTriZ(rx, ry, 0, 0, zC, -half, -half, z00, half, -half, z10)
            else if (rx <= 0) interp = evalTriZ(rx, ry, 0, 0, zC, -half, -half, z00, 0, -half, zMS)
            else interp = evalTriZ(rx, ry, 0, 0, zC, 0, -half, zMS, half, -half, z10)
          } else if (rx >= absRy) {
            if (!hasMidE) interp = evalTriZ(rx, ry, 0, 0, zC, half, -half, z10, half, half, z11)
            else if (ry <= 0) interp = evalTriZ(rx, ry, 0, 0, zC, half, -half, z10, half, 0, zME)
            else interp = evalTriZ(rx, ry, 0, 0, zC, half, 0, zME, half, half, z11)
          } else if (ry >= absRx) {
            if (!hasMidN) interp = evalTriZ(rx, ry, 0, 0, zC, half, half, z11, -half, half, z01)
            else if (rx >= 0) interp = evalTriZ(rx, ry, 0, 0, zC, half, half, z11, 0, half, zMN)
            else interp = evalTriZ(rx, ry, 0, 0, zC, 0, half, zMN, -half, half, z01)
          } else {
            if (!hasMidW) interp = evalTriZ(rx, ry, 0, 0, zC, -half, half, z01, -half, -half, z00)
            else if (ry >= 0) interp = evalTriZ(rx, ry, 0, 0, zC, -half, half, z01, -half, 0, zMW)
            else interp = evalTriZ(rx, ry, 0, 0, zC, -half, 0, zMW, -half, -half, z00)
          }
          if (Math.abs(vertexZ[row + dx] - interp) > tol) return true
        }
      }
      return false
    }

    let refinedAny = true
    while (refinedAny) {
      refinedAny = false
      for (let k = MAX_QUAD_LEVEL; k >= 1; k -= 1) {
        const s = 1 << k
        const q = levelQueues[k]
        const count = q.length
        for (let i = 0; i < count; i += 1) {
          const packed = q.data[i]
          if (leafLevel[packed] !== k) continue
          const y0 = Math.floor(packed / cellsX)
          const x0 = packed - y0 * cellsX
          const mask = edgeSplitMask(x0, y0, k)
          const exceeds = mask === 0
            ? quadExceedsTwoTriTolerance(x0, y0, s)
            : quadExceedsFanTolerance(x0, y0, s, mask)
          if (exceeds) {
            splitLeaf(x0, y0, k)
            refinedAny = true
          }
        }
      }
      if (refinedAny) {
        enforceTwoToOneBalance()
      }
    }

    topVertMap.fill(-1)
    let sharedCornerCount = 0
    const markVertex = (vx: number, vy: number): void => {
      const idx = vy * nx + vx
      if (topVertMap[idx] === -1) {
        topVertMap[idx] = sharedCornerCount
        sharedCornerCount += 1
      }
    }

    let totalLeafCount = 0
    for (let k = 0; k <= MAX_QUAD_LEVEL; k += 1) {
      const q = levelQueues[k]
      for (let i = 0; i < q.length; i += 1) {
        if (leafLevel[q.data[i]] === k) totalLeafCount += 1
      }
    }

    const leafOrigins = new Int32Array(totalLeafCount)
    const leafMeta = new Uint8Array(totalLeafCount)
    let leafWrite = 0
    let triangleCount = 0

    for (let k = 0; k <= MAX_QUAD_LEVEL; k += 1) {
      const s = 1 << k
      const half = s >> 1
      const q = levelQueues[k]
      for (let i = 0; i < q.length; i += 1) {
        const packed = q.data[i]
        if (leafLevel[packed] !== k) continue
        const y0 = Math.floor(packed / cellsX)
        const x0 = packed - y0 * cellsX
        const mask = edgeSplitMask(x0, y0, k)

        leafOrigins[leafWrite] = packed
        leafMeta[leafWrite] = k | (mask << 4)
        leafWrite += 1

        markVertex(x0, y0)
        markVertex(x0 + s, y0)
        markVertex(x0 + s, y0 + s)
        markVertex(x0, y0 + s)
        if (mask !== 0) {
          markVertex(x0 + half, y0 + half)
          if (mask & 1) markVertex(x0 + half, y0)
          if (mask & 2) markVertex(x0 + s, y0 + half)
          if (mask & 4) markVertex(x0 + half, y0 + s)
          if (mask & 8) markVertex(x0, y0 + half)
        }

        const topTris = mask === 0 ? 2 : 4 + popcount4(mask)
        triangleCount += topTris * 2

        if (mask & 1) {
          if (isEmptyCell(x0, y0 - 1)) triangleCount += 2
          if (isEmptyCell(x0 + half, y0 - 1)) triangleCount += 2
        } else if (isEmptyCell(x0, y0 - 1)) {
          triangleCount += 2
        }

        if (mask & 2) {
          if (isEmptyCell(x0 + s, y0)) triangleCount += 2
          if (isEmptyCell(x0 + s, y0 + half)) triangleCount += 2
        } else if (isEmptyCell(x0 + s, y0)) {
          triangleCount += 2
        }

        if (mask & 4) {
          if (isEmptyCell(x0 + half, y0 + s)) triangleCount += 2
          if (isEmptyCell(x0, y0 + s)) triangleCount += 2
        } else if (isEmptyCell(x0, y0 + s)) {
          triangleCount += 2
        }

        if (mask & 8) {
          if (isEmptyCell(x0 - 1, y0 + half)) triangleCount += 2
          if (isEmptyCell(x0 - 1, y0)) triangleCount += 2
        } else if (isEmptyCell(x0 - 1, y0)) {
          triangleCount += 2
        }
      }
    }

    return { leafOrigins, leafMeta, leafWrite, triangleCount, sharedCornerCount }
  }

  let appliedTolerance = surfaceTolerance
  let passResult = runQuadtreePass(appliedTolerance)

  if (autoRelaxTolerance && passResult.triangleCount > maxTriangles) {
    for (const candidate of TOLERANCE_RELAX_LADDER) {
      if (candidate <= appliedTolerance * (1 + 1e-6)) continue
      appliedTolerance = candidate
      passResult = runQuadtreePass(appliedTolerance)
      if (passResult.triangleCount <= maxTriangles) break
    }
  }

  const { leafOrigins, leafMeta, leafWrite, triangleCount, sharedCornerCount } = passResult

  // Check cap BEFORE allocating vertex/index buffers (matching `stepTessellation.ts`);
  // never silently coarsen unless `autoRelaxTolerance` was explicitly enabled.
  if (triangleCount > maxTriangles) {
    throw new VectricImportError({
      code: 'too-many-triangles',
      limit: maxTriangles,
    })
  }

  // Release temporary queues before allocating mesh buffers
  for (let k = 0; k <= MAX_QUAD_LEVEL; k += 1) {
    levelQueues[k].clear()
  }

  // `[0 .. sharedCornerCount - 1]` = top vertices; `[sharedCornerCount .. 2*sharedCornerCount - 1]` = bottom vertices
  const totalVertices = sharedCornerCount * 2
  const positions = new Float32Array(totalVertices * 3)
  const index = new Uint32Array(triangleCount * 3)

  const stepXWorld = (xMax - xMin) / cellsX
  const stepYWorld = (yMax - yMin) / cellsY

  for (let vy = 0; vy < ny; vy += 1) {
    const yw = oy + yMin + vy * stepYWorld + shiftY
    const vRow = vy * nx
    for (let vx = 0; vx < nx; vx += 1) {
      const topIdx = topVertMap[vRow + vx]
      if (topIdx === -1) continue
      const botIdx = sharedCornerCount + topIdx
      const xw = ox + xMin + vx * stepXWorld + shiftX
      const zw = vertexZ[vRow + vx]

      const tBase = topIdx * 3
      positions[tBase] = xw
      positions[tBase + 1] = yw
      positions[tBase + 2] = zw

      const bBase = botIdx * 3
      positions[bBase] = xw
      positions[bBase + 1] = yw
      positions[bBase + 2] = floorZ
    }
  }

  let nextIdx = 0
  const pushTri = (a: number, b: number, c: number): void => {
    index[nextIdx] = a
    index[nextIdx + 1] = b
    index[nextIdx + 2] = c
    nextIdx += 3
  }

  const pushSkirt = (tStart: number, tEnd: number): void => {
    const bStart = sharedCornerCount + tStart
    const bEnd = sharedCornerCount + tEnd
    index[nextIdx] = tEnd
    index[nextIdx + 1] = tStart
    index[nextIdx + 2] = bStart
    index[nextIdx + 3] = tEnd
    index[nextIdx + 4] = bStart
    index[nextIdx + 5] = bEnd
    nextIdx += 6
  }

  // Emit top faces, paired bottom faces, and outward-wound boundary skirts (100% 2-manifold)
  for (let li = 0; li < leafWrite; li += 1) {
    const packed = leafOrigins[li]
    const meta = leafMeta[li]
    const level = meta & 0x0f
    const mask = meta >> 4
    const s = 1 << level
    const half = s >> 1
    const y0 = Math.floor(packed / cellsX)
    const x0 = packed - y0 * cellsX

    const t00 = topVertMap[y0 * nx + x0]
    const t10 = topVertMap[y0 * nx + (x0 + s)]
    const t11 = topVertMap[(y0 + s) * nx + (x0 + s)]
    const t01 = topVertMap[(y0 + s) * nx + x0]

    const b00 = sharedCornerCount + t00
    const b10 = sharedCornerCount + t10
    const b11 = sharedCornerCount + t11
    const b01 = sharedCornerCount + t01

    if (mask === 0) {
      // Unsplit quad: 2 top triangles (+Z) + 2 bottom triangles (-Z)
      pushTri(t00, t10, t11)
      pushTri(t00, t11, t01)
      pushTri(b00, b11, b10)
      pushTri(b00, b01, b11)

      if (isEmptyCell(x0, y0 - 1)) pushSkirt(t00, t10)
      if (isEmptyCell(x0 + s, y0)) pushSkirt(t10, t11)
      if (isEmptyCell(x0, y0 + s)) pushSkirt(t11, t01)
      if (isEmptyCell(x0 - 1, y0)) pushSkirt(t01, t00)
      continue
    }

    const tC = topVertMap[(y0 + half) * nx + (x0 + half)]
    const bC = sharedCornerCount + tC

    // South edge (`t00 -> t10`)
    if (mask & 1) {
      const tMS = topVertMap[y0 * nx + (x0 + half)]
      const bMS = sharedCornerCount + tMS
      pushTri(tC, t00, tMS)
      pushTri(tC, tMS, t10)
      pushTri(bC, bMS, b00)
      pushTri(bC, b10, bMS)
      if (isEmptyCell(x0, y0 - 1)) pushSkirt(t00, tMS)
      if (isEmptyCell(x0 + half, y0 - 1)) pushSkirt(tMS, t10)
    } else {
      pushTri(tC, t00, t10)
      pushTri(bC, b10, b00)
      if (isEmptyCell(x0, y0 - 1)) pushSkirt(t00, t10)
    }

    // East edge (`t10 -> t11`)
    if (mask & 2) {
      const tME = topVertMap[(y0 + half) * nx + (x0 + s)]
      const bME = sharedCornerCount + tME
      pushTri(tC, t10, tME)
      pushTri(tC, tME, t11)
      pushTri(bC, bME, b10)
      pushTri(bC, b11, bME)
      if (isEmptyCell(x0 + s, y0)) pushSkirt(t10, tME)
      if (isEmptyCell(x0 + s, y0 + half)) pushSkirt(tME, t11)
    } else {
      pushTri(tC, t10, t11)
      pushTri(bC, b11, b10)
      if (isEmptyCell(x0 + s, y0)) pushSkirt(t10, t11)
    }

    // North edge (`t11 -> t01`)
    if (mask & 4) {
      const tMN = topVertMap[(y0 + s) * nx + (x0 + half)]
      const bMN = sharedCornerCount + tMN
      pushTri(tC, t11, tMN)
      pushTri(tC, tMN, t01)
      pushTri(bC, bMN, b11)
      pushTri(bC, b01, bMN)
      if (isEmptyCell(x0 + half, y0 + s)) pushSkirt(t11, tMN)
      if (isEmptyCell(x0, y0 + s)) pushSkirt(tMN, t01)
    } else {
      pushTri(tC, t11, t01)
      pushTri(bC, b01, b11)
      if (isEmptyCell(x0, y0 + s)) pushSkirt(t11, t01)
    }

    // West edge (`t01 -> t00`)
    if (mask & 8) {
      const tMW = topVertMap[(y0 + half) * nx + x0]
      const bMW = sharedCornerCount + tMW
      pushTri(tC, t01, tMW)
      pushTri(tC, tMW, t00)
      pushTri(bC, bMW, b01)
      pushTri(bC, b00, bMW)
      if (isEmptyCell(x0 - 1, y0 + half)) pushSkirt(t01, tMW)
      if (isEmptyCell(x0 - 1, y0)) pushSkirt(tMW, t00)
    } else {
      pushTri(tC, t01, t00)
      pushTri(bC, b00, b01)
      if (isEmptyCell(x0 - 1, y0)) pushSkirt(t01, t00)
    }
  }

  return {
    positions,
    index,
    triangleCount: nextIdx / 3,
    vertexCount: totalVertices,
    appliedTolerance,
  }
}

function simplifyClosedLoopDouglasPeucker(
  pts: Array<{ x: number; y: number }>,
  tolerance: number,
): Float32Array {
  const n = pts.length
  if (n <= 3) {
    const out = new Float32Array(n * 2)
    for (let i = 0; i < n; i += 1) {
      out[i * 2] = pts[i].x
      out[i * 2 + 1] = pts[i].y
    }
    return out
  }

  const sqTol = tolerance * tolerance
  const keep = new Uint8Array(n)
  keep[0] = 1
  const half = Math.floor(n / 2)
  keep[half] = 1

  const stack: Array<[number, number]> = [
    [0, half],
    [half, n],
  ]

  while (stack.length > 0) {
    const [start, end] = stack.pop()!
    if (end - start <= 1) continue
    const a = pts[start]
    const b = pts[end % n]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lenSq = dx * dx + dy * dy
    let maxDistSq = -1
    let maxIdx = -1

    for (let i = start + 1; i < end; i += 1) {
      const p = pts[i]
      let distSq: number
      if (lenSq <= 1e-18) {
        const px = p.x - a.x
        const py = p.y - a.y
        distSq = px * px + py * py
      } else {
        const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq
        const qx = a.x + t * dx
        const qy = a.y + t * dy
        const ex = p.x - qx
        const ey = p.y - qy
        distSq = ex * ex + ey * ey
      }
      if (distSq > maxDistSq) {
        maxDistSq = distSq
        maxIdx = i
      }
    }

    if (maxIdx !== -1 && maxDistSq > sqTol) {
      keep[maxIdx] = 1
      stack.push([start, maxIdx], [maxIdx, end])
    }
  }

  let keptCount = 0
  for (let i = 0; i < n; i += 1) {
    if (keep[i]) keptCount += 1
  }
  if (keptCount < 3) {
    keep.fill(0)
    keep[0] = 1
    keep[Math.floor(n / 3)] = 1
    keep[Math.floor((2 * n) / 3)] = 1
    keptCount = 3
  }

  const out = new Float32Array(keptCount * 2)
  let w = 0
  for (let i = 0; i < n; i += 1) {
    if (!keep[i]) continue
    out[w] = pts[i].x
    out[w + 1] = pts[i].y
    w += 2
  }
  return out
}

function traceMaskBoundaryLoops(
  mask: Uint8Array,
  cellsX: number,
  cellsY: number,
  x0World: number,
  y0World: number,
  stepX: number,
  stepY: number,
  simplifyTol: number,
): Float32Array[] {
  const vxStride = cellsX + 1
  // Directed half-edges `(startVertex, dir)` where dir: 0=+X, 1=+Y, 2=-X, 3=-Y
  // An active cell `(cx, cy)` with empty neighbor emits a CCW boundary edge.
  const outgoing = new Map<number, number[]>()
  const addEdge = (svx: number, svy: number, evx: number, evy: number, dir: number): void => {
    const startKey = svy * vxStride + svx
    const endKey = evy * vxStride + evx
    const packed = endKey * 4 + dir
    let list = outgoing.get(startKey)
    if (!list) {
      list = [packed]
      outgoing.set(startKey, list)
    } else {
      list.push(packed)
    }
  }

  for (let cy = 0; cy < cellsY; cy += 1) {
    const row = cy * cellsX
    for (let cx = 0; cx < cellsX; cx += 1) {
      if (mask[row + cx] === 0) continue
      if (cy === 0 || mask[(cy - 1) * cellsX + cx] === 0) addEdge(cx, cy, cx + 1, cy, 0)
      if (cx + 1 === cellsX || mask[row + cx + 1] === 0) addEdge(cx + 1, cy, cx + 1, cy + 1, 1)
      if (cy + 1 === cellsY || mask[(cy + 1) * cellsX + cx] === 0) addEdge(cx + 1, cy + 1, cx, cy + 1, 2)
      if (cx === 0 || mask[row + cx - 1] === 0) addEdge(cx, cy + 1, cx, cy, 3)
    }
  }

  const loopsWithArea: Array<{ area: number; data: Float32Array }> = []
  for (const [startV, edges] of outgoing.entries()) {
    while (edges.length > 0) {
      const firstPacked = edges.pop()!
      if (edges.length === 0) outgoing.delete(startV)
      let currV = Math.floor(firstPacked / 4)
      let currDir = firstPacked - currV * 4
      const rawVerts: number[] = [startV]

      while (currV !== startV) {
        rawVerts.push(currV)
        const nextEdges = outgoing.get(currV)
        if (!nextEdges || nextEdges.length === 0) break
        let pickIdx = 0
        if (nextEdges.length > 1) {
          // Leftmost turn relative to `currDir` (`(dir - currDir + 4) % 4`: 1=left, 0=straight, 3=right)
          const prefOrder = [(currDir + 1) & 3, currDir, (currDir + 3) & 3, (currDir + 2) & 3]
          for (const pref of prefOrder) {
            const idx = nextEdges.findIndex((p) => (p & 3) === pref)
            if (idx !== -1) {
              pickIdx = idx
              break
            }
          }
        }
        const nextPacked = nextEdges[pickIdx]
        nextEdges.splice(pickIdx, 1)
        if (nextEdges.length === 0) outgoing.delete(currV)
        currV = Math.floor(nextPacked / 4)
        currDir = nextPacked - currV * 4
      }

      if (rawVerts.length < 3) continue
      const pts: Array<{ x: number; y: number }> = new Array(rawVerts.length)
      let area2 = 0
      for (let i = 0; i < rawVerts.length; i += 1) {
        const vk = rawVerts[i]
        const vy = Math.floor(vk / vxStride)
        const vx = vk - vy * vxStride
        pts[i] = { x: x0World + vx * stepX, y: y0World + vy * stepY }
      }
      for (let i = 0; i < pts.length; i += 1) {
        const p1 = pts[i]
        const p2 = pts[(i + 1) % pts.length]
        area2 += p1.x * p2.y - p2.x * p1.y
      }
      const simplified = simplifyClosedLoopDouglasPeucker(pts, simplifyTol)
      if (simplified.length >= 6) {
        loopsWithArea.push({ area: Math.abs(area2 * 0.5), data: simplified })
      }
    }
  }

  loopsWithArea.sort((a, b) => b.area - a.area)
  return loopsWithArea.map((l) => l.data)
}

function renderHeightfieldTopViewRgba(grid: DecodedReliefGrid): {
  rgba: Uint8ClampedArray
  width: number
  height: number
} {
  const { nx, ny, heights, xMin, yMin, xMax, yMax, zMin, zMax } = grid
  const widthWorld = Math.max(1e-9, xMax - xMin)
  const heightWorld = Math.max(1e-9, yMax - yMin)
  const depthWorld = zMax - zMin
  const maxPx = 1024
  const scale = maxPx / Math.max(widthWorld, heightWorld)
  const width = Math.max(1, Math.round(widthWorld * scale))
  const height = Math.max(1, Math.round(heightWorld * scale))
  const rgba = new Uint8ClampedArray(width * height * 4)
  const dxStep = (xMax - xMin) / Math.max(1, nx - 1)
  const dyStep = (yMax - yMin) / Math.max(1, ny - 1)
  const twoDx = 2 * dxStep
  const twoDy = 2 * dyStep

  for (let py = 0; py < height; py += 1) {
    // Image row 0 = top (`yMax` in Y-up grid space)
    const iy = Math.max(0, Math.min(ny - 1, Math.round(((height - 1 - py) / Math.max(1, height - 1)) * (ny - 1))))
    const iyPrev = Math.max(0, iy - 1)
    const iyNext = Math.min(ny - 1, iy + 1)
    const row = iy * nx
    const rowPrev = iyPrev * nx
    const rowNext = iyNext * nx
    const outRow = py * width

    for (let px = 0; px < width; px += 1) {
      const ix = Math.max(0, Math.min(nx - 1, Math.round((px / Math.max(1, width - 1)) * (nx - 1))))
      const z = heights[row + ix]
      const base = (outRow + px) * 4
      let shade = 0.34
      let zT = 0.35
      if (!isTransparentHeight(z)) {
        const ixPrev = Math.max(0, ix - 1)
        const ixNext = Math.min(nx - 1, ix + 1)
        const zL = heights[row + ixPrev]
        const zR = heights[row + ixNext]
        const zD = heights[rowPrev + ix]
        const zU = heights[rowNext + ix]
        const dzdx = !isTransparentHeight(zL) && !isTransparentHeight(zR) ? (zR - zL) / twoDx : 0
        const dzdy = !isTransparentHeight(zD) && !isTransparentHeight(zU) ? (zU - zD) / twoDy : 0
        const nX = -dzdx
        const nY = -dzdy
        const nLen = Math.hypot(nX, nY, 1) || 1
        const topLight = Math.max(0, 1 / nLen)
        const sideLight = Math.max(0, (-0.35 * nX - 0.45 * nY + 0.82) / nLen)
        shade = Math.max(0.18, Math.min(1, 0.35 + topLight * 0.45 + sideLight * 0.2))
        if (depthWorld > 1e-9) zT = (z - zMin) / depthWorld
      }
      rgba[base] = Math.round((52 + zT * 72) * shade)
      rgba[base + 1] = Math.round((92 + zT * 80) * shade)
      rgba[base + 2] = Math.round((118 + zT * 88) * shade)
      rgba[base + 3] = 255
    }
  }

  return { rgba, width, height }
}

interface PreparedReliefIsland {
  grid: DecodedReliefGrid
  mask: Uint8Array | null
  cellsX: number
  cellsY: number
  stepX: number
  stepY: number
  baseFloorZ?: number
}

function prepareReliefGridIslands(
  grid: DecodedReliefGrid,
  options: { minSpeckSpanInGridUnits?: number; maxIslands?: number; baseFloorZ?: number },
): PreparedReliefIsland[] {
  const { nx: rawNx, ny: rawNy, heights: rawHeights, xMin, yMin, xMax, yMax, ox, oy } = grid
  if (rawNx <= 0 || rawNy <= 0 || rawHeights.length < rawNx * rawNy) {
    throw new VectricImportError({ code: 'no-geometry', detail: 'Empty relief grid' })
  }

  const nx = Math.max(2, rawNx)
  const ny = Math.max(2, rawNy)
  const cellsX = nx - 1
  const cellsY = ny - 1
  const totalCells = cellsX * cellsY
  const activeMask = new Uint8Array(totalCells)
  let activeCellCount = 0

  for (let cy = 0; cy < cellsY; cy += 1) {
    const srcY0 = Math.min(rawNy - 1, cy)
    const srcY1 = Math.min(rawNy - 1, cy + 1)
    const r0 = srcY0 * rawNx
    const r1 = srcY1 * rawNx
    const cRow = cy * cellsX
    for (let cx = 0; cx < cellsX; cx += 1) {
      const sx0 = Math.min(rawNx - 1, cx)
      const sx1 = Math.min(rawNx - 1, cx + 1)
      if (
        !isTransparentHeight(rawHeights[r0 + sx0])
        && !isTransparentHeight(rawHeights[r0 + sx1])
        && !isTransparentHeight(rawHeights[r1 + sx0])
        && !isTransparentHeight(rawHeights[r1 + sx1])
      ) {
        activeMask[cRow + cx] = 1
        activeCellCount += 1
      }
    }
  }

  const stepX = (xMax - xMin) / cellsX
  const stepY = (yMax - yMin) / cellsY

  if (activeCellCount === 0) {
    return [{
      grid,
      mask: null,
      cellsX,
      cellsY,
      stepX,
      stepY,
      ...(options.baseFloorZ !== undefined ? { baseFloorZ: options.baseFloorZ } : {}),
    }]
  }

  // 4-connected BFS on `activeMask`
  const labels = new Int32Array(totalCells)
  labels.fill(-1)
  const bfsQueue = new Int32Array(activeCellCount)
  interface IslandBox {
    id: number
    cxMin: number
    cxMax: number
    cyMin: number
    cyMax: number
    cellCount: number
  }
  const islands: IslandBox[] = []
  let nextId = 0

  for (let start = 0; start < totalCells; start += 1) {
    if (activeMask[start] === 0 || labels[start] !== -1) continue
    const id = nextId
    nextId += 1
    labels[start] = id
    let head = 0
    let tail = 0
    bfsQueue[tail] = start
    tail += 1
    let cxMin = cellsX
    let cxMax = 0
    let cyMin = cellsY
    let cyMax = 0

    const enqueue = (ncx: number, ncy: number): void => {
      if (ncx < 0 || ncx >= cellsX || ncy < 0 || ncy >= cellsY) return
      const nIdx = ncy * cellsX + ncx
      if (activeMask[nIdx] === 1 && labels[nIdx] === -1) {
        labels[nIdx] = id
        bfsQueue[tail] = nIdx
        tail += 1
      }
    }

    while (head < tail) {
      const curr = bfsQueue[head]
      head += 1
      const cy = Math.floor(curr / cellsX)
      const cx = curr - cy * cellsX
      if (cx < cxMin) cxMin = cx
      if (cx > cxMax) cxMax = cx
      if (cy < cyMin) cyMin = cy
      if (cy > cyMax) cyMax = cy

      enqueue(cx - 1, cy)
      enqueue(cx + 1, cy)
      enqueue(cx, cy - 1)
      enqueue(cx, cy + 1)
    }

    islands.push({ id, cxMin, cxMax, cyMin, cyMax, cellCount: tail })
  }

  const minSpeckSpan = options.minSpeckSpanInGridUnits ?? 0
  const maxIslands = options.maxIslands ?? 64

  let activeIslands = islands
  if (islands.length > 1 && minSpeckSpan > 0) {
    let totalArea = 0
    for (const isl of islands) {
      totalArea += (isl.cxMax - isl.cxMin + 1) * stepX * (isl.cyMax - isl.cyMin + 1) * stepY
    }
    const filtered = islands.filter((isl) => {
      const dx = (isl.cxMax - isl.cxMin + 1) * stepX
      const dy = (isl.cyMax - isl.cyMin + 1) * stepY
      return !(dx < minSpeckSpan && dy < minSpeckSpan && isl.cellCount < 30 && dx * dy < 1e-4 * totalArea)
    })
    if (filtered.length > 0) activeIslands = filtered
  }

  if (activeIslands.length === 1 || activeIslands.length > maxIslands) {
    return [{
      grid,
      mask: activeMask,
      cellsX,
      cellsY,
      stepX,
      stepY,
      ...(options.baseFloorZ !== undefined ? { baseFloorZ: options.baseFloorZ } : {}),
    }]
  }

  const prepared: PreparedReliefIsland[] = []
  for (const isl of activeIslands) {
    const subCellsX = isl.cxMax - isl.cxMin + 1
    const subCellsY = isl.cyMax - isl.cyMin + 1
    const subNx = subCellsX + 1
    const subNy = subCellsY + 1
    const subHeights = new Float32Array(subNx * subNy)
    subHeights.fill(TRANSPARENT_RELIEF_SENTINEL)
    const subMask = new Uint8Array(subCellsX * subCellsY)

    let subZMin = Infinity
    let subZMax = -Infinity
    const markSubVert = (vx: number, vy: number): void => {
      const dstIdx = (vy - isl.cyMin) * subNx + (vx - isl.cxMin)
      if (!isTransparentHeight(subHeights[dstIdx])) return
      const sx = Math.min(rawNx - 1, vx)
      const sy = Math.min(rawNy - 1, vy)
      const z = rawHeights[sy * rawNx + sx]
      if (isTransparentHeight(z)) return
      subHeights[dstIdx] = z
      if (z < subZMin) subZMin = z
      if (z > subZMax) subZMax = z
    }

    for (let cy = isl.cyMin; cy <= isl.cyMax; cy += 1) {
      const srcRow = cy * cellsX
      const subRow = (cy - isl.cyMin) * subCellsX
      for (let cx = isl.cxMin; cx <= isl.cxMax; cx += 1) {
        if (labels[srcRow + cx] !== isl.id) continue
        subMask[subRow + (cx - isl.cxMin)] = 1
        markSubVert(cx, cy)
        markSubVert(cx + 1, cy)
        markSubVert(cx, cy + 1)
        markSubVert(cx + 1, cy + 1)
      }
    }

    if (!Number.isFinite(subZMin) || !Number.isFinite(subZMax)) continue
    const subGrid: DecodedReliefGrid = {
      version: grid.version,
      units: grid.units,
      nx: subNx,
      ny: subNy,
      xMin: xMin + isl.cxMin * stepX,
      yMin: yMin + isl.cyMin * stepY,
      xMax: xMin + (isl.cxMax + 1) * stepX,
      yMax: yMin + (isl.cyMax + 1) * stepY,
      dx: stepX,
      dy: stepY,
      ox,
      oy,
      zMin: subZMin,
      zMax: subZMax,
      heights: subHeights,
    }
    prepared.push({
      grid: subGrid,
      mask: subMask,
      cellsX: subCellsX,
      cellsY: subCellsY,
      stepX,
      stepY,
      ...(options.baseFloorZ !== undefined ? { baseFloorZ: options.baseFloorZ } : {}),
    })
  }

  return prepared
}

function triangulatePreparedIslandSet(
  prepared: readonly PreparedReliefIsland[],
  options: TriangulateReliefOptions,
  onIslandStart?: (islandIndex: number) => void,
): HeightfieldIslandMesh[] {
  const maxTriangles = options.maxTriangles ?? DEFAULT_MAX_TRIANGLES
  const shiftX = options.worldShiftX ?? 0
  const shiftY = options.worldShiftY ?? 0

  const candidates = options.autoRelaxTolerance
    ? [
        options.surfaceTolerance,
        ...TOLERANCE_RELAX_LADDER.filter((c) => c > options.surfaceTolerance * (1 + 1e-6)),
      ]
    : [options.surfaceTolerance]

  for (const tol of candidates) {
    let remaining = maxTriangles
    const rawResults: RawMeshBuffers[] = []
    let exceeded = false

    for (let idx = 0; idx < prepared.length; idx += 1) {
      const entry = prepared[idx]
      if (remaining <= 0) {
        exceeded = true
        break
      }
      onIslandStart?.(idx)
      try {
        const raw = triangulateReliefGrid(entry.grid, {
          ...options,
          surfaceTolerance: tol,
          maxTriangles: remaining,
          autoRelaxTolerance: false,
          ...(entry.baseFloorZ !== undefined ? { baseFloorZ: entry.baseFloorZ } : {}),
        })
        remaining -= raw.triangleCount
        rawResults.push(raw)
      } catch (err) {
        if (err instanceof VectricImportError && err.code === 'too-many-triangles') {
          exceeded = true
          break
        }
        throw err
      }
    }

    if (!exceeded) {
      return prepared.map((entry, idx) => {
        const raw = rawResults[idx]
        const { grid, mask, cellsX, cellsY, stepX, stepY } = entry
        const silhouetteLoops = mask
          ? traceMaskBoundaryLoops(
              mask,
              cellsX,
              cellsY,
              grid.ox + grid.xMin + shiftX,
              grid.oy + grid.yMin + shiftY,
              stepX,
              stepY,
              Math.max(raw.appliedTolerance, 0.002),
            )
          : [new Float32Array([
              grid.ox + grid.xMin + shiftX, grid.oy + grid.yMin + shiftY,
              grid.ox + grid.xMax + shiftX, grid.oy + grid.yMin + shiftY,
              grid.ox + grid.xMax + shiftX, grid.oy + grid.yMax + shiftY,
              grid.ox + grid.xMin + shiftX, grid.oy + grid.yMax + shiftY,
            ])]
        const topView = renderHeightfieldTopViewRgba(grid)
        return {
          ...raw,
          silhouetteLoops,
          topViewRgba: topView.rgba,
          topViewWidth: topView.width,
          topViewHeight: topView.height,
        }
      })
    }
  }

  throw new VectricImportError({
    code: 'too-many-triangles',
    limit: maxTriangles,
  })
}

/**
 * Split a composited 2.5D heightfield into connected relief islands on its 2D
 * active-cell mask, triangulate each island (optionally auto-relaxing tolerance
 * to fit `maxTriangles` across all islands combined), and extract simplified 2D
 * silhouette loops + top-view shaded RGBA pixels inside the worker so the main
 * thread does zero slicing or 3D component union-find.
 */
export function triangulateReliefGridIslands(
  grid: DecodedReliefGrid,
  options: TriangulateReliefOptions & { minSpeckSpanInGridUnits?: number; maxIslands?: number },
): HeightfieldIslandMesh[] {
  const prepared = prepareReliefGridIslands(grid, options)
  return triangulatePreparedIslandSet(prepared, options)
}

export interface SheetReliefSurfaceInput {
  name: string
  face: FlatFace
  grid: DecodedReliefGrid
  planeOffsetZ?: number
  resampledStepIn?: number
}

export interface SheetReliefIslandMesh extends HeightfieldIslandMesh {
  name: string
  face: FlatFace
  resampledStepIn?: number
}

export interface SheetReliefIslandProgress {
  index: number
  total: number
  name: string
}

/**
 * Triangulate all islands across every relief surface on a sheet under a single
 * sheet-wide `maxTriangles` budget, auto-relaxing tolerance uniformly if the
 * combined triangle count exceeds the cap.
 */
export function triangulateSheetReliefSurfaces(
  surfaces: readonly SheetReliefSurfaceInput[],
  options: Omit<TriangulateReliefOptions, 'baseFloorZ'> & {
    minSpeckSpanInGridUnits?: number
    maxIslands?: number
    onIslandProgress?: (progress: SheetReliefIslandProgress) => void
  },
): SheetReliefIslandMesh[] {
  if (surfaces.length === 0) return []
  const prepared: PreparedReliefIsland[] = []
  const meta: Array<{ name: string; face: FlatFace; resampledStepIn?: number }> = []

  for (const surface of surfaces) {
    const surfaceIslands = prepareReliefGridIslands(surface.grid, {
      minSpeckSpanInGridUnits: options.minSpeckSpanInGridUnits,
      maxIslands: options.maxIslands,
      baseFloorZ: surface.planeOffsetZ,
    })
    for (let idx = 0; idx < surfaceIslands.length; idx += 1) {
      prepared.push(surfaceIslands[idx])
      meta.push({
        name: surfaceIslands.length > 1 ? `${surface.name} ${idx + 1}` : surface.name,
        face: surface.face,
        ...(surface.resampledStepIn !== undefined ? { resampledStepIn: surface.resampledStepIn } : {}),
      })
    }
  }

  const meshes = triangulatePreparedIslandSet(
    prepared,
    options,
    options.onIslandProgress
      ? (idx) => {
          options.onIslandProgress?.({
            index: idx,
            total: prepared.length,
            name: meta[idx].name,
          })
        }
      : undefined,
  )
  return meshes.map((mesh, idx) => ({
    ...mesh,
    name: meta[idx].name,
    face: meta[idx].face,
    ...(meta[idx].resampledStepIn !== undefined ? { resampledStepIn: meta[idx].resampledStepIn } : {}),
  }))
}

/**
 * Transform a Vectric relief island mesh from Y-up native inches into
 * canonical Y-down project stock space in a single in-place pass (zero buffer
 * copies) and return its Float32-rounded bounds.
 */
export function transformVectricReliefMeshInPlace(
  positions: Float32Array,
  index: Uint32Array,
  params: {
    face: FlatFace
    unitScale: number
    bottomFlipAxis: 'x' | 'y'
    stockW: number
    stockH: number
    stockT: number
  },
): ImportedMeshBounds {
  for (let i = 0; i + 2 < index.length; i += 3) {
    const swap = index[i + 1]
    index[i + 1] = index[i + 2]
    index[i + 2] = swap
  }

  const { face, unitScale, bottomFlipAxis, stockW, stockH, stockT } = params
  const isBottom = face === 'bottom'
  const flipY = isBottom && bottomFlipAxis === 'y'
  const flipX = isBottom && bottomFlipAxis !== 'y'

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity

  for (let k = 0; k < positions.length; k += 3) {
    let x = positions[k] * unitScale
    let y = -positions[k + 1] * unitScale
    let z = positions[k + 2] * unitScale
    if (flipY) {
      x = stockW - x
      z = stockT - z
    } else if (flipX) {
      y = stockH - y
      z = stockT - z
    }
    positions[k] = x
    positions[k + 1] = y
    positions[k + 2] = z

    const fx = positions[k]
    const fy = positions[k + 1]
    const fz = positions[k + 2]
    if (fx < minX) minX = fx
    if (fx > maxX) maxX = fx
    if (fy < minY) minY = fy
    if (fy > maxY) maxY = fy
    if (fz < minZ) minZ = fz
    if (fz > maxZ) maxZ = fz
  }

  return { minX, maxX, minY, maxY, minZ, maxZ }
}
