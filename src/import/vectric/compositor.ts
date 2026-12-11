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
 * Vectric 2.5D relief compositor for multi-component `.3dClip` trees.
 *
 * Implements:
 *  - Transparent sentinel (`0x4B18967F = 9999999.0f`) exclusion during bilinear sampling
 *  - All 5 Vectric combine modes (`add`, `subtract`, `merge-low`, `merge-high`, `multiply`)
 *  - Composited relief surface materialization honoring component affine transforms
 */

import {
  MAX_RELIEF_GRID_CELLS,
  MAX_RELIEF_GRID_DIMENSION,
  TRANSPARENT_RELIEF_SENTINEL,
  decodeClip3dComponentGrid,
  type Clip3dInspection,
  type DecodedReliefGrid,
  type VectricCombineMode,
} from './clip3d'
import { VectricImportError } from './errors'

/**
 * Safety ceiling on composited grid cells (`16,000,000` ≈ 4000 × 4000, ~61 MiB).
 * Preserves full native component resolution for real clips instead of silently
 * downsampling; exceeding this cap reports an explicit error rather than
 * degrading precision silently.
 */
export const MAX_COMPOSITE_GRID_CELLS = MAX_RELIEF_GRID_CELLS

export type Mat3RowMajor = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
]

export function multiplyMat3(a: Mat3RowMajor, b: Mat3RowMajor): Mat3RowMajor {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    0,
    0,
    1,
  ]
}

export function invertMat3(m: Mat3RowMajor): Mat3RowMajor | null {
  const a = m[0]
  const b = m[1]
  const tx = m[2]
  const c = m[3]
  const d = m[4]
  const ty = m[5]
  const det = a * d - b * c
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null
  const invDet = 1 / det
  const ia = d * invDet
  const ib = -b * invDet
  const ic = -c * invDet
  const id = a * invDet
  return [
    ia,
    ib,
    -(ia * tx + ib * ty),
    ic,
    id,
    -(ic * tx + id * ty),
    0,
    0,
    1,
  ]
}

export function applyMat3ToPoint(m: Mat3RowMajor, x: number, y: number): { x: number; y: number } {
  return {
    x: m[0] * x + m[1] * y + m[2],
    y: m[3] * x + m[4] * y + m[5],
  }
}

export function isTransparentHeight(z: number): boolean {
  return !Number.isFinite(z) || z >= 1e6
}

/**
 * Sample a pool relief at local pool coordinates `(xl, yl)` using bilinear
 * interpolation that excludes `TRANSPARENT_RELIEF_SENTINEL` (`0x4B18967F`).
 */
export function sampleReliefBilinear(grid: DecodedReliefGrid, xl: number, yl: number): number {
  if (grid.nx <= 0 || grid.ny <= 0 || grid.dx <= 0 || grid.dy <= 0) {
    return TRANSPARENT_RELIEF_SENTINEL
  }
  // Vectric relief grids place sample `(0, 0)` directly at `(ox + xMin, oy + yMin)`.
  const fx = (xl - (grid.ox + grid.xMin)) / grid.dx
  const fy = (yl - (grid.oy + grid.yMin)) / grid.dy
  if (fx < -0.5 || fy < -0.5 || fx > grid.nx - 0.5 || fy > grid.ny - 0.5) {
    return TRANSPARENT_RELIEF_SENTINEL
  }

  const x0 = Math.floor(fx)
  const y0 = Math.floor(fy)
  const tx = fx - x0
  const ty = fy - y0

  let weightSum = 0
  let valueSum = 0

  for (let dy = 0; dy <= 1; dy += 1) {
    const iy = y0 + dy
    if (iy < 0 || iy >= grid.ny) continue
    const wy = dy === 0 ? 1 - ty : ty
    const rowBase = iy * grid.nx
    for (let dx = 0; dx <= 1; dx += 1) {
      const ix = x0 + dx
      if (ix < 0 || ix >= grid.nx) continue
      const wx = dx === 0 ? 1 - tx : tx
      const w = wx * wy
      if (w <= 0) continue
      const sample = grid.heights[rowBase + ix]
      if (isTransparentHeight(sample)) continue
      weightSum += w
      valueSum += w * sample
    }
  }

  if (weightSum < 0.5) return TRANSPARENT_RELIEF_SENTINEL
  return valueSum / weightSum
}

export function combineHeights(acc: number, val: number, mode: VectricCombineMode): number {
  if (isTransparentHeight(val)) return acc
  if (isTransparentHeight(acc)) {
    switch (mode) {
      case 'add':
      case 'merge-low':
      case 'merge-high':
        return val
      case 'subtract':
        return -val
      case 'multiply':
        return TRANSPARENT_RELIEF_SENTINEL
    }
  }
  switch (mode) {
    case 'add':
      return acc + val
    case 'subtract':
      return acc - val
    case 'merge-low':
      return Math.min(acc, val)
    case 'merge-high':
      return Math.max(acc, val)
    case 'multiply':
      return acc * val
  }
}

export function finalizeGridZBounds(
  heights: Float32Array,
  nx: number,
  ny: number,
  xMin: number,
  yMin: number,
  xMax: number,
  yMax: number,
): DecodedReliefGrid | null {
  let zMin = Infinity
  let zMax = -Infinity
  for (let i = 0; i < heights.length; i += 1) {
    const z = heights[i]
    if (!isTransparentHeight(z)) {
      if (z < zMin) zMin = z
      if (z > zMax) zMax = z
    }
  }
  if (!Number.isFinite(zMin) || !Number.isFinite(zMax)) return null
  return {
    version: 5,
    units: 'inch',
    nx,
    ny,
    xMin,
    yMin,
    xMax,
    yMax,
    dx: (xMax - xMin) / nx,
    dy: (yMax - yMin) / ny,
    ox: 0,
    oy: 0,
    zMin,
    zMax,
    heights,
  }
}

export function chooseOutputGridDimensions(
  spanX: number,
  spanY: number,
  nativeStep: number,
  maxCells = MAX_COMPOSITE_GRID_CELLS,
): { nx: number; ny: number; dx: number; dy: number } {
  if (!Number.isFinite(spanX) || !Number.isFinite(spanY) || spanX <= 0 || spanY <= 0) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Invalid composited relief span (${spanX} × ${spanY})`,
    })
  }
  const safeStep = Math.max(1e-4, nativeStep)
  const nx = Math.max(2, Math.round(spanX / safeStep))
  const ny = Math.max(2, Math.round(spanY / safeStep))
  if (
    nx > MAX_RELIEF_GRID_DIMENSION ||
    ny > MAX_RELIEF_GRID_DIMENSION ||
    nx * ny > maxCells
  ) {
    throw new VectricImportError({
      code: 'out-of-memory',
      detail: `Composited relief grid ${nx}×${ny} (${(nx * ny).toLocaleString()} cells) exceeds the ${maxCells.toLocaleString()}-cell limit`,
    })
  }
  return {
    nx,
    ny,
    dx: spanX / nx,
    dy: spanY / ny,
  }
}

/**
 * Materialize `.3dClip` components into a single composited heightfield.
 * Honors each component instance's `transform` (`m1`), `scaleZ`, `baseZ`,
 * `combineMode`, and relief header origin `(ox, oy)`.
 */
export function materializeClip3dReliefs(params: {
  fileBytes: Uint8Array
  inspection: Clip3dInspection
  maxCompositeCells?: number
}): Array<{ name: string; grid: DecodedReliefGrid }> {
  const { fileBytes, inspection, maxCompositeCells = MAX_COMPOSITE_GRID_CELLS } = params
  const decoded = inspection.components.map((comp) => ({
    comp,
    grid: decodeClip3dComponentGrid(fileBytes, comp.stream),
  }))

  if (decoded.length === 0) return []

  // Apply component `scaleZ` and `baseZ` if non-identity
  for (const item of decoded) {
    const scaleZ = item.comp.scaleZ
    const baseZ = item.comp.baseZ
    if (Math.abs(scaleZ - 1) > 1e-6 || Math.abs(baseZ) > 1e-6) {
      let zMin = Infinity
      let zMax = -Infinity
      for (let i = 0; i < item.grid.heights.length; i += 1) {
        const z = item.grid.heights[i]
        if (!isTransparentHeight(z)) {
          const placed = z * scaleZ + baseZ
          item.grid.heights[i] = placed
          if (placed < zMin) zMin = placed
          if (placed > zMax) zMax = placed
        }
      }
      if (Number.isFinite(zMin) && Number.isFinite(zMax)) {
        item.grid.zMin = zMin
        item.grid.zMax = zMax
      }
    }
  }

  const transformedBounds = (
    m: Mat3RowMajor,
    grid: DecodedReliefGrid,
  ): { minX: number; minY: number; maxX: number; maxY: number } => {
    const x0 = grid.ox + grid.xMin
    const y0 = grid.oy + grid.yMin
    const x1 = grid.ox + grid.xMax
    const y1 = grid.oy + grid.yMax
    const corners = [
      applyMat3ToPoint(m, x0, y0),
      applyMat3ToPoint(m, x1, y0),
      applyMat3ToPoint(m, x1, y1),
      applyMat3ToPoint(m, x0, y1),
    ]
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const p of corners) {
      if (p.x < minX) minX = p.x
      if (p.x > maxX) maxX = p.x
      if (p.y < minY) minY = p.y
      if (p.y > maxY) maxY = p.y
    }
    return { minX, minY, maxX, maxY }
  }

  const isPureTranslation = (m: Mat3RowMajor): boolean =>
    Math.abs(m[0] - 1) < 1e-9 &&
    Math.abs(m[1]) < 1e-9 &&
    Math.abs(m[3]) < 1e-9 &&
    Math.abs(m[4] - 1) < 1e-9

  if (decoded.length === 1) {
    const [{ comp, grid }] = decoded
    const m = comp.transform
    if (isPureTranslation(m)) {
      grid.ox += m[2]
      grid.oy += m[5]
      return [{ name: comp.name, grid }]
    }
    const inv = invertMat3(m)
    if (!inv) {
      return [{ name: comp.name, grid }]
    }
    const b = transformedBounds(m, grid)
    const dims = chooseOutputGridDimensions(
      b.maxX - b.minX,
      b.maxY - b.minY,
      Math.min(grid.dx, grid.dy),
      maxCompositeCells,
    )
    const resampled = new Float32Array(dims.nx * dims.ny)
    resampled.fill(TRANSPARENT_RELIEF_SENTINEL)
    for (let iy = 0; iy < dims.ny; iy += 1) {
      const ys = b.minY + iy * dims.dy
      const rowOffset = iy * dims.nx
      for (let ix = 0; ix < dims.nx; ix += 1) {
        const xs = b.minX + ix * dims.dx
        const pt = applyMat3ToPoint(inv, xs, ys)
        resampled[rowOffset + ix] = sampleReliefBilinear(grid, pt.x, pt.y)
      }
    }
    const placed = finalizeGridZBounds(resampled, dims.nx, dims.ny, b.minX, b.minY, b.maxX, b.maxY)
    if (!placed) return []
    placed.units = grid.units
    return [{ name: comp.name, grid: placed }]
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let finestStep = Infinity
  const units = decoded[0].grid.units

  for (const { comp, grid } of decoded) {
    const b = transformedBounds(comp.transform, grid)
    if (b.minX < minX) minX = b.minX
    if (b.minY < minY) minY = b.minY
    if (b.maxX > maxX) maxX = b.maxX
    if (b.maxY > maxY) maxY = b.maxY
    const step = Math.min(grid.dx, grid.dy)
    if (step < finestStep) finestStep = step
  }

  const dims = chooseOutputGridDimensions(maxX - minX, maxY - minY, finestStep, maxCompositeCells)
  const acc = new Float32Array(dims.nx * dims.ny)
  acc.fill(TRANSPARENT_RELIEF_SENTINEL)

  for (const { comp, grid } of decoded) {
    const inv = invertMat3(comp.transform)
    if (!inv) continue
    for (let iy = 0; iy < dims.ny; iy += 1) {
      const ys = minY + iy * dims.dy
      const rowOffset = iy * dims.nx
      for (let ix = 0; ix < dims.nx; ix += 1) {
        const xs = minX + ix * dims.dx
        const pt = applyMat3ToPoint(inv, xs, ys)
        const val = sampleReliefBilinear(grid, pt.x, pt.y)
        acc[rowOffset + ix] = combineHeights(acc[rowOffset + ix], val, comp.combineMode)
      }
    }
  }

  const merged = finalizeGridZBounds(acc, dims.nx, dims.ny, minX, minY, maxX, maxY)
  if (!merged) return []
  merged.units = units
  return [{ name: decoded[0].comp.name || 'Clipart Relief', grid: merged }]
}
