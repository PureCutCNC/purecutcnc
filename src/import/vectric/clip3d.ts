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
 * Vectric `.3dClip` binary format parser (`v12.010`).
 *
 * Implements the 10-byte `<HHHI` TLV container framing, the `+4B` length
 * adjustment on `(9, 0)`, `(10, 0)`, and `(12, 0)` chunks, UTF-16LE
 * length-prefixed strings (`0x01` + `u16 charCount`), `(6, 1)` preview PNG
 * extraction, `(9, 0)` scene-instance affine transforms, and `(8, 0)` EOS-less
 * LZMA1 2.5D `float32` heightfield decompression.
 *
 * Only reads unencrypted `.3dClip` geometry streams; does not bypass any
 * encryption or license protection.
 */

import type { Units } from '../../utils/units'
import { VectricImportError } from './errors'
import { MAX_LZMA_UNCOMPRESSED_BYTES, decodeLzmaRaw } from './lzma'

/** Transparent sentinel matching `.crv3d`'s `0x4B18967F` (`9999999.0f`). */
export const TRANSPARENT_RELIEF_SENTINEL = 9999999.0

/** Maximum width or height (in samples) accepted for a decoded Vectric relief grid. */
export const MAX_RELIEF_GRID_DIMENSION = 16_384

/**
 * Maximum total cell count (`nx * ny`) accepted for a Vectric relief grid.
 * At 4 bytes per `float32` sample plus the 64-byte header, 16,000,000 cells
 * occupies ~61 MiB, staying strictly inside `MAX_LZMA_UNCOMPRESSED_BYTES`.
 */
export const MAX_RELIEF_GRID_CELLS = 16_000_000

/**
 * Validate relief grid dimensions before allocating buffers or views.
 */
export function validateReliefGridDimensions(
  nx: number,
  ny: number,
  availableBytes?: number,
): void {
  if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx <= 0 || ny <= 0) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Invalid relief grid dimensions ${nx}x${ny}`,
    })
  }
  if (
    nx > MAX_RELIEF_GRID_DIMENSION ||
    ny > MAX_RELIEF_GRID_DIMENSION ||
    nx * ny > MAX_RELIEF_GRID_CELLS
  ) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Relief grid ${nx}x${ny} exceeds the ${MAX_RELIEF_GRID_CELLS.toLocaleString()}-cell limit`,
    })
  }
  if (availableBytes !== undefined) {
    const expectedBytes = 64 + nx * ny * 4
    if (availableBytes < expectedBytes) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Relief grid ${nx}x${ny} expects ${expectedBytes} bytes, received ${availableBytes}`,
      })
    }
  }
}

export type VectricCombineMode = 'add' | 'subtract' | 'merge-low' | 'merge-high' | 'multiply'

export type Clip3dMat3 = readonly [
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

const IDENTITY_MAT3: Clip3dMat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1]

export function combineModeFromCode(code: number): VectricCombineMode {
  switch (code) {
    case 0:
      return 'add'
    case 1:
      return 'subtract'
    case 2:
      return 'merge-high'
    case 3:
      return 'merge-low'
    case 4:
      return 'multiply'
    default:
      return 'add'
  }
}

export interface Clip3dReliefStreamDescriptor {
  compressedOffset: number
  compressedLength: number
  uncompressedLength: number
  lzmaProps: Uint8Array
}

export interface Clip3dComponentSummary {
  guidHex: string
  name: string
  visible: boolean
  combineMode: VectricCombineMode
  scaleZ: number
  baseZ: number
  transform: Clip3dMat3
  stream: Clip3dReliefStreamDescriptor
}

export interface Clip3dInspection {
  creator: string
  versionMajor: number
  versionMinor: number
  versionLabel: string
  previewPngDataUrl: string | null
  sourceUnits: Units
  components: Clip3dComponentSummary[]
  hasNonAdditiveCombineModes: boolean
  /** Header-inspected bounds from the first relief stream if uncompressed header is peeked, or null. */
  estimatedGrid: {
    nx: number
    ny: number
    xMin: number
    yMin: number
    xMax: number
    yMax: number
    zMin: number
    zMax: number
  } | null
}

export interface DecodedReliefGrid {
  version: number
  units: Units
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
  zMin: number
  zMax: number
  heights: Float32Array
}

interface ParsedNode90 {
  guidHex: string
  name: string
  visible: boolean
  combineMode: VectricCombineMode
  scaleZ: number
  baseZ: number
  transform: Clip3dMat3
  refModelGuidHex: string
}

function bytesToHexGuid(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

function isZeroGuid(hex: string): boolean {
  return !hex || /^0+$/.test(hex)
}

function bytesToBase64DataUrl(bytes: Uint8Array, mimeType: string): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize))
    for (let j = 0; j < slice.byteLength; j += 1) {
      binary += String.fromCharCode(slice[j])
    }
  }
  return `data:${mimeType};base64,${btoa(binary)}`
}

export function readClip3dUtf16String(bytes: Uint8Array, offset: number): { value: string; nextOffset: number } {
  if (offset + 3 > bytes.byteLength) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: 'Truncated UTF-16LE string header in .3dClip chunk',
    })
  }
  const flag = bytes[offset]
  if (flag !== 0x01) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Unexpected .3dClip string encoding flag 0x${flag.toString(16)}`,
    })
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const charCount = view.getUint16(offset + 1, true)
  const byteLen = charCount * 2
  const start = offset + 3
  if (start + byteLen > bytes.byteLength) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: 'Truncated UTF-16LE string payload in .3dClip chunk',
    })
  }
  const raw = new TextDecoder('utf-16le').decode(bytes.subarray(start, start + byteLen))
  return {
    value: raw.replace(/\0+$/g, '').trim(),
    nextOffset: start + byteLen,
  }
}

/**
 * Parse a `(9, 0)` component node chunk.
 *
 * Layout from `chunkStart + 10` (`payloadStart`, with `payloadEnd = chunkStart + chunkLen + 4`):
 *  - `+0..2`: `uint16 sub_ver` (`1`)
 *  - `+2..18`: 16-byte node GUID
 *  - `+18`: UTF-16LE name (`0x01` + `uint16 charCount` + UTF-16LE data)
 *  - Relative to `afterName`:
 *    - `+6`: `uint8 visible`
 *    - `+7`: `float32 scale1`
 *    - `+11`: `float32 baseZ`
 *    - `+15`: `float32 zScale`
 *    - `+21`: `uint32 combineMode` (`0=add, 1=subtract, 2=merge-low, 3=merge-high, 4=multiply`)
 *    - `+111..183`: row-major 3×3 `float64` affine `m1`
 *    - `+352..368`: 16-byte referenced pool model GUID (non-zero on top-level scene instances)
 */
function parseComponentNode90(bytes: Uint8Array, payloadStart: number, payloadEnd: number): ParsedNode90 {
  if (payloadStart + 21 > payloadEnd) {
    return {
      guidHex: '',
      name: 'Relief Component',
      visible: true,
      combineMode: 'add',
      scaleZ: 1,
      baseZ: 0,
      transform: IDENTITY_MAT3,
      refModelGuidHex: '',
    }
  }
  const guidHex = bytesToHexGuid(bytes.subarray(payloadStart + 2, payloadStart + 18))
  let name = 'Relief Component'
  let afterName = payloadStart + 18
  if (bytes[afterName] === 0x01) {
    const parsed = readClip3dUtf16String(bytes, afterName)
    if (parsed.value) name = parsed.value
    afterName = parsed.nextOffset
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let visible = true
  let scaleZ = 1
  let baseZ = 0
  let combineMode: VectricCombineMode = 'add'
  let transform: Clip3dMat3 = IDENTITY_MAT3
  let refModelGuidHex = ''

  if (afterName + 25 <= payloadEnd) {
    visible = view.getUint8(afterName + 6) !== 0
    const s1 = view.getFloat32(afterName + 7, true)
    const bz = view.getFloat32(afterName + 11, true)
    const zs = view.getFloat32(afterName + 15, true)
    if (Number.isFinite(s1) && Number.isFinite(zs) && s1 * zs > 0 && s1 * zs < 1000) {
      scaleZ = s1 * zs
    }
    if (Number.isFinite(bz) && Math.abs(bz) < 1e4) {
      baseZ = bz * (Number.isFinite(zs) && zs > 0 ? zs : 1)
    }
    const modeRaw = view.getUint32(afterName + 21, true)
    if (modeRaw <= 4) combineMode = combineModeFromCode(modeRaw)
  }

  if (afterName + 183 <= payloadEnd) {
    const m: number[] = []
    let allFinite = true
    for (let i = 0; i < 9; i += 1) {
      const v = view.getFloat64(afterName + 111 + i * 8, true)
      if (!Number.isFinite(v)) {
        allFinite = false
        break
      }
      m.push(v)
    }
    if (allFinite) {
      const det = m[0] * m[4] - m[1] * m[3]
      if (Math.abs(det) > 1e-9) {
        transform = [m[0], m[1], m[2], m[3], m[4], m[5], 0, 0, 1]
      }
    }
  }

  if (afterName + 368 <= payloadEnd) {
    const refCandidate = bytesToHexGuid(bytes.subarray(afterName + 352, afterName + 368))
    if (!isZeroGuid(refCandidate)) {
      refModelGuidHex = refCandidate
    }
  }

  return {
    guidHex,
    name,
    visible,
    combineMode,
    scaleZ,
    baseZ,
    transform,
    refModelGuidHex,
  }
}

function parseStreamChunk80(bytes: Uint8Array, chunkStart: number, chunkLen: number): Clip3dReliefStreamDescriptor {
  if (chunkLen < 26 || chunkStart + chunkLen > bytes.byteLength) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: 'Truncated (8, 0) LZMA relief chunk in .3dClip file',
    })
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const compLen = view.getUint32(chunkStart + 12, true)
  const compFlag = view.getUint8(chunkStart + 16)
  const uncompLen = view.getUint32(chunkStart + 17, true)
  if (compFlag !== 1) {
    throw new VectricImportError({
      code: 'unsupported-version',
      detail: `Unsupported .3dClip relief compression method ${compFlag}`,
    })
  }
  if (uncompLen < 64 || uncompLen > MAX_LZMA_UNCOMPRESSED_BYTES) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `.3dClip (8, 0) uncompressed length ${uncompLen} is outside valid bounds (64..${MAX_LZMA_UNCOMPRESSED_BYTES})`,
    })
  }
  if (26 + compLen > chunkLen || chunkStart + 26 + compLen > bytes.byteLength) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: '.3dClip (8, 0) compressed stream length exceeds chunk bounds',
    })
  }
  const lzmaProps = bytes.slice(chunkStart + 21, chunkStart + 26)
  return {
    compressedOffset: chunkStart + 26,
    compressedLength: compLen,
    uncompressedLength: uncompLen,
    lzmaProps,
  }
}

function parseComponentContainer120(
  bytes: Uint8Array,
  containerStart: number,
  containerLen: number,
  componentsOut: Clip3dComponentSummary[],
): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // `(12, 0)` `chunkLen` omits the `+4B` length deficit of its child `(9, 0)` chunk.
  const payloadEnd = Math.min(bytes.byteLength, containerStart + containerLen + 4)
  let pos = containerStart + 10
  if (pos + 10 > payloadEnd) return

  const tagLo = view.getUint16(pos, true)
  const tagHi = view.getUint16(pos + 2, true)
  const c9Len = view.getUint32(pos + 6, true)
  if (tagLo !== 9 || tagHi !== 0 || c9Len < 10 || pos + c9Len + 4 > payloadEnd) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: 'Expected (9, 0) metadata chunk + 4-byte child_count inside (12, 0) container',
    })
  }

  const meta = parseComponentNode90(bytes, pos + 10, pos + c9Len + 4)
  const childCount = view.getUint32(pos + c9Len, true)
  pos += c9Len + 4

  if (childCount === 0) {
    if (pos + 10 > payloadEnd) return
    const leafLo = view.getUint16(pos, true)
    const leafHi = view.getUint16(pos + 2, true)
    const leafLen = view.getUint32(pos + 6, true)
    if (leafLo === 8 && leafHi === 0) {
      const stream = parseStreamChunk80(bytes, pos, leafLen)
      componentsOut.push({
        guidHex: meta.guidHex,
        name: meta.name,
        visible: meta.visible,
        combineMode: meta.combineMode,
        scaleZ: meta.scaleZ,
        baseZ: meta.baseZ,
        transform: meta.transform,
        stream,
      })
    }
    return
  }

  for (let i = 0; i < childCount && pos + 10 <= payloadEnd; i += 1) {
    const childLo = view.getUint16(pos, true)
    const childHi = view.getUint16(pos + 2, true)
    const childLen = view.getUint32(pos + 6, true)
    if (childLo !== 12 || childHi !== 0 || childLen < 10 || pos + childLen + 4 > payloadEnd) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Malformed nested (12, 0) child ${i + 1}/${childCount} in .3dClip container`,
      })
    }
    parseComponentContainer120(bytes, pos, childLen, componentsOut)
    pos += childLen + 4
  }
}

/**
 * Peek only the 64-byte relief header from the first LZMA stream so the dialog
 * can immediately show exact physical dimensions (`X × Y × Z_max`) and native
 * grid resolution (`nx × ny`) in < 5 ms without allocating large grids.
 */
function peekReliefHeader64(bytes: Uint8Array, desc: Clip3dReliefStreamDescriptor): {
  units: Units
  nx: number
  ny: number
  xMin: number
  yMin: number
  xMax: number
  yMax: number
  zMin: number
  zMax: number
} {
  if (desc.uncompressedLength < 64 || desc.uncompressedLength > MAX_LZMA_UNCOMPRESSED_BYTES) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Relief stream uncompressed length ${desc.uncompressedLength} is outside valid bounds (64..${MAX_LZMA_UNCOMPRESSED_BYTES})`,
    })
  }
  const compressedSlice = bytes.subarray(desc.compressedOffset, desc.compressedOffset + desc.compressedLength)
  const headerBytes = decodeLzmaRaw(desc.lzmaProps, compressedSlice, 64)
  const hv = new DataView(headerBytes.buffer, headerBytes.byteOffset, 64)
  const unitsFlag = hv.getUint32(4, true)
  const nx = hv.getUint32(8, true)
  const ny = hv.getUint32(12, true)
  validateReliefGridDimensions(nx, ny, desc.uncompressedLength)
  const xMin = hv.getFloat32(16, true)
  const yMin = hv.getFloat32(20, true)
  const xMax = hv.getFloat32(24, true)
  const yMax = hv.getFloat32(28, true)
  const rawZMin = hv.getFloat32(52, true)
  const rawZMax = hv.getFloat32(56, true)
  const hasValidZ = Number.isFinite(rawZMin) && Number.isFinite(rawZMax) && rawZMin < 1e6 && rawZMax < 1e6
  return {
    units: unitsFlag === 1 ? 'inch' : 'mm',
    nx,
    ny,
    xMin,
    yMin,
    xMax,
    yMax,
    zMin: hasValidZ ? rawZMin : 0,
    zMax: hasValidZ ? rawZMax : 0,
  }
}

/**
 * Fast synchronous container inspection for `.3dClip` files. Walks top-level
 * TLV chunks honoring the `+4B` length deficit on `(9, 0)`, `(10, 0)`, and
 * `(12, 0)` chunks, extracts the embedded `(6, 1)` PNG thumbnail, links
 * top-level `(9, 0)` scene instances to their `(12, 0)` relief pools, and
 * peeks the 64-byte relief header without decompressing full heightfields.
 */
export function inspectClip3dBuffer(buffer: ArrayBuffer | Uint8Array): Clip3dInspection {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  if (bytes.byteLength < 26) {
    throw new VectricImportError({
      code: 'invalid-container',
      detail: 'File is too small to be a Vectric .3dClip container',
    })
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const firstTagLo = view.getUint16(0, true)
  const firstTagHi = view.getUint16(2, true)
  if (firstTagLo !== 2 || firstTagHi !== 1) {
    throw new VectricImportError({
      code: 'invalid-container',
      detail: 'File does not start with .3dClip chunk tag (2, 1)',
    })
  }

  let creator = 'Aspire'
  let versionMajor = 12
  let versionMinor = 0
  let previewPngDataUrl: string | null = null
  const poolComponents: Clip3dComponentSummary[] = []
  const sceneInstances: ParsedNode90[] = []

  let pos = 0
  while (pos + 10 <= bytes.byteLength) {
    const tagLo = view.getUint16(pos, true)
    const tagHi = view.getUint16(pos + 2, true)
    const chunkLen = view.getUint32(pos + 6, true)
    if (chunkLen < 10 || pos + chunkLen > bytes.byteLength) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Invalid .3dClip chunk (${tagLo}, ${tagHi}) length ${chunkLen} at offset ${pos}`,
      })
    }

    const trailerBytes =
      (tagLo === 9 && tagHi === 0) || (tagLo === 10 && tagHi === 0) || (tagLo === 12 && tagHi === 0)
        ? 4
        : 0
    if (pos + chunkLen + trailerBytes > bytes.byteLength) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Missing 4-byte trailer after .3dClip chunk (${tagLo}, ${tagHi}) at offset ${pos}`,
      })
    }

    if (tagLo === 5 && tagHi === 0 && chunkLen >= 13) {
      creator = readClip3dUtf16String(bytes, pos + 10).value || creator
    } else if (tagLo === 4 && tagHi === 1 && chunkLen >= 14) {
      versionMajor = view.getUint16(pos + 10, true)
      versionMinor = view.getUint16(pos + 12, true)
    } else if (tagLo === 6 && tagHi === 1 && chunkLen >= 14) {
      const pngLen = view.getUint32(pos + 10, true)
      if (14 + pngLen <= chunkLen) {
        const pngBytes = bytes.subarray(pos + 14, pos + 14 + pngLen)
        previewPngDataUrl = bytesToBase64DataUrl(pngBytes, 'image/png')
      }
    } else if (tagLo === 12 && tagHi === 0) {
      parseComponentContainer120(bytes, pos, chunkLen, poolComponents)
    } else if (tagLo === 9 && tagHi === 0) {
      const node = parseComponentNode90(bytes, pos + 10, pos + chunkLen + 4)
      if (node.refModelGuidHex) {
        sceneInstances.push(node)
      }
    }

    pos += chunkLen + trailerBytes
  }

  if (pos < bytes.byteLength) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Truncated .3dClip chunk header at offset ${pos} (${bytes.byteLength - pos} trailing bytes)`,
    })
  }

  if (poolComponents.length === 0) {
    throw new VectricImportError({
      code: 'no-geometry',
      detail: 'No (8, 0) 3D relief heightfields were found in this .3dClip file',
    })
  }

  // Reconcile placed top-level `(9, 0)` scene instances against `(12, 0)` pool components.
  // Single-component Toolpath Preview exports omit separate scene instances, so fall back to poolComponents.
  const poolByGuid = new Map<string, Clip3dComponentSummary>()
  for (const comp of poolComponents) {
    if (comp.guidHex) poolByGuid.set(comp.guidHex, comp)
  }

  const resolved: Clip3dComponentSummary[] = []
  for (const inst of sceneInstances) {
    const pool = poolByGuid.get(inst.refModelGuidHex)
    if (!pool || !inst.visible) continue
    resolved.push({
      guidHex: inst.guidHex || pool.guidHex,
      name: inst.name || pool.name,
      visible: inst.visible,
      combineMode: inst.combineMode,
      scaleZ: inst.scaleZ,
      baseZ: inst.baseZ,
      transform: inst.transform,
      stream: pool.stream,
    })
  }
  const components = resolved.length > 0 ? resolved : poolComponents

  const peeked = peekReliefHeader64(bytes, components[0].stream)
  const sourceUnits: Units = peeked?.units ?? 'inch'
  const hasNonAdditiveCombineModes = components.some((c) => c.combineMode !== 'add')

  return {
    creator,
    versionMajor,
    versionMinor,
    versionLabel: `${versionMajor}.${String(versionMinor).padStart(3, '0')}`,
    previewPngDataUrl,
    sourceUnits,
    components,
    hasNonAdditiveCombineModes,
    estimatedGrid: peeked
      ? {
          nx: peeked.nx,
          ny: peeked.ny,
          xMin: peeked.xMin,
          yMin: peeked.yMin,
          xMax: peeked.xMax,
          yMax: peeked.yMax,
          zMin: peeked.zMin,
          zMax: peeked.zMax,
        }
      : null,
  }
}

/**
 * Parse a 64-byte decompressed Vectric relief header (`ver=2` in `.3dClip` or
 * `ver=5` in `.crv3d`) + row-major `float32[ny * nx]` heightfield.
 */
export function parseDecompressedReliefBytes(raw: Uint8Array): DecodedReliefGrid {
  if (raw.byteLength < 64) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Decompressed relief stream is smaller than 64-byte header (${raw.byteLength} B)`,
    })
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const version = view.getUint32(0, true)
  const unitsFlag = view.getUint32(4, true)
  const nx = view.getUint32(8, true)
  const ny = view.getUint32(12, true)
  validateReliefGridDimensions(nx, ny, raw.byteLength)
  const expectedBytes = 64 + nx * ny * 4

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
  let zMin = view.getFloat32(52, true)
  let zMax = view.getFloat32(56, true)

  const dx = dxHeader > 0 ? dxHeader : (xMax - xMin) / nx
  const dy = dyHeader > 0 ? dyHeader : (yMax - yMin) / ny

  let heights: Float32Array
  const dataOffset = raw.byteOffset + 64
  if (dataOffset % 4 === 0) {
    heights = new Float32Array(raw.buffer, dataOffset, nx * ny)
  } else {
    const copy = raw.slice(64, expectedBytes)
    heights = new Float32Array(copy.buffer, 0, nx * ny)
  }

  // Standard component `.3dClip` headers often store `9999999` sentinels for `zMin`/`zMax`;
  // compute actual finite bounds from non-sentinel samples in that case.
  if (!Number.isFinite(zMin) || !Number.isFinite(zMax) || zMin >= 1e6 || zMax >= 1e6) {
    let minVal = Infinity
    let maxVal = -Infinity
    for (let i = 0; i < heights.length; i += 1) {
      const z = heights[i]
      if (Number.isFinite(z) && z < 1e6) {
        if (z < minVal) minVal = z
        if (z > maxVal) maxVal = z
      }
    }
    zMin = Number.isFinite(minVal) ? minVal : 0
    zMax = Number.isFinite(maxVal) ? maxVal : 0
  }

  return {
    version,
    units: unitsFlag === 1 ? 'inch' : 'mm',
    nx,
    ny,
    xMin,
    yMin,
    xMax,
    yMax,
    dx,
    dy,
    ox,
    oy,
    zMin,
    zMax,
    heights,
  }
}

export function decodeClip3dComponentGrid(
  fileBytes: Uint8Array,
  descriptor: Clip3dReliefStreamDescriptor,
): DecodedReliefGrid {
  if (
    descriptor.uncompressedLength < 64 ||
    descriptor.uncompressedLength > MAX_LZMA_UNCOMPRESSED_BYTES
  ) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Relief stream uncompressed length ${descriptor.uncompressedLength} is outside valid bounds (64..${MAX_LZMA_UNCOMPRESSED_BYTES})`,
    })
  }
  const compSlice = fileBytes.subarray(
    descriptor.compressedOffset,
    descriptor.compressedOffset + descriptor.compressedLength,
  )
  // Peek and validate the 64-byte relief header before allocating the full buffer.
  const header64 = decodeLzmaRaw(descriptor.lzmaProps, compSlice, 64)
  const headerView = new DataView(header64.buffer, header64.byteOffset, 64)
  validateReliefGridDimensions(
    headerView.getUint32(8, true),
    headerView.getUint32(12, true),
    descriptor.uncompressedLength,
  )
  const raw = decodeLzmaRaw(descriptor.lzmaProps, compSlice, descriptor.uncompressedLength)
  return parseDecompressedReliefBytes(raw)
}
