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
 * Lazy Microsoft Compound File Binary (MS-CFB / OLE2) container reader.
 *
 * `.crv3d` files can exceed 450 MiB, with ~345 MiB inside `Toolpaths/ToolpathData`.
 * Operating over a `ByteSliceSource` (`Blob.slice()` in browser/worker or a
 * `Uint8Array` view in tests) lets PureCutCNC read directory entries, thumbnails,
 * 2D vectors, and individual LZMA relief slices without ever touching
 * `Toolpaths/*` sectors.
 */

import { VectricImportError } from './errors'

export const CFB_SIGNATURE = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

const ENDOFCHAIN = 0xfffffffe
const FREESECT = 0xffffffff
const NOSTREAM = 0xffffffff

const OBJ_UNKNOWN = 0
const OBJ_STORAGE = 1
const OBJ_STREAM = 2
const OBJ_ROOT = 5

export interface ByteSliceSource {
  readonly byteLength: number
  readSlice(offset: number, length: number): Promise<Uint8Array>
}

export function byteSliceSourceFromBytes(bytes: Uint8Array, onReadRange?: (offset: number, length: number) => void): ByteSliceSource {
  return {
    byteLength: bytes.byteLength,
    async readSlice(offset: number, length: number): Promise<Uint8Array> {
      if (offset < 0 || length < 0 || offset + length > bytes.byteLength) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `Slice [${offset}..${offset + length}] exceeds file size ${bytes.byteLength}`,
        })
      }
      onReadRange?.(offset, length)
      return bytes.subarray(offset, offset + length)
    },
  }
}

export function byteSliceSourceFromBlob(blob: Blob): ByteSliceSource {
  return {
    byteLength: blob.size,
    async readSlice(offset: number, length: number): Promise<Uint8Array> {
      if (offset < 0 || length < 0 || offset + length > blob.size) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `Slice [${offset}..${offset + length}] exceeds file size ${blob.size}`,
        })
      }
      const buffer = await blob.slice(offset, offset + length).arrayBuffer()
      return new Uint8Array(buffer)
    },
  }
}

export interface CfbStreamEntry {
  path: string
  name: string
  size: number
  startSector: number
  isMiniStream: boolean
}

interface RawDirEntry {
  id: number
  name: string
  objectType: number
  leftSiblingId: number
  rightSiblingId: number
  childId: number
  startSector: number
  size: number
}

export class CfbArchive {
  readonly sectorSize: number
  readonly miniSectorSize: number
  readonly miniStreamCutoffSize: number
  private readonly source: ByteSliceSource
  private readonly fat: Uint32Array
  private readonly miniFat: Uint32Array
  private readonly rootStartSector: number
  private readonly rootSize: number
  private readonly streamsByPath: Map<string, CfbStreamEntry>
  private miniStreamCache: Uint8Array | null = null

  private constructor(params: {
    source: ByteSliceSource
    sectorSize: number
    miniSectorSize: number
    miniStreamCutoffSize: number
    fat: Uint32Array
    miniFat: Uint32Array
    rootStartSector: number
    rootSize: number
    streamsByPath: Map<string, CfbStreamEntry>
  }) {
    this.source = params.source
    this.sectorSize = params.sectorSize
    this.miniSectorSize = params.miniSectorSize
    this.miniStreamCutoffSize = params.miniStreamCutoffSize
    this.fat = params.fat
    this.miniFat = params.miniFat
    this.rootStartSector = params.rootStartSector
    this.rootSize = params.rootSize
    this.streamsByPath = params.streamsByPath
  }

  static async open(source: ByteSliceSource): Promise<CfbArchive> {
    if (source.byteLength < 512) {
      throw new VectricImportError({
        code: 'invalid-container',
        detail: 'File is smaller than a 512-byte MS-CFB header',
      })
    }
    const header = await source.readSlice(0, 512)
    for (let i = 0; i < 8; i += 1) {
      if (header[i] !== CFB_SIGNATURE[i]) {
        throw new VectricImportError({
          code: 'invalid-container',
          detail: 'File does not start with the MS-CFB (OLE2) signature',
        })
      }
    }

    const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
    const majorVersion = view.getUint16(0x1a, true)
    const sectorShift = view.getUint16(0x1e, true)
    const miniSectorShift = view.getUint16(0x20, true)
    if (
      (majorVersion !== 3 && majorVersion !== 4)
      || (sectorShift !== 9 && sectorShift !== 12)
      || miniSectorShift !== 6
    ) {
      throw new VectricImportError({
        code: 'unsupported-version',
        detail: `Unsupported MS-CFB version ${majorVersion} (sectorShift=${sectorShift}, miniSectorShift=${miniSectorShift})`,
      })
    }

    const sectorSize = 1 << sectorShift
    const miniSectorSize = 1 << miniSectorShift
    const maxFileSectors = Math.floor(source.byteLength / sectorSize)
    const numFatSectors = view.getUint32(0x2c, true)
    if (numFatSectors > maxFileSectors) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `MS-CFB header claims ${numFatSectors} FAT sectors, exceeding file sector count ${maxFileSectors}`,
      })
    }
    const firstDirSector = view.getUint32(0x30, true)
    const miniStreamCutoffSize = view.getUint32(0x38, true)
    const firstMiniFatSector = view.getUint32(0x3c, true)
    const numMiniFatSectors = view.getUint32(0x40, true)
    let difatSector = view.getUint32(0x44, true)
    const numDifatSectors = view.getUint32(0x48, true)

    const readSector = async (sectorId: number): Promise<Uint8Array> => {
      const offset = (sectorId + 1) * sectorSize
      if (offset + sectorSize > source.byteLength) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `MS-CFB sector ${sectorId} lies past end of file`,
        })
      }
      return source.readSlice(offset, sectorSize)
    }

    // 1. Collect FAT sector indices from header DIFAT[0..108] + chained DIFAT sectors
    const fatSectorIds: number[] = []
    for (let i = 0; i < 109 && fatSectorIds.length < numFatSectors; i += 1) {
      const sec = view.getUint32(0x4c + i * 4, true)
      if (sec !== FREESECT && sec !== ENDOFCHAIN) {
        fatSectorIds.push(sec)
      }
    }

    const entriesPerDifat = (sectorSize >>> 2) - 1
    const visitedDifat = new Set<number>()
    while (
      difatSector !== ENDOFCHAIN
      && difatSector !== FREESECT
      && !visitedDifat.has(difatSector)
      && (numDifatSectors === 0 || visitedDifat.size < numDifatSectors)
      && fatSectorIds.length < numFatSectors
    ) {
      visitedDifat.add(difatSector)
      const difatBytes = await readSector(difatSector)
      const difatView = new DataView(difatBytes.buffer, difatBytes.byteOffset, difatBytes.byteLength)
      for (let i = 0; i < entriesPerDifat && fatSectorIds.length < numFatSectors; i += 1) {
        const sec = difatView.getUint32(i * 4, true)
        if (sec !== FREESECT && sec !== ENDOFCHAIN) {
          fatSectorIds.push(sec)
        }
      }
      difatSector = difatView.getUint32(entriesPerDifat * 4, true)
    }

    // 2. Load FAT table
    const intsPerSector = sectorSize >>> 2
    const fat = new Uint32Array(fatSectorIds.length * intsPerSector)
    for (let i = 0; i < fatSectorIds.length; i += 1) {
      const secBytes = await readSector(fatSectorIds[i])
      const secView = new DataView(secBytes.buffer, secBytes.byteOffset, secBytes.byteLength)
      const base = i * intsPerSector
      for (let j = 0; j < intsPerSector; j += 1) {
        fat[base + j] = secView.getUint32(j * 4, true)
      }
    }

    const walkChain = (startSector: number): number[] => {
      if (startSector === ENDOFCHAIN || startSector === FREESECT) return []
      const chain: number[] = []
      const visited = new Set<number>()
      let current = startSector
      while (current !== ENDOFCHAIN && current !== FREESECT) {
        if (current >= fat.length || visited.has(current)) {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Invalid or cyclic MS-CFB FAT chain at sector ${current}`,
          })
        }
        visited.add(current)
        chain.push(current)
        current = fat[current]
      }
      return chain
    }

    // 3. Load MiniFAT table
    const miniFatChain = numMiniFatSectors > 0 ? walkChain(firstMiniFatSector) : []
    const miniFat = new Uint32Array(miniFatChain.length * intsPerSector)
    for (let i = 0; i < miniFatChain.length; i += 1) {
      const secBytes = await readSector(miniFatChain[i])
      const secView = new DataView(secBytes.buffer, secBytes.byteOffset, secBytes.byteLength)
      const base = i * intsPerSector
      for (let j = 0; j < intsPerSector; j += 1) {
        miniFat[base + j] = secView.getUint32(j * 4, true)
      }
    }

    // 4. Load Directory entries (128 bytes each)
    const dirChain = walkChain(firstDirSector)
    const entriesPerDirSector = sectorSize >>> 7
    const rawEntries: RawDirEntry[] = []
    const utf16Decoder = new TextDecoder('utf-16le')

    for (const secId of dirChain) {
      const secBytes = await readSector(secId)
      const secView = new DataView(secBytes.buffer, secBytes.byteOffset, secBytes.byteLength)
      for (let slot = 0; slot < entriesPerDirSector; slot += 1) {
        const base = slot * 128
        const objectType = secView.getUint8(base + 0x42)
        const nameByteLen = secView.getUint16(base + 0x40, true)
        const clampedByteLen = Math.min(64, Math.max(0, nameByteLen >= 2 ? nameByteLen - 2 : 0))
        const name = clampedByteLen > 0
          ? utf16Decoder.decode(secBytes.subarray(base, base + clampedByteLen))
          : ''
        const leftSiblingId = secView.getUint32(base + 0x44, true)
        const rightSiblingId = secView.getUint32(base + 0x48, true)
        const childId = secView.getUint32(base + 0x4c, true)
        const startSector = secView.getUint32(base + 0x74, true)
        const sizeLo = secView.getUint32(base + 0x78, true)
        const sizeHi = majorVersion === 4 ? secView.getUint32(base + 0x7c, true) : 0
        const size = sizeHi * 0x100000000 + sizeLo

        rawEntries.push({
          id: rawEntries.length,
          name,
          objectType,
          leftSiblingId,
          rightSiblingId,
          childId,
          startSector,
          size,
        })
      }
    }

    const root = rawEntries[0]
    if (!root || root.objectType !== OBJ_ROOT) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: 'MS-CFB directory is missing Root Entry at index 0',
      })
    }

    const streamsByPath = new Map<string, CfbStreamEntry>()
    const visitedDirIds = new Set<number>()

    const traverseSiblings = (entryId: number, prefix: string): void => {
      if (entryId === NOSTREAM || entryId >= rawEntries.length || visitedDirIds.has(entryId)) {
        return
      }
      visitedDirIds.add(entryId)
      const entry = rawEntries[entryId]
      traverseSiblings(entry.leftSiblingId, prefix)

      if (entry.objectType === OBJ_STORAGE) {
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
        traverseSiblings(entry.childId, nextPrefix)
      } else if (entry.objectType === OBJ_STREAM) {
        const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name
        streamsByPath.set(fullPath, {
          path: fullPath,
          name: entry.name,
          size: entry.size,
          startSector: entry.startSector,
          isMiniStream: entry.size < miniStreamCutoffSize,
        })
      } else if (entry.objectType !== OBJ_UNKNOWN) {
        // Ignore unallocated directory slots
      }

      traverseSiblings(entry.rightSiblingId, prefix)
    }

    traverseSiblings(root.childId, '')

    return new CfbArchive({
      source,
      sectorSize,
      miniSectorSize,
      miniStreamCutoffSize,
      fat,
      miniFat,
      rootStartSector: root.startSector,
      rootSize: root.size,
      streamsByPath,
    })
  }

  listStreams(): CfbStreamEntry[] {
    return [...this.streamsByPath.values()]
  }

  getStreamInfo(path: string): CfbStreamEntry | null {
    return this.streamsByPath.get(path) ?? null
  }

  private buildRegularChain(startSector: number, expectedBytes: number): Uint32Array {
    if (!Number.isFinite(expectedBytes) || expectedBytes < 0 || expectedBytes > this.source.byteLength) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `MS-CFB stream size ${expectedBytes} exceeds file size ${this.source.byteLength}`,
      })
    }
    const neededSectors = Math.ceil(expectedBytes / this.sectorSize)
    if (neededSectors === 0) return new Uint32Array(0)
    if (neededSectors > this.fat.length) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `MS-CFB stream requires ${neededSectors} sectors, exceeding FAT capacity ${this.fat.length}`,
      })
    }
    const chain = new Uint32Array(neededSectors)
    let cur = startSector
    for (let i = 0; i < neededSectors; i += 1) {
      if (cur === ENDOFCHAIN || cur === FREESECT || cur >= this.fat.length) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `Truncated MS-CFB FAT chain while reading sector ${i + 1} of ${neededSectors}`,
        })
      }
      chain[i] = cur
      cur = this.fat[cur]
    }
    return chain
  }

  private async ensureMiniStream(): Promise<Uint8Array> {
    if (this.miniStreamCache) return this.miniStreamCache
    if (this.rootSize === 0 || this.rootStartSector === ENDOFCHAIN || this.rootStartSector === FREESECT) {
      this.miniStreamCache = new Uint8Array(0)
      return this.miniStreamCache
    }
    const chain = this.buildRegularChain(this.rootStartSector, this.rootSize)
    const out = new Uint8Array(this.rootSize)
    let written = 0
    for (let i = 0; i < chain.length; i += 1) {
      const take = Math.min(this.sectorSize, this.rootSize - written)
      const slice = await this.source.readSlice((chain[i] + 1) * this.sectorSize, take)
      out.set(slice, written)
      written += take
    }
    this.miniStreamCache = out
    return out
  }

  async readStream(path: string): Promise<Uint8Array> {
    const entry = this.streamsByPath.get(path)
    if (!entry) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Required MS-CFB stream "${path}" was not found`,
      })
    }
    if (entry.size === 0) return new Uint8Array(0)

    if (entry.size > this.source.byteLength) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `MS-CFB stream "${path}" size ${entry.size} exceeds file size ${this.source.byteLength}`,
      })
    }

    if (entry.isMiniStream) {
      const miniStream = await this.ensureMiniStream()
      if (entry.size > miniStream.byteLength) {
        throw new VectricImportError({
          code: 'corrupt-archive',
          detail: `Mini-stream "${path}" size ${entry.size} exceeds mini-stream container (${miniStream.byteLength} B)`,
        })
      }
      const out = new Uint8Array(entry.size)
      let cur = entry.startSector
      let written = 0
      while (written < entry.size) {
        if (cur === ENDOFCHAIN || cur === FREESECT || cur >= this.miniFat.length) {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Truncated MiniFAT chain in stream "${path}"`,
          })
        }
        const offset = cur * this.miniSectorSize
        const take = Math.min(this.miniSectorSize, entry.size - written)
        if (offset + take > miniStream.byteLength) {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Mini-stream slice out of bounds in "${path}"`,
          })
        }
        out.set(miniStream.subarray(offset, offset + take), written)
        written += take
        cur = this.miniFat[cur]
      }
      return out
    }

    const reader = this.createStreamSliceSource(path)
    return reader.readSlice(0, entry.size)
  }

  /**
   * Create a random-access `ByteSliceSource` over any stream without reading
   * unrequested sectors. Used for `ModelObjects/ObjectData` so Part A LZMA
   * payloads can be skipped during metadata inspection and decoded lazily per
   * active component.
   */
  createStreamSliceSource(path: string): ByteSliceSource {
    const entry = this.streamsByPath.get(path)
    if (!entry) {
      throw new VectricImportError({
        code: 'corrupt-archive',
        detail: `Required MS-CFB stream "${path}" was not found`,
      })
    }
    if (entry.isMiniStream) {
      return {
        byteLength: entry.size,
        readSlice: async (offset: number, length: number): Promise<Uint8Array> => {
          const full = await this.readStream(path)
          if (offset < 0 || length < 0 || offset + length > full.byteLength) {
            throw new VectricImportError({
              code: 'corrupt-archive',
              detail: `Stream slice [${offset}..${offset + length}] out of range for "${path}"`,
            })
          }
          return full.subarray(offset, offset + length)
        },
      }
    }

    const chain = this.buildRegularChain(entry.startSector, entry.size)
    const sectorSize = this.sectorSize

    return {
      byteLength: entry.size,
      readSlice: async (offset: number, length: number): Promise<Uint8Array> => {
        if (offset < 0 || length < 0 || offset + length > entry.size) {
          throw new VectricImportError({
            code: 'corrupt-archive',
            detail: `Stream slice [${offset}..${offset + length}] out of range for "${path}" (${entry.size} B)`,
          })
        }
        if (length === 0) return new Uint8Array(0)

        const firstIdx = Math.floor(offset / sectorSize)
        const firstSectorOffset = offset - firstIdx * sectorSize
        // Fast path: slice lies within a single sector or contiguous run of physical sectors
        if (firstSectorOffset + length <= sectorSize) {
          const fileOffset = (chain[firstIdx] + 1) * sectorSize + firstSectorOffset
          return this.source.readSlice(fileOffset, length)
        }

        const out = new Uint8Array(length)
        let written = 0
        let secIdx = firstIdx
        let inSectorOffset = firstSectorOffset

        while (written < length) {
          // Coalesce physically contiguous sectors into a single underlying readSlice!
          const startPhys = chain[secIdx]
          let runSectors = 1
          let runAvailable = sectorSize - inSectorOffset
          while (
            written + runAvailable < length
            && secIdx + runSectors < chain.length
            && chain[secIdx + runSectors] === startPhys + runSectors
          ) {
            runSectors += 1
            runAvailable += sectorSize
          }
          const take = Math.min(length - written, runAvailable)
          const fileOffset = (startPhys + 1) * sectorSize + inSectorOffset
          const chunk = await this.source.readSlice(fileOffset, take)
          out.set(chunk, written)
          written += take
          secIdx += runSectors
          inSectorOffset = 0
        }
        return out
      },
    }
  }
}
