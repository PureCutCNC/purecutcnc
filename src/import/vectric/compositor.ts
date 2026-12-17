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
 *  - Composited relief surface per populated side
 */

import type { FlatFace } from '../../types/project'
import type { Units } from '../../utils/units'
import type { ByteSliceSource } from './cfb'
import {
  MAX_RELIEF_GRID_CELLS,
  MAX_RELIEF_GRID_DIMENSION,
  TRANSPARENT_RELIEF_SENTINEL,
  combineModeFromCode,
  decodeClip3dComponentGrid,
  parseDecompressedReliefBytes,
  validateReliefGridDimensions,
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
import { VectricImportError } from './errors'
import { MAX_LZMA_UNCOMPRESSED_BYTES, decodeLzmaRaw } from './lzma'

/**
 * Safety ceiling on composited grid cells (`16,000,000` ≈ 4000 × 4000, ~61 MiB).
 * Preserves full native component resolution for real clips instead of silently
 * downsampling; exceeding this cap reports an explicit error rather than
 * degrading precision silently.
 */
export const MAX_COMPOSITE_GRID_CELLS = MAX_RELIEF_GRID_CELLS

export interface MaterializedReliefSurface {
  name: string
  face: FlatFace
  combineMode: VectricCombineMode
  grid: DecodedReliefGrid
  /** Modeling plane Z in inches when the side relief sits above Z=0 (double-sided sheets). */
  planeOffsetZ?: number
  /** Set when multi-component compositing coarsened the sheet grid to stay within `maxCompositeCells`. */
  resampledStepIn?: number
}

export function isSupportedReliefPoolClass(reliefClass: string): boolean {
  return reliefClass === 'rlfModelRelief' || reliefClass === 'cmMeshModel'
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

function scaleReliefGridToInches(grid: DecodedReliefGrid): DecodedReliefGrid {
  const factor = 1 / 25.4
  const scaledHeights = new Float32Array(grid.heights.length)
  for (let i = 0; i < grid.heights.length; i += 1) {
    const z = grid.heights[i]
    scaledHeights[i] = isTransparentHeight(z) ? z : z * factor
  }
  return {
    ...grid,
    units: 'inch',
    xMin: grid.xMin * factor,
    yMin: grid.yMin * factor,
    xMax: grid.xMax * factor,
    yMax: grid.yMax * factor,
    dx: grid.dx * factor,
    dy: grid.dy * factor,
    ox: grid.ox * factor,
    oy: grid.oy * factor,
    zMin: grid.zMin * factor,
    zMax: grid.zMax * factor,
    heights: scaledHeights,
  }
}

function mirrorCombineModeFromCode(code: number): VectricCombineMode {
  return combineModeFromCode(code)
}

export interface PoolReliefHeader {
  nx: number
  ny: number
  xMin: number
  yMin: number
  xMax: number
  yMax: number
  dx: number
  dy: number
  ox: number
  oy: number
  units: Units
}

/**
 * Bounded-memory LRU cache that decompresses `ModelObjects/ObjectData` LZMA pool
 * slices on demand from the underlying MS-CFB `ByteSliceSource`.
 */
export class PoolReliefCache {
  private readonly cache = new Map<string, DecodedReliefGrid>()
  private readonly headerCache = new Map<string, PoolReliefHeader>()
  private readonly source: ByteSliceSource
  private readonly descriptors: ReadonlyMap<string, VectricPoolEntryDescriptor>
  private readonly maxEntries: number
  private readonly sourceUnits: Units

  constructor(
    source: ByteSliceSource,
    descriptors: ReadonlyMap<string, VectricPoolEntryDescriptor>,
    maxEntries = 4,
    sourceUnits: Units = 'inch',
  ) {
    this.source = source
    this.descriptors = descriptors
    this.maxEntries = Math.max(1, maxEntries)
    this.sourceUnits = sourceUnits
  }

  private resolveDescriptor(modelGuidHex: string): VectricPoolEntryDescriptor | null {
    const desc = this.descriptors.get(modelGuidHex)
    if (!desc || !isSupportedReliefPoolClass(desc.reliefClass) || desc.compressedLength <= 0 || desc.uncompressedLength < 64) {
      return null
    }
    if (desc.uncompressedLength > MAX_LZMA_UNCOMPRESSED_BYTES) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Relief pool stream uncompressed length ${desc.uncompressedLength} exceeds ${MAX_LZMA_UNCOMPRESSED_BYTES}-byte limit`,
      })
    }
    return desc
  }

  async getHeader(modelGuidHex: string): Promise<PoolReliefHeader | null> {
    const existing = this.cache.get(modelGuidHex)
    if (existing) return existing
    const cachedHeader = this.headerCache.get(modelGuidHex)
    if (cachedHeader) return cachedHeader

    const desc = this.resolveDescriptor(modelGuidHex)
    if (!desc) return null

    const peekLen = Math.min(desc.compressedLength, 4096)
    let header64: Uint8Array
    try {
      const peekSlice = await this.source.readSlice(desc.streamOffset, peekLen)
      header64 = decodeLzmaRaw(desc.lzmaProps, peekSlice, 64)
    } catch (err) {
      if (
        peekLen < desc.compressedLength
        && err instanceof VectricImportError
        && err.code === 'lzma-failed'
      ) {
        const fullSlice = await this.source.readSlice(desc.streamOffset, desc.compressedLength)
        header64 = decodeLzmaRaw(desc.lzmaProps, fullSlice, 64)
      } else {
        throw err
      }
    }

    const view = new DataView(header64.buffer, header64.byteOffset, 64)
    const unitsFlag = view.getUint32(4, true)
    const nx = view.getUint32(8, true)
    const ny = view.getUint32(12, true)
    validateReliefGridDimensions(nx, ny, desc.uncompressedLength)

    const xMin = view.getFloat32(16, true)
    const yMin = view.getFloat32(20, true)
    const xMax = view.getFloat32(24, true)
    const yMax = view.getFloat32(28, true)
    const dxHeader = view.getFloat32(32, true)
    const dyHeader = view.getFloat32(36, true)
    const rawOx = view.getFloat32(40, true)
    const rawOy = view.getFloat32(44, true)
    const ox = Number.isFinite(rawOx) ? rawOx : 0
    const oy = Number.isFinite(rawOy) ? rawOy : 0
    const dx = dxHeader > 0 ? dxHeader : (xMax - xMin) / nx
    const dy = dyHeader > 0 ? dyHeader : (yMax - yMin) / ny

    const factor = this.sourceUnits === 'mm' || unitsFlag !== 1 ? 1 / 25.4 : 1
    const header: PoolReliefHeader = {
      nx,
      ny,
      xMin: xMin * factor,
      yMin: yMin * factor,
      xMax: xMax * factor,
      yMax: yMax * factor,
      dx: dx * factor,
      dy: dy * factor,
      ox: ox * factor,
      oy: oy * factor,
      units: 'inch',
    }
    this.headerCache.set(modelGuidHex, header)
    return header
  }

  async get(modelGuidHex: string): Promise<DecodedReliefGrid | null> {
    const existing = this.cache.get(modelGuidHex)
    if (existing) {
      this.cache.delete(modelGuidHex)
      this.cache.set(modelGuidHex, existing)
      return existing
    }

    const desc = this.resolveDescriptor(modelGuidHex)
    if (!desc) return null

    const compressed = await this.source.readSlice(desc.streamOffset, desc.compressedLength)
    // Peek and validate the 64-byte relief header before allocating the full buffer.
    const header64 = decodeLzmaRaw(desc.lzmaProps, compressed, 64)
    const headerView = new DataView(header64.buffer, header64.byteOffset, 64)
    validateReliefGridDimensions(
      headerView.getUint32(8, true),
      headerView.getUint32(12, true),
      desc.uncompressedLength,
    )
    const raw = decodeLzmaRaw(desc.lzmaProps, compressed, desc.uncompressedLength)
    const parsed = parseDecompressedReliefBytes(raw)
    // Normalize metric pool reliefs to canonical inches so they match inch-normalized `.crv3d`/`.crv` sheets/scenes.
    // Vectric `rlfModelRelief` and `cmMeshModel` headers write `u32[1] = 1` in both inch and metric files, so the
    // enclosing sheet/document units govern whether pool grid coordinates are in mm or inches.
    const decoded = this.sourceUnits === 'mm' || parsed.units === 'mm'
      ? scaleReliefGridToInches(parsed)
      : parsed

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
    this.headerCache.clear()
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

async function compositeInstanceIntoBuffer(
  node: VectricSceneNode,
  worldMat: Mat3RowMajor,
  poolCache: PoolReliefCache,
  gridDomain: { xMin: number; yMin: number; xMax: number; yMax: number; nx: number; ny: number; dx: number; dy: number },
  acc: Float32Array,
  combineMode: VectricCombineMode,
): Promise<boolean> {
  if (!node.refPoolGuidHex) return false
  const invWorld = invertMat3(worldMat)
  if (!invWorld) return false
  const poolGrid = await poolCache.get(node.refPoolGuidHex)
  if (!poolGrid) return false

  const { xMin, yMin, nx, ny, dx, dy } = gridDomain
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
  if (ixStart > ixEnd || iyStart > iyEnd) return false

  let hasValid = false
  for (let iy = iyStart; iy <= iyEnd; iy += 1) {
    const ys = yMin + iy * dy
    const rowOffset = iy * nx
    for (let ix = ixStart; ix <= ixEnd; ix += 1) {
      const xs = xMin + ix * dx
      const xl = invWorld[0] * xs + invWorld[1] * ys + invWorld[2]
      const yl = invWorld[3] * xs + invWorld[4] * ys + invWorld[5]
      const sampled = sampleReliefBilinear(poolGrid, xl, yl)
      if (!isTransparentHeight(sampled)) {
        const modified = applyNodeHeightModifiers(node, sampled, xl, yl)
        acc[rowOffset + ix] = combineHeights(acc[rowOffset + ix], modified, combineMode)
        hasValid = true
      }
    }
  }
  return hasValid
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
    const buf = new Float32Array(total)
    buf.fill(TRANSPARENT_RELIEF_SENTINEL)
    const hasValid = await compositeInstanceIntoBuffer(node, worldMat, poolCache, gridDomain, buf, 'add')
    return hasValid ? buf : null
  }

  // Container node (`VectricModelManager`, `cmRootNode`, `cmLevelNode`, `cmGroupNode`)
  let acc: Float32Array | null = null
  let anyValid = false
  for (const child of node.children) {
    if (!child.visible) continue
    if (child.className === 'cmInstanceNode') {
      if (!acc) {
        acc = new Float32Array(total)
        acc.fill(TRANSPARENT_RELIEF_SENTINEL)
      }
      const childWorld = multiplyMat3(worldMat, child.m1)
      if (await compositeInstanceIntoBuffer(child, childWorld, poolCache, gridDomain, acc, child.combineMode)) {
        anyValid = true
      }
      continue
    }

    const childBuf = await evaluateNodeOntoGrid(child, worldMat, poolCache, sheet, gridDomain)
    if (!childBuf) continue
    anyValid = true
    const mode = child.combineMode
    if (!acc) {
      if (mode === 'add' || mode === 'merge-high' || mode === 'merge-low') {
        acc = childBuf
        continue
      }
      acc = new Float32Array(total)
      acc.fill(TRANSPARENT_RELIEF_SENTINEL)
    }
    for (let i = 0; i < total; i += 1) {
      acc[i] = combineHeights(acc[i], childBuf[i], mode)
    }
  }

  if (!acc || !anyValid) return null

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
        const ys = yMin + iy * dy
        const yReflected = 2 * sheetCenterY - ys
        const srcIy = Math.round((yReflected - yMin) / dy)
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
        const xs = xMin + ix * dx
        const xReflected = 2 * sheetCenterX - xs
        const srcIx = Math.round((xReflected - xMin) / dx)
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
      const ys = yMin + iy * dy
      const rowOffset = iy * nx
      for (let ix = 0; ix < nx; ix += 1) {
        const z = acc[rowOffset + ix]
        if (!isTransparentHeight(z)) {
          const xs = xMin + ix * dx
          acc[rowOffset + ix] = applyNodeHeightModifiers(node, z, xs, ys)
        }
      }
    }
  }

  return acc
}

/**
 * Materialize all visible 3D relief surfaces for one sheet of a `.crv3d` project,
 * composited into one surface per populated side.
 */
export async function materializeCrv3dSheetReliefs(params: {
  doc: Crv3dDocumentData
  sheet: VectricCadSheet
  poolCache: PoolReliefCache
  surfaceToleranceIn: number
  maxCompositeCells?: number
  onProgress?: (percent: number) => void
}): Promise<MaterializedReliefSurface[]> {
  const {
    doc,
    sheet,
    poolCache,
    surfaceToleranceIn: _surfaceToleranceIn,
    maxCompositeCells = MAX_COMPOSITE_GRID_CELLS,
    onProgress,
  } = params
  void _surfaceToleranceIn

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
      const poolHeader = await poolCache.getHeader(inst.poolEntry.modelGuidHex)
      if (!poolHeader) continue
      const b = transformedBoxBounds(
        inst.worldMat,
        poolHeader.ox + poolHeader.xMin,
        poolHeader.oy + poolHeader.yMin,
        poolHeader.ox + poolHeader.xMax,
        poolHeader.oy + poolHeader.yMax,
      )
      if (b.minX < minX) minX = b.minX
      if (b.minY < minY) minY = b.minY
      if (b.maxX > maxX) maxX = b.maxX
      if (b.maxY > maxY) maxY = b.maxY

      const sx = Math.hypot(inst.worldMat[0], inst.worldMat[3])
      const sy = Math.hypot(inst.worldMat[1], inst.worldMat[4])
      const stepCandidate = Math.min(poolHeader.dx * Math.max(1e-3, sx), poolHeader.dy * Math.max(1e-3, sy))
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

    // Aspire clips the composited sheet relief to the active sheet material bounds.
    minX = Math.max(minX, sheet.x0)
    maxX = Math.min(maxX, sheet.x1)
    minY = Math.max(minY, sheet.y0)
    maxY = Math.min(maxY, sheet.y1)
    if (maxX <= minX || maxY <= minY) return null

    const spanX = maxX - minX
    const spanY = maxY - minY
    const baseStep = Number.isFinite(finestStep) ? finestStep : 0.01
    const safeBaseStep = Math.max(1e-4, baseStep)
    const naiveNx = Math.max(2, Math.round(spanX / safeBaseStep))
    const naiveNy = Math.max(2, Math.round(spanY / safeBaseStep))
    let effectiveStep = baseStep
    let resampled = false

    if (
      placed.length > 1 &&
      (naiveNx > MAX_RELIEF_GRID_DIMENSION ||
        naiveNy > MAX_RELIEF_GRID_DIMENSION ||
        naiveNx * naiveNy > maxCompositeCells)
    ) {
      const areaStep = Math.sqrt((spanX * spanY) / Math.max(4, maxCompositeCells * 0.95))
      const dimStep = Math.max(spanX, spanY) / (MAX_RELIEF_GRID_DIMENSION - 1)
      effectiveStep = Math.max(baseStep, areaStep, dimStep)
      resampled = true
    }

    const dims = chooseOutputGridDimensions(
      spanX,
      spanY,
      effectiveStep,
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
      ...(side.modelingPlaneZ < -1e-9 && planeOffsetZ > 1e-4 ? { planeOffsetZ } : {}),
      ...(resampled ? { resampledStepIn: Math.max(dims.dx, dims.dy) } : {}),
    }
  }

  for (let i = 0; i < sheetScene.sides.length; i += 1) {
    const side = sheetScene.sides[i]
    const surface = await renderCompositedSide(side)
    if (surface) results.push(surface)
    onProgress?.(Math.round(((i + 1) / sheetScene.sides.length) * 100))
  }

  return results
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
