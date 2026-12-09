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
 * and Node unit tests. Honors PureCutCNC's `surfaceTolerance` (chordal height
 * deflection) and `MAX_STEP_TRIANGLES` (`2,000,000`) triangle budget, skipping
 * transparent `0x4B18967F` sentinel cells and sealing all outer and interior-hole
 * boundaries with crisp-normal vertical skirts and a flat bottom cap.
 */

import type { DecodedReliefGrid } from './clip3d'
import { isTransparentHeight } from './compositor'
import { VectricImportError } from './errors'

/** Default triangle cap matching `MAX_STEP_TRIANGLES` in `stepImportClient.ts` without pulling Three.js into the worker. */
const DEFAULT_MAX_TRIANGLES = 2_000_000

export interface RawMeshBuffers {
  positions: Float32Array
  index: Uint32Array
  triangleCount: number
  vertexCount: number
}

export interface TriangulateReliefOptions {
  /** Maximum vertical surface deflection in `grid.units` (`> 0`). */
  surfaceTolerance: number
  /** Triangle budget; defaults to `MAX_STEP_TRIANGLES` (`2_000_000`). */
  maxTriangles?: number
  /** Optional world-space X translation in `grid.units` (e.g. `-sheet.x0 + sheetOffsetXIn`). */
  worldShiftX?: number
  /** Optional world-space Y translation in `grid.units` (e.g. `-sheet.y1`). */
  worldShiftY?: number
  /**
   * Optional stock thickness in `grid.units` used when seating negative-Z
   * recessed reliefs (`zMax <= 0`) into canonical `[0, stockThickness]` Z space.
   */
  stockThicknessInGridUnits?: number
}

/**
 * Determine the largest integer grid stride `step` (`1, 2, 4, ...`) whose
 * bilinear interpolation across interior pixels stays within `surfaceTolerance`
 * of the native heightfield, without smoothing across transparency boundaries.
 */
function selectAdaptiveStride(
  heights: Float32Array,
  nx: number,
  ny: number,
  surfaceTolerance: number,
): { stepX: number; stepY: number } {
  if (nx <= 2 && ny <= 2) return { stepX: 1, stepY: 1 }

  const canCoarsenAxis = (axis: 'x' | 'y', candidateStep: number): boolean => {
    const limit = axis === 'x' ? nx : ny
    if (candidateStep >= limit) return false

    // Sample up to ~250k pixels evenly to bound stride analysis to < 5 ms on 16M grids
    const total = nx * ny
    const rowStep = total > 262_144 ? Math.max(1, Math.floor(Math.sqrt(total / 262_144))) : 1

    if (axis === 'x') {
      for (let iy = 0; iy < ny; iy += rowStep) {
        const row = iy * nx
        for (let ix0 = 0; ix0 + candidateStep < nx; ix0 += candidateStep) {
          const ix1 = Math.min(nx - 1, ix0 + candidateStep)
          const z0 = heights[row + ix0]
          const z1 = heights[row + ix1]
          const t0 = isTransparentHeight(z0)
          const t1 = isTransparentHeight(z1)
          for (let ix = ix0 + 1; ix < ix1; ix += 1) {
            const zm = heights[row + ix]
            const tm = isTransparentHeight(zm)
            // Never coarsen across an active <-> transparent silhouette edge if step > 2
            if (tm !== t0 || tm !== t1) {
              if (candidateStep > 2) return false
              continue
            }
            if (!tm) {
              const frac = (ix - ix0) / (ix1 - ix0)
              const interp = z0 + (z1 - z0) * frac
              if (Math.abs(zm - interp) > surfaceTolerance) return false
            }
          }
        }
      }
      return true
    }

    for (let ix = 0; ix < nx; ix += rowStep) {
      for (let iy0 = 0; iy0 + candidateStep < ny; iy0 += candidateStep) {
        const iy1 = Math.min(ny - 1, iy0 + candidateStep)
        const z0 = heights[iy0 * nx + ix]
        const z1 = heights[iy1 * nx + ix]
        const t0 = isTransparentHeight(z0)
        const t1 = isTransparentHeight(z1)
        for (let iy = iy0 + 1; iy < iy1; iy += 1) {
          const zm = heights[iy * nx + ix]
          const tm = isTransparentHeight(zm)
          if (tm !== t0 || tm !== t1) {
            if (candidateStep > 2) return false
            continue
          }
          if (!tm) {
            const frac = (iy - iy0) / (iy1 - iy0)
            const interp = z0 + (z1 - z0) * frac
            if (Math.abs(zm - interp) > surfaceTolerance) return false
          }
        }
      }
    }
    return true
  }

  let stepX = 1
  while (stepX * 2 < nx && canCoarsenAxis('x', stepX * 2)) {
    stepX *= 2
  }
  let stepY = 1
  while (stepY * 2 < ny && canCoarsenAxis('y', stepY * 2)) {
    stepY *= 2
  }
  return { stepX, stepY }
}

/**
 * Convert a 2.5D `DecodedReliefGrid` into an outward-wound watertight triangle
 * mesh (`positions`, `index`) in right-handed Y-up world coordinates.
 */
export function triangulateReliefGrid(
  grid: DecodedReliefGrid,
  options: TriangulateReliefOptions,
): RawMeshBuffers {
  const { surfaceTolerance, maxTriangles = DEFAULT_MAX_TRIANGLES } = options
  if (!Number.isFinite(surfaceTolerance) || surfaceTolerance <= 0) {
    throw new VectricImportError({ code: 'invalid-tolerance' })
  }

  const { nx, ny, heights, xMin, yMin, xMax, yMax, ox, oy } = grid
  if (nx <= 0 || ny <= 0 || heights.length < nx * ny) {
    throw new VectricImportError({ code: 'no-geometry', detail: 'Empty relief grid' })
  }

  const shiftX = options.worldShiftX ?? 0
  const shiftY = options.worldShiftY ?? 0

  // Determine canonical Z shift so the relief sits cleanly above `floorZ >= 0`
  let rawMinZ = Infinity
  let rawMaxZ = -Infinity
  for (let i = 0; i < nx * ny; i += 1) {
    const z = heights[i]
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
  let floorZ = shiftedMinZ >= minSolidDepth ? 0 : Math.max(0, shiftedMinZ - minSolidDepth)
  if (shiftedMaxZ - floorZ < minSolidDepth) {
    // Ensure flat `Z = 0` plateaus still form a non-degenerate 3D solid
    zOffset += minSolidDepth - (shiftedMaxZ - floorZ)
    floorZ = 0
  }

  let { stepX, stepY } = selectAdaptiveStride(heights, nx, ny, surfaceTolerance)
  let cellsX = 1
  let cellsY = 1
  let cellDx = xMax - xMin
  let cellDy = yMax - yMin
  let cellZ = new Float32Array(0)
  let activeMask = new Uint8Array(0)
  let activeCellCount = 0
  let boundaryEdgeCount = 0
  let triangleCount = 0

  // Build sub-grid cell heights; if an ultra-dense relief still exceeds `maxTriangles`,
  // coarsen `stepX`/`stepY` proportionally until it fits (or until a 1x1 cell remains).
  for (let pass = 0; pass < 8; pass += 1) {
    cellsX = Math.max(1, Math.ceil(nx / stepX))
    cellsY = Math.max(1, Math.ceil(ny / stepY))
    cellDx = (xMax - xMin) / cellsX
    cellDy = (yMax - yMin) / cellsY

    cellZ = new Float32Array(cellsX * cellsY)
    activeMask = new Uint8Array(cellsX * cellsY)
    activeCellCount = 0

    for (let cy = 0; cy < cellsY; cy += 1) {
      const py0 = cy * stepY
      const py1 = Math.min(ny, py0 + stepY)
      for (let cx = 0; cx < cellsX; cx += 1) {
        const px0 = cx * stepX
        const px1 = Math.min(nx, px0 + stepX)
        let sum = 0
        let count = 0
        for (let py = py0; py < py1; py += 1) {
          const row = py * nx
          for (let px = px0; px < px1; px += 1) {
            const z = heights[row + px]
            if (!isTransparentHeight(z)) {
              sum += z
              count += 1
            }
          }
        }
        const cIdx = cy * cellsX + cx
        if (count * 2 >= (px1 - px0) * (py1 - py0) && count > 0) {
          activeMask[cIdx] = 1
          cellZ[cIdx] = sum / count + zOffset
          activeCellCount += 1
        }
      }
    }

    if (activeCellCount === 0) {
      // If coarse threshold filtered out a thin sliver, keep any cell with >= 1 active pixel
      for (let cy = 0; cy < cellsY; cy += 1) {
        const py0 = cy * stepY
        const py1 = Math.min(ny, py0 + stepY)
        for (let cx = 0; cx < cellsX; cx += 1) {
          const px0 = cx * stepX
          const px1 = Math.min(nx, px0 + stepX)
          let sum = 0
          let count = 0
          for (let py = py0; py < py1; py += 1) {
            const row = py * nx
            for (let px = px0; px < px1; px += 1) {
              const z = heights[row + px]
              if (!isTransparentHeight(z)) {
                sum += z
                count += 1
              }
            }
          }
          if (count > 0) {
            const cIdx = cy * cellsX + cx
            activeMask[cIdx] = 1
            cellZ[cIdx] = sum / count + zOffset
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
            cellZ[i10] = 0.5 * (cellZ[i00] + cellZ[i11])
            activeCellCount += 1
            healedSaddle = true
          } else if (a10 === 1 && a01 === 1 && a00 === 0 && a11 === 0) {
            activeMask[i00] = 1
            cellZ[i00] = 0.5 * (cellZ[i10] + cellZ[i01])
            activeCellCount += 1
            healedSaddle = true
          }
        }
      }
    }

    // Count exposed boundary edges (each exposed edge adds 2 vertical wall triangles)
    boundaryEdgeCount = 0
    for (let cy = 0; cy < cellsY; cy += 1) {
      const row = cy * cellsX
      for (let cx = 0; cx < cellsX; cx += 1) {
        if (activeMask[row + cx] === 0) continue
        if (cy === 0 || activeMask[(cy - 1) * cellsX + cx] === 0) boundaryEdgeCount += 1
        if (cy === cellsY - 1 || activeMask[(cy + 1) * cellsX + cx] === 0) boundaryEdgeCount += 1
        if (cx === 0 || activeMask[row + cx - 1] === 0) boundaryEdgeCount += 1
        if (cx === cellsX - 1 || activeMask[row + cx + 1] === 0) boundaryEdgeCount += 1
      }
    }

    // Top surface (2/cell) + vertical perimeter/hole walls (2/boundary edge) + bottom cap (2/cell)
    triangleCount = activeCellCount * 4 + boundaryEdgeCount * 2
    if (triangleCount <= maxTriangles || (cellsX === 1 && cellsY === 1)) {
      break
    }

    const ratio = Math.max(1.25, Math.sqrt(triangleCount / Math.max(12, maxTriangles * 0.9)))
    const nextStepX = Math.min(nx, Math.max(stepX + 1, Math.ceil(stepX * ratio)))
    const nextStepY = Math.min(ny, Math.max(stepY + 1, Math.ceil(stepY * ratio)))
    if (nextStepX === stepX && nextStepY === stepY) break
    stepX = nextStepX
    stepY = nextStepY
  }

  // Check cap BEFORE allocating vertex/index buffers (matching `stepTessellation.ts`)
  if (triangleCount > maxTriangles) {
    throw new VectricImportError({
      code: 'too-many-triangles',
      limit: maxTriangles,
    })
  }

  // Shared corner grid `(cellsX + 1) × (cellsY + 1)` for both top and bottom caps
  const gridVertsW = cellsX + 1
  const gridVertsH = cellsY + 1
  const topVertMap = new Int32Array(gridVertsW * gridVertsH)
  topVertMap.fill(-1)

  let sharedCornerCount = 0
  for (let cy = 0; cy < cellsY; cy += 1) {
    const row = cy * cellsX
    for (let cx = 0; cx < cellsX; cx += 1) {
      if (activeMask[row + cx] === 0) continue
      const corners = [
        cy * gridVertsW + cx,
        cy * gridVertsW + (cx + 1),
        (cy + 1) * gridVertsW + (cx + 1),
        (cy + 1) * gridVertsW + cx,
      ]
      for (const c of corners) {
        if (topVertMap[c] === -1) {
          topVertMap[c] = sharedCornerCount
          sharedCornerCount += 1
        }
      }
    }
  }

  // `[0 .. sharedCornerCount - 1]` = top vertices; `[sharedCornerCount .. 2*sharedCornerCount - 1]` = bottom vertices
  const totalVertices = sharedCornerCount * 2
  const positions = new Float32Array(totalVertices * 3)
  const index = new Uint32Array(triangleCount * 3)

  const cornerHeightAt = (vx: number, vy: number): number => {
    let zSum = 0
    let zCnt = 0
    for (let dy = -1; dy <= 0; dy += 1) {
      const cy = vy + dy
      if (cy < 0 || cy >= cellsY) continue
      const row = cy * cellsX
      for (let dx = -1; dx <= 0; dx += 1) {
        const cx = vx + dx
        if (cx < 0 || cx >= cellsX) continue
        if (activeMask[row + cx] === 1) {
          zSum += cellZ[row + cx]
          zCnt += 1
        }
      }
    }
    return zCnt > 0 ? zSum / zCnt : floorZ
  }

  for (let vy = 0; vy < gridVertsH; vy += 1) {
    const yw = oy + yMin + vy * cellDy + shiftY
    const vRow = vy * gridVertsW
    for (let vx = 0; vx < gridVertsW; vx += 1) {
      const topIdx = topVertMap[vRow + vx]
      if (topIdx === -1) continue
      const botIdx = sharedCornerCount + topIdx
      const xw = ox + xMin + vx * cellDx + shiftX
      const zw = cornerHeightAt(vx, vy)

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
  const pushIndexedQuad = (v0: number, v1: number, v2: number, v3: number): void => {
    index[nextIdx] = v0
    index[nextIdx + 1] = v1
    index[nextIdx + 2] = v2
    index[nextIdx + 3] = v0
    index[nextIdx + 4] = v2
    index[nextIdx + 5] = v3
    nextIdx += 6
  }

  // Emit top faces, paired boundary walls, and paired bottom faces (100% 2-manifold)
  for (let cy = 0; cy < cellsY; cy += 1) {
    const row = cy * cellsX
    const vRow0 = cy * gridVertsW
    const vRow1 = (cy + 1) * gridVertsW

    for (let cx = 0; cx < cellsX; cx += 1) {
      if (activeMask[row + cx] === 0) continue

      const t00 = topVertMap[vRow0 + cx]
      const t10 = topVertMap[vRow0 + cx + 1]
      const t11 = topVertMap[vRow1 + cx + 1]
      const t01 = topVertMap[vRow1 + cx]

      const b00 = sharedCornerCount + t00
      const b10 = sharedCornerCount + t10
      const b11 = sharedCornerCount + t11
      const b01 = sharedCornerCount + t01

      // Top face (`+Z` normal)
      pushIndexedQuad(t00, t10, t11, t01)

      // Bottom face (`-Z` normal)
      pushIndexedQuad(b00, b01, b11, b10)

      // South wall (`-Y` normal, pairs with top `t00->t10` and bottom `b10->b00`)
      if (cy === 0 || activeMask[(cy - 1) * cellsX + cx] === 0) {
        pushIndexedQuad(t10, t00, b00, b10)
      }
      // East wall (`+X` normal, pairs with top `t10->t11` and bottom `b11->b10`)
      if (cx === cellsX - 1 || activeMask[row + cx + 1] === 0) {
        pushIndexedQuad(t11, t10, b10, b11)
      }
      // North wall (`+Y` normal, pairs with top `t11->t01` and bottom `b01->b11`)
      if (cy === cellsY - 1 || activeMask[(cy + 1) * cellsX + cx] === 0) {
        pushIndexedQuad(t01, t11, b11, b01)
      }
      // West wall (`-X` normal, pairs with top `t01->t00` and bottom `b00->b01`)
      if (cx === 0 || activeMask[row + cx - 1] === 0) {
        pushIndexedQuad(t00, t01, b01, b00)
      }
    }
  }

  return {
    positions,
    index,
    triangleCount: nextIdx / 3,
    vertexCount: totalVertices,
  }
}
