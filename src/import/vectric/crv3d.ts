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
 * Vectric Aspire `.crv3d` (`v12.010`) MS-CFB archive parser.
 *
 * Parses:
 *  - `VersionData/Version` (product & version metadata)
 *  - `PreviewData/Preview3D_PNG` & `PreviewData/Preview2D_GIF` (thumbnails)
 *  - `SideData/Sides` (`"top"` & `"bottom"` UUIDs)
 *  - `VectorData/2dDataV2` (`vcCadLayer`s, `vcCadObject`s, `vdContour` line/bulge/bezier
 *    spans, `vcToolpathTab`s, `vcCadObjectGroup`s, `vcCadSheet` stock bounds & rotary info)
 *  - `ModelObjects/ObjectData` (Part A `sdModelManager` shared LZMA pool descriptors
 *    via zero-copy sector skipping + Part B per-sheet × per-side scene graphs with
 *    cyclic `m_pParent` resolution)
 *
 * Never reads `Toolpaths/ToolpathData` (`~345 MiB`).
 */

import type { FlatFace } from '../../types/project'
import type { Units } from '../../utils/units'
import { AsyncArchiveReader } from './carchive'
import { CfbArchive, byteSliceSourceFromBytes, type ByteSliceSource } from './cfb'
import { combineModeFromCode, type VectricCombineMode } from './clip3d'
import { VectricImportError } from './errors'
import { MAX_LZMA_UNCOMPRESSED_BYTES } from './lzma'

export type Mat3RowMajor = readonly [
  number, number, number,
  number, number, number,
  number, number, number,
]

export const IDENTITY_MAT3: Mat3RowMajor = [
  1, 0, 0,
  0, 1, 0,
  0, 0, 1,
]

export type VectricContourSpan =
  | { type: 'line'; x0: number; y0: number; x1: number; y1: number }
  | { type: 'arc'; x0: number; y0: number; x1: number; y1: number; bulge: number }
  | {
      type: 'bezier'
      x0: number
      y0: number
      c1x: number
      c1y: number
      c2x: number
      c2y: number
      x1: number
      y1: number
    }

export interface VectricContourTab {
  spanIndex: number
  paramT: number
  length: number
  thickness: number
  is3dRamp: boolean
  /** True when `length`/`thickness` were synthesized as inch defaults (not read in sheet units). */
  isDefaultSizeInInches?: boolean
}

export interface VectricCadContourEntity {
  kind: 'contour'
  entityGuidHex: string
  layerGuidHex: string
  sideUuid: string
  sheetUuid: string
  mat3: Mat3RowMajor
  closed: boolean
  spans: VectricContourSpan[]
  tabs: VectricContourTab[]
}

export interface VectricCadGroupEntity {
  kind: 'group'
  entityGuidHex: string
  layerGuidHex: string
  sideUuid: string
  sheetUuid: string
  mat3: Mat3RowMajor
  children: VectricCadEntity[]
}

export type VectricCadEntity = VectricCadContourEntity | VectricCadGroupEntity

export interface VectricCadLayer {
  guidHex: string
  name: string
  visible: boolean
  entities: VectricCadEntity[]
}

export interface VectricRotaryInfo {
  isRotary: boolean
  axis: 'x' | 'y'
  diameter: number
  length: number
}

export interface VectricCadSheet {
  sheetUuid: string
  name: string
  /** Native length units recorded in the sheet's embedded `MaterialSize` header (`byte 4`: `01` = mm, `00` = inch). */
  sourceUnits: Units
  x0: number
  y0: number
  x1: number
  y1: number
  thickness: number
  /** Double-sided flip axis in PureCutCNC setup coordinates (`'y'` = Vectric Horizontal, `'x'` = Vertical). */
  bottomFlipAxis: 'x' | 'y'
  rotary: VectricRotaryInfo | null
}

export interface VectricPoolEntryDescriptor {
  modelGuidHex: string
  name: string
  reliefClass: 'rlfModelRelief' | 'cmMeshModel' | string
  stlHint: string | null
  streamOffset: number
  compressedLength: number
  uncompressedLength: number
  lzmaProps: Uint8Array
}

export type VectricLevelEffect =
  | { kind: 'default' }
  | { kind: 'mirror'; mirrorAxis: number; combineModeCode: number }
  | { kind: 'crop' }

export interface VectricSceneNode {
  className: 'VectricModelManager' | 'cmRootNode' | 'cmLevelNode' | 'cmGroupNode' | 'cmInstanceNode' | string
  guidHex: string
  name: string
  visible: boolean
  combineMode: VectricCombineMode
  combineModeCode: number
  m1: Mat3RowMajor
  m2: Mat3RowMajor
  fScale1: number
  fBaseZ: number
  fZScale: number
  tiltOn: boolean
  tiltDeg: number
  tx0: number
  ty0: number
  tx1: number
  ty1: number
  fadeOn: boolean
  fadeAmt: number
  placedZMin: number
  placedZMax: number
  children: VectricSceneNode[]
  levelEffects: VectricLevelEffect[]
  refPoolGuidHex: string | null
}

export interface VectricSheetSideScene {
  face: FlatFace
  sideUuid: string
  modelingPlaneZ: number
  root: VectricSceneNode
}

export interface VectricSheetScene {
  sheetUuid: string
  sides: VectricSheetSideScene[]
}

export interface Crv3dDocumentData {
  productName: string
  versionLabel: string
  /** Document-level units from `VectorData/MaterialSize` byte 4 (`01` = mm, `00` = inch), falling back to the active sheet. */
  sourceUnits: Units
  previewDataUrl: string | null
  topSideUuid: string
  bottomSideUuid: string | null
  layers: VectricCadLayer[]
  sheets: VectricCadSheet[]
  activeSheetUuid: string
  poolEntries: Map<string, VectricPoolEntryDescriptor>
  sheetScenes: Map<string, VectricSheetScene>
  skippedToolpathBytes: number
}

/** Lightweight serializable summary returned to `VectricProjectImportDialog`. */
export interface Crv3dSheetSummary {
  sheetUuid: string
  name: string
  sourceUnits: Units
  widthIn: number
  heightIn: number
  thicknessIn: number
  isRotary: boolean
  rotaryAxis: 'x' | 'y' | null
  vectorCount: number
  tabCount: number
  layerNames: string[]
  topComponentCount: number
  bottomComponentCount: number
  hasBottomContent: boolean
  hasNonAdditiveOrMirrorReliefs: boolean
}

export interface Crv3dInspection {
  productName: string
  versionLabel: string
  sourceUnits: Units
  previewDataUrl: string | null
  sheets: Crv3dSheetSummary[]
  activeSheetUuid: string
  totalLayers: number
  totalPoolModels: number
  skippedToolpathBytes: number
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

function parseVersionStream(bytes: Uint8Array): { productName: string; versionLabel: string } {
  // Scan UTF-16LE / ASCII text inside `VersionData/Version` (~224 B)
  const ascii = new TextDecoder('latin1').decode(bytes)
  const utf16 = bytes.byteLength >= 2
    ? new TextDecoder('utf-16le').decode(bytes.subarray(0, bytes.byteLength & ~1))
    : ''
  const combined = `${utf16}\n${ascii}`.replace(/\0+/g, ' ')
  const prodMatch = /\b(Aspire|VCarve\s*Pro|VCarve\s*Desktop|Cut2D\s*Pro|Cut2D\s*Desktop|Cut2D)\b/i.exec(combined)
  const verMatch = /\b(\d{1,2}\.\d{3,8})\b/.exec(combined)
  return {
    productName: prodMatch ? prodMatch[1].replace(/\s+/g, ' ') : 'Aspire',
    versionLabel: verMatch ? verMatch[1] : '12.010',
  }
}

const UT_UUID_MAGIC = new Uint8Array([
  0x06, 0x00, 0x00, 0x00,
  0x75, 0x74, 0x55, 0x75, 0x69, 0x64, // "utUuid"
  0x10, 0x00, 0x00, 0x00,
  0x56, 0x65, 0x63, 0x74, 0x72, 0x69, 0x63, 0x5f, 0x5f, 0x56, 0x65, 0x72, 0x73, 0x69, 0x6f, 0x6e, // "Vectric__Version"
])

/**
 * Inline `utUuid::Serialize` signature (`<u32=16>"Vectric__Version"<u32=1><u32=36>`),
 * used across `VectorData/2dDataV2` (`sideUuid`, `sheetUuid`, `vcCadSheet`, `activeSheetUuid`)
 * and `ModelObjects/ObjectData` Part B side footers.
 */
const INLINE_UUID_MAGIC = new Uint8Array([
  0x10, 0x00, 0x00, 0x00,
  0x56, 0x65, 0x63, 0x74, 0x72, 0x69, 0x63, 0x5f, 0x5f, 0x56, 0x65, 0x72, 0x73, 0x69, 0x6f, 0x6e, // "Vectric__Version"
  0x01, 0x00, 0x00, 0x00,
  0x24, 0x00, 0x00, 0x00,
])

const ZERO_UUID = '00000000-0000-0000-0000-000000000000'

const SHEET_VER_AND_UUID_MAGICS = [3, 4].flatMap((ver) => {
  const inline = new Uint8Array(4 + INLINE_UUID_MAGIC.byteLength)
  inline[0] = ver
  inline.set(INLINE_UUID_MAGIC, 4)
  const wrapped = new Uint8Array(4 + UT_UUID_MAGIC.byteLength)
  wrapped[0] = ver
  wrapped.set(UT_UUID_MAGIC, 4)
  return [
    { magic: inline, isInline: true },
    { magic: wrapped, isInline: false },
  ]
})

const UNICODE_CSTRING_MAGIC = new Uint8Array([0xff, 0xfe, 0xff])
const VC_CAD_SHEET_CLASS_NAME_MAGIC = new TextEncoder().encode('\x0a\x00vcCadSheet')
const VMM_NEW_CLASS_MAGIC = new TextEncoder().encode('\x13\x00VectricModelManager')
const RLF_MODEL_RELIEF_MAGIC = new TextEncoder().encode('\x0e\x00\x00\x00rlfModelRelief')
const CM_MESH_MODEL_MAGIC = new TextEncoder().encode('\x0b\x00\x00\x00cmMeshModel')
const MODEL_IMPORT_ASCII = new TextEncoder().encode('ModelImport')
const ROTARY_DATA_PLAIN_ASCII = new TextEncoder().encode('mcRotaryMaterialData')
const ROTARY_DATA_CLASS_ASCII = new TextEncoder().encode('\x14\x00mcRotaryMaterialData')

function findSubarray(haystack: Uint8Array, needle: Uint8Array, fromIndex = 0): number {
  if (needle.byteLength === 0) return fromIndex
  const end = haystack.byteLength - needle.byteLength
  const first = needle[0]
  for (let i = Math.max(0, fromIndex); i <= end; i += 1) {
    if (haystack[i] !== first) continue
    let ok = true
    for (let j = 1; j < needle.byteLength; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) return i
  }
  return -1
}

function hasUuidMagicPrefix(buf: Uint8Array, offset = 0): boolean {
  const slice = offset === 0 ? buf : buf.subarray(offset)
  return findSubarray(slice, INLINE_UUID_MAGIC) === 0 || findSubarray(slice, UT_UUID_MAGIC) === 0
}

async function findNearestUuidMagic(
  reader: AsyncArchiveReader,
  boundary: number,
  maxBytes?: number,
  preferLast = false,
): Promise<{ pos: number; magic: Uint8Array } | null> {
  const inlinePos = preferLast
    ? await reader.findLastPatternBefore(boundary, INLINE_UUID_MAGIC, maxBytes)
    : await reader.findPatternFrom(boundary, INLINE_UUID_MAGIC, maxBytes)
  const wrappedPos = preferLast
    ? await reader.findLastPatternBefore(boundary, UT_UUID_MAGIC, maxBytes)
    : await reader.findPatternFrom(boundary, UT_UUID_MAGIC, maxBytes)
  if (inlinePos === null && wrappedPos === null) return null
  if (inlinePos !== null && (wrappedPos === null || (preferLast ? inlinePos > wrappedPos : inlinePos < wrappedPos))) {
    return { pos: inlinePos, magic: INLINE_UUID_MAGIC }
  }
  return { pos: wrappedPos!, magic: UT_UUID_MAGIC }
}

async function measureUuidMagicByteLen(
  reader: AsyncArchiveReader,
  magicStart: number,
  isInline: boolean,
): Promise<number> {
  if (isInline) return 64
  if (magicStart + 42 > reader.byteLength) return 0
  const hdr = await reader.readSliceAt(magicStart + 30, 8)
  const view = new DataView(hdr.buffer, hdr.byteOffset, 8)
  const uuidVer = view.getUint32(0, true)
  const uuidLen = view.getUint32(4, true)
  return uuidVer >= 1 && uuidVer <= 5 && uuidLen >= 32 && uuidLen <= 64 ? 38 + uuidLen : 0
}

function isAsciiClassChar(b: number): boolean {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f
}

/**
 * Given the exact byte offset `payloadOffset` immediately following an MFC
 * `CArchive` new-object tag (`0xFFFF`, `0x7FFF`, or `0x8000 | classIdx`),
 * compute the exact byte offset where that tag starts.
 */
async function backtrackObjectTagBefore(
  reader: AsyncArchiveReader,
  payloadOffset: number,
): Promise<number | null> {
  const lookback = Math.min(80, payloadOffset)
  if (lookback < 2) return null
  const start = payloadOffset - lookback
  const buf = await reader.readSliceAt(start, lookback)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)

  // 1. Check `0xFFFF <u16 schema><u16 nameLen><ASCII className>` (`6 + nameLen` bytes)
  for (let k = 8; k <= lookback; k += 1) {
    const pos = lookback - k
    if (view.getUint16(pos, true) !== 0xffff) continue
    const nameLen = view.getUint16(pos + 4, true)
    if (nameLen !== k - 6) continue
    let validAscii = true
    for (let c = pos + 6; c < lookback; c += 1) {
      if (!isAsciiClassChar(buf[c])) {
        validAscii = false
        break
      }
    }
    if (validAscii) return payloadOffset - k
  }

  // 2. Check `0x7FFF <u32 (0x80000000 | classIdx)>` (6 bytes)
  if (lookback >= 6) {
    const pos = lookback - 6
    if (view.getUint16(pos, true) === 0x7fff && (view.getUint32(pos + 2, true) & 0x80000000) !== 0) {
      return payloadOffset - 6
    }
  }

  // 3. Check `0x8000 | classIdx` (2 bytes)
  const w = view.getUint16(lookback - 2, true)
  if ((w & 0x8000) !== 0 && w !== 0xffff) {
    return payloadOffset - 2
  }

  return null
}

function decodeCStringWFromSlice(buf: Uint8Array, offset: number): { value: string; nextOffset: number } | null {
  if (offset >= buf.byteLength) return null
  const first = buf[offset]
  if (first === 0xff) {
    if (offset + 4 > buf.byteLength) return null
    if (buf[offset + 1] === 0xfe && buf[offset + 2] === 0xff) {
      let charLen = buf[offset + 3]
      let cursor = offset + 4
      if (charLen === 0xff) {
        if (cursor + 2 > buf.byteLength) return null
        charLen = buf[cursor] | (buf[cursor + 1] << 8)
        cursor += 2
        if (charLen === 0xffff) {
          if (cursor + 4 > buf.byteLength) return null
          charLen = new DataView(buf.buffer, buf.byteOffset + cursor, 4).getUint32(0, true)
          cursor += 4
        }
      }
      const byteLen = charLen * 2
      if (charLen > 4096 || cursor + byteLen > buf.byteLength) return null
      const text = new TextDecoder('utf-16le').decode(buf.subarray(cursor, cursor + byteLen)).replace(/\0+$/g, '')
      return { value: text, nextOffset: cursor + byteLen }
    }
  }
  if (first < 0x80 && offset + 1 + first <= buf.byteLength) {
    const text = new TextDecoder('ascii').decode(buf.subarray(offset + 1, offset + 1 + first)).replace(/\0+$/g, '')
    return { value: text, nextOffset: offset + 1 + first }
  }
  return null
}

type UtParameterValue = number | boolean | string

async function tryParseNativeUtParameterList(
  reader: AsyncArchiveReader,
): Promise<Map<string, UtParameterValue> | null> {
  const savedOffset = reader.offset
  try {
    const listTag = await reader.readObjectTag({
      expectedClass: 'utParameterList',
      fallbackClassPrefix: 'utParameterList',
    })
    if (listTag.kind === 'null') return new Map()
    if (listTag.kind === 'ref') return new Map()
    reader.registerObject(listTag.objSlot, {})
    const firstWord = await reader.readU32()
    if (firstWord === 16) {
      // Synthetic `Vectric__Version` variant (`<u32=16>"Vectric__Version"<u32 ver>`)
      await reader.skip(20)
    } else if (firstWord < 1 || firstWord > 10) {
      reader.seek(savedOffset)
      return null
    }
    const count = await reader.readU32()
    if (count > 4096) {
      reader.seek(savedOffset)
      return null
    }
    const params = new Map<string, UtParameterValue>()
    for (let i = 0; i < count; i += 1) {
      const paramTag = await reader.readObjectTag({
        expectedClass: 'utParameter',
        fallbackClassPrefix: 'utParameter',
      })
      if (paramTag.kind !== 'new') continue
      reader.registerObject(paramTag.objSlot, {})
      const maybeVer = await reader.peekU32()
      if (maybeVer >= 1 && maybeVer <= 10) {
        await reader.readU32()
      }
      const name = await reader.readCStringW()
      if (paramTag.className === 'utRealParameter') {
        params.set(name, await reader.readF64())
        continue
      }
      const paramType = await reader.readU32()
      if (paramType === 0) {
        params.set(name, await reader.readF64())
      } else if (paramType === 1) {
        params.set(name, await reader.readI32())
      } else if (paramType === 2) {
        params.set(name, (await reader.readU8()) !== 0)
      } else if (paramType === 3) {
        params.set(name, await reader.readCStringW())
      } else {
        reader.seek(savedOffset)
        return null
      }
    }
    return params
  } catch {
    reader.seek(savedOffset)
    return null
  }
}

async function skipUtParameterListBeforeUuid(
  reader: AsyncArchiveReader,
): Promise<Map<string, UtParameterValue>> {
  if ((await reader.peekU16()) === 0x0000) {
    await reader.skip(2)
    return new Map()
  }
  const parsed = await tryParseNativeUtParameterList(reader)
  if (parsed !== null && reader.remaining >= 28) {
    const nextWord = await reader.peekU32()
    // Valid alignment right after `utParameterList`: either `<u32 ptVer=1><2d>` (`nextWord === 1`)
    // or direct `sideUuid` (`nextWord === 16` or `nextWord === 6`)!
    if (nextWord === 1 || nextWord === 16 || nextWord === 6) {
      return parsed
    }
  }
  reader.markOpaqueSkipBoundary()
  const hit = await findNearestUuidMagic(reader, reader.offset, 524_288)
  if (hit === null) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Could not locate side utUuid after non-null utParameterList in ${reader.streamName}@0x${reader.offset.toString(16)}`,
    })
  }
  if (hit.magic === INLINE_UUID_MAGIC && hit.pos >= reader.offset + 20) {
    // Check for 20-byte `<u32 ptVer=1><f64 px><f64 py>` immediately preceding `hit.pos`
    const pre = await reader.readSliceAt(hit.pos - 20, 4)
    if (new DataView(pre.buffer, pre.byteOffset, 4).getUint32(0, true) === 1) {
      reader.seek(hit.pos - 20)
      return new Map()
    }
  }
  reader.seek(hit.pos)
  return new Map()
}

async function skipUtParameterListInCmNode(
  reader: AsyncArchiveReader,
  cmVer = 13,
): Promise<void> {
  if ((await reader.peekU16()) === 0x0000) {
    await reader.skip(2)
    return
  }
  const postLen = cmVer === 11 ? 29 : 45
  const savedOffset = reader.offset
  if ((await tryParseNativeUtParameterList(reader)) !== null) {
    // Verify `CStringW name` sits cleanly at `+94` bytes after `tail94`!
    if (reader.remaining >= 98) {
      const check = await reader.readSliceAt(reader.offset + 94, 4)
      if ((check[0] === 0xff && check[1] === 0xfe && check[2] === 0xff) || check[0] < 0x80) {
        return
      }
    }
    reader.seek(savedOffset)
  }
  reader.markOpaqueSkipBoundary()
  // Fallback anchor scan for `tail94` (94B) + `CStringW name` + `postLen` (+ `u8 b_meta` if `cmVer >= 13`)
  const start = reader.offset
  const windowLen = Math.min(262_144, reader.remaining)
  const buf = await reader.readSliceAt(start, windowLen)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)

  let searchFrom = 96
  while (searchFrom < buf.byteLength) {
    const strPos = findSubarray(buf, UNICODE_CSTRING_MAGIC, searchFrom)
    if (strPos < 0) break
    const parsed = decodeCStringWFromSlice(buf, strPos)
    const extraMeta = cmVer >= 13 ? 1 : 0
    if (parsed && parsed.nextOffset + postLen + extraMeta <= buf.byteLength) {
      const vis = buf[parsed.nextOffset]
      const cmode = view.getUint32(parsed.nextOffset + 1, true)
      const bMetaOk = cmVer < 13 || buf[parsed.nextOffset + postLen] === 0 || buf[parsed.nextOffset + postLen] === 1
      if ((vis === 0 || vis === 1) && cmode <= 16 && bMetaOk) {
        reader.seek(start + strPos - 94)
        return
      }
    }
    searchFrom = strPos + 1
  }

  throw new VectricImportError({
    code: 'corrupt-archive',
    detail: `Could not resynchronize cmNode tail94 after non-null utParameterList at 0x${start.toString(16)}`,
  })
}

async function parseSidesStream(bytes: Uint8Array): Promise<{ topUuid: string; bottomUuid: string | null }> {
  // Structured CArchive parse first; fallback regex scan over ASCII `utUuid` + UTF-16LE side names
  try {
    const reader = new AsyncArchiveReader(byteSliceSourceFromBytes(bytes), 4096, 'SideData/Sides')
    const mgrTag = await reader.readObjectTag()
    if (mgrTag.kind === 'new') {
      reader.registerObject(mgrTag.objSlot, {})
      await reader.readVectricVersion()
      const pairTag = await reader.readObjectTag()
      if (pairTag.kind === 'new') {
        reader.registerObject(pairTag.objSlot, {})
        await reader.readVectricVersion()
        const count = await reader.readU32()
        let topUuid = ''
        let bottomUuid: string | null = null
        for (let i = 0; i < count; i += 1) {
          const sideTag = await reader.readObjectTag()
          if (sideTag.kind === 'new') {
            reader.registerObject(sideTag.objSlot, {})
            await reader.readVectricVersion()
            const uuid = await reader.readUtUuid()
            const name = (await reader.readCStringW()).toLowerCase()
            if (name.includes('bottom')) bottomUuid = uuid
            else if (!topUuid || name.includes('top')) topUuid = uuid
          }
        }
        if (topUuid) return { topUuid, bottomUuid }
      }
    }
  } catch {
    // Fallback to UUID scan below
  }

  const ascii = new TextDecoder('latin1').decode(bytes)
  const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
  const matches = [...ascii.matchAll(uuidRegex)].map((m) => m[0].toLowerCase())
  return {
    topUuid: matches[0] ?? '00000000-0000-0000-0000-000000000001',
    bottomUuid: matches[1] ?? null,
  }
}

async function pushVdSpanFromEndpoints(
  reader: AsyncArchiveReader,
  spans: VectricContourSpan[],
  kind: 'line' | 'arc' | 'bezier' | 'tabLine',
  endPts: readonly number[],
): Promise<void> {
  if (kind === 'line') {
    spans.push({ type: 'line', x0: endPts[0], y0: endPts[1], x1: endPts[3], y1: endPts[4] })
  } else if (kind === 'arc') {
    const bulge = await reader.readF64()
    spans.push({ type: 'arc', x0: endPts[0], y0: endPts[1], x1: endPts[3], y1: endPts[4], bulge })
  } else if (kind === 'bezier') {
    const ctrl = await reader.readF64Array(4)
    spans.push({
      type: 'bezier',
      x0: endPts[0],
      y0: endPts[1],
      c1x: ctrl[0],
      c1y: ctrl[1],
      c2x: ctrl[2],
      c2y: ctrl[3],
      x1: endPts[3],
      y1: endPts[4],
    })
  } else {
    // `vdTabLineSpan`: 28-byte tab metadata (`<u32 2><3 × f64>`)
    await reader.skip(28)
    spans.push({ type: 'line', x0: endPts[0], y0: endPts[1], x1: endPts[3], y1: endPts[4] })
  }
}

export async function parseVdContour(
  reader: AsyncArchiveReader,
  options?: { hasTabs?: boolean },
): Promise<{
  closed: boolean
  spans: VectricContourSpan[]
  tabs: VectricContourTab[]
  hadUncertainTabs: boolean
}> {
  // Handle optional CArchive object tag if `vdContour` was serialized via `WriteObject`
  if (reader.remaining >= 6) {
    const w = await reader.peekU16()
    if (w === 0xffff || w === 0x7fff || (w & 0x8000) !== 0) {
      const cTag = await reader.readObjectTag({
        expectedClass: 'vdContour',
        fallbackClassPrefix: 'vdContour',
      })
      if (cTag.kind === 'new') reader.registerObject(cTag.objSlot, {})
    }
  }

  const ver = await reader.readU32()
  if (ver < 1 || ver > 20) {
    throw new VectricImportError({
      code: 'unsupported-version',
      detail: `Unsupported vdContour schema version ${ver} in ${reader.streamName}@0x${(reader.offset - 4).toString(16)}`,
    })
  }
  await reader.readI32()
  await reader.readF64()
  const flagClosedOrHasLen = (await reader.readU8()) !== 0
  await reader.skip(9)
  const spanCount = await reader.readU32()
  if (spanCount > 2_000_000) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Unreasonable vdContour span count ${spanCount}`,
    })
  }
  const spans: VectricContourSpan[] = []
  const legacySpanKindBySubVer: Record<number, 'line' | 'arc' | 'bezier' | 'tabLine' | undefined> = {
    0: 'arc',
    1: 'line',
    6: 'bezier',
    7: 'tabLine',
  }
  const modernSpanKindByType: Record<number, 'line' | 'arc' | 'bezier' | undefined> = {
    0: 'line',
    1: 'arc',
    2: 'bezier',
  }

  for (let i = 0; i < spanCount; i += 1) {
    if (ver <= 4) {
      const spanTag = await reader.readObjectTag({ fallbackClassPrefix: 'vdSpan' })
      if (spanTag.kind === 'new') reader.registerObject(spanTag.objSlot, {})
      const baseSpanVer = await reader.readU32()
      const subSpanVer = await reader.readU32()
      if (baseSpanVer !== 2) {
        throw new VectricImportError({
          code: 'unsupported-version',
          detail: `Unsupported legacy vdSpan base version ${baseSpanVer} in ${reader.streamName}@0x${(reader.offset - 8).toString(16)}`,
        })
      }
      if (subSpanVer === 5) {
        // Base `vdSpan` (e.g. VCarve 7.0 degenerate/point span) writes only 6×f64 endpoints (48B),
        // omitting the 4-byte subclass `spanFlags` and subclass payload.
        const endPts = await reader.readF64Array(6)
        if (Math.hypot(endPts[3] - endPts[0], endPts[4] - endPts[1]) > 1e-9) {
          await pushVdSpanFromEndpoints(reader, spans, 'line', endPts)
        }
        continue
      }
      const kind = legacySpanKindBySubVer[subSpanVer]
      if (!kind) {
        throw new VectricImportError({
          code: 'unsupported-version',
          detail: `Unsupported legacy vdSpan sub version ${subSpanVer}`,
        })
      }
      const endPts = await reader.readF64Array(6)
      await reader.skip(4) // spanFlags
      await pushVdSpanFromEndpoints(reader, spans, kind, endPts)
      continue
    }

    const spanType = await reader.readU8()
    const modernKind = modernSpanKindByType[spanType]
    if (!modernKind) {
      throw new VectricImportError({
        code: 'unsupported-version',
        detail: `Unsupported vdContour span type ${spanType}`,
      })
    }

    // Detect Aspire 12 (`baseSpanVer=2`, 60B header) and V13 (`baseSpanVer=3`, 68B header with +8B field before flags)
    let spanHeaderExtraBytes = -1
    if (reader.remaining >= 60) {
      const hdrPeek = await reader.peekBytes(8)
      const hdrView = new DataView(hdrPeek.buffer, hdrPeek.byteOffset, 8)
      const baseSpanVer = hdrView.getUint32(0, true)
      const subSpanVer = hdrView.getUint32(4, true)
      if ((baseSpanVer === 2 || (baseSpanVer === 3 && reader.remaining >= 68)) && (subSpanVer === 0 || subSpanVer === 1 || subSpanVer === 6)) {
        const flagsOff = baseSpanVer === 3 ? 64 : 56
        const tailBytes = await reader.readSliceAt(reader.offset + flagsOff, 4)
        if (new DataView(tailBytes.buffer, tailBytes.byteOffset, 4).getUint32(0, true) <= 16) {
          spanHeaderExtraBytes = baseSpanVer === 3 ? 8 : 0
        }
      }
    }

    if (spanHeaderExtraBytes >= 0) {
      await reader.skip(8)
      const endPts = await reader.readF64Array(6)
      await reader.skip(spanHeaderExtraBytes + 4)
      await pushVdSpanFromEndpoints(reader, spans, modernKind, endPts)
      continue
    }

    if (spanType === 0) {
      const coords = await reader.readF64Array(4)
      spans.push({ type: 'line', x0: coords[0], y0: coords[1], x1: coords[2], y1: coords[3] })
    } else if (spanType === 1) {
      const coords = await reader.readF64Array(5)
      spans.push({ type: 'arc', x0: coords[0], y0: coords[1], x1: coords[2], y1: coords[3], bulge: coords[4] })
    } else {
      const coords = await reader.readF64Array(8)
      spans.push({
        type: 'bezier',
        x0: coords[0],
        y0: coords[1],
        c1x: coords[2],
        c1y: coords[3],
        c2x: coords[4],
        c2y: coords[5],
        x1: coords[6],
        y1: coords[7],
      })
    }
  }

  const endpointsMeet =
    spans.length > 0
    && Math.hypot(
      spans[spans.length - 1].x1 - spans[0].x0,
      spans[spans.length - 1].y1 - spans[0].y0,
    ) <= 1e-4
  const closed = spans.length > 0 ? endpointsMeet : flagClosedOrHasLen

  await reader.skip(16) // contour GUID
  await reader.readI32()
  if (ver >= 4) {
    const auxFlag = await reader.peekU16()
    if (auxFlag === 0x0000) {
      await reader.skip(2)
    } else if (auxFlag === 0x0001) {
      // Cut2D/VCarve V13 writes `<u16 1>` + 16-byte GUID before `tabCount`
      await reader.skip(18)
    } else {
      const auxTag = await reader.readObjectTag({ fallbackClassPrefix: 'vdContourAux' })
      if (auxTag.kind === 'new') reader.registerObject(auxTag.objSlot, {})
    }
  }
  if (options?.hasTabs === false) {
    return { closed, spans, tabs: [], hadUncertainTabs: false }
  }
  const tabCount = await reader.readU32()
  const tabs: VectricContourTab[] = []
  let hadUncertainTabs = false

  if (tabCount > 0 && tabCount <= 10_000) {
    const tabsStartOffset = reader.offset
    try {
      for (let t = 0; t < tabCount; t += 1) {
        let hadTabObjectTag = false
        if (reader.remaining >= 2) {
          const peekW = await reader.peekU16()
          if (peekW === 0xffff || peekW === 0x7fff || (peekW & 0x8000) !== 0) {
            const tabTag = await reader.readObjectTag({
              expectedClass: 'vcToolpathTab',
              fallbackClassPrefix: 'vcToolpathTab',
            })
            if (tabTag.kind === 'new') reader.registerObject(tabTag.objSlot, {})
            hadTabObjectTag = true
          }
        }
        const tabVer = await reader.readU32()
        if (tabVer > 50) {
          hadUncertainTabs = true
          break
        }
        const spanIndex = await reader.readU32()
        const paramT = await reader.readF64()

        if (hadTabObjectTag) {
          // Real Aspire 12 `vcToolpathTab` (`20B` payload: `<u32 ver=1><u32 spanIdx><f64 paramT><u32 enabled>`)
          const tabFlags = await reader.readU32()
          if (
            spanIndex <= Math.max(0, spans.length)
            && Number.isFinite(paramT)
            && paramT >= -0.05
            && paramT <= 1.05
          ) {
            if (tabFlags !== 0) {
              tabs.push({
                spanIndex,
                paramT,
                length: 0.25,
                thickness: 0.125,
                is3dRamp: false,
                isDefaultSizeInInches: true,
              })
            }
          } else {
            hadUncertainTabs = true
            break
          }
        } else {
          const length = await reader.readF64()
          const thickness = await reader.readF64()
          const is3dRampRaw = await reader.readU8()
          if (
            spanIndex <= Math.max(0, spans.length)
            && Number.isFinite(paramT)
            && paramT >= -0.05
            && paramT <= 1.05
            && Number.isFinite(length)
            && length > 0
            && length <= 100
            && Number.isFinite(thickness)
            && thickness >= 0
            && thickness <= 100
            && (is3dRampRaw === 0 || is3dRampRaw === 1)
          ) {
            tabs.push({ spanIndex, paramT, length, thickness, is3dRamp: is3dRampRaw !== 0 })
          } else {
            hadUncertainTabs = true
            break
          }
        }
      }
    } catch {
      hadUncertainTabs = true
      reader.seek(tabsStartOffset)
    }
  } else if (tabCount > 10_000) {
    hadUncertainTabs = true
  }

  return { closed, spans, tabs, hadUncertainTabs }
}

async function resolveCadObjectTagFromSideUuid(
  reader: AsyncArchiveReader,
  fromOffset: number,
  pSide: number,
  sideByteLen: number,
  uuidMagic: Uint8Array,
): Promise<number | null> {
  // Check both Aspire 12 (`108B` = `<u32 boxVer=1><4d><9d>`) and compact (`104B` = `<4d><9d>`)
  let matchedBody = false
  for (const midBytes of [108, 104]) {
    const pSheet = pSide + sideByteLen + midBytes
    if (pSheet + uuidMagic.byteLength + 36 > reader.byteLength) continue
    const sheetSlice = await reader.readSliceAt(pSheet, uuidMagic.byteLength + (uuidMagic === INLINE_UUID_MAGIC ? 36 : 44))
    if (findSubarray(sheetSlice, uuidMagic) !== 0) continue

    const sheetUuidAscii = new TextDecoder('ascii')
      .decode(
        uuidMagic === INLINE_UUID_MAGIC
          ? sheetSlice.subarray(28, 64)
          : sheetSlice.subarray(38, 74),
      )
      .trim()
      .toLowerCase()

    // Skip internal helper `vcCadContour`s embedded inside `vcCadModelPreview` (`sheetUuid === ZERO_UUID`)
    if (sheetUuidAscii === ZERO_UUID) return null
    matchedBody = true
    break
  }

  // Aspire 10.5 (`_baseVer = 9`) omits `sheetUuid` after `mat3`; verify `<u32 boxVer=1>` + `mat3` bottom row `[0, 0, 1]`.
  if (!matchedBody && pSide + sideByteLen + 108 <= reader.byteLength) {
    const tailSlice = await reader.readSliceAt(pSide + sideByteLen, 108)
    const tv = new DataView(tailSlice.buffer, tailSlice.byteOffset, 108)
    if (
      tv.getUint32(0, true) === 1
      && tv.getFloat64(84, true) === 0
      && tv.getFloat64(92, true) === 0
      && tv.getFloat64(100, true) === 1
    ) {
      matchedBody = true
    }
  }

  // Aspire 9.x (`baseVer = 8`) omits both `bb4+mat3` and `sheetUuid` after `sideUuid`.
  let isBaseVer8Candidate = false
  if (!matchedBody && pSide + sideByteLen + 4 <= reader.byteLength) {
    const sideSlice = await reader.readSliceAt(pSide, sideByteLen)
    const sideUuidAscii = new TextDecoder('ascii')
      .decode(
        uuidMagic === INLINE_UUID_MAGIC
          ? sideSlice.subarray(28, 64)
          : sideSlice.subarray(38, 74),
      )
      .trim()
      .toLowerCase()
    const subVerSlice = await reader.readSliceAt(pSide + sideByteLen, 4)
    const subVerCand = new DataView(subVerSlice.buffer, subVerSlice.byteOffset, 4).getUint32(0, true)
    if (sideUuidAscii !== ZERO_UUID && subVerCand >= 1 && subVerCand <= 20) {
      isBaseVer8Candidate = true
      matchedBody = true
    }
  }

  if (!matchedBody) return null

  // 1a. Fast path (Aspire 12): NULL `utParameterList*` (`0x0000` at `pSide - 22`, `ptVer=1` at `pSide - 20`, `baseVer=10` at `pSide - 82`)
  if (pSide >= fromOffset + 84) {
    const pre82 = await reader.readSliceAt(pSide - 82, 82)
    const pv = new DataView(pre82.buffer, pre82.byteOffset, 82)
    const baseVer = pv.getUint32(0, true)
    const nullTag = pv.getUint16(60, true)
    const ptVer = pv.getUint32(62, true)
    if (nullTag === 0x0000 && ptVer === 1 && (isBaseVer8Candidate ? baseVer === 8 : (baseVer >= 1 && baseVer <= 30))) {
      const tagPos = await backtrackObjectTagBefore(reader, pSide - 82)
      if (tagPos !== null && tagPos >= fromOffset) return tagPos
    }
  }

  // 1a'. Fast path (Aspire 10.5 `_baseVer = 9`): extra 4B zero word between `0x0000` and `ptVer=1` (`baseVer` at `pSide - 86`)
  if (pSide >= fromOffset + 88) {
    const pre86 = await reader.readSliceAt(pSide - 86, 86)
    const pv = new DataView(pre86.buffer, pre86.byteOffset, 86)
    const baseVer = pv.getUint32(0, true)
    const nullTag = pv.getUint16(60, true)
    const zeroPad = pv.getUint32(62, true)
    const ptVer = pv.getUint32(66, true)
    if (nullTag === 0x0000 && zeroPad === 0 && ptVer === 1 && (isBaseVer8Candidate ? baseVer === 8 : (baseVer >= 1 && baseVer <= 30))) {
      const tagPos = await backtrackObjectTagBefore(reader, pSide - 86)
      if (tagPos !== null && tagPos >= fromOffset) return tagPos
    }
  }

  // 1b. Fast path (compact test fixture): NULL `utParameterList*` (`0x0000` at `pSide - 2`, `baseVer` at `pSide - 62`)
  if (pSide >= fromOffset + 64) {
    const pre62 = await reader.readSliceAt(pSide - 62, 62)
    const pv = new DataView(pre62.buffer, pre62.byteOffset, 62)
    const baseVer = pv.getUint32(0, true)
    const nullTag = pv.getUint16(60, true)
    if (nullTag === 0x0000 && (isBaseVer8Candidate ? baseVer === 8 : (baseVer >= 1 && baseVer <= 30))) {
      const tagPos = await backtrackObjectTagBefore(reader, pSide - 62)
      if (tagPos !== null && tagPos >= fromOffset) return tagPos
    }
  }

  // 2. General path: non-null `utParameterList*` preceding `pSide`
  const scanBack = Math.min(8192, pSide - fromOffset)
  if (scanBack > 64) {
    const preBuf = await reader.readSliceAt(pSide - scanBack, scanBack)
    const preView = new DataView(preBuf.buffer, preBuf.byteOffset, preBuf.byteLength)
    for (let rel = scanBack - 64; rel >= 2; rel -= 1) {
      const candVer = preView.getUint32(rel, true)
      if (isBaseVer8Candidate ? candVer === 8 : (candVer >= 8 && candVer <= 15)) {
        const absVer = pSide - scanBack + rel
        const tagPos = await backtrackObjectTagBefore(reader, absVer)
        if (tagPos !== null && tagPos >= fromOffset) return tagPos
      }
    }
  }
  return null
}

/**
 * Locate the exact `CArchive` object-tag start of the next `vcCadObject` using
 * its invariant Double-`utUuid` spine (`side_uuid` -> 108B/104B `bb4 + mat3` -> `sheet_uuid`).
 */
async function findNextCadObjectTagOffset(
  reader: AsyncArchiveReader,
  fromOffset: number,
): Promise<number | null> {
  // Prefer Aspire 12 inline UUID signature (`INLINE_UUID_MAGIC`) first
  for (const magic of [INLINE_UUID_MAGIC, UT_UUID_MAGIC]) {
    let cursor = fromOffset + 56
    while (cursor + 240 <= reader.byteLength) {
      const pSide = await reader.findPatternFrom(cursor, magic)
      if (pSide === null) break
      const sideByteLen = await measureUuidMagicByteLen(reader, pSide, magic === INLINE_UUID_MAGIC)
      if (sideByteLen > 0) {
        const resolved = await resolveCadObjectTagFromSideUuid(reader, fromOffset, pSide, sideByteLen, magic)
        if (resolved !== null) return resolved
      }
      cursor = pSide + 4
    }
  }
  return null
}

async function findNextLegacyCadObjectTagOffset(
  reader: AsyncArchiveReader,
  fromOffset: number,
  expectedBaseVer: number,
): Promise<number | null> {
  const chunkSize = 262_144
  const overlap = 96
  let cursor = fromOffset + 2

  while (cursor + 70 <= reader.byteLength) {
    const readLen = Math.min(chunkSize, reader.byteLength - cursor)
    const buf = await reader.readSliceAt(cursor, readLen)
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    const limit = cursor + readLen < reader.byteLength ? readLen - overlap : readLen - 62

    for (let i = 0; i <= limit; i += 1) {
      // `baseVer` at `i`, `layerGuid` at `i+20`, `z1` at `i+40`, `s0` at `i+44`, `s1` at `i+48`, `0xffffffff` at `i+56`
      if (view.getUint32(i + 56, true) !== 0xffffffff) continue
      if (view.getUint32(i, true) !== expectedBaseVer) continue
      if (view.getUint32(i + 40, true) !== 0) continue

      const s0 = view.getUint32(i + 44, true)
      const s1 = view.getUint32(i + 48, true)
      if (s0 > 0xff || (s0 & 0x80) === 0) continue
      if (s1 > 0xff || (s1 & 0x20) === 0) continue

      // Require non-zero `layerGuid` (skips internal helper `vcCadContour`/`txtBlock` with `00*16`)
      let hasNonZeroLayerGuid = false
      for (let g = 20; g < 36; g += 1) {
        if (buf[i + g] !== 0) {
          hasNonZeroLayerGuid = true
          break
        }
      }
      if (!hasNonZeroLayerGuid) continue

      const paramTag = view.getUint16(i + 60, true)
      const validParamTag =
        paramTag === 0x0000
        || paramTag === 0xffff
        || paramTag === 0x7fff
        || (paramTag & 0x8000) !== 0
      if (!validParamTag) continue

      if (paramTag === 0x0000 && i + 70 <= buf.byteLength) {
        const w62 = view.getUint32(i + 62, true)
        const w66 = view.getUint32(i + 66, true)
        if (w62 !== 0) continue
        if (expectedBaseVer === 5) {
          if (w66 < 1 || w66 > 20) continue
        } else if (w66 !== 1) {
          continue
        }
      }

      const absBaseVer = cursor + i
      const tagPos = await backtrackObjectTagBefore(reader, absBaseVer)
      if (tagPos !== null && tagPos >= fromOffset) return tagPos
    }
    if (cursor + readLen >= reader.byteLength) break
    cursor += readLen - overlap
  }
  return null
}

/**
 * Locate the exact end of the final entity in `layer[layerIdx]` (3 bytes before
 * either `layer[layerIdx + 1]` or the `2dDataV2` sheet footer).
 */
async function findEndOfLayerEntitiesOffset(
  reader: AsyncArchiveReader,
  fromOffset: number,
  isLastLayer: boolean,
  isLegacy2d = false,
): Promise<number> {
  if (!isLastLayer) {
    const layerCls = reader.getClassSlot('vcCadLayer') ?? 1
    const expectedTag = 0x8000 | layerCls
    let cursor = fromOffset + 21
    while (cursor < reader.byteLength) {
      const cstrPos = await reader.findPatternFrom(cursor, UNICODE_CSTRING_MAGIC)
      if (cstrPos === null) break
      // Check both `tag(2B) + guid(16B)` (-18) and `tag(2B) + ver(4B) + guid(16B)` (-22)
      for (const delta of [18, 22]) {
        const tagPos = cstrPos - delta
        if (tagPos >= fromOffset + 3) {
          const tagBytes = await reader.readSliceAt(tagPos, 2)
          const w = tagBytes[0] | (tagBytes[1] << 8)
          if (w === expectedTag) {
            return tagPos - 3
          }
        }
      }
      cursor = cstrPos + 3
    }
  } else {
    // Last layer: after 3B layer trailer is `16B active_layer_guid + <II 2|3, sheet_cnt>` (24B) in V11+,
    // `<u32 sheet_cnt=1>` (4B) in Aspire 9.0–10.5 (`sheetVer === 2`), or `116B + <u32 sheet_cnt=1>` in Aspire 6.5–8.0.
    let cursor = fromOffset + 7
    while (cursor < reader.byteLength) {
      const matchPos = await reader.findPatternFrom(cursor, VC_CAD_SHEET_CLASS_NAME_MAGIC)
      if (matchPos === null) break
      const verStart = matchPos + VC_CAD_SHEET_CLASS_NAME_MAGIC.byteLength
      const uuidStart = verStart + 4
      if (matchPos >= fromOffset + 11 && uuidStart + 4 <= reader.byteLength) {
        const pre = await reader.readSliceAt(matchPos - 4, 2)
        const verAndPost = await reader.readSliceAt(verStart, Math.min(34, reader.byteLength - verStart))
        const sheetVer = new DataView(verAndPost.buffer, verAndPost.byteOffset, 4).getUint32(0, true)
        const post = verAndPost.subarray(4)
        if (
          pre[0] === 0xff
          && pre[1] === 0xff
          && sheetVer >= 1
          && sheetVer <= 16
          && (
            sheetVer === 2
            || findSubarray(post, INLINE_UUID_MAGIC) === 0
            || findSubarray(post, UT_UUID_MAGIC) === 0
          )
        ) {
          const firstSheetTagStart = matchPos - 4
          if (sheetVer === 2) {
            return isLegacy2d ? firstSheetTagStart - 4 - 116 - 3 : firstSheetTagStart - 4 - 3
          }
          return firstSheetTagStart - 24 - 3
        }
      }
      cursor = matchPos + 4
    }
  }

  throw new VectricImportError({
    code: 'corrupt-archive',
    detail: `Could not locate end of vcCadLayer entities from 0x${fromOffset.toString(16)}`,
  })
}

async function isCursorAlignedAfterEntity(
  reader: AsyncArchiveReader,
  scope: CadEntityScopeContext,
): Promise<boolean> {
  if (scope.hasMoreEntitiesInScope) {
    if (reader.remaining < 10) return false
    const peek = await reader.peekBytes(10)
    const view = new DataView(peek.buffer, peek.byteOffset, 10)
    const w = view.getUint16(0, true)
    if (w === 0x0000) return true
    if (w === 0xffff) {
      const nameLen = view.getUint16(4, true)
      return nameLen >= 5 && nameLen <= 64
    }
    if (w === 0x7fff) {
      const dw = view.getUint32(2, true)
      const ver = view.getUint32(6, true)
      return (dw & 0x80000000) !== 0 && ver >= 1 && ver <= 30
    }
    if ((w & 0x8000) !== 0) {
      const ver = view.getUint32(2, true)
      return ver >= 1 && ver <= 30
    }
    return false
  }

  if (scope.isTopLevelLayerEnd) {
    if (!scope.isLastLayer) {
      if (reader.remaining < 24) return false
      const peek = await reader.peekBytes(24)
      const w = peek[3] | (peek[4] << 8)
      const layerCls = reader.getClassSlot('vcCadLayer') ?? 1
      return w === (0x8000 | layerCls)
    }
    if (scope.isLegacy2d) {
      if (reader.remaining < 125) return false
      const peek = await reader.peekBytes(125)
      const view = new DataView(peek.buffer, peek.byteOffset, 125)
      return view.getUint32(119, true) === 1 && view.getUint16(123, true) === 0xffff
    }
    if (reader.remaining < 33) return false
    const peek = await reader.peekBytes(33)
    const view = new DataView(peek.buffer, peek.byteOffset, 33)
    const u2 = view.getUint32(19, true)
    const sheetCnt = view.getUint32(23, true)
    const sheetTag = view.getUint16(27, true)
    return (u2 === 2 || u2 === 3) && sheetCnt >= 1 && sheetCnt <= 1000 && sheetTag === 0xffff
  }

  return true
}

async function resyncAfterCadEntity(
  reader: AsyncArchiveReader,
  searchStartOffset: number,
  scope: CadEntityScopeContext,
): Promise<void> {
  reader.markOpaqueSkipBoundary()
  if (scope.hasMoreEntitiesInScope) {
    const nextEntityOffset =
      scope.isLegacy2d && scope.baseVer !== undefined && scope.baseVer <= 7
        ? await findNextLegacyCadObjectTagOffset(reader, searchStartOffset, scope.baseVer)
        : await findNextCadObjectTagOffset(reader, searchStartOffset)
    if (nextEntityOffset === null) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Could not locate next vcCadObject from 0x${searchStartOffset.toString(16)}`,
      })
    }
    reader.seek(nextEntityOffset)
    return
  }
  if (scope.isTopLevelLayerEnd) {
    const layerEndOffset = await findEndOfLayerEntitiesOffset(
      reader,
      searchStartOffset,
      scope.isLastLayer,
      scope.isLegacy2d,
    )
    reader.seek(layerEndOffset)
  }
}

interface CadEntityScopeContext {
  hasMoreEntitiesInScope: boolean
  isTopLevelLayerEnd: boolean
  isLastLayer: boolean
  defaultSideUuid: string
  isLegacy2d: boolean
  baseVer?: number
}

async function parseCadEntity(
  reader: AsyncArchiveReader,
  scope: CadEntityScopeContext,
): Promise<VectricCadEntity | null> {
  const tag = await reader.readObjectTag<VectricCadEntity | null>({
    fallbackClassPrefix: 'vcCadDynamic',
  })
  if (tag.kind === 'null') return null
  if (tag.kind === 'ref') return tag.value ?? null

  const baseVer = await reader.readU32() // vcCadObject ver: 5 (6.5), 6 (7.5), 7 (8.0), 8 (9.0), 9 (10.5), 10 (11-12+)
  const entityGuidHex = await reader.readGuidHex()
  const layerGuidHex = await reader.readGuidHex()
  await reader.skip(24)

  let cadParams: Map<string, UtParameterValue>
  let sideUuid: string
  let mat3: Mat3RowMajor = IDENTITY_MAT3
  let sheetUuid = ''

  if (baseVer <= 7) {
    if ((await reader.peekU16()) === 0x0000) {
      await reader.skip(2)
      cadParams = new Map()
    } else {
      cadParams = (await tryParseNativeUtParameterList(reader)) ?? new Map()
    }
    if (baseVer === 5) await reader.skip(4)
    else if (baseVer === 6) await reader.skip(24)
    else await reader.skip(28)
    sideUuid = scope.defaultSideUuid
  } else {
    cadParams = await skipUtParameterListBeforeUuid(reader)
    // Aspire 10 (`_baseVer=9`) writes an extra 4-byte zero word before `<u32 ptVer=1><f64 px><f64 py>`.
    // Aspire 12 writes `<u32 ptVer=1><f64 px><f64 py>` (20B) directly before `sideUuid`.
    let preUuidWord = await reader.peekU32()
    if (preUuidWord === 0 && reader.remaining >= 8) {
      const next8 = await reader.peekBytes(8)
      const afterZero = new DataView(next8.buffer, next8.byteOffset, 8).getUint32(4, true)
      if (afterZero === 1 || afterZero === 6 || afterZero === 16) {
        await reader.skip(4)
        preUuidWord = afterZero
      }
    }
    if (preUuidWord !== 6 && preUuidWord !== 16) {
      await reader.skip(20)
    }
    sideUuid = await reader.readUtUuid()
    if (baseVer >= 9) {
      // Aspire 10.5+ prefixes `bb4` (`4d`) with `<u32 boxVer=1>` (36B) vs compact 32B
      let bb4ByteLen = 32
      if (reader.remaining >= 36 && (await reader.peekU32()) === 1) {
        bb4ByteLen = 36
      } else if (reader.remaining >= 112) {
        const check108 = await reader.readSliceAt(reader.offset + 108, 4)
        const nextStrLen = new DataView(check108.buffer, check108.byteOffset, 4).getUint32(0, true)
        if (nextStrLen === 16 || nextStrLen === 6) {
          bb4ByteLen = 36
        }
      }
      await reader.skip(bb4ByteLen)
      const matArr = await reader.readF64Array(9)
      mat3 = matArr as unknown as Mat3RowMajor
    }
  // Aspire 11+ writes per-entity `sheetUuid`; Aspire 10.5 (`_baseVer <= 9`) omits it (single sheet).
    if (reader.remaining >= 28 && hasUuidMagicPrefix(await reader.peekBytes(28))) {
      sheetUuid = await reader.readUtUuid()
    }
  }

  const subVer = await reader.readU32()
  const payloadStartOffset = reader.offset
  const resyncScope: CadEntityScopeContext = { ...scope, baseVer }

  let isDynamicContour = false
  let isDynamicGroup = false
  let isDynamicTxt = false
  if (tag.className.startsWith('vcCadDynamic#')) {
    if (subVer === 2) {
      isDynamicContour = true
    } else if (baseVer <= 7 && subVer === 4 && cadParams.has('_txtAL_Version')) {
      isDynamicTxt = true
    } else if (subVer === 1 && reader.remaining >= 12) {
      const pk = await reader.peekBytes(12)
      const pkv = new DataView(pk.buffer, pk.byteOffset, 12)
      const cnt = pkv.getUint32(0, true)
      const w = pkv.getUint16(4, true)
      const nextIsCadObjectTag =
        (w === 0xffff && pkv.getUint16(8, true) >= 5 && pkv.getUint16(8, true) <= 64)
        || w === 0x7fff
        || ((w & 0x8000) !== 0 && pkv.getUint32(6, true) === baseVer)
      if (cnt < 10_000 && nextIsCadObjectTag) {
        isDynamicGroup = true
      }
    } else if (subVer >= 2 && subVer <= 10 && reader.remaining >= 18) {
      // Version-independent `vdContour` probe (e.g. V13 `vcCadContour` `subVer=5` after an opaque resync):
      const probe = await reader.peekBytes(18)
      const pv = new DataView(probe.buffer, probe.byteOffset, 18)
      const w0 = pv.getUint16(0, true)
      if (w0 === 0xffff) {
        if (pv.getUint16(4, true) === 9 && new TextDecoder('ascii').decode(probe.subarray(6, 15)) === 'vdContour') {
          isDynamicContour = true
        }
      } else if ((w0 & 0x8000) !== 0) {
        const contourVer = pv.getUint32(2, true)
        const tol = pv.getFloat64(10, true)
        if (contourVer >= 5 && contourVer <= 12 && Number.isFinite(tol) && tol > 0 && tol <= 1) {
          isDynamicContour = true
        }
      }
    }
  }

  const isContourClass =
    tag.className === 'vcCadPolyline'
    || tag.className === 'vcCadContour'
    || isDynamicContour

  if (isContourClass) {
    const contour = await parseVdContour(reader)
    // V13 writes an extra trailing `<u32 = 0>` after `tabCount` on both `vcCadContour` and `vcCadPolyline`.
    if (reader.remaining >= 8 && (await reader.peekU32()) === 0) {
      const savedAfterContour = reader.offset
      await reader.skip(4)
      const nextIsPolylineVer = reader.remaining >= 4 && (await reader.peekU32()) === 1
      if (!nextIsPolylineVer && !(await isCursorAlignedAfterEntity(reader, scope))) {
        reader.seek(savedAfterContour)
      }
    }
    // `vcCadPolyline` derives from `vcCadContour` and appends `<u32 polylineVer = 1>` (`4B`)
    if (
      (tag.className === 'vcCadPolyline' && reader.remaining >= 4 && (await reader.peekU32()) === 1)
      || (tag.className.startsWith('vcCadDynamic#') && reader.remaining >= 4 && (await reader.peekU32()) === 1 && !(await isCursorAlignedAfterEntity(reader, scope)))
    ) {
      await reader.skip(4)
    }

    const entity: VectricCadContourEntity = {
      kind: 'contour',
      entityGuidHex,
      layerGuidHex,
      sideUuid,
      sheetUuid,
      mat3: IDENTITY_MAT3,
      closed: contour.closed,
      spans: contour.spans,
      tabs: contour.tabs,
    }
    reader.registerObject(tag.objSlot, entity)

    if (contour.hadUncertainTabs || !(await isCursorAlignedAfterEntity(reader, scope))) {
      await resyncAfterCadEntity(reader, reader.offset, resyncScope)
    }
    return entity
  }

  const isGroupClass = tag.className === 'vcCadObjectGroup' || isDynamicGroup

  if (isGroupClass) {
    const group: VectricCadGroupEntity = {
      kind: 'group',
      entityGuidHex,
      layerGuidHex,
      sideUuid,
      sheetUuid,
      mat3,
      children: [],
    }
    reader.registerObject(tag.objSlot, group)
    const childCount = await reader.readU32()
    for (let i = 0; i < childCount; i += 1) {
      const child = await parseCadEntity(reader, {
        ...scope,
        hasMoreEntitiesInScope: i + 1 < childCount || scope.hasMoreEntitiesInScope,
        isTopLevelLayerEnd: i + 1 === childCount ? scope.isTopLevelLayerEnd : false,
      })
      if (child) group.children.push(child)
    }
    if (!(await isCursorAlignedAfterEntity(reader, scope))) {
      await resyncAfterCadEntity(reader, reader.offset, resyncScope)
    }
    return group
  }

  if (tag.className === 'txtBlock' || isDynamicTxt) {
    const textGroup = await parseTxtBlockEntity(reader, {
      baseVer,
      entityGuidHex,
      layerGuidHex,
      sideUuid,
      sheetUuid,
      mat3,
      cadParams,
    })
    reader.registerObject(tag.objSlot, textGroup)
    let hasTxtTrailer = false
    if (reader.remaining >= 4 && (await reader.peekU16()) === 0x0000) {
      const peek4 = await reader.peekBytes(4)
      const w2 = peek4[2] | (peek4[3] << 8)
      if (w2 !== 0xffff && w2 !== 0x7fff && (w2 & 0x8000) === 0) {
        hasTxtTrailer = true
      }
    }
    if (baseVer <= 7 || textGroup === null || hasTxtTrailer || !(await isCursorAlignedAfterEntity(reader, scope))) {
      await resyncAfterCadEntity(
        reader,
        textGroup === null ? payloadStartOffset : reader.offset,
        resyncScope,
      )
    }
    return textGroup
  }

  // Variable-length non-contour entities (`vcCadModelPreview`, `vcCadToolpathPreview`,
  // `vcCadDimension`, `vcCadBitmap`, etc.): skip cleanly to the next
  // structural anchor without assuming a fixed `<u32 byteLen>` prefix!
  reader.registerObject(tag.objSlot, null)
  await resyncAfterCadEntity(reader, payloadStartOffset, resyncScope)
  return null
}

function sampleCurvePolyline(
  spans: readonly VectricContourSpan[],
  reverse: boolean,
): Array<{ x: number; y: number; s: number }> {
  const ordered: VectricContourSpan[] = reverse
    ? [...spans].reverse().map((sp) => {
        if (sp.type === 'line') {
          return { type: 'line', x0: sp.x1, y0: sp.y1, x1: sp.x0, y1: sp.y0 }
        }
        if (sp.type === 'arc') {
          return { type: 'arc', x0: sp.x1, y0: sp.y1, x1: sp.x0, y1: sp.y0, bulge: -sp.bulge }
        }
        return {
          type: 'bezier',
          x0: sp.x1,
          y0: sp.y1,
          c1x: sp.c2x,
          c1y: sp.c2y,
          c2x: sp.c1x,
          c2y: sp.c1y,
          x1: sp.x0,
          y1: sp.y0,
        }
      })
    : [...spans]

  const pts: Array<{ x: number; y: number; s: number }> = []
  let s = 0
  const push = (x: number, y: number): void => {
    if (pts.length > 0) {
      const prev = pts[pts.length - 1]
      s += Math.hypot(x - prev.x, y - prev.y)
    }
    pts.push({ x, y, s })
  }

  const curveSteps = 128
  for (const sp of ordered) {
    if (sp.type === 'line') {
      if (pts.length === 0) push(sp.x0, sp.y0)
      push(sp.x1, sp.y1)
    } else if (sp.type === 'bezier') {
      for (let k = pts.length === 0 ? 0 : 1; k <= curveSteps; k += 1) {
        const t = k / curveSteps
        const mt = 1 - t
        const x = mt * mt * mt * sp.x0 + 3 * mt * mt * t * sp.c1x + 3 * mt * t * t * sp.c2x + t * t * t * sp.x1
        const y = mt * mt * mt * sp.y0 + 3 * mt * mt * t * sp.c1y + 3 * mt * t * t * sp.c2y + t * t * t * sp.y1
        push(x, y)
      }
    } else {
      const dx = sp.x1 - sp.x0
      const dy = sp.y1 - sp.y0
      const chord = Math.hypot(dx, dy)
      if (chord <= 1e-9 || Math.abs(sp.bulge) <= 1e-9) {
        if (pts.length === 0) push(sp.x0, sp.y0)
        push(sp.x1, sp.y1)
      } else {
        const off = (chord * (1 - sp.bulge * sp.bulge)) / (4 * sp.bulge)
        const cx = 0.5 * (sp.x0 + sp.x1) - (dy / chord) * off
        const cy = 0.5 * (sp.y0 + sp.y1) + (dx / chord) * off
        const radius = Math.hypot(sp.x0 - cx, sp.y0 - cy)
        const a0 = Math.atan2(sp.y0 - cy, sp.x0 - cx)
        const sweep = 4 * Math.atan(sp.bulge)
        for (let k = pts.length === 0 ? 0 : 1; k <= curveSteps; k += 1) {
          const a = a0 + (sweep * k) / curveSteps
          push(cx + radius * Math.cos(a), cy + radius * Math.sin(a))
        }
      }
    }
  }
  return pts
}

function evalCurveFrameAtArcLen(
  poly: ReadonlyArray<{ x: number; y: number; s: number }>,
  targetS: number,
  closed: boolean,
): { x: number; y: number; tx: number; ty: number } {
  const total = poly[poly.length - 1]?.s ?? 0
  if (poly.length < 2 || total <= 1e-12) {
    return { x: poly[0]?.x ?? 0, y: poly[0]?.y ?? 0, tx: 1, ty: 0 }
  }
  let s = targetS
  if (closed) {
    s = ((s % total) + total) % total
  } else {
    s = Math.max(0, Math.min(total, s))
  }
  let lo = 0
  let hi = poly.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (poly[mid].s <= s) lo = mid
    else hi = mid
  }
  const p0 = poly[lo]
  const p1 = poly[hi]
  const segLen = Math.max(1e-12, p1.s - p0.s)
  const frac = (s - p0.s) / segLen
  return {
    x: p0.x + (p1.x - p0.x) * frac,
    y: p0.y + (p1.y - p0.y) * frac,
    tx: (p1.x - p0.x) / segLen,
    ty: (p1.y - p0.y) / segLen,
  }
}

function multiplyMat3Local(a: Mat3RowMajor, b: Mat3RowMajor): Mat3RowMajor {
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

function transformContourSpan(span: VectricContourSpan, m: Mat3RowMajor): VectricContourSpan {
  const tx = (x: number, y: number): number => m[0] * x + m[1] * y + m[2]
  const ty = (x: number, y: number): number => m[3] * x + m[4] * y + m[5]
  if (span.type === 'line') {
    return {
      type: 'line',
      x0: tx(span.x0, span.y0),
      y0: ty(span.x0, span.y0),
      x1: tx(span.x1, span.y1),
      y1: ty(span.x1, span.y1),
    }
  }
  if (span.type === 'arc') {
    const det = m[0] * m[4] - m[1] * m[3]
    return {
      type: 'arc',
      x0: tx(span.x0, span.y0),
      y0: ty(span.x0, span.y0),
      x1: tx(span.x1, span.y1),
      y1: ty(span.x1, span.y1),
      bulge: det < 0 ? -span.bulge : span.bulge,
    }
  }
  return {
    type: 'bezier',
    x0: tx(span.x0, span.y0),
    y0: ty(span.x0, span.y0),
    c1x: tx(span.c1x, span.c1y),
    c1y: ty(span.c1x, span.c1y),
    c2x: tx(span.c2x, span.c2y),
    c2y: ty(span.c2x, span.c2y),
    x1: tx(span.x1, span.y1),
    y1: ty(span.x1, span.y1),
  }
}

interface ParsedTxtChar {
  adv: number
  originX: number
  kern: number
  width: number
  contours: Array<{ closed: boolean; spans: VectricContourSpan[] }>
}

interface ParsedTxtLine {
  chars: ParsedTxtChar[]
  lineOffsetY: number
}

async function parseTxtBlockEntity(
  reader: AsyncArchiveReader,
  meta: {
    baseVer: number
    entityGuidHex: string
    layerGuidHex: string
    sideUuid: string
    sheetUuid: string
    mat3: Mat3RowMajor
    cadParams: ReadonlyMap<string, UtParameterValue>
  },
): Promise<VectricCadGroupEntity | null> {
  try {
    const lineCount = await reader.readU32()
    if (lineCount > 10_000) return null

    const lines: ParsedTxtLine[] = []
    for (let l = 0; l < lineCount; l += 1) {
      const lineTag = await reader.readObjectTag({
        expectedClass: 'txtLine',
        fallbackClassPrefix: 'txtLine',
      })
      if (lineTag.kind === 'null') continue
      if (lineTag.kind === 'new') reader.registerObject(lineTag.objSlot, {})
      const _lineVer = await reader.readU32()
      void _lineVer
      const wordCount = await reader.readU32()
      if (wordCount > 50_000) return null

      const chars: ParsedTxtChar[] = []
      for (let w = 0; w < wordCount; w += 1) {
        const wordTag = await reader.readObjectTag({
          expectedClass: 'txtWord',
          fallbackClassPrefix: 'txtWord',
        })
        if (wordTag.kind === 'null') continue
        if (wordTag.kind === 'new') reader.registerObject(wordTag.objSlot, {})
        const _wordVer = await reader.readU32()
        void _wordVer
        const charCount = await reader.readU32()
        if (charCount > 100_000) return null

        for (let c = 0; c < charCount; c += 1) {
          const charTag = await reader.readObjectTag({
            expectedClass: 'txtChar',
            fallbackClassPrefix: 'txtChar',
          })
          if (charTag.kind === 'null') continue
          if (charTag.kind === 'new') reader.registerObject(charTag.objSlot, {})
          const charVer = await reader.readU32()
          const _charCode = await reader.readU32()
          void _charCode
          await reader.readCStringW() // fontSpec
          const adv = await reader.readF64()

          const cgTag = await reader.readObjectTag({
            expectedClass: 'vdContourGroup',
            fallbackClassPrefix: 'vdContourGroup',
          })
          const contours: Array<{ closed: boolean; spans: VectricContourSpan[] }> = []
          if (cgTag.kind === 'new') {
            reader.registerObject(cgTag.objSlot, {})
            const _cgVer = await reader.readU32()
            void _cgVer
            const cntCount = await reader.readU32()
            if (cntCount > 10_000) return null
            for (let k = 0; k < cntCount; k += 1) {
              const cnt = await parseVdContour(reader, { hasTabs: false })
              if (cnt.spans.length > 0) {
                contours.push({ closed: cnt.closed, spans: cnt.spans })
              }
            }
          }

          const charTailLen = charVer >= 4 ? 81 : 73
          const charTail = await reader.readBytes(charTailLen)
          const tv = new DataView(charTail.buffer, charTail.byteOffset, charTailLen)
          const originX = tv.getFloat64(17, true)
          const kern = tv.getFloat64(25, true)
          const width = tv.getFloat64(57, true)
          chars.push({
            adv: Number.isFinite(adv) ? adv : 0,
            originX: Number.isFinite(originX) ? originX : 0,
            kern: Number.isFinite(kern) ? kern : 0,
            width: Number.isFinite(width) ? width : 0,
            contours,
          })
        }
      }

      const lineOffsetY = await reader.readF64()
      await reader.readCStringW() // line fontSpec
      await reader.skip(meta.baseVer <= 7 ? 32 : 60) // line style & spacing tail
      lines.push({
        chars,
        lineOffsetY: Number.isFinite(lineOffsetY) ? lineOffsetY : 0,
      })
    }

    if (meta.baseVer <= 7) {
      await reader.skip(20) // 16B zero + 0xffffffff before txtBaseCurve
    }

    // Parse `txtBaseCurve` (baseline line for straight text or guide curve for text-on-a-curve)
    let baseCurveSpans: VectricContourSpan[] = []
    let baseCurveClosed = false
    if (reader.remaining >= 2 && (await reader.peekU16()) === 0x0000) {
      await reader.skip(2)
    } else {
      const bcTag = await reader.readObjectTag({
        expectedClass: 'txtBaseCurve',
        fallbackClassPrefix: 'txtBaseCurve',
      })
      if (bcTag.kind === 'new') {
        reader.registerObject(bcTag.objSlot, {})
        const _bcVer = await reader.readU32()
        void _bcVer
        const baseContour = await parseVdContour(reader, { hasTabs: false })
        baseCurveSpans = baseContour.spans
        baseCurveClosed = baseContour.closed
      }
    }

    const isOnCurve = meta.cadParams.get('_txtblkIsOnCurve') === true
    const reverseCurve = meta.cadParams.get('_txtblkReverseCurve') === true
    const justifyRaw = meta.cadParams.get('_txtblkJustification')
    const justify = typeof justifyRaw === 'number' ? justifyRaw : 0
    const alignRaw = meta.cadParams.get('_txtblkCurveAlign')
    const curveAlign = typeof alignRaw === 'number' ? alignRaw : 0
    const orientRaw = meta.cadParams.get('_txtblkOrientation')
    const orientation = typeof orientRaw === 'number' ? orientRaw : 1
    const offsetRaw = meta.cadParams.get('_txtblkOffsetDistance')
    const offsetDist = typeof offsetRaw === 'number' && Number.isFinite(offsetRaw) ? offsetRaw : 0
    const spacingRaw = meta.cadParams.get('_txtblkSpacingValue')
    const spacingScale = typeof spacingRaw === 'number' && Number.isFinite(spacingRaw) && spacingRaw > 0
      ? spacingRaw
      : 1

    const poly = baseCurveSpans.length > 0 ? sampleCurvePolyline(baseCurveSpans, reverseCurve) : []
    const totalLen = poly.length > 0 ? poly[poly.length - 1].s : 0

    const children: VectricCadEntity[] = []
    for (const line of lines) {
      if (line.chars.length === 0) continue
      const firstChar = line.chars[0]
      const lastChar = line.chars[line.chars.length - 1]
      const s0Off = firstChar.width * 0.5 - firstChar.originX
      let spanCursor = s0Off
      for (let i = 0; i < line.chars.length - 1; i += 1) {
        spanCursor += (line.chars[i].adv + line.chars[i].kern) * spacingScale
      }
      const textSpan = spanCursor + lastChar.originX + lastChar.width * 0.5

      let startS = 0
      if (totalLen > 1e-6) {
        if (justify === 2) {
          startS = 0.5 * (totalLen - textSpan)
        } else if (justify === 1) {
          startS = totalLen - textSpan
        }
      }

      const normalOffset = curveAlign === 1
        ? -line.lineOffsetY + offsetDist
        : -line.lineOffsetY - offsetDist

      let cursorS = startS + s0Off
      for (const ch of line.chars) {
        const centerS = cursorS + ch.originX
        const frame = poly.length >= 2
          ? evalCurveFrameAtArcLen(poly, centerS, baseCurveClosed)
          : { x: centerS, y: 0, tx: 1, ty: 0 }

        const alignTangent = !isOnCurve || orientation !== 0
        const ux = alignTangent ? frame.tx : 1
        const uy = alignTangent ? frame.ty : 0
        const nx = -frame.ty
        const ny = frame.tx
        const vx = alignTangent ? nx : 0
        const vy = alignTangent ? ny : 1
        const px = frame.x + normalOffset * nx
        const py = frame.y + normalOffset * ny
        const charFrameMat: Mat3RowMajor = [
          ux, vx, px,
          uy, vy, py,
          0, 0, 1,
        ]
        const glyphWorldMat = multiplyMat3Local(meta.mat3, charFrameMat)

        for (const cnt of ch.contours) {
          children.push({
            kind: 'contour',
            entityGuidHex: meta.entityGuidHex,
            layerGuidHex: meta.layerGuidHex,
            sideUuid: meta.sideUuid,
            sheetUuid: meta.sheetUuid,
            mat3: IDENTITY_MAT3,
            closed: cnt.closed,
            spans: cnt.spans.map((sp) => transformContourSpan(sp, glyphWorldMat)),
            tabs: [],
          })
        }
        cursorS += (ch.adv + ch.kern) * spacingScale
      }
    }

    if (children.length === 0) return null
    return {
      kind: 'group',
      entityGuidHex: meta.entityGuidHex,
      layerGuidHex: meta.layerGuidHex,
      sideUuid: meta.sideUuid,
      sheetUuid: meta.sheetUuid,
      mat3: IDENTITY_MAT3,
      children,
    }
  } catch {
    return null
  }
}

function extractRotaryFromSheetTail(tailBytes: Uint8Array): VectricRotaryInfo | null {
  const view = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength)

  // 1. Real Aspire 12 layout: `<u32=20>"mcRotaryMaterialData"<u32=16>"Vectric__Version"<u32 ver><u8 isRotary><f64 diam><f64 len><u32 axis><u8>`
  const plainPos = findSubarray(tailBytes, ROTARY_DATA_PLAIN_ASCII)
  if (plainPos >= 0) {
    const afterName = plainPos + ROTARY_DATA_PLAIN_ASCII.byteLength
    if (afterName + 46 <= tailBytes.byteLength) {
      const vLen = view.getUint32(afterName, true)
      if (vLen === 16) {
        const payloadOff = afterName + 4 + 16 + 4
        const isRotary = tailBytes[payloadOff] !== 0
        if (!isRotary) return null
        const diameter = view.getFloat64(payloadOff + 1, true)
        const length = view.getFloat64(payloadOff + 9, true)
        const axisWord = view.getUint32(payloadOff + 17, true)
        if (Number.isFinite(diameter) && diameter > 0 && Number.isFinite(length) && length > 0) {
          return {
            isRotary: true,
            axis: axisWord === 1 ? 'y' : 'x',
            diameter,
            length,
          }
        }
      }
    }
  }

  // 2. CArchive `mcRotaryMaterialData` fallback (`<u16=20>"mcRotaryMaterialData"<u32 ver><u8 isRotary><u8 axis><f64 diam><f64 len>`)
  const classPos = findSubarray(tailBytes, ROTARY_DATA_CLASS_ASCII)
  const candidates: number[] = []
  if (classPos >= 0) {
    candidates.push(classPos + ROTARY_DATA_CLASS_ASCII.byteLength)
  }
  for (let i = 0; i + 24 <= tailBytes.byteLength; i += 1) {
    const w = view.getUint16(i, true)
    if ((w & 0x8000) !== 0 && w !== 0xffff) {
      const ver = view.getUint32(i + 2, true)
      const isRot = tailBytes[i + 6]
      const axis = tailBytes[i + 7]
      if (ver >= 1 && ver <= 10 && isRot === 1 && (axis === 0 || axis === 1)) {
        candidates.push(i + 2)
      }
    }
  }

  for (const offset of candidates) {
    if (offset + 22 > tailBytes.byteLength) continue
    const ver = view.getUint32(offset, true)
    const isRotary = tailBytes[offset + 4] !== 0
    const axisByte = tailBytes[offset + 5]
    const diameter = view.getFloat64(offset + 6, true)
    const length = view.getFloat64(offset + 14, true)
    if (
      ver >= 1
      && ver <= 20
      && isRotary
      && (axisByte === 0 || axisByte === 1)
      && Number.isFinite(diameter)
      && diameter > 0
      && diameter < 10_000
      && Number.isFinite(length)
      && length > 0
      && length < 100_000
    ) {
      return {
        isRotary: true,
        axis: axisByte === 1 ? 'y' : 'x',
        diameter,
        length,
      }
    }
  }
  return null
}

async function findNextSheetTagOffset(reader: AsyncArchiveReader, fromOffset: number): Promise<number | null> {
  // Check both inline UUID and wrapped UUID across sheet versions 3 (V12) and 4 (V13)
  for (const { magic: sheetMagic, isInline } of SHEET_VER_AND_UUID_MAGICS) {
    let cursor = fromOffset
    while (cursor + 80 <= reader.byteLength) {
      const verPos = await reader.findPatternFrom(cursor, sheetMagic)
      if (verPos === null) break
      const uuidLen = await measureUuidMagicByteLen(reader, verPos + 4, isInline)
      const nameOffset = uuidLen > 0 ? verPos + 4 + uuidLen : -1
      if (nameOffset > 0 && nameOffset + 4 <= reader.byteLength) {
        const namePeek = await reader.readSliceAt(nameOffset, Math.min(256, reader.byteLength - nameOffset))
        if (decodeCStringWFromSlice(namePeek, 0) !== null) {
          const tagPos = await backtrackObjectTagBefore(reader, verPos)
          if (tagPos !== null && tagPos >= fromOffset) return tagPos
        }
      }
      cursor = verPos + 4
    }
  }
  return null
}

async function parse2dDataV2Stream(
  source: ByteSliceSource,
  fallbackMaterialSize?: MaterialSizeInfo | null,
  defaultSideUuid = '00000000-0000-0000-0000-000000000001',
): Promise<{
  layers: VectricCadLayer[]
  sheets: VectricCadSheet[]
  activeSheetUuid: string
}> {
  const reader = new AsyncArchiveReader(source, 65536, 'VectorData/2dDataV2')
  const u0 = await reader.readU32() // 1, 2, or 3
  const u1 = await reader.readU32() // 2 (Aspire 6.5), 3 (Aspire 7.5-8), 4 (Aspire 9-10.5), 5 (Aspire 11-12+)
  if (u1 < 2) {
    throw new VectricImportError({
      code: 'unsupported-version',
      detail: `Vectric 2D schema version ${u0}.${u1} is from an older Aspire release (Aspire 6.5+ is required)`,
    })
  }
  const isLegacy2d = u1 < 4
  const layerCount = await reader.readU32()
  const layers: VectricCadLayer[] = []

  for (let i = 0; i < layerCount; i += 1) {
    reader.stage = `layer[${i}]`
    const layerTag = await reader.readObjectTag<VectricCadLayer>({ expectedClass: 'vcCadLayer' })
    if (layerTag.kind === 'null') continue
    if (layerTag.kind === 'ref') {
      if (layerTag.value) layers.push(layerTag.value)
      continue
    }
    // Support both `guid (16B) + CStringW` and `<u32 ver> + guid (16B) + CStringW`
    if (reader.remaining >= 23) {
      const peek = await reader.peekBytes(23)
      const cstrAt16 = peek[16] === 0xff && peek[17] === 0xfe && peek[18] === 0xff
      const cstrAt20 = peek[20] === 0xff && peek[21] === 0xfe && peek[22] === 0xff
      if (!cstrAt16 && cstrAt20) {
        await reader.readU32()
      }
    }
    const guidHex = await reader.readGuidHex()
    const name = await reader.readCStringW()
    await reader.skip(9)
    const visible = (await reader.readU8()) !== 0
    const layer: VectricCadLayer = { guidHex, name: name || `Layer ${i + 1}`, visible, entities: [] }
    reader.registerObject(layerTag.objSlot, layer)
    const entCount = await reader.readU32()
    const isLastLayer = i + 1 === layerCount
    for (let e = 0; e < entCount; e += 1) {
      reader.stage = `layer[${i}]/entity[${e}/${entCount}]`
      const entity = await parseCadEntity(reader, {
        hasMoreEntitiesInScope: e + 1 < entCount,
        isTopLevelLayerEnd: e + 1 === entCount,
        isLastLayer,
        defaultSideUuid,
        isLegacy2d,
      })
      if (entity) layer.entities.push(entity)
    }
    await reader.skip(3)
    layers.push(layer)
  }

  reader.stage = 'sheets-header'
  if (isLegacy2d && reader.remaining >= 120) {
    // Aspire 6.5–8.0 writes a 116-byte bbox/transform block before `<u32 sheetCount=1><vcCadSheet>`
    await reader.skip(116)
  }
  // Aspire 11+ (`sheetVer >= 3`) writes `16B active_layer_guid + <u32 u2> + <u32 sheetCount>` before `vcCadSheet`.
  // Aspire 10.5 (`sheetVer === 2`) writes `<u32 sheetCount=1>` directly before `0xFFFF ... "vcCadSheet"`.
  let sheetCount: number
  const sheetHeaderPeek = reader.remaining >= 12 ? await reader.peekBytes(12) : new Uint8Array(0)
  const isLegacySingleSheetHeader =
    sheetHeaderPeek.byteLength >= 10
    && new DataView(sheetHeaderPeek.buffer, sheetHeaderPeek.byteOffset, 4).getUint32(0, true) === 1
    && sheetHeaderPeek[4] === 0xff
    && sheetHeaderPeek[5] === 0xff
  if (isLegacySingleSheetHeader) {
    sheetCount = await reader.readU32()
  } else {
    await reader.skip(16) // active_layer_guid
    const _u2 = await reader.readU32() // 2 or 3
    void _u2
    sheetCount = await reader.readU32()
  }
  const sheets: VectricCadSheet[] = []

  for (let s = 0; s < sheetCount; s += 1) {
    reader.stage = `sheet[${s}/${sheetCount}]`
    const sheetTag = await reader.readObjectTag<VectricCadSheet>({ expectedClass: 'vcCadSheet' })
    if (sheetTag.kind === 'null') continue
    if (sheetTag.kind === 'ref') {
      if (sheetTag.value) sheets.push(sheetTag.value)
      continue
    }
    const sheetVer = await reader.readU32() // 2 (Aspire 10.5), 3 (Aspire 12), or 4 (V13)
    if (sheetVer <= 2) {
      // Aspire 10.5 single-sheet layout: stock dimensions live in `VectorData/MaterialSize`.
      const mat = fallbackMaterialSize
      const sheetUnits: Units = mat?.units ?? 'inch'
      const toInch = sheetUnits === 'mm' ? 1 / 25.4 : 1
      const sheet: VectricCadSheet = {
        sheetUuid: `legacy-sheet-${s + 1}`,
        name: `Sheet ${s + 1}`,
        sourceUnits: sheetUnits,
        x0: (mat?.x0 ?? 0) * toInch,
        y0: (mat?.y0 ?? 0) * toInch,
        x1: (mat?.x1 ?? 10) * toInch,
        y1: (mat?.y1 ?? 10) * toInch,
        thickness: Math.max(0.001, (mat?.thickness ?? 1) * toInch),
        bottomFlipAxis: mat?.bottomFlipAxis ?? 'x',
        rotary: null,
      }
      reader.registerObject(sheetTag.objSlot, sheet)
      sheets.push(sheet)
      break
    }
    const sheetUuid = await reader.readUtUuid()
    const name = await reader.readCStringW()
    // Embedded MaterialSize header: `<u32 matVer=8><u8 isMetric (1=mm, 0=inch)><u8 matFlag>`
    const matHeader = await reader.readBytes(6)
    const sheetUnits: Units = matHeader[4] === 1 ? 'mm' : 'inch'
    const toInch = sheetUnits === 'mm' ? 1 / 25.4 : 1
    const bbox6 = await reader.readF64Array(6) // [x0, y0, -thickness, x1, y1, 0.0] in `sheetUnits`

    const tailStart = reader.offset
    let tailEnd: number
    if (s + 1 < sheetCount) {
      const nextSheetOffset = await findNextSheetTagOffset(reader, tailStart)
      if (nextSheetOffset === null) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `Could not locate vcCadSheet #${s + 1} after "${name}" in VectorData/2dDataV2`,
        })
      }
      tailEnd = nextSheetOffset
    } else {
      const lastHit = await findNearestUuidMagic(reader, reader.byteLength, 4096, true)
      tailEnd = lastHit !== null && lastHit.pos >= tailStart ? lastHit.pos : reader.byteLength
    }

    const tailBytes = await reader.readSliceAt(tailStart, tailEnd - tailStart)
    const sheetFlipAxis: 'x' | 'y' =
      tailBytes.byteLength >= 16
        ? (new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength).getUint32(12, true) === 1
            ? 'y'
            : 'x')
        : (fallbackMaterialSize?.bottomFlipAxis ?? 'x')
    const rawRotary = extractRotaryFromSheetTail(tailBytes)
    const rotary: VectricRotaryInfo | null = rawRotary
      ? {
          ...rawRotary,
          diameter: rawRotary.diameter * toInch,
          length: rawRotary.length * toInch,
        }
      : null
    reader.markOpaqueSkipBoundary()
    reader.seek(tailEnd)

    const thickness = Math.max(0.001, Math.abs(bbox6[5] - bbox6[2]) * toInch)
    const sheet: VectricCadSheet = {
      sheetUuid,
      name: name || `Sheet ${s + 1}`,
      sourceUnits: sheetUnits,
      x0: bbox6[0] * toInch,
      y0: bbox6[1] * toInch,
      x1: bbox6[3] * toInch,
      y1: bbox6[4] * toInch,
      thickness,
      bottomFlipAxis: sheetFlipAxis,
      rotary,
    }
    reader.registerObject(sheetTag.objSlot, sheet)
    sheets.push(sheet)
  }

  reader.stage = 'active-sheet-uuid'
  let activeSheetUuid = sheets[0]?.sheetUuid ?? ''
  if (reader.remaining >= 32 && hasUuidMagicPrefix(await reader.peekBytes(Math.min(32, reader.remaining)))) {
    activeSheetUuid = await reader.readUtUuid()
  }

  // Aspire 10.5 and earlier omit per-entity `sheetUuid`; assign those entities to the sole sheet.
  if (sheets.length > 0) {
    const defaultSheetUuid = activeSheetUuid || sheets[0].sheetUuid
    const fillSheetUuid = (ent: VectricCadEntity): void => {
      if (!ent.sheetUuid) ent.sheetUuid = defaultSheetUuid
      if (!ent.sideUuid) ent.sideUuid = defaultSideUuid
      if (ent.kind === 'group') {
        for (const child of ent.children) fillSheetUuid(child)
      }
    }
    for (const layer of layers) {
      for (const ent of layer.entities) fillSheetUuid(ent)
    }
  }

  return { layers, sheets, activeSheetUuid }
}

function extractStlHintFromMetadataSlice(metaBytes: Uint8Array): string | null {
  const pos = findSubarray(metaBytes, MODEL_IMPORT_ASCII)
  if (pos < 0) return null
  const cstrPos = findSubarray(metaBytes, UNICODE_CSTRING_MAGIC, pos + MODEL_IMPORT_ASCII.byteLength)
  if (cstrPos >= 0) {
    const decoded = decodeCStringWFromSlice(metaBytes, cstrPos)
    if (decoded && decoded.value) return decoded.value
  }
  return null
}

function isAsciiClassIdentifier(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4 || bytes.byteLength > 64) return false
  const first = bytes[0]
  const firstOk = (first >= 0x41 && first <= 0x5a) || (first >= 0x61 && first <= 0x7a) || first === 0x5f
  if (!firstOk) return false
  for (let i = 1; i < bytes.byteLength; i += 1) {
    const c = bytes[i]
    const ok =
      (c >= 0x41 && c <= 0x5a)
      || (c >= 0x61 && c <= 0x7a)
      || (c >= 0x30 && c <= 0x39)
      || c === 0x5f
    if (!ok) return false
  }
  return true
}

async function advancePoolMetadataToReliefClass(
  reader: AsyncArchiveReader,
  metaCount: number,
): Promise<{ stlHint: string | null; reliefClass: string }> {
  // Fast path when `metaCount === 0`: `<IBIIB>` (14B) + `<I len><ASCII rcls>`
  if (metaCount === 0 && reader.remaining >= 22) {
    const peekLen = Math.min(82, reader.remaining)
    const peek = await reader.peekBytes(peekLen)
    const classLen = new DataView(peek.buffer, peek.byteOffset, peekLen).getUint32(14, true)
    if (
      classLen >= 4
      && classLen <= 64
      && 18 + classLen <= peekLen
      && isAsciiClassIdentifier(peek.subarray(18, 18 + classLen))
    ) {
      await reader.skip(14)
      const reliefClass = await reader.readLengthPrefixedAscii()
      return { stlHint: null, reliefClass }
    }
  }

  // Anchor-bounded path for `metaCount > 0` (`"ModelImport"`, `"CreateShape"` with
  // embedded `vdContour`, etc.): scan forward to `"rlfModelRelief"` or `"cmMeshModel"`
  // verified by `props_len === 5` at `+8` bytes after the class string!
  const metaStart = reader.offset
  let bestPos: number | null = null

  for (const magic of [RLF_MODEL_RELIEF_MAGIC, CM_MESH_MODEL_MAGIC]) {
    let searchFrom = metaStart + 14
    while (searchFrom < reader.byteLength) {
      const candidate = await reader.findPatternFrom(searchFrom, magic, 1_048_576)
      if (candidate === null) break
      const propsLenOffset = candidate + magic.byteLength + 8
      if (propsLenOffset + 4 <= reader.byteLength) {
        const pBuf = await reader.readSliceAt(propsLenOffset, 4)
        const propsLen = new DataView(pBuf.buffer, pBuf.byteOffset, 4).getUint32(0, true)
        if (propsLen === 5 && (bestPos === null || candidate < bestPos)) {
          bestPos = candidate
          break
        }
      }
      searchFrom = candidate + 4
    }
  }

  if (bestPos === null) {
    const scanLen = Math.min(65536, reader.byteLength - metaStart)
    if (scanLen >= 34) {
      const win = await reader.readSliceAt(metaStart, scanLen)
      const wv = new DataView(win.buffer, win.byteOffset, scanLen)
      for (let rel = 14; rel + 20 <= scanLen; rel += 1) {
        const classLen = wv.getUint32(rel, true)
        if (classLen < 4 || classLen > 64 || rel + 4 + classLen + 12 > scanLen) continue
        if (!isAsciiClassIdentifier(win.subarray(rel + 4, rel + 4 + classLen))) continue
        const uncomp = wv.getUint32(rel + 4 + classLen + 4, true)
        const propsLen = wv.getUint32(rel + 4 + classLen + 8, true)
        if (uncomp > 0 && uncomp <= MAX_LZMA_UNCOMPRESSED_BYTES && propsLen === 5) {
          bestPos = metaStart + rel
          break
        }
      }
    }
  }

  if (bestPos === null || bestPos < metaStart + 14) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Could not locate relief class header after cmModelNode metadata in ${reader.streamName}@0x${metaStart.toString(16)}`,
    })
  }

  const metaByteLen = bestPos - 14 - metaStart
  let stlHint: string | null = null
  if (metaByteLen > 0) {
    const metaBytes = await reader.readSliceAt(metaStart, metaByteLen)
    stlHint = extractStlHintFromMetadataSlice(metaBytes)
    reader.markOpaqueSkipBoundary()
  }
  reader.seek(bestPos)
  const reliefClass = await reader.readLengthPrefixedAscii()
  return { stlHint, reliefClass }
}

async function parseSceneNode(
  reader: AsyncArchiveReader,
  options?: { isPoolEntry?: boolean; expectedClass?: string },
): Promise<{
  node: VectricSceneNode | null
  metaCount: number
}> {
  const tag = await reader.readObjectTag<VectricSceneNode>({
    expectedClass: options?.expectedClass,
    fallbackClassPrefix: 'cmDynamicNode',
  })
  if (tag.kind === 'null') return { node: null, metaCount: 0 }
  if (tag.kind === 'ref') return { node: tag.value ?? null, metaCount: 0 }

  // Aspire 6.5–12 `VectricModelManager` writes `<u32 vmmVer=2|3|4>` immediately before `<u32 cmNodeVer=11..14>`
  const firstVerWord = await reader.readU32()
  const hasVmmPrefix = tag.className === 'VectricModelManager' && firstVerWord < 11
  const ver = hasVmmPrefix ? await reader.readU32() : firstVerWord
  if (ver < 11 || ver > 14) {
    throw new VectricImportError({
      code: 'unsupported-version',
      detail: `Unsupported cmNode schema version ${ver} (expected 11..14) in ${reader.streamName}@0x${(reader.offset - 4).toString(16)}`,
    })
  }
  const guidHex = await reader.readGuidHex()

  // CRITICAL CYCLIC RULE (`step_139_media_1.md` §2):
  // Register `node` in `loadArray[objSlot]` immediately upon reading `guid`,
  // BEFORE recursing into `m_pParent`!
  const node: VectricSceneNode = {
    className: tag.className,
    guidHex,
    name: '',
    visible: true,
    combineMode: 'add',
    combineModeCode: 0,
    m1: IDENTITY_MAT3,
    m2: IDENTITY_MAT3,
    fScale1: 1,
    fBaseZ: 0,
    fZScale: 1,
    tiltOn: false,
    tiltDeg: 0,
    tx0: 0,
    ty0: 0,
    tx1: 1,
    ty1: 0,
    fadeOn: false,
    fadeAmt: 0,
    placedZMin: 0,
    placedZMax: 0,
    children: [],
    levelEffects: [],
    refPoolGuidHex: null,
  }
  reader.registerObject(tag.objSlot, node)

  // `f5` (`<u8 flag><u32 combineModeCode>`) carries the node's real Vectric combine mode.
  const f5 = await reader.readBytes(5)
  node.combineModeCode = new DataView(f5.buffer, f5.byteOffset, 5).getUint32(1, true)
  node.combineMode = combineModeFromCode(node.combineModeCode)
  node.m1 = (await reader.readF64Array(9)) as unknown as Mat3RowMajor
  node.m2 = (await reader.readF64Array(9)) as unknown as Mat3RowMajor

  // Recurse into m_pParent (may serialize parent & siblings inline!)
  if ((await reader.peekU16()) === 0x0000) {
    await reader.skip(2)
  } else {
    const parentPeek = await reader.peekU16()
    if ((parentPeek & 0x8000) === 0 && parentPeek !== 0x7fff) {
      // Direct `OB_REF` back-pointer — pass `disallowSelfRefSlot` so Part B slot
      // resync catches even a +2 Part A metadata offset!
      await reader.readObjectTag<VectricSceneNode>({ disallowSelfRefSlot: tag.objSlot })
    } else {
      await parseSceneNode(reader)
    }
  }

  await reader.skip(64) // bb1 (4d) + bb2 (4d)
  node.fScale1 = await reader.readF32()
  node.fBaseZ = await reader.readF32()
  await skipUtParameterListInCmNode(reader, ver)

  const tail94 = await reader.readBytes(94)
  const tv = new DataView(tail94.buffer, tail94.byteOffset, 94)
  node.fZScale = tv.getFloat32(8, true)
  node.tiltOn = tv.getUint8(12) !== 0
  node.tiltDeg = tv.getFloat64(13, true)
  node.tx0 = tv.getFloat64(21, true)
  node.ty0 = tv.getFloat64(29, true)
  node.tx1 = tv.getFloat64(37, true)
  node.ty1 = tv.getFloat64(45, true)
  node.fadeOn = tv.getUint8(53) !== 0
  node.fadeAmt = tv.getFloat64(54, true)

  node.name = await reader.readCStringW()

  const postLen = ver === 11 ? 29 : 45
  const post = await reader.readBytes(postLen)
  const pv = new DataView(post.buffer, post.byteOffset, postLen)
  node.visible = pv.getUint8(0) !== 0
  node.placedZMin = pv.getFloat32(21, true)
  node.placedZMax = pv.getFloat32(25, true)

  const _bMeta = ver >= 13 ? await reader.readU8() : 0
  void _bMeta
  const metaCnt = ver >= 14 ? await reader.readU32() : 0

  if (options?.isPoolEntry || tag.className === 'cmModelNode') {
    return { node, metaCount: metaCnt }
  }

  if (metaCnt > 0) {
    // Part B nodes normally have `metaCnt === 0`; if non-zero, skip `Vectric__Version` entries safely
    for (let m = 0; m < metaCnt; m += 1) {
      const key = await reader.readLengthPrefixedAscii()
      await reader.readVectricVersion()
      if (key === 'ModelImport') {
        await reader.readCStringW()
      }
    }
  }

  // Class-specific suffixes
  if (
    tag.className === 'VectricModelManager'
    || tag.className === 'cmRootNode'
    || tag.className === 'cmLevelNode'
    || tag.className === 'cmGroupNode'
  ) {
    const childExpectedClass =
      tag.className === 'cmRootNode'
        ? 'cmLevelNode'
        : undefined
    const verGrp = await reader.readU32()
    const childCount = await reader.readU32()
    for (let c = 0; c < childCount; c += 1) {
      const child = await parseSceneNode(reader, { expectedClass: childExpectedClass })
      if (child.node) node.children.push(child.node)
    }

    const groupBaseTrailerBytes = verGrp >= 6 ? 2 : (verGrp === 5 || verGrp === 3 ? 1 : 5)

    if (tag.className === 'cmLevelNode') {
      await reader.skip(groupBaseTrailerBytes)
      const levelVer = await reader.readU32()
      let effectCount = 0
      if (levelVer >= 4) {
        await reader.skip(1) // <B>
        effectCount = await reader.readU32()
      } else if (levelVer === 3) {
        await reader.skip(5) // <IB> (Aspire 9.5 levelVer=3 has no LevelEffects)
      } else {
        await reader.skip(1) // <B> (Aspire 8.0 levelVer=1, 9.0 levelVer=2)
      }
      for (let ef = 0; ef < effectCount; ef += 1) {
        const efTag = await reader.readObjectTag<VectricLevelEffect>({
          fallbackClassPrefix: 'LevelEffect',
        })
        if (efTag.kind === 'new') {
          await reader.readU32() // effect ver = 1
          if (efTag.className === 'LevelEffectMirror') {
            const ma = await reader.readU32()
            const mb = await reader.readU32()
            const effect: VectricLevelEffect = { kind: 'mirror', mirrorAxis: ma, combineModeCode: mb }
            reader.registerObject(efTag.objSlot, effect)
            node.levelEffects.push(effect)
          } else if (efTag.className === 'LevelEffectCrop') {
            const effect: VectricLevelEffect = { kind: 'crop' }
            reader.registerObject(efTag.objSlot, effect)
            node.levelEffects.push(effect)
            // `LevelEffectCrop` embeds `<u32 mode><u32 enabled>`, a `vdContourGroup` with 1..N `vdContour`s,
            // a 17-byte trailer (`<u32=1>` + 13 zero bytes), and a `veEntityGroup` (`ver`, `u8`, `u32 count`, `16B*count`).
            await reader.skip(8)
            const cgTag = await reader.readObjectTag({
              expectedClass: 'vdContourGroup',
              fallbackClassPrefix: 'vdContourGroup',
            })
            if (cgTag.kind === 'new') {
              reader.registerObject(cgTag.objSlot, {})
              await reader.readU32() // vdContourGroup ver = 3
              const contourCount = await reader.readU32()
              for (let ci = 0; ci < contourCount; ci += 1) {
                await parseVdContour(reader, { hasTabs: false })
              }
            }
            if (reader.remaining >= 19) {
              await reader.skip(17)
              const egTag = await reader.readObjectTag({
                expectedClass: 'veEntityGroup',
                fallbackClassPrefix: 'veEntityGroup',
              })
              if (egTag.kind === 'new') {
                reader.registerObject(egTag.objSlot, {})
                await reader.readU32() // veEntityGroup ver = 2
                await reader.skip(1)
                const guidCount = await reader.readU32()
                if (guidCount <= 10_000) {
                  await reader.skip(guidCount * 16)
                }
              }
            }
          } else {
            const effect: VectricLevelEffect = { kind: 'default' }
            reader.registerObject(efTag.objSlot, effect)
            node.levelEffects.push(effect)
          }
        } else if (efTag.kind === 'ref' && efTag.value) {
          node.levelEffects.push(efTag.value)
        }
      }
    } else if (tag.className === 'cmGroupNode') {
      await reader.skip(groupBaseTrailerBytes)
    } else if (tag.className === 'cmRootNode') {
      await reader.skip(groupBaseTrailerBytes + 4) // base + <u32 rootVer=1>
    } else if (tag.className === 'VectricModelManager') {
      // `VectricModelManager` derives from `cmRootNode` when `firstVerWord >= 3` (Aspire 8+)
      // and from `cmGroupNode` when `firstVerWord === 2` (Aspire 6.5/7.5).
      if (hasVmmPrefix) {
        const extra = firstVerWord >= 3 ? 4 : 0
        if (reader.remaining >= groupBaseTrailerBytes + extra) {
          await reader.skip(groupBaseTrailerBytes + extra)
        }
      }
    }
  } else if (tag.className === 'cmInstanceNode') {
    const _verInst = await reader.readU32() // 5
    void _verInst
    node.refPoolGuidHex = await reader.readGuidHex()
    await reader.skip(5) // <fB>
  } else {
    throw new VectricImportError({
      code: 'unsupported-version',
      detail: `Unsupported 3D scene node class "${tag.className}" in ModelObjects/ObjectData`,
    })
  }

  return { node, metaCount: metaCnt }
}

function decodeUuidFromBuffer(buf: Uint8Array, magicPos: number): { uuid: string; endOffset: number } | null {
  if (magicPos < 0) return null
  if (magicPos + 64 <= buf.byteLength && findSubarray(buf.subarray(magicPos, magicPos + 28), INLINE_UUID_MAGIC) === 0) {
    const uuid = new TextDecoder('ascii').decode(buf.subarray(magicPos + 28, magicPos + 64)).trim().toLowerCase()
    return { uuid, endOffset: magicPos + 64 }
  }
  if (magicPos + 38 > buf.byteLength) return null
  const view = new DataView(buf.buffer, buf.byteOffset + magicPos + 30, 8)
  const uuidLen = view.getUint32(4, true)
  const endOffset = magicPos + 38 + uuidLen
  if (uuidLen < 32 || uuidLen > 64 || endOffset > buf.byteLength) return null
  const uuid = new TextDecoder('ascii')
    .decode(buf.subarray(magicPos + 38, endOffset))
    .trim()
    .toLowerCase()
  return { uuid, endOffset }
}

function extractSideFooterFields(
  footerBytes: Uint8Array,
  fallbackSideUuid: string,
): { sideUuid: string; modelingPlaneZ: number } {
  if (footerBytes.byteLength === 0) {
    return { sideUuid: fallbackSideUuid, modelingPlaneZ: 0 }
  }
  const fullView = new DataView(footerBytes.buffer, footerBytes.byteOffset, footerBytes.byteLength)

  // 1. Exact Aspire 12 side footer (`<u32 ver=10><f64 modelingPlaneZ><CStringW matName><u32 color><inline sideUuid>...`)
  if (footerBytes.byteLength >= 80 && fullView.getUint32(0, true) === 10) {
    const modelingPlaneZ = fullView.getFloat64(4, true)
    const inlinePos = findSubarray(footerBytes, INLINE_UUID_MAGIC, 12)
    const parsedUuid = inlinePos >= 0 ? decodeUuidFromBuffer(footerBytes, inlinePos) : null
    return {
      sideUuid: parsedUuid?.uuid ?? fallbackSideUuid,
      modelingPlaneZ: Number.isFinite(modelingPlaneZ) ? modelingPlaneZ : 0,
    }
  }

  let sideUuid = fallbackSideUuid
  let dOffset = 0

  const wrappedPos = findSubarray(footerBytes, UT_UUID_MAGIC)
  const inlinePos = findSubarray(footerBytes, INLINE_UUID_MAGIC)
  const uuidPos =
    wrappedPos >= 0 && (inlinePos < 0 || wrappedPos <= inlinePos)
      ? wrappedPos
      : inlinePos
  if (uuidPos >= 0) {
    const parsed = decodeUuidFromBuffer(footerBytes, uuidPos)
    if (parsed) {
      sideUuid = parsed.uuid
      dOffset = parsed.endOffset
    }
  }

  const rem = footerBytes.byteLength - dOffset
  if (rem < 8) {
    return { sideUuid, modelingPlaneZ: 0 }
  }

  const view = new DataView(footerBytes.buffer, footerBytes.byteOffset + dOffset, rem)
  if (rem === 8) {
    const val = view.getFloat64(0, true)
    return { sideUuid, modelingPlaneZ: Number.isFinite(val) ? val : 0 }
  }

  const firstU32 = view.getUint32(0, true)
  if (rem >= 12 && firstU32 >= 1 && firstU32 <= 16 && view.getUint16(2, true) === 0) {
    const candidate = view.getFloat64(4, true)
    if (Number.isFinite(candidate) && Math.abs(candidate) < 10_000) {
      return { sideUuid, modelingPlaneZ: candidate }
    }
  }

  const direct = view.getFloat64(0, true)
  if (Number.isFinite(direct) && Math.abs(direct) < 10_000) {
    return { sideUuid, modelingPlaneZ: direct }
  }

  const tailVal = view.getFloat64(rem - 8, true)
  return { sideUuid, modelingPlaneZ: Number.isFinite(tailVal) && Math.abs(tailVal) < 10_000 ? tailVal : 0 }
}

function hasVmmHeaderAt(view: DataView, pos: number): boolean {
  if (pos + 6 > view.byteLength) return false
  const first = view.getUint32(pos, true)
  if (first === 13 || first === 14) return true
  if (
    first >= 1
    && first <= 10
    && pos + 8 <= view.byteLength
    && (view.getUint32(pos + 4, true) === 13 || view.getUint32(pos + 4, true) === 14)
  ) {
    return true
  }
  return false
}

async function findNextVmmTagOffset(reader: AsyncArchiveReader, fromOffset: number): Promise<number | null> {
  const knownVmmCls = reader.getClassSlot('VectricModelManager')
  const chunkSize = 262_144
  const overlap = 16
  let cursor = fromOffset

  while (cursor + 6 <= reader.byteLength) {
    const readLen = Math.min(chunkSize, reader.byteLength - cursor)
    const buf = await reader.readSliceAt(cursor, readLen)
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    const limit = cursor + readLen < reader.byteLength ? readLen - overlap : readLen - 6

    for (let i = 0; i <= limit; i += 1) {
      const w = view.getUint16(i, true)
      if (knownVmmCls !== undefined && knownVmmCls < 0x7fff && w === (0x8000 | knownVmmCls)) {
        if (hasVmmHeaderAt(view, i + 2)) return cursor + i
      } else if ((w & 0x8000) !== 0 && w !== 0xffff && knownVmmCls !== undefined && (w & 0x7fff) >= knownVmmCls) {
        if (hasVmmHeaderAt(view, i + 2)) return cursor + i
      } else if (w === 0x7fff && i + 10 <= buf.byteLength) {
        const dw = view.getUint32(i + 2, true)
        if ((dw & 0x80000000) !== 0 && hasVmmHeaderAt(view, i + 6)) {
          return cursor + i
        }
      }
    }
    if (cursor + readLen >= reader.byteLength) break
    cursor += readLen - overlap
  }
  return null
}

const LEGACY_MODELING_PLANE_MARKER = new Uint8Array([
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00,
])

async function extractLegacyModelingPlaneZ(reader: AsyncArchiveReader): Promise<number> {
  const tailLen = Math.min(256, reader.byteLength)
  if (tailLen < 24) return 0
  const tail = await reader.readSliceAt(reader.byteLength - tailLen, tailLen)
  const pos = findSubarray(tail, LEGACY_MODELING_PLANE_MARKER)
  if (pos < 0 || pos + LEGACY_MODELING_PLANE_MARKER.byteLength + 11 > tail.byteLength) return 0
  const f64Off = pos + LEGACY_MODELING_PLANE_MARKER.byteLength
  if (
    tail[f64Off + 8] !== 0xff
    || tail[f64Off + 9] !== 0xfe
    || tail[f64Off + 10] !== 0xff
  ) {
    return 0
  }
  const val = new DataView(tail.buffer, tail.byteOffset + f64Off, 8).getFloat64(0, true)
  return Number.isFinite(val) && Math.abs(val) < 10_000 ? val : 0
}

async function readPoolLzmaDescriptor(
  reader: AsyncArchiveReader,
  poolIndex: number,
): Promise<{
  streamOffset: number
  compressedLength: number
  uncompressedLength: number
  lzmaProps: Uint8Array
}> {
  const uncompressedLength = await reader.readU32()
  if (uncompressedLength > MAX_LZMA_UNCOMPRESSED_BYTES) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Relief pool #${poolIndex} uncompressed length ${uncompressedLength} exceeds ${MAX_LZMA_UNCOMPRESSED_BYTES}-byte limit`,
    })
  }
  const propsLen = await reader.readU32()
  if (propsLen !== 5) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Expected 5-byte LZMA properties in pool #${poolIndex}, found ${propsLen}`,
    })
  }
  const lzmaProps = await reader.readBytes(5)
  const compressedLength = await reader.readU32()
  const streamOffset = reader.offset
  // Zero-copy skip over the compressed LZMA block during fast archive parsing!
  await reader.skip(compressedLength)
  return { streamOffset, compressedLength, uncompressedLength, lzmaProps }
}

async function parseLegacyObjectDataStream(
  reader: AsyncArchiveReader,
  topSideUuid: string,
  defaultSheetUuid: string,
): Promise<{
  poolEntries: Map<string, VectricPoolEntryDescriptor>
  sheetScenes: Map<string, VectricSheetScene>
}> {
  const poolEntries = new Map<string, VectricPoolEntryDescriptor>()
  const sheetScenes = new Map<string, VectricSheetScene>()

  reader.stage = 'legacy-scene'
  await reader.readU32() // headVer = 2
  const { node: root } = await parseSceneNode(reader, { expectedClass: 'VectricModelManager' })
  const poolCount = await reader.readU32()

  for (let i = 0; i < poolCount; i += 1) {
    reader.stage = `legacy-pool[${i}/${poolCount}]`
    const vmmTag = await reader.readObjectTag({ expectedClass: 'vmmObjectNode' })
    if (vmmTag.kind === 'new') {
      reader.registerObject(vmmTag.objSlot, {})
      await reader.skip(8) // <II ver, id>
    }
    const { node: modelNode } = await parseSceneNode(reader, {
      isPoolEntry: true,
      expectedClass: 'cmModelNode',
    })
    if (!modelNode) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Null cmModelNode at legacy pool index ${i}`,
      })
    }

    const modelVer = await reader.readU32() // 2 (Aspire 6.5/7.5) or 3 (Aspire 8.0)
    await reader.skip(9) // `01 01 00*7`
    const lzmaDesc = await readPoolLzmaDescriptor(reader, i)
    await reader.skip(Math.min(modelVer >= 3 ? 45 : 3, reader.remaining))

    if (i + 1 < poolCount && reader.remaining >= 10) {
      const w = await reader.peekU16()
      const vmmCls = reader.getClassSlot('vmmObjectNode') ?? 1
      if (w !== (0x8000 | vmmCls) && w !== 0x7fff && w !== 0xffff) {
        const searchStart = Math.max(lzmaDesc.streamOffset + lzmaDesc.compressedLength, reader.offset - 16)
        const win = await reader.readSliceAt(searchStart, Math.min(256, reader.byteLength - searchStart))
        const winView = new DataView(win.buffer, win.byteOffset, win.byteLength)
        for (let k = 0; k + 10 <= win.byteLength; k += 1) {
          if (winView.getUint16(k, true) === (0x8000 | vmmCls)) {
            const candVer = winView.getUint32(k + 2, true)
            if (candVer >= 1 && candVer <= 4) {
              reader.seek(searchStart + k)
              break
            }
          }
        }
      }
    }

    poolEntries.set(modelNode.guidHex, {
      modelGuidHex: modelNode.guidHex,
      name: modelNode.name || `Model ${i + 1}`,
      reliefClass: 'rlfModelRelief',
      stlHint: null,
      ...lzmaDesc,
    })
  }

  const modelingPlaneZ = await extractLegacyModelingPlaneZ(reader)
  if (root) {
    sheetScenes.set(defaultSheetUuid, {
      sheetUuid: defaultSheetUuid,
      sides: [{ face: 'top', sideUuid: topSideUuid, modelingPlaneZ, root }],
    })
  }
  return { poolEntries, sheetScenes }
}

async function parseObjectDataStream(
  source: ByteSliceSource,
  topSideUuid: string,
  bottomSideUuid: string | null,
  defaultSheetUuid = 'legacy-sheet-1',
): Promise<{
  poolEntries: Map<string, VectricPoolEntryDescriptor>
  sheetScenes: Map<string, VectricSheetScene>
}> {
  const reader = new AsyncArchiveReader(source, 65536, 'ModelObjects/ObjectData')
  const poolEntries = new Map<string, VectricPoolEntryDescriptor>()
  const sheetScenes = new Map<string, VectricSheetScene>()
  if (source.byteLength === 0) {
    return { poolEntries, sheetScenes }
  }

  // Aspire 6.5–8.0 starts ModelObjects/ObjectData directly with `<u32=2><ff ff 01 00 13 00 VectricModelManager>`
  if (reader.remaining >= 29) {
    const headPeek = await reader.peekBytes(29)
    const headVer = new DataView(headPeek.buffer, headPeek.byteOffset, 4).getUint32(0, true)
    if (headVer === 2 && findSubarray(headPeek.subarray(4), VMM_NEW_CLASS_MAGIC) >= 0) {
      return parseLegacyObjectDataStream(reader, topSideUuid, defaultSheetUuid)
    }
  }

  // Part A: sdModelManager preamble
  reader.stage = 'sdModelManager-header'
  const _p0 = await reader.readU32() // 3
  void _p0
  await reader.skip(16) // manager GUID
  await reader.skip(5) // <IB>
  const mgrName = await reader.readLengthPrefixedAscii()
  if (mgrName !== 'sdModelManager') {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Expected "sdModelManager" in ModelObjects/ObjectData, found "${mgrName}"`,
    })
  }
  const sdVer = await reader.readVectricVersion() // 1 (Aspire 9-10.5) or 2 (Aspire 11-12+)
  const poolCount = await reader.readU32()

  for (let i = 0; i < poolCount; i += 1) {
    reader.stage = `pool[${i}/${poolCount}]`
    const vmmTag = await reader.readObjectTag({ expectedClass: 'vmmObjectNode' })
    if (vmmTag.kind === 'new') {
      reader.registerObject(vmmTag.objSlot, {})
      await reader.skip(8) // <II ver, flags>
    }
    const { node: modelNode, metaCount } = await parseSceneNode(reader, {
      isPoolEntry: true,
      expectedClass: 'cmModelNode',
    })
    if (!modelNode) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Null cmModelNode at pool index ${i}`,
      })
    }

    const { stlHint, reliefClass } = await advancePoolMetadataToReliefClass(reader, metaCount)
    let lzmaDesc: {
      streamOffset: number
      compressedLength: number
      uncompressedLength: number
      lzmaProps: Uint8Array
    }
    if (reliefClass === 'rlfModelRelief' || reliefClass === 'cmMeshModel') {
      const _u0 = await reader.readU32()
      void _u0
      lzmaDesc = await readPoolLzmaDescriptor(reader, i)
      const trailerBytes = reliefClass === 'cmMeshModel' ? 45 : 78
      await reader.skip(Math.min(trailerBytes, reader.remaining))
    } else if (reader.remaining >= 17) {
      const peek12 = await reader.peekBytes(12)
      const pv = new DataView(peek12.buffer, peek12.byteOffset, 12)
      const uncomp = pv.getUint32(4, true)
      const propsLen = pv.getUint32(8, true)
      if (uncomp <= MAX_LZMA_UNCOMPRESSED_BYTES && propsLen === 5) {
        await reader.readU32()
        lzmaDesc = await readPoolLzmaDescriptor(reader, i)
        await reader.skip(Math.min(45, reader.remaining))
      } else {
        lzmaDesc = {
          streamOffset: reader.offset,
          compressedLength: 0,
          uncompressedLength: 0,
          lzmaProps: new Uint8Array(5),
        }
        reader.markOpaqueSkipBoundary()
      }
    } else {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Truncated pool entry "${reliefClass}" at index ${i} in ${reader.streamName}`,
      })
    }
    const { streamOffset, compressedLength } = lzmaDesc

    // Verify exact post-trailer alignment with next pool entry or Part B header
    const alignWindowBytes = reliefClass === 'rlfModelRelief' || reliefClass === 'cmMeshModel' ? 512 : 1_048_576
    if (i + 1 < poolCount && reader.remaining >= 16) {
      const w = await reader.peekU16()
      const vmmCls = reader.getClassSlot('vmmObjectNode') ?? 1
      if (w !== (0x8000 | vmmCls) && w !== 0x7fff && w !== 0xffff) {
        const searchStart = Math.max(streamOffset + compressedLength, reader.offset - 64)
        const win = await reader.readSliceAt(searchStart, Math.min(alignWindowBytes, reader.byteLength - searchStart))
        const winView = new DataView(win.buffer, win.byteOffset, win.byteLength)
        let aligned = false
        for (let k = 0; k + 16 <= win.byteLength; k += 1) {
          const candVer = winView.getUint32(k + 12, true)
          if (winView.getUint16(k, true) === (0x8000 | vmmCls) && (candVer === 13 || candVer === 14)) {
            reader.seek(searchStart + k)
            aligned = true
            break
          }
        }
        if (!aligned && reliefClass !== 'rlfModelRelief' && reliefClass !== 'cmMeshModel') {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Could not locate next pool entry after unsupported class "${reliefClass}" in ${reader.streamName}`,
          })
        }
      }
    } else if (i + 1 === poolCount && sdVer >= 2 && reader.remaining >= 39) {
      const peek = await reader.peekBytes(39)
      if (findSubarray(peek.subarray(9), UT_UUID_MAGIC) !== 0) {
        const searchStart = Math.max(streamOffset + compressedLength, reader.offset - 64)
        const uuidPos = await reader.findPatternFrom(searchStart, UT_UUID_MAGIC, alignWindowBytes)
        if (uuidPos !== null && uuidPos >= searchStart + 9) {
          reader.seek(uuidPos - 9)
        } else if (reliefClass !== 'rlfModelRelief' && reliefClass !== 'cmMeshModel') {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Could not locate Part B header after unsupported pool class "${reliefClass}" in ${reader.streamName}`,
          })
        }
      }
    } else if (i + 1 === poolCount && sdVer === 1 && reader.remaining >= 24) {
      const searchStart = Math.max(streamOffset + compressedLength, reader.offset - 64)
      const vmmPos = await reader.findPatternFrom(searchStart, VMM_NEW_CLASS_MAGIC, alignWindowBytes)
      if (vmmPos !== null && vmmPos >= searchStart + 8) {
        reader.seek(vmmPos - 8)
      }
    }

    poolEntries.set(modelNode.guidHex, {
      modelGuidHex: modelNode.guidHex,
      name: modelNode.name || `Model ${i + 1}`,
      reliefClass,
      stlHint,
      ...lzmaDesc,
    })
  }

  // Part B: Per-sheet × per-side VectricModelManager scene graphs
  if (reader.remaining < 4) {
    return { poolEntries, sheetScenes }
  }
  reader.stage = 'partB-header'
  reader.beginPartBSceneSection()
  const isSingleSheetPartB = sdVer === 1
  const sheetCount = isSingleSheetPartB ? 1 : await reader.readU32()
  let sidePreambleLen = 0

  for (let s = 0; s < sheetCount; s += 1) {
    reader.stage = `scene/sheet[${s}/${sheetCount}]`
    let sheetUuid: string
    if (isSingleSheetPartB) {
      sheetUuid = defaultSheetUuid
    } else {
      await reader.skip(5) // <IB>
      sheetUuid = await reader.readUtUuid()
    }
    const sideCount = await reader.readU32()
    const sides: VectricSheetSideScene[] = []

    for (let sd = 0; sd < sideCount; sd += 1) {
      reader.stage = `scene/sheet[${s}]/side[${sd}]`
      let preambleSideUuid: string | null = null

      // Handle optional per-side preamble (e.g. `utUuid` before `VectricModelManager`)
      if (s === 0 && sd === 0) {
        if ((await reader.peekU16()) !== 0xffff) {
          const vmmMatch = await reader.findPatternFrom(reader.offset, VMM_NEW_CLASS_MAGIC, 512)
          if (vmmMatch !== null && vmmMatch >= reader.offset + 4) {
            const vmmTagStart = vmmMatch - 4
            sidePreambleLen = vmmTagStart - reader.offset
            const preBuf = await reader.readSliceAt(reader.offset, sidePreambleLen)
            const uPos = findSubarray(preBuf, UT_UUID_MAGIC)
            const decoded = decodeUuidFromBuffer(preBuf, uPos)
            if (decoded) preambleSideUuid = decoded.uuid
            reader.seek(vmmTagStart)
          }
        }
      } else if (sidePreambleLen > 0 && reader.remaining > sidePreambleLen) {
        const preBuf = await reader.readSliceAt(reader.offset, sidePreambleLen)
        const uPos = findSubarray(preBuf, UT_UUID_MAGIC)
        const decoded = decodeUuidFromBuffer(preBuf, uPos)
        if (decoded) preambleSideUuid = decoded.uuid
        await reader.skip(sidePreambleLen)
      }

      const { node: root } = await parseSceneNode(reader, {
        expectedClass: 'VectricModelManager',
      })

      const footerStart = reader.offset
      let footerEnd: number
      if (sd + 1 < sideCount) {
        const nextVmmOffset = await findNextVmmTagOffset(reader, footerStart)
        if (nextVmmOffset === null) {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Could not locate next side VectricModelManager on sheet #${s} in ModelObjects/ObjectData`,
          })
        }
        footerEnd = Math.max(footerStart, nextVmmOffset - sidePreambleLen)
      } else if (s + 1 < sheetCount) {
        const nextSheetUuidPos = await reader.findPatternFrom(footerStart + 5, UT_UUID_MAGIC, 4096)
        if (nextSheetUuidPos === null || nextSheetUuidPos < footerStart + 5) {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Could not locate sheet #${s + 1} header after side footer in ModelObjects/ObjectData`,
          })
        }
        footerEnd = nextSheetUuidPos - 5
      } else {
        footerEnd = reader.byteLength
      }

      const footerBytes = await reader.readSliceAt(footerStart, footerEnd - footerStart)
      const fallbackSideUuid = preambleSideUuid ?? (sd === 0 ? topSideUuid : (bottomSideUuid ?? `side-${sd}`))
      const { sideUuid, modelingPlaneZ } = extractSideFooterFields(footerBytes, fallbackSideUuid)
      if (footerEnd > footerStart) {
        reader.markOpaqueSkipBoundary()
      }
      reader.seek(footerEnd)
      reader.beginPartBSceneSection()

      const face: FlatFace =
        (bottomSideUuid && sideUuid === bottomSideUuid) || (!bottomSideUuid && sd === 1)
          ? 'bottom'
          : 'top'
      if (root) {
        sides.push({ face, sideUuid, modelingPlaneZ, root })
      }
    }

    sheetScenes.set(sheetUuid, { sheetUuid, sides })
  }

  return { poolEntries, sheetScenes }
}

function countSceneStats(node: VectricSceneNode): {
  instances: number
  hasNonAdditiveOrMirror: boolean
} {
  if (!node.visible) return { instances: 0, hasNonAdditiveOrMirror: false }
  let instances = node.className === 'cmInstanceNode' && node.refPoolGuidHex ? 1 : 0
  let hasNonAdditiveOrMirror =
    (node.className === 'cmInstanceNode' && (node.combineMode !== 'add' || node.tiltOn || node.fadeOn))
    || node.levelEffects.some((e) => e.kind === 'mirror')

  for (const child of node.children) {
    const sub = countSceneStats(child)
    instances += sub.instances
    if (sub.hasNonAdditiveOrMirror) hasNonAdditiveOrMirror = true
    if (sub.instances > 0 && child.combineMode !== 'add' && child.className === 'cmLevelNode') {
      // Notice: Vectric levels default to `cmode=3` (Merge High) between levels,
      // which differs from independent bounding meshes when footprints overlap!
      if (node.children.filter((c) => c.visible).length > 1) {
        hasNonAdditiveOrMirror = true
      }
    }
  }
  return { instances, hasNonAdditiveOrMirror }
}

function countEntityStatsForSheet(
  entities: readonly VectricCadEntity[],
  sheetUuid: string,
  bottomSideUuid: string | null,
): { vectors: number; tabs: number; hasBottomVectors: boolean } {
  let vectors = 0
  let tabs = 0
  let hasBottomVectors = false
  for (const ent of entities) {
    if (ent.sheetUuid !== sheetUuid) continue
    if (ent.kind === 'contour') {
      vectors += 1
      tabs += ent.tabs.length
      if (bottomSideUuid && ent.sideUuid === bottomSideUuid) hasBottomVectors = true
    } else {
      const sub = countEntityStatsForSheet(ent.children, sheetUuid, bottomSideUuid)
      vectors += sub.vectors
      tabs += sub.tabs
      if (sub.hasBottomVectors) hasBottomVectors = true
    }
  }
  return { vectors, tabs, hasBottomVectors }
}

function scaleMat3Translation(m: Mat3RowMajor, factor: number): Mat3RowMajor {
  if (factor === 1) return m
  return [m[0], m[1], m[2] * factor, m[3], m[4], m[5] * factor, m[6], m[7], m[8]]
}

function scaleCadEntityToInches(entity: VectricCadEntity, factor: number): void {
  if (factor === 1) return
  entity.mat3 = scaleMat3Translation(entity.mat3, factor)
  if (entity.kind === 'group') {
    for (const child of entity.children) {
      scaleCadEntityToInches(child, factor)
    }
    return
  }
  for (const span of entity.spans) {
    span.x0 *= factor
    span.y0 *= factor
    span.x1 *= factor
    span.y1 *= factor
    if (span.type === 'bezier') {
      span.c1x *= factor
      span.c1y *= factor
      span.c2x *= factor
      span.c2y *= factor
    }
  }
  for (const tab of entity.tabs) {
    if (!tab.isDefaultSizeInInches) {
      tab.length *= factor
      tab.thickness *= factor
    }
  }
}

function scaleSceneNodeToInches(node: VectricSceneNode, factor: number): void {
  if (factor === 1) return
  node.m1 = scaleMat3Translation(node.m1, factor)
  node.m2 = scaleMat3Translation(node.m2, factor)
  node.fBaseZ *= factor
  node.tx0 *= factor
  node.ty0 *= factor
  node.tx1 *= factor
  node.ty1 *= factor
  if (Number.isFinite(node.placedZMin) && Math.abs(node.placedZMin) < 1e6) {
    node.placedZMin *= factor
  }
  if (Number.isFinite(node.placedZMax) && Math.abs(node.placedZMax) < 1e6) {
    node.placedZMax *= factor
  }
  for (const child of node.children) {
    scaleSceneNodeToInches(child, factor)
  }
}

interface MaterialSizeInfo {
  units: Units
  x0: number
  y0: number
  x1: number
  y1: number
  thickness: number
  bottomFlipAxis: 'x' | 'y'
}

function parseMaterialSizeStream(bytes: Uint8Array): MaterialSizeInfo | null {
  if (bytes.byteLength < 5) return null
  const units: Units = bytes[4] === 1 ? 'mm' : 'inch'
  if (bytes.byteLength < 54) {
    return { units, x0: 0, y0: 0, x1: 10, y1: 10, thickness: 1, bottomFlipAxis: 'x' }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const x0 = view.getFloat64(6, true)
  const y0 = view.getFloat64(14, true)
  const z0 = view.getFloat64(22, true)
  const x1 = view.getFloat64(30, true)
  const y1 = view.getFloat64(38, true)
  const z1 = view.getFloat64(46, true)
  const bottomFlipAxis: 'x' | 'y' =
    bytes.byteLength >= 70 && view.getUint32(0x42, true) === 1 ? 'y' : 'x'
  return {
    units,
    x0: Number.isFinite(x0) ? x0 : 0,
    y0: Number.isFinite(y0) ? y0 : 0,
    x1: Number.isFinite(x1) && x1 > x0 ? x1 : 10,
    y1: Number.isFinite(y1) && y1 > y0 ? y1 : 10,
    thickness: Math.max(0.001, Number.isFinite(z1 - z0) ? Math.abs(z1 - z0) : 1),
    bottomFlipAxis,
  }
}

/**
 * Parse the metadata, 2D vectors, sheets, and 3D scene-graph structure of a
 * `.crv3d` archive while leaving `Toolpaths/ToolpathData` untouched and
 * skipping compressed LZMA relief payloads in `ModelObjects/ObjectData`.
 *
 * All returned sheet bounds, 2D vectors, tabs, and 3D scene-node transforms
 * are normalized into canonical inches so downstream consumers stay unit-safe.
 */
export async function parseCrv3dArchive(
  cfb: CfbArchive,
  options?: { skip2d?: { sheet: VectricCadSheet } },
): Promise<Crv3dDocumentData> {
  const versionEntry = cfb.getStreamInfo('VersionData/Version')
  const { productName, versionLabel } = versionEntry
    ? parseVersionStream(await cfb.readStream('VersionData/Version'))
    : { productName: 'Aspire', versionLabel: '12.010' }

  const materialSizeInfo = cfb.getStreamInfo('VectorData/MaterialSize')
    ? parseMaterialSizeStream(await cfb.readStream('VectorData/MaterialSize'))
    : null
  const materialSizeUnits = materialSizeInfo?.units ?? null

  let previewDataUrl: string | null = null
  if (!options?.skip2d) {
    if (cfb.getStreamInfo('PreviewData/Preview3D_PNG')) {
      const png = await cfb.readStream('PreviewData/Preview3D_PNG')
      if (png.byteLength > 0) previewDataUrl = bytesToBase64DataUrl(png, 'image/png')
    } else if (cfb.getStreamInfo('PreviewData/Preview2D_GIF')) {
      const gif = await cfb.readStream('PreviewData/Preview2D_GIF')
      if (gif.byteLength > 0) previewDataUrl = bytesToBase64DataUrl(gif, 'image/gif')
    }
  }

  const sidesInfo = cfb.getStreamInfo('SideData/Sides')
    ? await parseSidesStream(await cfb.readStream('SideData/Sides'))
    : { topUuid: '00000000-0000-0000-0000-000000000001', bottomUuid: null }

  let vecData: { layers: VectricCadLayer[]; sheets: VectricCadSheet[]; activeSheetUuid: string }
  if (options?.skip2d) {
    vecData = {
      layers: [],
      sheets: [options.skip2d.sheet],
      activeSheetUuid: options.skip2d.sheet.sheetUuid,
    }
  } else {
    if (!cfb.getStreamInfo('VectorData/2dDataV2')) {
      throw new VectricImportError({
        code: 'invalid-container',
        detail: 'MS-CFB archive does not contain a Vectric "VectorData/2dDataV2" stream',
      })
    }
    vecData = await parse2dDataV2Stream(
      cfb.createStreamSliceSource('VectorData/2dDataV2'),
      materialSizeInfo,
      sidesInfo.topUuid,
    )
    if (vecData.sheets.length === 0) {
      throw new VectricImportError({
        code: 'no-geometry',
        detail: 'Vectric project contains no sheets in VectorData/2dDataV2',
      })
    }
  }

  const activeSheetUuid = vecData.activeSheetUuid || vecData.sheets[0].sheetUuid
  const activeSheet = vecData.sheets.find((s) => s.sheetUuid === activeSheetUuid) ?? vecData.sheets[0]
  const docSourceUnits: Units = materialSizeUnits ?? activeSheet.sourceUnits
  const sheetUnitsByUuid = new Map<string, Units>(
    vecData.sheets.map((s) => [s.sheetUuid, s.sourceUnits]),
  )

  for (const layer of vecData.layers) {
    for (const entity of layer.entities) {
      const units = sheetUnitsByUuid.get(entity.sheetUuid) ?? docSourceUnits
      if (units === 'mm') {
        scaleCadEntityToInches(entity, 1 / 25.4)
      }
    }
  }

  const objData = cfb.getStreamInfo('ModelObjects/ObjectData')
    ? await parseObjectDataStream(
        cfb.createStreamSliceSource('ModelObjects/ObjectData'),
        sidesInfo.topUuid,
        sidesInfo.bottomUuid,
        activeSheetUuid,
      )
    : { poolEntries: new Map<string, VectricPoolEntryDescriptor>(), sheetScenes: new Map<string, VectricSheetScene>() }

  for (const [sheetUuid, scene] of objData.sheetScenes.entries()) {
    const units = sheetUnitsByUuid.get(sheetUuid) ?? docSourceUnits
    if (units === 'mm') {
      const factor = 1 / 25.4
      for (const side of scene.sides) {
        side.modelingPlaneZ *= factor
        scaleSceneNodeToInches(side.root, factor)
      }
    }
  }

  const skippedToolpathBytes = cfb.listStreams()
    .filter((s) => s.path.startsWith('Toolpaths/'))
    .reduce((sum, s) => sum + s.size, 0)

  return {
    productName,
    versionLabel,
    sourceUnits: docSourceUnits,
    previewDataUrl,
    topSideUuid: sidesInfo.topUuid,
    bottomSideUuid: sidesInfo.bottomUuid,
    layers: vecData.layers,
    sheets: vecData.sheets,
    activeSheetUuid,
    poolEntries: objData.poolEntries,
    sheetScenes: objData.sheetScenes,
    skippedToolpathBytes,
  }
}

export function summarizeCrv3dDocument(doc: Crv3dDocumentData): Crv3dInspection {
  const sheets: Crv3dSheetSummary[] = doc.sheets.map((sheet) => {
    let vectorCount = 0
    let tabCount = 0
    let hasBottomVectors = false
    const layerNames: string[] = []

    for (const layer of doc.layers) {
      const stats = countEntityStatsForSheet(layer.entities, sheet.sheetUuid, doc.bottomSideUuid)
      if (stats.vectors > 0) {
        vectorCount += stats.vectors
        tabCount += stats.tabs
        layerNames.push(layer.name)
        if (stats.hasBottomVectors) hasBottomVectors = true
      }
    }

    const scene = doc.sheetScenes.get(sheet.sheetUuid)
    let topComponentCount = 0
    let bottomComponentCount = 0
    let hasNonAdditiveOrMirrorReliefs = false
    for (const side of scene?.sides ?? []) {
      const stats = countSceneStats(side.root)
      if (side.face === 'bottom') bottomComponentCount += stats.instances
      else topComponentCount += stats.instances
      if (stats.hasNonAdditiveOrMirror) hasNonAdditiveOrMirrorReliefs = true
    }

    return {
      sheetUuid: sheet.sheetUuid,
      name: sheet.name,
      sourceUnits: sheet.sourceUnits,
      widthIn: Math.max(0.001, sheet.x1 - sheet.x0),
      heightIn: Math.max(0.001, sheet.y1 - sheet.y0),
      thicknessIn: sheet.thickness,
      isRotary: Boolean(sheet.rotary?.isRotary),
      rotaryAxis: sheet.rotary?.axis ?? null,
      vectorCount,
      tabCount,
      layerNames,
      topComponentCount,
      bottomComponentCount,
      hasBottomContent: hasBottomVectors || bottomComponentCount > 0,
      hasNonAdditiveOrMirrorReliefs,
    }
  })

  return {
    productName: doc.productName,
    versionLabel: doc.versionLabel,
    sourceUnits: doc.sourceUnits,
    previewDataUrl: doc.previewDataUrl,
    sheets,
    activeSheetUuid: doc.activeSheetUuid,
    totalLayers: doc.layers.length,
    totalPoolModels: doc.poolEntries.size,
    skippedToolpathBytes: doc.skippedToolpathBytes,
  }
}
