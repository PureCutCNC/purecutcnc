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
 * Vectric Aspire `.3dClip` binary format parser (`v12.010`), cliff-aware waste
 * stock trimmer, and deterministic binary fixture builder.
 *
 * Implements the 10-byte `<HHHI` TLV container framing, the `+4B` trailing
 * `uint32` rule on `(9, 0)` and `(12, 0)` chunks, UTF-16LE length-prefixed
 * strings (`0x01` + `u16 charCount`), `(6, 1)` preview PNG extraction, and
 * `(8, 0)` EOS-less LZMA1 2.5D `float32` heightfield decompression.
 */

import type { Units } from '../../utils/units'
import { VectricImportError } from './errors'
import { decodeLzmaRaw, encodeLzmaRawForTest } from './lzma'

/** Transparent sentinel matching `.crv3d`'s `0x4B18967F` (`9999999.0f`). */
export const TRANSPARENT_RELIEF_SENTINEL = 9999999.0

export type VectricCombineMode = 'add' | 'subtract' | 'merge-low' | 'merge-high' | 'multiply'

export function combineModeFromCode(code: number): VectricCombineMode {
  switch (code) {
    case 0:
      return 'add'
    case 1:
      return 'subtract'
    case 2:
      return 'merge-low'
    case 3:
      return 'merge-high'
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
  combineMode: VectricCombineMode
  scaleZ: number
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

function bytesToHexGuid(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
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

function parseComponentNode90(bytes: Uint8Array, payloadStart: number, payloadEnd: number): {
  guidHex: string
  name: string
  combineMode: VectricCombineMode
  scaleZ: number
} {
  if (payloadStart + 19 > payloadEnd) {
    return { guidHex: '', name: 'Relief Component', combineMode: 'add', scaleZ: 1 }
  }
  const guidHex = bytesToHexGuid(bytes.subarray(payloadStart, payloadStart + 16))
  let name = 'Relief Component'
  let nextPos = payloadStart + 16
  if (bytes[nextPos] === 0x01) {
    const parsed = readClip3dUtf16String(bytes, nextPos)
    if (parsed.value) name = parsed.value
    nextPos = parsed.nextOffset
  }
  let combineMode: VectricCombineMode = 'add'
  let scaleZ = 1
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (nextPos + 8 <= payloadEnd) {
    const modeRaw = view.getUint32(nextPos, true)
    if (modeRaw <= 4) combineMode = combineModeFromCode(modeRaw)
    const candidateScale = view.getFloat32(nextPos + 4, true)
    if (Number.isFinite(candidateScale) && candidateScale > 0 && candidateScale < 1000) {
      scaleZ = candidateScale
    }
  }
  return { guidHex, name, combineMode, scaleZ }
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
  const payloadEnd = containerStart + containerLen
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

  const meta = parseComponentNode90(bytes, pos + 10, pos + c9Len)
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
        combineMode: meta.combineMode,
        scaleZ: meta.scaleZ,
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
 * grid resolution (`nx × ny`) in < 5 ms without allocating the 64 MB grid!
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
} | null {
  if (desc.uncompressedLength < 64) return null
  try {
    const compressedSlice = bytes.subarray(desc.compressedOffset, desc.compressedOffset + desc.compressedLength)
    const headerBytes = decodeLzmaRaw(desc.lzmaProps, compressedSlice, 64)
    const hv = new DataView(headerBytes.buffer, headerBytes.byteOffset, 64)
    const unitsFlag = hv.getUint32(4, true)
    const nx = hv.getUint32(8, true)
    const ny = hv.getUint32(12, true)
    const xMin = hv.getFloat32(16, true)
    const yMin = hv.getFloat32(20, true)
    const xMax = hv.getFloat32(24, true)
    const yMax = hv.getFloat32(28, true)
    const zMin = hv.getFloat32(52, true)
    const zMax = hv.getFloat32(56, true)
    return {
      units: unitsFlag === 1 ? 'inch' : 'mm',
      nx,
      ny,
      xMin,
      yMin,
      xMax,
      yMax,
      zMin,
      zMax,
    }
  } catch {
    return null
  }
}

/**
 * Fast synchronous container inspection for `.3dClip` files. Walks top-level
 * TLV chunks honoring the `+4B` trailer quirk on `(9, 0)` and `(12, 0)`,
 * extracts the embedded `(6, 1)` PNG thumbnail, and peeks the 64-byte relief
 * header without decompressing full heightfields.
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
  const components: Clip3dComponentSummary[] = []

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

    const trailerBytes = (tagLo === 9 && tagHi === 0) || (tagLo === 12 && tagHi === 0) ? 4 : 0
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
      parseComponentContainer120(bytes, pos, chunkLen, components)
    }

    pos += chunkLen + trailerBytes
  }

  if (components.length === 0) {
    throw new VectricImportError({
      code: 'no-geometry',
      detail: 'No (8, 0) relief heightfield components were found in the .3dClip file',
    })
  }

  const peeked = peekReliefHeader64(bytes, components[0].stream)
  const versionLabel = `${versionMajor}.${String(versionMinor).padStart(3, '0')}`

  return {
    creator,
    versionMajor,
    versionMinor,
    versionLabel,
    previewPngDataUrl,
    sourceUnits: peeked?.units ?? 'inch',
    components,
    hasNonAdditiveCombineModes: components.some((c) => c.combineMode !== 'add'),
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
  const expectedBytes = 64 + nx * ny * 4
  if (nx === 0 || ny === 0 || raw.byteLength < expectedBytes) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Relief grid ${nx}x${ny} expects ${expectedBytes} bytes, received ${raw.byteLength}`,
    })
  }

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
  const zMin = view.getFloat32(52, true)
  const zMax = view.getFloat32(56, true)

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
  const compSlice = fileBytes.subarray(
    descriptor.compressedOffset,
    descriptor.compressedOffset + descriptor.compressedLength,
  )
  const raw = decodeLzmaRaw(descriptor.lzmaProps, compSlice, descriptor.uncompressedLength)
  return parseDecompressedReliefBytes(raw)
}

/**
 * Cliff-aware unmachined waste-stock filter (`Z == z_max`, `.3dClip` §5.3).
 *
 * Unmachined stock in toolpath-preview `.3dClip` exports sits at `Z == z_max`
 * bounded by a steep machined tool cliff (`0.50"–1.25"` drop), whereas tall
 * carved relief peaks can tangentially kiss `Z == z_max` over a few pixels with
 * `< 0.002"` neighbor drop.
 *
 * Connected components of `Z ≈ z_max` pixels are masked out to
 * `TRANSPARENT_RELIEF_SENTINEL` iff they exhibit a boundary cliff drop
 * `>= cliffDropThreshold` AND either touch the grid border or cover at least
 * `minInteriorPlateauCells` cells.
 */
export function trimWasteStockAtZMax(
  grid: DecodedReliefGrid,
  options?: {
    cliffDropThreshold?: number
    minInteriorPlateauCells?: number
  },
): { trimmedCells: number; preservedPeakCells: number } {
  const { nx, ny, heights, zMin, zMax } = grid
  const total = nx * ny
  const span = Math.max(0, zMax - zMin)
  if (total === 0 || span <= 1e-6) {
    return { trimmedCells: 0, preservedPeakCells: 0 }
  }

  const zMaxEps = Math.max(1e-5, span * 1e-5)
  const cliffThreshold = options?.cliffDropThreshold ?? Math.max(0.02, span * 0.04)
  const minPlateauCells = options?.minInteriorPlateauCells ?? 16

  // 0 = not z_max, 1 = unvisited z_max, 2 = visited
  const state = new Uint8Array(total)
  let candidateCount = 0
  for (let i = 0; i < total; i += 1) {
    const z = heights[i]
    if (z < 1e6 && Math.abs(z - zMax) <= zMaxEps) {
      state[i] = 1
      candidateCount += 1
    }
  }
  if (candidateCount === 0 || candidateCount === total) {
    return { trimmedCells: 0, preservedPeakCells: candidateCount }
  }

  const queue = new Int32Array(candidateCount)
  let trimmedCells = 0
  let preservedPeakCells = 0

  for (let startIdx = 0; startIdx < total; startIdx += 1) {
    if (state[startIdx] !== 1) continue
    let head = 0
    let tail = 0
    queue[tail] = startIdx
    tail += 1
    state[startIdx] = 2

    let touchesBorder = false
    let maxBoundaryDrop = 0

    while (head < tail) {
      const idx = queue[head]
      head += 1
      const iy = Math.floor(idx / nx)
      const ix = idx - iy * nx
      if (ix === 0 || ix === nx - 1 || iy === 0 || iy === ny - 1) {
        touchesBorder = true
      }

      // 4-connected BFS expansion + 8-connected cliff-drop measurement
      for (let dy = -1; dy <= 1; dy += 1) {
        const nyIdx = iy + dy
        if (nyIdx < 0 || nyIdx >= ny) continue
        const rowBase = nyIdx * nx
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue
          const nxIdx = ix + dx
          if (nxIdx < 0 || nxIdx >= nx) continue
          const nIdx = rowBase + nxIdx
          const nState = state[nIdx]
          if (nState === 1 && (dx === 0 || dy === 0)) {
            state[nIdx] = 2
            queue[tail] = nIdx
            tail += 1
          } else if (nState === 0) {
            const nz = heights[nIdx]
            if (nz < 1e6) {
              const drop = zMax - nz
              if (drop > maxBoundaryDrop) maxBoundaryDrop = drop
            }
          }
        }
      }
    }

    const compCount = tail
    const isWasteStock = maxBoundaryDrop >= cliffThreshold && (touchesBorder || compCount >= minPlateauCells)
    if (isWasteStock) {
      for (let k = 0; k < compCount; k += 1) {
        heights[queue[k]] = TRANSPARENT_RELIEF_SENTINEL
      }
      trimmedCells += compCount
    } else {
      preservedPeakCells += compCount
    }
  }

  return { trimmedCells, preservedPeakCells }
}

export interface SyntheticClip3dComponentInput {
  name: string
  combineModeCode?: number
  scaleZ?: number
  nx: number
  ny: number
  xMin: number
  yMin: number
  xMax: number
  yMax: number
  zMin: number
  zMax: number
  heights: Float32Array
}

/**
 * Deterministic binary `.3dClip` (`v12.010`) fixture builder for unit tests and
 * browser e2e verification, including the exact `+4B` trailer quirk on `(9, 0)`
 * and `(12, 0)` chunks and EOS-less LZMA1 heightfield streams.
 */
export function buildClip3dContainerForTest(options: {
  creator?: string
  versionMajor?: number
  versionMinor?: number
  previewPngBytes?: Uint8Array
  components: SyntheticClip3dComponentInput[]
}): Uint8Array {
  const chunks: Uint8Array[] = []

  const makeChunk = (tagLo: number, tagHi: number, payload: Uint8Array, trailerU32?: number): Uint8Array => {
    const chunkLen = 10 + payload.byteLength
    const totalLen = chunkLen + (trailerU32 !== undefined ? 4 : 0)
    const buf = new Uint8Array(totalLen)
    const v = new DataView(buf.buffer)
    v.setUint16(0, tagLo, true)
    v.setUint16(2, tagHi, true)
    v.setUint16(4, 1, true)
    v.setUint32(6, chunkLen, true)
    buf.set(payload, 10)
    if (trailerU32 !== undefined) {
      v.setUint32(chunkLen, trailerU32, true)
    }
    return buf
  }

  const encodeUtf16ClipString = (str: string, paddedChars = Math.max(str.length + 1, 12)): Uint8Array => {
    const buf = new Uint8Array(3 + paddedChars * 2)
    buf[0] = 0x01
    const v = new DataView(buf.buffer)
    v.setUint16(1, paddedChars, true)
    for (let i = 0; i < Math.min(str.length, paddedChars); i += 1) {
      v.setUint16(3 + i * 2, str.charCodeAt(i), true)
    }
    return buf
  }

  const makeNode90 = (name: string, combineModeCode: number, scaleZ: number, trailerU32: number): Uint8Array => {
    const nameBytes = encodeUtf16ClipString(name, Math.max(name.length + 1, 16))
    const bodyLen = Math.max(417, 16 + nameBytes.byteLength + 16)
    const payload = new Uint8Array(bodyLen)
    for (let i = 0; i < 16; i += 1) payload[i] = (i * 17 + name.length) & 0xff
    payload.set(nameBytes, 16)
    const pv = new DataView(payload.buffer)
    pv.setUint32(16 + nameBytes.byteLength, combineModeCode, true)
    pv.setFloat32(16 + nameBytes.byteLength + 4, scaleZ, true)
    return makeChunk(9, 0, payload, trailerU32)
  }

  // (2, 1) Document GUID (26 B)
  chunks.push(makeChunk(2, 1, new Uint8Array(16).fill(0x42)))
  // (5, 0) Creator (37 B)
  chunks.push(makeChunk(5, 0, encodeUtf16ClipString(options.creator ?? 'Aspire', 12)))
  // (4, 1) Version (14 B)
  const verPayload = new Uint8Array(4)
  new DataView(verPayload.buffer).setUint16(0, options.versionMajor ?? 12, true)
  new DataView(verPayload.buffer).setUint16(2, options.versionMinor ?? 10, true)
  chunks.push(makeChunk(4, 1, verPayload))
  // (3, 0) & (3, 1) Timestamps (18 B each)
  chunks.push(makeChunk(3, 0, new Uint8Array(8)))
  chunks.push(makeChunk(3, 1, new Uint8Array(8)))
  // (16, 0) Flag = 2 (14 B)
  const flagPayload = new Uint8Array(4)
  new DataView(flagPayload.buffer).setUint32(0, 2, true)
  chunks.push(makeChunk(16, 0, flagPayload))

  // Optional (6, 1) Preview PNG
  if (options.previewPngBytes) {
    const p61 = new Uint8Array(4 + options.previewPngBytes.byteLength)
    new DataView(p61.buffer).setUint32(0, options.previewPngBytes.byteLength, true)
    p61.set(options.previewPngBytes, 4)
    chunks.push(makeChunk(6, 1, p61))
  }

  // Build leaf (12, 0) component containers
  const buildLeaf120 = (comp: SyntheticClip3dComponentInput): Uint8Array => {
    const rawRelief = new Uint8Array(64 + comp.nx * comp.ny * 4)
    const rv = new DataView(rawRelief.buffer)
    rv.setUint32(0, 2, true) // version = 2
    rv.setUint32(4, 1, true) // units = inch
    rv.setUint32(8, comp.nx, true)
    rv.setUint32(12, comp.ny, true)
    rv.setFloat32(16, comp.xMin, true)
    rv.setFloat32(20, comp.yMin, true)
    rv.setFloat32(24, comp.xMax, true)
    rv.setFloat32(28, comp.yMax, true)
    rv.setFloat32(32, (comp.xMax - comp.xMin) / comp.nx, true)
    rv.setFloat32(36, (comp.yMax - comp.yMin) / comp.ny, true)
    rv.setFloat32(52, comp.zMin, true)
    rv.setFloat32(56, comp.zMax, true)
    rv.setUint32(60, 1, true)
    new Float32Array(rawRelief.buffer, 64, comp.nx * comp.ny).set(comp.heights)

    const { props, compressed } = encodeLzmaRawForTest(rawRelief)
    const c8Payload = new Uint8Array(16 + compressed.byteLength)
    const c8v = new DataView(c8Payload.buffer)
    c8v.setUint16(0, 1, true) // sub_ver = 1
    c8v.setUint32(2, compressed.byteLength, true)
    c8v.setUint8(6, 1) // comp_flag = 1
    c8v.setUint32(7, rawRelief.byteLength, true)
    c8Payload.set(props, 11)
    c8Payload.set(compressed, 16)
    const chunk80 = makeChunk(8, 0, c8Payload)
    const node90 = makeNode90(comp.name, comp.combineModeCode ?? 0, comp.scaleZ ?? 1, 0)

    const inner = new Uint8Array(node90.byteLength + chunk80.byteLength)
    inner.set(node90, 0)
    inner.set(chunk80, node90.byteLength)
    return makeChunk(12, 0, inner, 0xdeadbeef)
  }

  if (options.components.length === 1) {
    chunks.push(buildLeaf120(options.components[0]))
  } else {
    const childContainers = options.components.map(buildLeaf120)
    const group90 = makeNode90('Clipart Group', 0, 1, childContainers.length)
    const totalInner = group90.byteLength + childContainers.reduce((acc, c) => acc + c.byteLength, 0)
    const inner = new Uint8Array(totalInner)
    inner.set(group90, 0)
    let off = group90.byteLength
    for (const child of childContainers) {
      inner.set(child, off)
      off += child.byteLength
    }
    chunks.push(makeChunk(12, 0, inner, 0xcafebabe))
  }

  // EOF Root (9, 0) + 4B trailer
  chunks.push(makeNode90('Root', 0, 1, 0x12345678))

  const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0)
  const out = new Uint8Array(totalBytes)
  let writePos = 0
  for (const c of chunks) {
    out.set(c, writePos)
    writePos += c.byteLength
  }
  return out
}
