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
 * Stateful Microsoft MFC `CArchive` binary deserializer (over both in-memory
 * `Uint8Array` buffers and async sector-sliced `ByteSliceSource` streams) plus
 * a symmetric `CArchiveWriter` for unit-test and browser fixture synthesis.
 *
 * Implements MFC's 1-based unified `m_pLoadArray` indexing both `CRuntimeClass`
 * definitions and `CObject*` instances, including immediate pre-registration of
 * `objects[objSlot]` before recursing into cyclic `m_pParent` pointers.
 */

import type { ByteSliceSource } from './cfb'
import { VectricImportError } from './errors'

export type CArchiveTagResult<T = unknown> =
  | { kind: 'null' }
  | { kind: 'new'; className: string; objSlot: number }
  | { kind: 'ref'; className: string; objSlot: number; value: T | undefined }

type LoadSlotEntry =
  | { kind: 'null' }
  | { kind: 'skipped' }
  | { kind: 'class'; className: string }
  | { kind: 'obj'; className: string; value: unknown; initialSlot: number }

export interface ReadObjectTagOptions {
  /** Expected exact MFC class name (e.g. `vcCadLayer`, `vcCadSheet`, `vmmObjectNode`). */
  expectedClass?: string
  /** Fallback dynamic class placeholder when skipping prior opaque blocks hid a `0xFFFF` registration. */
  fallbackClassPrefix?: string
  /** Current in-progress `objSlot` that cannot legally be its own cyclic `m_pParent`. */
  disallowSelfRefSlot?: number
}

const asciiDecoder = new TextDecoder('ascii')
const utf16Decoder = new TextDecoder('utf-16le')

/**
 * Async buffered cursor over a `ByteSliceSource` (e.g. `ModelObjects/ObjectData`
 * or `VectorData/2dDataV2` inside an MS-CFB archive). Reads 64 KiB windows on
 * demand, supports zero-I/O `skip(byteCount)` over multi-megabyte LZMA/preview
 * blocks, and re-synchronizes MFC `m_pLoadArray` slots across opaque skips.
 */
export class AsyncArchiveReader {
  private readonly source: ByteSliceSource
  readonly streamName: string
  stage = 'header'
  private pos = 0
  private windowBuf: Uint8Array = new Uint8Array(0)
  private windowStart = 0
  private readonly windowSize: number
  private readonly loadArray: LoadSlotEntry[] = [{ kind: 'null' }]
  private readonly classSlotByName = new Map<string, number>()
  private lastOpaqueSkipSlot: number | null = null
  private latestOpaqueSkipSlot: number | null = null
  private partBStartSlot: number | null = null
  private partBSpliced = false

  constructor(source: ByteSliceSource, windowSize = 65536, streamName = 'CArchive') {
    this.source = source
    this.windowSize = windowSize
    this.streamName = streamName
  }

  get offset(): number {
    return this.pos
  }

  get byteLength(): number {
    return this.source.byteLength
  }

  get remaining(): number {
    return this.source.byteLength - this.pos
  }

  get slotCount(): number {
    return this.loadArray.length
  }

  private ctx(atOffset = this.pos): string {
    return `${this.streamName}@0x${atOffset.toString(16)} [${this.stage}]`
  }

  getClassSlot(className: string): number | undefined {
    return this.classSlotByName.get(className)
  }

  /**
   * Mark that an opaque variable-length sub-record (`vcCadModelPreview`,
   * `mcMaterialSideData`, `utParameterList`, `CreateShape`, etc.) was skipped
   * by anchor, so subsequent `0x8000 | classIdx` tags can splice any internal
   * `CObject` slots that MFC allocated inside the skipped range.
   */
  markOpaqueSkipBoundary(): void {
    if (this.lastOpaqueSkipSlot === null) {
      this.lastOpaqueSkipSlot = this.loadArray.length
    }
    this.latestOpaqueSkipSlot = this.loadArray.length
  }

  /**
   * Mark the start of `ModelObjects/ObjectData` Part B scene graphs so if Part A
   * metadata (`CreateShape` / `ModelImport`) allocated internal `CObject` slots,
   * the first cyclic `OB_REF` or repeated class tag in Part B splices the exact
   * slot delta into `loadArray`.
   */
  beginPartBSceneSection(): void {
    this.partBStartSlot = this.loadArray.length
    this.partBSpliced = false
  }

  private spliceSkippedSlots(atSlot: number, count: number): void {
    if (count <= 0) return
    const padding: LoadSlotEntry[] = new Array<LoadSlotEntry>(count).fill({ kind: 'skipped' })
    this.loadArray.splice(atSlot, 0, ...padding)
    for (const [name, slot] of this.classSlotByName.entries()) {
      if (slot >= atSlot) {
        this.classSlotByName.set(name, slot + count)
      }
    }
    if (this.lastOpaqueSkipSlot !== null && this.lastOpaqueSkipSlot > atSlot) {
      this.lastOpaqueSkipSlot += count
    }
    if (this.latestOpaqueSkipSlot !== null && this.latestOpaqueSkipSlot >= atSlot) {
      this.latestOpaqueSkipSlot += count
    }
    if (this.partBStartSlot !== null && this.partBStartSlot >= atSlot) {
      this.partBStartSlot += count
    }
  }

  registerObject(objSlot: number, value: unknown): void {
    const direct = this.loadArray[objSlot]
    if (direct && direct.kind === 'obj' && direct.initialSlot === objSlot) {
      direct.value = value
      return
    }
    for (let i = objSlot; i < this.loadArray.length; i += 1) {
      const candidate = this.loadArray[i]
      if (candidate && candidate.kind === 'obj' && candidate.initialSlot === objSlot) {
        candidate.value = value
        return
      }
    }
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Invalid CArchive object registration at slot ${objSlot} (${this.ctx()})`,
    })
  }

  getRegisteredObject<T = unknown>(objSlot: number): T | undefined {
    const direct = this.loadArray[objSlot]
    if (direct && direct.kind === 'obj' && direct.initialSlot === objSlot) {
      return direct.value as T | undefined
    }
    for (let i = objSlot; i < this.loadArray.length; i += 1) {
      const candidate = this.loadArray[i]
      if (candidate && candidate.kind === 'obj' && candidate.initialSlot === objSlot) {
        return candidate.value as T | undefined
      }
    }
    return undefined
  }

  seek(nextOffset: number): void {
    if (nextOffset < 0 || nextOffset > this.source.byteLength) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `CArchive seek(${nextOffset}) exceeds stream size ${this.source.byteLength} (${this.ctx()})`,
      })
    }
    this.pos = nextOffset
  }

  async skip(length: number): Promise<void> {
    if (length < 0 || this.pos + length > this.source.byteLength) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `CArchive skip(${length}) exceeds stream size ${this.source.byteLength} (${this.ctx()})`,
      })
    }
    this.pos += length
  }

  private async ensureBytes(length: number): Promise<DataView> {
    if (this.pos + length > this.source.byteLength) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Unexpected EOF (+${length} > ${this.source.byteLength}) at ${this.ctx()}`,
      })
    }
    const winEnd = this.windowStart + this.windowBuf.byteLength
    if (this.pos < this.windowStart || this.pos + length > winEnd) {
      const fetchLen = Math.min(
        Math.max(this.windowSize, length),
        this.source.byteLength - this.pos,
      )
      this.windowBuf = await this.source.readSlice(this.pos, fetchLen)
      this.windowStart = this.pos
    }
    const localOffset = this.pos - this.windowStart
    return new DataView(this.windowBuf.buffer, this.windowBuf.byteOffset + localOffset, length)
  }

  async readSliceAt(offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0)
    if (offset < 0 || offset + length > this.source.byteLength) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Out-of-range slice [${offset}..${offset + length}] at ${this.ctx(offset)}`,
      })
    }
    const winEnd = this.windowStart + this.windowBuf.byteLength
    if (offset >= this.windowStart && offset + length <= winEnd) {
      const local = offset - this.windowStart
      return this.windowBuf.slice(local, local + length)
    }
    const raw = await this.source.readSlice(offset, length)
    return raw.slice()
  }

  /**
   * Stream forward in 64 KiB windows from `startOffset` to find the first exact
   * occurrence of `pattern` without buffering multi-megabyte streams in RAM.
   */
  async findPatternFrom(
    startOffset: number,
    pattern: Uint8Array,
    maxScanBytes = this.source.byteLength - startOffset,
  ): Promise<number | null> {
    if (pattern.byteLength === 0) return startOffset
    const endLimit = Math.min(this.source.byteLength, startOffset + Math.max(0, maxScanBytes))
    if (endLimit - startOffset < pattern.byteLength) return null

    const chunkStep = Math.max(
      this.windowSize,
      pattern.byteLength * 4,
      Math.min(1_048_576, endLimit - startOffset),
    )
    const overlap = pattern.byteLength - 1
    let cursor = startOffset
    const firstByte = pattern[0]

    while (cursor + pattern.byteLength <= endLimit) {
      const take = Math.min(chunkStep, endLimit - cursor)
      const chunk = await this.source.readSlice(cursor, take)
      const limit = chunk.byteLength - pattern.byteLength
      for (let i = 0; i <= limit; i += 1) {
        if (chunk[i] !== firstByte) continue
        let match = true
        for (let j = 1; j < pattern.byteLength; j += 1) {
          if (chunk[i + j] !== pattern[j]) {
            match = false
            break
          }
        }
        if (match) return cursor + i
      }
      if (cursor + take >= endLimit) break
      cursor += take - overlap
    }
    return null
  }

  async findLastPatternBefore(
    endOffset: number,
    pattern: Uint8Array,
    lookbackBytes = 4096,
  ): Promise<number | null> {
    const clampedEnd = Math.min(this.source.byteLength, endOffset)
    const start = Math.max(0, clampedEnd - lookbackBytes)
    if (clampedEnd - start < pattern.byteLength) return null
    const buf = await this.source.readSlice(start, clampedEnd - start)
    for (let i = buf.byteLength - pattern.byteLength; i >= 0; i -= 1) {
      let match = true
      for (let j = 0; j < pattern.byteLength; j += 1) {
        if (buf[i + j] !== pattern[j]) {
          match = false
          break
        }
      }
      if (match) return start + i
    }
    return null
  }

  async peekBytes(length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0)
    const view = await this.ensureBytes(length)
    return new Uint8Array(view.buffer, view.byteOffset, length)
  }

  async peekU8(): Promise<number> {
    const view = await this.ensureBytes(1)
    return view.getUint8(0)
  }

  async peekU16(): Promise<number> {
    const view = await this.ensureBytes(2)
    return view.getUint16(0, true)
  }

  async peekU32(): Promise<number> {
    const view = await this.ensureBytes(4)
    return view.getUint32(0, true)
  }

  async readBytes(length: number): Promise<Uint8Array> {
    if (length === 0) return new Uint8Array(0)
    const view = await this.ensureBytes(length)
    const copy = new Uint8Array(length)
    copy.set(new Uint8Array(view.buffer, view.byteOffset, length))
    this.pos += length
    return copy
  }

  async readU8(): Promise<number> {
    const view = await this.ensureBytes(1)
    this.pos += 1
    return view.getUint8(0)
  }

  async readU16(): Promise<number> {
    const view = await this.ensureBytes(2)
    this.pos += 2
    return view.getUint16(0, true)
  }

  async readI16(): Promise<number> {
    const view = await this.ensureBytes(2)
    this.pos += 2
    return view.getInt16(0, true)
  }

  async readU32(): Promise<number> {
    const view = await this.ensureBytes(4)
    this.pos += 4
    return view.getUint32(0, true)
  }

  async readI32(): Promise<number> {
    const view = await this.ensureBytes(4)
    this.pos += 4
    return view.getInt32(0, true)
  }

  async readF32(): Promise<number> {
    const view = await this.ensureBytes(4)
    this.pos += 4
    return view.getFloat32(0, true)
  }

  async readF64(): Promise<number> {
    const view = await this.ensureBytes(8)
    this.pos += 8
    return view.getFloat64(0, true)
  }

  async readF64Array(count: number): Promise<number[]> {
    const view = await this.ensureBytes(count * 8)
    const out = new Array<number>(count)
    for (let i = 0; i < count; i += 1) {
      out[i] = view.getFloat64(i * 8, true)
    }
    this.pos += count * 8
    return out
  }

  async readGuidHex(): Promise<string> {
    const bytes = await this.readBytes(16)
    let out = ''
    for (let i = 0; i < 16; i += 1) {
      out += bytes[i].toString(16).padStart(2, '0')
    }
    return out
  }

  async readLengthPrefixedAscii(): Promise<string> {
    const at = this.pos
    const len = await this.readU32()
    if (len > 4096) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Unreasonable ASCII identifier length ${len} at ${this.ctx(at)}`,
      })
    }
    const bytes = await this.readBytes(len)
    return asciiDecoder.decode(bytes)
  }

  async readVectricVersion(): Promise<number> {
    const at = this.pos
    const tag = await this.readLengthPrefixedAscii()
    if (tag !== 'Vectric__Version') {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Expected "Vectric__Version", found "${tag}" at ${this.ctx(at)}`,
      })
    }
    return this.readU32()
  }

  async readUtUuid(): Promise<string> {
    const at = this.pos
    // Handle optional 5-byte polymorphic wrapper (`<u32=1><u8=0>`) preceding `<u32=6>"utUuid"`
    if (this.remaining >= 9) {
      const pre = await this.peekBytes(9)
      const preView = new DataView(pre.buffer, pre.byteOffset, 9)
      if (preView.getUint32(0, true) === 1 && pre[4] === 0 && preView.getUint32(5, true) === 6) {
        await this.skip(5)
      }
    }
    const tag = await this.readLengthPrefixedAscii()
    if (tag === 'utUuid') {
      await this.readVectricVersion()
    } else if (tag === 'Vectric__Version') {
      await this.readU32()
    } else {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Expected "utUuid" or "Vectric__Version", found "${tag}" at ${this.ctx(at)}`,
      })
    }
    const uuidStr = await this.readLengthPrefixedAscii()
    return uuidStr.trim().toLowerCase()
  }

  async readCStringW(): Promise<string> {
    const first = await this.readU8()
    // Standard MFC Unicode CStringW marker: FF FE FF
    if (first === 0xff) {
      const b1 = await this.readU8()
      const b2 = await this.readU8()
      if (b1 === 0xfe && b2 === 0xff) {
        let charLen = await this.readU8()
        if (charLen === 0xff) {
          charLen = await this.readU16()
          if (charLen === 0xffff) {
            charLen = await this.readU32()
          }
        }
        const bytes = await this.readBytes(charLen * 2)
        return utf16Decoder.decode(bytes).replace(/\0+$/g, '')
      }
      // Rare 16-bit ANSI CString >= 255 chars fallback
      const ansiLen = b1 | (b2 << 8)
      const bytes = await this.readBytes(ansiLen)
      return asciiDecoder.decode(bytes).replace(/\0+$/g, '')
    }
    // Short ANSI CString fallback
    const bytes = await this.readBytes(first)
    return asciiDecoder.decode(bytes).replace(/\0+$/g, '')
  }

  private resolveClassSlot(classIdx: number, options?: ReadObjectTagOptions): string | null {
    const existing = this.loadArray[classIdx]
    if (existing && existing.kind === 'class') {
      return existing.className
    }

    // 0. If `classIdx` already lies inside a spliced `{ kind: 'skipped' }` region
    //    (e.g. `vdContour` or `vcCadContour` first registered inside a skipped preview),
    //    promote that skipped slot directly to the expected or synthetic class.
    if (existing && existing.kind === 'skipped') {
      const name = options?.expectedClass
        ?? (options?.fallbackClassPrefix ? `${options.fallbackClassPrefix}#${classIdx}` : null)
      if (name) {
        this.loadArray[classIdx] = { kind: 'class', className: name }
        if (!this.classSlotByName.has(name)) {
          this.classSlotByName.set(name, classIdx)
        }
        return name
      }
    }

    const advanceSkipTrackingAfterSplice = (resolvedClassSlot: number): void => {
      if (this.latestOpaqueSkipSlot !== null && this.latestOpaqueSkipSlot > resolvedClassSlot + 1) {
        this.lastOpaqueSkipSlot = this.latestOpaqueSkipSlot
      } else {
        this.lastOpaqueSkipSlot = null
        this.latestOpaqueSkipSlot = null
      }
    }

    const materializeSkippedClassSlot = (className: string): string => {
      if (this.lastOpaqueSkipSlot !== null && classIdx < this.loadArray.length) {
        const minSkipped = classIdx + 2 - this.lastOpaqueSkipSlot
        this.spliceSkippedSlots(this.lastOpaqueSkipSlot, minSkipped)
        this.loadArray[classIdx] = { kind: 'class', className }
        this.lastOpaqueSkipSlot = classIdx + 2
        if (this.latestOpaqueSkipSlot !== null && this.latestOpaqueSkipSlot < classIdx + 2) {
          this.latestOpaqueSkipSlot = classIdx + 2
        }
      } else {
        while (this.loadArray.length < classIdx + 2) {
          this.loadArray.push({ kind: 'skipped' })
        }
        this.loadArray[classIdx] = { kind: 'class', className }
        if (this.lastOpaqueSkipSlot !== null && this.lastOpaqueSkipSlot < classIdx + 2) {
          this.lastOpaqueSkipSlot = classIdx + 2
        }
        if (this.latestOpaqueSkipSlot !== null && this.latestOpaqueSkipSlot < classIdx + 2) {
          this.latestOpaqueSkipSlot = classIdx + 2
        }
      }
      if (!this.classSlotByName.has(className)) {
        this.classSlotByName.set(className, classIdx)
      }
      return className
    }

    // 1. If caller knows the expected class name (e.g. `vcCadSheet`, `vcCadLayer`,
    //    `VectricModelManager`, `vdContour`) and an earlier opaque skip shifted `m_pLoadArray`:
    if (options?.expectedClass) {
      const recordedSlot = this.classSlotByName.get(options.expectedClass)
      if (
        recordedSlot !== undefined
        && recordedSlot < classIdx
        && (this.lastOpaqueSkipSlot !== null || this.partBStartSlot !== null)
      ) {
        const anchor = this.partBStartSlot !== null && recordedSlot >= this.partBStartSlot
          ? this.partBStartSlot
          : this.lastOpaqueSkipSlot !== null && this.lastOpaqueSkipSlot <= recordedSlot
            ? this.lastOpaqueSkipSlot
            : recordedSlot
        this.spliceSkippedSlots(anchor, classIdx - recordedSlot)
        if (this.partBStartSlot !== null && anchor === this.partBStartSlot) {
          this.partBSpliced = true
        }
        advanceSkipTrackingAfterSplice(classIdx)
        const after = this.loadArray[classIdx]
        if (after && after.kind === 'class') return after.className
      }
      if (this.lastOpaqueSkipSlot !== null && classIdx >= this.lastOpaqueSkipSlot) {
        return materializeSkippedClassSlot(options.expectedClass)
      }
    }

    // 2. If exactly one new class was registered since the last opaque skip boundary,
    //    its shifted `classIdx` uniquely determines the skipped slot count.
    if (this.lastOpaqueSkipSlot !== null && classIdx >= this.lastOpaqueSkipSlot) {
      const candidates: Array<{ slot: number; className: string }> = []
      for (let s = this.lastOpaqueSkipSlot; s < this.loadArray.length && s < classIdx; s += 1) {
        const item = this.loadArray[s]
        if (item && item.kind === 'class') {
          candidates.push({ slot: s, className: item.className })
        }
      }
      if (candidates.length === 1) {
        const only = candidates[0]
        this.spliceSkippedSlots(this.lastOpaqueSkipSlot, classIdx - only.slot)
        advanceSkipTrackingAfterSplice(classIdx)
        return only.className
      }
      if (options?.fallbackClassPrefix) {
        return materializeSkippedClassSlot(`${options.fallbackClassPrefix}#${classIdx}`)
      }
    }

    return null
  }

  private resolveObjectRefSlot<T>(obSlot: number, options?: ReadObjectTagOptions): CArchiveTagResult<T> | null {
    // Check Part B initial cyclic `m_pParent` / `m_children` shift if Part A had opaque metadata objects
    if (
      this.partBStartSlot !== null
      && !this.partBSpliced
      && this.lastOpaqueSkipSlot !== null
      && obSlot >= this.partBStartSlot
    ) {
      const direct = this.loadArray[obSlot]
      const isInvalidOrMismatch =
        !direct
        || direct.kind !== 'obj'
        || (options?.disallowSelfRefSlot !== undefined && obSlot === options.disallowSelfRefSlot)
        || (options?.expectedClass !== undefined && direct.className !== options.expectedClass)

      if (isInvalidOrMismatch) {
        let matchedSlot: number | null = null
        if (options?.expectedClass) {
          for (let s = this.partBStartSlot; s < this.loadArray.length && s < obSlot; s += 1) {
            const item = this.loadArray[s]
            if (
              item
              && item.kind === 'obj'
              && item.className === options.expectedClass
              && s !== options?.disallowSelfRefSlot
            ) {
              matchedSlot = s
              break
            }
          }
        }
        if (matchedSlot === null) {
          for (let s = this.partBStartSlot; s < this.loadArray.length && s < obSlot; s += 1) {
            const item = this.loadArray[s]
            if (item && item.kind === 'obj' && s !== options?.disallowSelfRefSlot) {
              matchedSlot = s
              break
            }
          }
        }
        if (matchedSlot !== null) {
          this.spliceSkippedSlots(this.partBStartSlot, obSlot - matchedSlot)
          this.partBSpliced = true
        }
      } else {
        this.partBSpliced = true
      }
    }

    const existing = this.loadArray[obSlot]
    if (!existing || existing.kind !== 'obj') {
      return null
    }
    return { kind: 'ref', className: existing.className, objSlot: obSlot, value: existing.value as T | undefined }
  }

  async readObjectTag<T = unknown>(options?: ReadObjectTagOptions): Promise<CArchiveTagResult<T>> {
    const tagOffset = this.pos
    const obTag = await this.readU16()
    if (obTag === 0x0000) {
      return { kind: 'null' }
    }

    if (obTag === 0xffff) {
      const _schema = await this.readU16()
      void _schema
      const nameLen = await this.readU16()
      if (nameLen === 0 || nameLen > 256) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `Invalid CArchive class name length ${nameLen} at ${this.ctx(tagOffset)}`,
        })
      }
      const nameBytes = await this.readBytes(nameLen)
      const className = asciiDecoder.decode(nameBytes)
      const classSlot = this.loadArray.length
      this.loadArray.push({ kind: 'class', className })
      if (!this.classSlotByName.has(className)) {
        this.classSlotByName.set(className, classSlot)
      }
      const objSlot = this.loadArray.length
      this.loadArray.push({ kind: 'obj', className, value: undefined, initialSlot: objSlot })
      return { kind: 'new', className, objSlot }
    }

    if (obTag === 0x7fff) {
      const dw = await this.readU32()
      if ((dw & 0x80000000) !== 0) {
        const classIdx = dw & 0x7fffffff
        const className = this.resolveClassSlot(classIdx, options)
        if (!className) {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Big CArchive class tag ${classIdx} does not name a registered class at ${this.ctx(tagOffset)}`,
          })
        }
        const objSlot = this.loadArray.length
        this.loadArray.push({ kind: 'obj', className, value: undefined, initialSlot: objSlot })
        return { kind: 'new', className, objSlot }
      }
      const refResult = this.resolveObjectRefSlot<T>(dw, options)
      if (!refResult) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `Big CArchive object reference ${dw} does not name a registered object at ${this.ctx(tagOffset)}`,
        })
      }
      return refResult
    }

    if ((obTag & 0x8000) !== 0) {
      const classIdx = obTag & 0x7fff
      const className = this.resolveClassSlot(classIdx, options)
      if (!className) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `CArchive class tag ${classIdx} does not name a registered class at ${this.ctx(tagOffset)}`,
        })
      }
      const objSlot = this.loadArray.length
      this.loadArray.push({ kind: 'obj', className, value: undefined, initialSlot: objSlot })
      return { kind: 'new', className, objSlot }
    }

    const refResult = this.resolveObjectRefSlot<T>(obTag, options)
    if (!refResult) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `CArchive back-reference ${obTag} (0x${obTag.toString(16)}) does not name a registered object at ${this.ctx(tagOffset)}`,
      })
    }
    return refResult
  }
}

/**
 * Symmetric MFC `CArchive` binary builder for deterministic unit tests and
 * browser `.crv3d` fixture synthesis. Tracks class slots and object slots in
 * the exact same 1-based unified `m_pLoadArray` as MFC `CArchive::WriteObject`.
 */
export class CArchiveWriter {
  private buf = new Uint8Array(4096)
  private len = 0
  private nextSlot = 1
  private readonly classSlots = new Map<string, number>()

  private ensureCapacity(extra: number): void {
    if (this.len + extra <= this.buf.byteLength) return
    let nextCap = this.buf.byteLength * 2
    while (nextCap < this.len + extra) nextCap *= 2
    const next = new Uint8Array(nextCap)
    next.set(this.buf.subarray(0, this.len))
    this.buf = next
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len)
  }

  get offset(): number {
    return this.len
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensureCapacity(bytes.byteLength)
    this.buf.set(bytes, this.len)
    this.len += bytes.byteLength
  }

  writeZeroes(count: number): void {
    this.ensureCapacity(count)
    this.buf.fill(0, this.len, this.len + count)
    this.len += count
  }

  writeU8(v: number): void {
    this.ensureCapacity(1)
    this.buf[this.len] = v & 0xff
    this.len += 1
  }

  writeU16(v: number): void {
    this.ensureCapacity(2)
    new DataView(this.buf.buffer, this.len, 2).setUint16(0, v, true)
    this.len += 2
  }

  writeI16(v: number): void {
    this.ensureCapacity(2)
    new DataView(this.buf.buffer, this.len, 2).setInt16(0, v, true)
    this.len += 2
  }

  writeU32(v: number): void {
    this.ensureCapacity(4)
    new DataView(this.buf.buffer, this.len, 4).setUint32(0, v >>> 0, true)
    this.len += 4
  }

  writeI32(v: number): void {
    this.ensureCapacity(4)
    new DataView(this.buf.buffer, this.len, 4).setInt32(0, v, true)
    this.len += 4
  }

  writeF32(v: number): void {
    this.ensureCapacity(4)
    new DataView(this.buf.buffer, this.len, 4).setFloat32(0, v, true)
    this.len += 4
  }

  writeF64(v: number): void {
    this.ensureCapacity(8)
    new DataView(this.buf.buffer, this.len, 8).setFloat64(0, v, true)
    this.len += 8
  }

  writeF64Array(values: readonly number[]): void {
    for (const v of values) this.writeF64(v)
  }

  writeGuidHex(hex: string): void {
    const clean = hex.replace(/[^0-9a-fA-F]/g, '').padEnd(32, '0').slice(0, 32)
    const bytes = new Uint8Array(16)
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
    }
    this.writeBytes(bytes)
  }

  writeLengthPrefixedAscii(text: string): void {
    this.writeU32(text.length)
    this.ensureCapacity(text.length)
    for (let i = 0; i < text.length; i += 1) {
      this.buf[this.len + i] = text.charCodeAt(i) & 0x7f
    }
    this.len += text.length
  }

  writeVectricVersion(version: number): void {
    this.writeLengthPrefixedAscii('Vectric__Version')
    this.writeU32(version)
  }

  writeUtUuid(uuid: string): void {
    const formatted = uuid.trim().toLowerCase()
    this.writeLengthPrefixedAscii('utUuid')
    this.writeVectricVersion(1)
    this.writeLengthPrefixedAscii(formatted)
  }

  writeCStringW(str: string): void {
    this.writeU8(0xff)
    this.writeU8(0xfe)
    this.writeU8(0xff)
    if (str.length < 0xff) {
      this.writeU8(str.length)
    } else if (str.length < 0xffff) {
      this.writeU8(0xff)
      this.writeU16(str.length)
    } else {
      this.writeU8(0xff)
      this.writeU16(0xffff)
      this.writeU32(str.length)
    }
    this.ensureCapacity(str.length * 2)
    const view = new DataView(this.buf.buffer, this.len, str.length * 2)
    for (let i = 0; i < str.length; i += 1) {
      view.setUint16(i * 2, str.charCodeAt(i), true)
    }
    this.len += str.length * 2
  }

  writeNullObject(): void {
    this.writeU16(0x0000)
  }

  writeNewObjectTag(className: string, schema = 1): number {
    const existingClassSlot = this.classSlots.get(className)
    if (existingClassSlot === undefined) {
      this.writeU16(0xffff)
      this.writeU16(schema)
      this.writeU16(className.length)
      this.ensureCapacity(className.length)
      for (let i = 0; i < className.length; i += 1) {
        this.buf[this.len + i] = className.charCodeAt(i) & 0x7f
      }
      this.len += className.length
      const classSlot = this.nextSlot
      this.nextSlot += 1
      this.classSlots.set(className, classSlot)
    } else if (existingClassSlot < 0x7fff) {
      this.writeU16(0x8000 | existingClassSlot)
    } else {
      this.writeU16(0x7fff)
      this.writeU32((0x80000000 | existingClassSlot) >>> 0)
    }
    const objSlot = this.nextSlot
    this.nextSlot += 1
    return objSlot
  }

  writeObjectRef(objSlot: number): void {
    if (objSlot < 0x7fff) {
      this.writeU16(objSlot)
    } else {
      this.writeU16(0x7fff)
      this.writeU32(objSlot)
    }
  }
}
