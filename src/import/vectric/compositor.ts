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
 * Vectric 2.5D relief scene-graph compositor (`.crv3d` `ModelObjects/ObjectData`
 * and multi-component `.3dClip` trees).
 *
 * Implements:
 *  - Bounded-RAM LRU decompression cache over `ModelObjects/ObjectData` pool entries
 *  - Chained row-major `3×3` affine matrix evaluation (`M_chain = M_parent * node.m1`)
 *  - Transparent sentinel (`0x4B18967F = 9999999.0f`) exclusion during bilinear sampling
 *  - Node Z modifiers: `fZScale * fScale1`, `fBaseZ * fZScale`, directional `fade`,
 *    and directional plane `tiltDeg`
 *  - All 5 Vectric combine modes (`add`, `subtract`, `merge-low`, `merge-high`, `multiply`)
 *  - `cmLevelNode` post-level `LevelEffectMirror` across sheet centerlines
 *  - Per-side `modelingPlaneZ` baseline offset
 *  - Both **Composited Surface per Side** and **Separate Relief Components** modes
 */

import type { FlatFace } from '../../types/project'
import type { ByteSliceSource } from './cfb'
import {
  TRANSPARENT_RELIEF_SENTINEL,
  combineModeFromCode,
  decodeClip3dComponentGrid,
  parseDecompressedReliefBytes,
  type Clip3dInspection,
  type DecodedReliefGrid,
  type VectricCombineMode,
} from './clip3d'
import {
  IDENTITY_MAT3,
  type Crv3dDocumentData,
  type Mat3RowMajor,
  type VectricCadSheet,
  type VectricPoolEntryDescriptor,
  type VectricSceneNode,
  type VectricSheetSideScene,
} from './crv3d'
import { decodeLzmaRaw } from './lzma'

/** Default upper bound on composited grid cells (240k cells -> <= 1M watertight triangles). */
export const DEFAULT_MAX_COMPOSITE_CELLS = 240_000

export type ReliefImportMode = 'composited' | 'separate'

export interface MaterializedReliefSurface {
  name: string
  face: FlatFace
  combineMode: VectricCombineMode
  grid: DecodedReliefGrid
}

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
 * Bilinearly sample a `DecodedReliefGrid` at local coordinates `(xl, yl)`,
 * strictly excluding `0x4B18967F` (`9999999.0f`) sentinel neighbors so relief
 * boundaries never spike.
 */
export function sampleReliefBilinear(grid: DecodedReliefGrid, xl: number, yl: number): number {
  const xStart = grid.ox + grid.xMin
  const yStart = grid.oy + grid.yMin
  const xEnd = grid.ox + grid.xMax
  const yEnd = grid.oy + grid.yMax
  if (xl < xStart || xl > xEnd || yl < yStart || yl > yEnd) {
    return TRANSPARENT_RELIEF_SENTINEL
  }
  const { nx, ny, heights } = grid
  if (nx <= 0 || ny <= 0) return TRANSPARENT_RELIEF_SENTINEL

  // Cell-centered mapping: pixel `0` sits at `ox + xMin + 0.5 * dx`.
  const u = Math.max(0, Math.min(nx - 1, (xl - xStart) / grid.dx - 0.5))
  const v = Math.max(0, Math.min(ny - 1, (yl - yStart) / grid.dy - 0.5))

  const i0 = Math.floor(u)
  const j0 = Math.floor(v)
  const i1 = Math.min(nx - 1, i0 + 1)
  const j1 = Math.min(ny - 1, j0 + 1)
  const tx = u - i0
  const ty = v - j0

  const z00 = heights[j0 * nx + i0]
  const z10 = heights[j0 * nx + i1]
  const z01 = heights[j1 * nx + i0]
  const z11 = heights[j1 * nx + i1]

  let weightSum = 0
  let valueSum = 0

  const w00 = (1 - tx) * (1 - ty)
  if (!isTransparentHeight(z00) && w00 > 0) {
    weightSum += w00
    valueSum += w00 * z00
  }
  const w10 = tx * (1 - ty)
  if (!isTransparentHeight(z10) && w10 > 0) {
    weightSum += w10
    valueSum += w10 * z10
  }
  const w01 = (1 - tx) * ty
  if (!isTransparentHeight(z01) && w01 > 0) {
    weightSum += w01
    valueSum += w01 * z01
  }
  const w11 = tx * ty
  if (!isTransparentHeight(z11) && w11 > 0) {
    weightSum += w11
    valueSum += w11 * z11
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
        return 0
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

function applyNodeHeightModifiers(node: VectricSceneNode, rawZ: number, px: number, py: number): number {
  const zScale = Number.isFinite(node.fZScale) ? node.fZScale : 1
  const scale1 = Number.isFinite(node.fScale1) ? node.fScale1 : 1
  const baseZ = Number.isFinite(node.fBaseZ) ? node.fBaseZ : 0

  let z = rawZ * (zScale * scale1) + baseZ * zScale

  if (node.fadeOn && Math.abs(node.fadeAmt) > 1e-9) {
    const ux = node.tx1 - node.tx0
    const uy = node.ty1 - node.ty0
    const lenSq = ux * ux + uy * uy
    if (lenSq > 1e-12) {
      const t = Math.max(0, Math.min(1, ((px - node.tx0) * ux + (py - node.ty0) * uy) / lenSq))
      z *= 1 - node.fadeAmt * t
    }
  }

  if (node.tiltOn && Math.abs(node.tiltDeg) > 1e-9) {
    const ux = node.tx1 - node.tx0
    const uy = node.ty1 - node.ty0
    const len = Math.hypot(ux, uy)
    const dirX = len > 1e-9 ? ux / len : 1
    const dirY = len > 1e-9 ? uy / len : 0
    const proj = (px - node.tx0) * dirX + (py - node.ty0) * dirY
    z += proj * Math.tan((node.tiltDeg * Math.PI) / 180) * zScale * scale1
  }

  return z
}

function mirrorCombineModeFromCode(code: number): VectricCombineMode {
  switch (code) {
    case 0:
      return 'add'
    case 1:
      return 'subtract'
    case 2:
      // In `LevelEffectMirror(ma, mb)`, `mb=2` denotes Merge High (unlike `cmNode` where 3 is Merge High).
      return 'merge-high'
    case 3:
      return 'merge-low'
    default:
      return combineModeFromCode(code)
  }
}

/**
 * Bounded-memory LRU cache that decompresses `ModelObjects/ObjectData` LZMA pool
 * slices on demand from the underlying MS-CFB `ByteSliceSource`.
 */
export class PoolReliefCache {
  private readonly cache = new Map<string, DecodedReliefGrid>()
  private readonly source: ByteSliceSource
  private readonly descriptors: ReadonlyMap<string, VectricPoolEntryDescriptor>
  private readonly maxEntries: number

  constructor(
    source: ByteSliceSource,
    descriptors: ReadonlyMap<string, VectricPoolEntryDescriptor>,
    maxEntries = 4,
  ) {
    this.source = source
    this.descriptors = descriptors
    this.maxEntries = Math.max(1, maxEntries)
  }

  async get(modelGuidHex: string): Promise<DecodedReliefGrid | null> {
    const existing = this.cache.get(modelGuidHex)
    if (existing) {
      this.cache.delete(modelGuidHex)
      this.cache.set(modelGuidHex, existing)
      return existing
    }

    const desc = this.descriptors.get(modelGuidHex)
    if (!desc || desc.compressedLength <= 0 || desc.uncompressedLength < 64) {
      return null
    }

    const compressed = await this.source.readSlice(desc.streamOffset, desc.compressedLength)
    const raw = decodeLzmaRaw(desc.lzmaProps, compressed, desc.uncompressedLength)
    const decoded = parseDecompressedReliefBytes(raw)

    this.cache.set(modelGuidHex, decoded)
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
    return decoded
  }

  clear(): void {
    this.cache.clear()
  }
}

interface PlacedInstance {
  node: VectricSceneNode
  worldMat: Mat3RowMajor
  invWorldMat: Mat3RowMajor
  poolEntry: VectricPoolEntryDescriptor
}

function collectPlacedInstances(
  node: VectricSceneNode,
  parentMat: Mat3RowMajor,
  poolEntries: ReadonlyMap<string, VectricPoolEntryDescriptor>,
  out: PlacedInstance[],
): void {
  if (!node.visible) return
  const worldMat = multiplyMat3(parentMat, node.m1)
  if (node.className === 'cmInstanceNode' && node.refPoolGuidHex) {
    const poolEntry = poolEntries.get(node.refPoolGuidHex)
    const invWorldMat = invertMat3(worldMat)
    if (poolEntry && invWorldMat) {
      out.push({ node, worldMat, invWorldMat, poolEntry })
    }
    return
  }
  for (const child of node.children) {
    collectPlacedInstances(child, worldMat, poolEntries, out)
  }
}

function hasAnyMirrorEffect(node: VectricSceneNode): boolean {
  if (!node.visible) return false
  if (node.levelEffects.some((e) => e.kind === 'mirror')) return true
  return node.children.some(hasAnyMirrorEffect)
}

function transformedBoxBounds(
  m: Mat3RowMajor,
  xMin: number,
  yMin: number,
  xMax: number,
  yMax: number,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const corners = [
    applyMat3ToPoint(m, xMin, yMin),
    applyMat3ToPoint(m, xMax, yMin),
    applyMat3ToPoint(m, xMax, yMax),
    applyMat3ToPoint(m, xMin, yMax),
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

function finalizeGridZBounds(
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

function chooseOutputGridDimensions(
  spanX: number,
  spanY: number,
  nativeStep: number,
  maxCells: number,
): { nx: number; ny: number; dx: number; dy: number } {
  const safeStep = Math.max(1e-4, nativeStep)
  let nx = Math.max(2, Math.round(spanX / safeStep))
  let ny = Math.max(2, Math.round(spanY / safeStep))
  if (nx * ny > maxCells) {
    const ratio = Math.sqrt(maxCells / (nx * ny))
    nx = Math.max(2, Math.floor(nx * ratio))
    ny = Math.max(2, Math.floor(ny * ratio))
  }
  return {
    nx,
    ny,
    dx: spanX / nx,
    dy: spanY / ny,
  }
}

async function evaluateNodeOntoGrid(
  node: VectricSceneNode,
  parentMat: Mat3RowMajor,
  poolCache: PoolReliefCache,
  sheet: VectricCadSheet,
  gridDomain: { xMin: number; yMin: number; xMax: number; yMax: number; nx: number; ny: number; dx: number; dy: number },
): Promise<Float32Array | null> {
  if (!node.visible) return null
  const worldMat = multiplyMat3(parentMat, node.m1)
  const { xMin, yMin, nx, ny, dx, dy } = gridDomain
  const total = nx * ny

  if (node.className === 'cmInstanceNode') {
    if (!node.refPoolGuidHex) return null
    const invWorld = invertMat3(worldMat)
    if (!invWorld) return null
    const poolGrid = await poolCache.get(node.refPoolGuidHex)
    if (!poolGrid) return null

    const placedBounds = transformedBoxBounds(
      worldMat,
      poolGrid.ox + poolGrid.xMin,
      poolGrid.oy + poolGrid.yMin,
      poolGrid.ox + poolGrid.xMax,
      poolGrid.oy + poolGrid.yMax,
    )
    const ixStart = Math.max(0, Math.floor((placedBounds.minX - xMin) / dx - 1))
    const ixEnd = Math.min(nx - 1, Math.ceil((placedBounds.maxX - xMin) / dx + 1))
    const iyStart = Math.max(0, Math.floor((placedBounds.minY - yMin) / dy - 1))
    const iyEnd = Math.min(ny - 1, Math.ceil((placedBounds.maxY - yMin) / dy + 1))
    if (ixStart > ixEnd || iyStart > iyEnd) return null

    const buf = new Float32Array(total)
    buf.fill(TRANSPARENT_RELIEF_SENTINEL)
    let hasValid = false

    for (let iy = iyStart; iy <= iyEnd; iy += 1) {
      const ys = yMin + (iy + 0.5) * dy
      const rowOffset = iy * nx
      for (let ix = ixStart; ix <= ixEnd; ix += 1) {
        const xs = xMin + (ix + 0.5) * dx
        const xl = invWorld[0] * xs + invWorld[1] * ys + invWorld[2]
        const yl = invWorld[3] * xs + invWorld[4] * ys + invWorld[5]
        const sampled = sampleReliefBilinear(poolGrid, xl, yl)
        if (!isTransparentHeight(sampled)) {
          buf[rowOffset + ix] = applyNodeHeightModifiers(node, sampled, xl, yl)
          hasValid = true
        }
      }
    }
    return hasValid ? buf : null
  }

  // Container node (`VectricModelManager`, `cmRootNode`, `cmLevelNode`, `cmGroupNode`)
  let acc: Float32Array | null = null
  for (const child of node.children) {
    if (!child.visible) continue
    const childBuf = await evaluateNodeOntoGrid(child, worldMat, poolCache, sheet, gridDomain)
    if (!childBuf) continue
    if (!acc) {
      acc = new Float32Array(total)
      acc.fill(TRANSPARENT_RELIEF_SENTINEL)
    }
    const mode = child.combineMode
    for (let i = 0; i < total; i += 1) {
      acc[i] = combineHeights(acc[i], childBuf[i], mode)
    }
  }

  if (!acc) return null

  // Post-level effects (`LevelEffectMirror` across sheet centerline)
  for (const effect of node.levelEffects) {
    if (effect.kind !== 'mirror') continue
    const mirrorMode = mirrorCombineModeFromCode(effect.combineModeCode)
    const mirrored = new Float32Array(total)
    mirrored.fill(TRANSPARENT_RELIEF_SENTINEL)
    const sheetCenterX = 0.5 * (sheet.x0 + sheet.x1)
    const sheetCenterY = 0.5 * (sheet.y0 + sheet.y1)

    if (effect.mirrorAxis === 2) {
      // Flip across horizontal sheet centerline (Y mirror)
      for (let iy = 0; iy < ny; iy += 1) {
        const ys = yMin + (iy + 0.5) * dy
        const yReflected = 2 * sheetCenterY - ys
        const srcIy = Math.round((yReflected - yMin) / dy - 0.5)
        if (srcIy < 0 || srcIy >= ny) continue
        const dstRow = iy * nx
        const srcRow = srcIy * nx
        for (let ix = 0; ix < nx; ix += 1) {
          mirrored[dstRow + ix] = acc[srcRow + ix]
        }
      }
    } else {
      // Default (`mirrorAxis === 1`): flip across vertical sheet centerline (X mirror)
      for (let ix = 0; ix < nx; ix += 1) {
        const xs = xMin + (ix + 0.5) * dx
        const xReflected = 2 * sheetCenterX - xs
        const srcIx = Math.round((xReflected - xMin) / dx - 0.5)
        if (srcIx < 0 || srcIx >= nx) continue
        for (let iy = 0; iy < ny; iy += 1) {
          mirrored[iy * nx + ix] = acc[iy * nx + srcIx]
        }
      }
    }

    for (let i = 0; i < total; i += 1) {
      acc[i] = combineHeights(acc[i], mirrored[i], mirrorMode)
    }
  }

  // Apply container's own Z scale / base height / tilt / fade if non-identity
  const hasContainerModifiers =
    Math.abs(node.fZScale * node.fScale1 - 1) > 1e-6
    || Math.abs(node.fBaseZ) > 1e-6
    || (node.fadeOn && Math.abs(node.fadeAmt) > 1e-9)
    || (node.tiltOn && Math.abs(node.tiltDeg) > 1e-9)

  if (hasContainerModifiers) {
    for (let iy = 0; iy < ny; iy += 1) {
      const ys = yMin + (iy + 0.5) * dy
      const rowOffset = iy * nx
      for (let ix = 0; ix < nx; ix += 1) {
        const z = acc[rowOffset + ix]
        if (!isTransparentHeight(z)) {
          const xs = xMin + (ix + 0.5) * dx
          acc[rowOffset + ix] = applyNodeHeightModifiers(node, z, xs, ys)
        }
      }
    }
  }

  return acc
}

/**
 * Materialize all visible 3D relief surfaces for one sheet of a `.crv3d` project,
 * either composited into one surface per populated side (`mode === 'composited'`)
 * or kept as individual placed relief components (`mode === 'separate'`).
 */
export async function materializeCrv3dSheetReliefs(params: {
  doc: Crv3dDocumentData
  sheet: VectricCadSheet
  poolCache: PoolReliefCache
  mode: ReliefImportMode
  surfaceToleranceIn: number
  maxCompositeCells?: number
  onProgress?: (percent: number) => void
}): Promise<MaterializedReliefSurface[]> {
  const {
    doc,
    sheet,
    poolCache,
    mode,
    surfaceToleranceIn,
    maxCompositeCells = DEFAULT_MAX_COMPOSITE_CELLS,
    onProgress,
  } = params

  const sheetScene = doc.sheetScenes.get(sheet.sheetUuid)
  if (!sheetScene || sheetScene.sides.length === 0) return []

  const results: MaterializedReliefSurface[] = []

  const renderCompositedSide = async (side: VectricSheetSideScene): Promise<MaterializedReliefSurface | null> => {
    const placed: PlacedInstance[] = []
    collectPlacedInstances(side.root, IDENTITY_MAT3, doc.poolEntries, placed)
    if (placed.length === 0) return null

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let finestStep = Infinity

    for (const inst of placed) {
      const poolGrid = await poolCache.get(inst.poolEntry.modelGuidHex)
      if (!poolGrid) continue
      const b = transformedBoxBounds(
        inst.worldMat,
        poolGrid.ox + poolGrid.xMin,
        poolGrid.oy + poolGrid.yMin,
        poolGrid.ox + poolGrid.xMax,
        poolGrid.oy + poolGrid.yMax,
      )
      if (b.minX < minX) minX = b.minX
      if (b.minY < minY) minY = b.minY
      if (b.maxX > maxX) maxX = b.maxX
      if (b.maxY > maxY) maxY = b.maxY

      const sx = Math.hypot(inst.worldMat[0], inst.worldMat[3])
      const sy = Math.hypot(inst.worldMat[1], inst.worldMat[4])
      const stepCandidate = Math.min(poolGrid.dx * Math.max(1e-3, sx), poolGrid.dy * Math.max(1e-3, sy))
      if (stepCandidate < finestStep) finestStep = stepCandidate
    }

    if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX <= minX || maxY <= minY) {
      return null
    }

    // If any level mirrors across the sheet centerline, expand domain to include mirrored bounds!
    if (hasAnyMirrorEffect(side.root)) {
      const sheetCx = 0.5 * (sheet.x0 + sheet.x1)
      const sheetCy = 0.5 * (sheet.y0 + sheet.y1)
      const mx0 = 2 * sheetCx - maxX
      const mx1 = 2 * sheetCx - minX
      const my0 = 2 * sheetCy - maxY
      const my1 = 2 * sheetCy - minY
      minX = Math.min(minX, mx0)
      maxX = Math.max(maxX, mx1)
      minY = Math.min(minY, my0)
      maxY = Math.max(maxY, my1)
    }

    const effectiveStep = Math.max(finestStep, Math.min(finestStep * 4, surfaceToleranceIn * 0.5))
    const dims = chooseOutputGridDimensions(
      maxX - minX,
      maxY - minY,
      Number.isFinite(effectiveStep) ? effectiveStep : 0.01,
      maxCompositeCells,
    )

    const compositedHeights = await evaluateNodeOntoGrid(side.root, IDENTITY_MAT3, poolCache, sheet, {
      xMin: minX,
      yMin: minY,
      xMax: maxX,
      yMax: maxY,
      ...dims,
    })
    if (!compositedHeights) return null

    const planeOffsetZ =
      Number.isFinite(side.modelingPlaneZ) && side.modelingPlaneZ < -1e-9
        ? sheet.thickness + side.modelingPlaneZ
        : Number.isFinite(side.modelingPlaneZ)
          ? side.modelingPlaneZ
          : 0

    if (Math.abs(planeOffsetZ) > 1e-9) {
      for (let i = 0; i < compositedHeights.length; i += 1) {
        if (!isTransparentHeight(compositedHeights[i])) {
          compositedHeights[i] += planeOffsetZ
        }
      }
    }

    const grid = finalizeGridZBounds(compositedHeights, dims.nx, dims.ny, minX, minY, maxX, maxY)
    if (!grid) return null

    const label = side.face === 'bottom' ? `${sheet.name} Relief (Bottom)` : `${sheet.name} Relief`
    return {
      name: label,
      face: side.face,
      combineMode: 'add',
      grid,
    }
  }

  const renderSeparateSide = async (side: VectricSheetSideScene): Promise<MaterializedReliefSurface[]> => {
    const placed: PlacedInstance[] = []
    collectPlacedInstances(side.root, IDENTITY_MAT3, doc.poolEntries, placed)
    const surfaces: MaterializedReliefSurface[] = []
    const perInstCellCap = Math.max(60_000, Math.floor(maxCompositeCells / Math.max(1, placed.length)))
    const planeOffsetZ =
      Number.isFinite(side.modelingPlaneZ) && side.modelingPlaneZ < -1e-9
        ? sheet.thickness + side.modelingPlaneZ
        : Number.isFinite(side.modelingPlaneZ)
          ? side.modelingPlaneZ
          : 0

    for (const inst of placed) {
      const poolGrid = await poolCache.get(inst.poolEntry.modelGuidHex)
      if (!poolGrid) continue
      const b = transformedBoxBounds(
        inst.worldMat,
        poolGrid.ox + poolGrid.xMin,
        poolGrid.oy + poolGrid.yMin,
        poolGrid.ox + poolGrid.xMax,
        poolGrid.oy + poolGrid.yMax,
      )
      if (b.maxX <= b.minX || b.maxY <= b.minY) continue

      const sx = Math.hypot(inst.worldMat[0], inst.worldMat[3])
      const sy = Math.hypot(inst.worldMat[1], inst.worldMat[4])
      const nativeStep = Math.min(poolGrid.dx * Math.max(1e-3, sx), poolGrid.dy * Math.max(1e-3, sy))
      const effectiveStep = Math.max(nativeStep, Math.min(nativeStep * 4, surfaceToleranceIn * 0.5))
      const dims = chooseOutputGridDimensions(b.maxX - b.minX, b.maxY - b.minY, effectiveStep, perInstCellCap)

      const heights = new Float32Array(dims.nx * dims.ny)
      heights.fill(TRANSPARENT_RELIEF_SENTINEL)
      let hasValid = false

      for (let iy = 0; iy < dims.ny; iy += 1) {
        const ys = b.minY + (iy + 0.5) * dims.dy
        const rowOffset = iy * dims.nx
        for (let ix = 0; ix < dims.nx; ix += 1) {
          const xs = b.minX + (ix + 0.5) * dims.dx
          const xl = inst.invWorldMat[0] * xs + inst.invWorldMat[1] * ys + inst.invWorldMat[2]
          const yl = inst.invWorldMat[3] * xs + inst.invWorldMat[4] * ys + inst.invWorldMat[5]
          const sampled = sampleReliefBilinear(poolGrid, xl, yl)
          if (!isTransparentHeight(sampled)) {
            heights[rowOffset + ix] = applyNodeHeightModifiers(inst.node, sampled, xl, yl) + planeOffsetZ
            hasValid = true
          }
        }
      }
      if (!hasValid) continue
      const grid = finalizeGridZBounds(heights, dims.nx, dims.ny, b.minX, b.minY, b.maxX, b.maxY)
      if (!grid) continue

      surfaces.push({
        name: inst.node.name || inst.poolEntry.name || 'Relief Component',
        face: side.face,
        combineMode: inst.node.combineMode,
        grid,
      })
    }

    return surfaces
  }

  for (let i = 0; i < sheetScene.sides.length; i += 1) {
    const side = sheetScene.sides[i]
    if (mode === 'composited') {
      const surface = await renderCompositedSide(side)
      if (surface) results.push(surface)
    } else {
      const surfaces = await renderSeparateSide(side)
      results.push(...surfaces)
    }
    onProgress?.(Math.round(((i + 1) / sheetScene.sides.length) * 100))
  }

  return results
}

/**
 * Materialize `.3dClip` components either as a single composited heightfield
 * (`mode === 'composited'`) or as separate component grids (`mode === 'separate'`).
 */
export function materializeClip3dReliefs(params: {
  fileBytes: Uint8Array
  inspection: Clip3dInspection
  mode: ReliefImportMode
  maxCompositeCells?: number
}): Array<{ name: string; grid: DecodedReliefGrid }> {
  const { fileBytes, inspection, mode, maxCompositeCells = DEFAULT_MAX_COMPOSITE_CELLS } = params
  const decoded = inspection.components.map((comp) => ({
    comp,
    grid: decodeClip3dComponentGrid(fileBytes, comp.stream),
  }))

  if (decoded.length === 0) return []

  // Apply component `scaleZ` if non-unit
  for (const item of decoded) {
    if (Math.abs(item.comp.scaleZ - 1) > 1e-6) {
      let zMin = Infinity
      let zMax = -Infinity
      for (let i = 0; i < item.grid.heights.length; i += 1) {
        const z = item.grid.heights[i]
        if (!isTransparentHeight(z)) {
          const scaled = z * item.comp.scaleZ
          item.grid.heights[i] = scaled
          if (scaled < zMin) zMin = scaled
          if (scaled > zMax) zMax = scaled
        }
      }
      if (Number.isFinite(zMin) && Number.isFinite(zMax)) {
        item.grid.zMin = zMin
        item.grid.zMax = zMax
      }
    }
  }

  if (mode === 'separate' || decoded.length === 1) {
    return decoded.map(({ comp, grid }) => ({ name: comp.name, grid }))
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let finestStep = Infinity
  const units = decoded[0].grid.units

  for (const { grid } of decoded) {
    if (grid.xMin < minX) minX = grid.xMin
    if (grid.yMin < minY) minY = grid.yMin
    if (grid.xMax > maxX) maxX = grid.xMax
    if (grid.yMax > maxY) maxY = grid.yMax
    const step = Math.min(grid.dx, grid.dy)
    if (step < finestStep) finestStep = step
  }

  const dims = chooseOutputGridDimensions(maxX - minX, maxY - minY, finestStep, maxCompositeCells)
  const acc = new Float32Array(dims.nx * dims.ny)
  acc.fill(TRANSPARENT_RELIEF_SENTINEL)

  for (const { comp, grid } of decoded) {
    for (let iy = 0; iy < dims.ny; iy += 1) {
      const yl = minY + (iy + 0.5) * dims.dy
      const rowOffset = iy * dims.nx
      for (let ix = 0; ix < dims.nx; ix += 1) {
        const xl = minX + (ix + 0.5) * dims.dx
        const val = sampleReliefBilinear(grid, xl, yl)
        acc[rowOffset + ix] = combineHeights(acc[rowOffset + ix], val, comp.combineMode)
      }
    }
  }

  const merged = finalizeGridZBounds(acc, dims.nx, dims.ny, minX, minY, maxX, maxY)
  if (!merged) return []
  merged.units = units
  return [{ name: decoded[0].comp.name || 'Clipart Relief', grid: merged }]
}
