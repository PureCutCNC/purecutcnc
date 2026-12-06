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
 * Dependency-free standard PKZIP (`.zip`) archive builder for bundling multiple
 * imported `.crv3d` sheets as standalone `<BaseName> - <SheetName>.camj` files.
 *
 * Uses Web-standard `CompressionStream('deflate-raw')` when available (Chrome,
 * Edge, Safari, Firefox, Node 20+) and falls back to Store (`method = 0`) if
 * unavailable. Zero external npm dependencies.
 */

export interface ZipEntryInput {
  fileName: string
  content: string | Uint8Array
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

async function tryDeflateRaw(rawBytes: Uint8Array): Promise<Uint8Array | null> {
  const CompressionStreamCtor = (globalThis as {
    CompressionStream?: new (format: 'deflate-raw') => {
      writable: WritableStream<Uint8Array>
      readable: ReadableStream<Uint8Array>
    }
  }).CompressionStream
  if (typeof CompressionStreamCtor !== 'function') return null

  try {
    const cs = new CompressionStreamCtor('deflate-raw')
    const writer = cs.writable.getWriter()
    const writeCopy = new Uint8Array(rawBytes.byteLength)
    writeCopy.set(rawBytes)
    const writePromise = writer.write(writeCopy).then(() => writer.close())

    const reader = cs.readable.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        total += value.byteLength
      }
    }
    await writePromise

    const out = new Uint8Array(total)
    let pos = 0
    for (const chunk of chunks) {
      out.set(chunk, pos)
      pos += chunk.byteLength
    }
    return out
  } catch {
    return null
  }
}

function sanitizeZipFileName(name: string): string {
  return name.replace(/[\\:*?"<>|\0]/g, '_').replace(/^\/+/, '').trim() || 'sheet.camj'
}

function dosDateTime(now: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, now.getFullYear()))
  const month = now.getMonth() + 1
  const day = now.getDate()
  const hours = now.getHours()
  const minutes = now.getMinutes()
  const seconds = Math.floor(now.getSeconds() / 2)
  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  }
}

/**
 * Build a valid standard `.zip` archive (`PK\x03\x04` local file headers +
 * `PK\x01\x02` central directory + `PK\x05\x06` EOCD) with UTF-8 flag `0x0800`.
 */
export async function buildZipArchive(entries: readonly ZipEntryInput[]): Promise<Uint8Array> {
  const encoder = new TextEncoder()
  const { dosTime, dosDate } = dosDateTime(new Date())

  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let localOffset = 0

  for (const entry of entries) {
    const safeName = sanitizeZipFileName(entry.fileName)
    const nameBytes = encoder.encode(safeName)
    const rawBytes = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content
    const crc = computeCrc32(rawBytes)

    const deflated = rawBytes.byteLength >= 64 ? await tryDeflateRaw(rawBytes) : null
    const useDeflate = deflated !== null && deflated.byteLength < rawBytes.byteLength
    const payload = useDeflate && deflated ? deflated : rawBytes
    const method = useDeflate ? 8 : 0
    const flags = 0x0800 // Bit 11: UTF-8 filename encoding

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.byteLength)
    const lv = new DataView(localHeader.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true) // version needed = 2.0
    lv.setUint16(6, flags, true)
    lv.setUint16(8, method, true)
    lv.setUint16(10, dosTime, true)
    lv.setUint16(12, dosDate, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, payload.byteLength, true)
    lv.setUint32(22, rawBytes.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)
    localHeader.set(nameBytes, 30)

    localParts.push(localHeader, payload)

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.byteLength)
    const cv = new DataView(centralHeader.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true) // version made by
    cv.setUint16(6, 20, true) // version needed
    cv.setUint16(8, flags, true)
    cv.setUint16(10, method, true)
    cv.setUint16(12, dosTime, true)
    cv.setUint16(14, dosDate, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, payload.byteLength, true)
    cv.setUint32(24, rawBytes.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, localOffset, true)
    centralHeader.set(nameBytes, 46)

    centralParts.push(centralHeader)
    localOffset += localHeader.byteLength + payload.byteLength
  }

  const centralDirSize = centralParts.reduce((sum, p) => sum + p.byteLength, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralDirSize, true)
  ev.setUint32(16, localOffset, true)
  ev.setUint16(20, 0, true)

  const totalSize = localOffset + centralDirSize + eocd.byteLength
  const archive = new Uint8Array(totalSize)
  let offset = 0
  for (const part of localParts) {
    archive.set(part, offset)
    offset += part.byteLength
  }
  for (const part of centralParts) {
    archive.set(part, offset)
    offset += part.byteLength
  }
  archive.set(eocd, offset)
  return archive
}

/**
 * Parse local file headers from a `.zip` archive (used by unit tests to verify
 * batch `.camj` ZIP archives round-trip cleanly).
 */
export async function listZipEntriesForTest(zipBytes: Uint8Array): Promise<Array<{
  fileName: string
  uncompressedSize: number
  method: number
  crc32: number
  text: string
}>> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength)
  const decoder = new TextDecoder('utf-8')
  const DecompressionStreamCtor = (globalThis as {
    DecompressionStream?: new (format: 'deflate-raw') => {
      writable: WritableStream<Uint8Array>
      readable: ReadableStream<Uint8Array>
    }
  }).DecompressionStream

  // Locate EOCD at tail
  let eocdPos = -1
  for (let i = zipBytes.byteLength - 22; i >= Math.max(0, zipBytes.byteLength - 65557); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i
      break
    }
  }
  if (eocdPos < 0) throw new Error('Invalid ZIP: missing EOCD signature')

  const entryCount = view.getUint16(eocdPos + 10, true)
  let cdPos = view.getUint32(eocdPos + 16, true)
  const out: Array<{ fileName: string; uncompressedSize: number; method: number; crc32: number; text: string }> = []

  for (let i = 0; i < entryCount; i += 1) {
    if (view.getUint32(cdPos, true) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory signature at ${cdPos}`)
    }
    const method = view.getUint16(cdPos + 10, true)
    const crc32 = view.getUint32(cdPos + 16, true)
    const compSize = view.getUint32(cdPos + 20, true)
    const uncompSize = view.getUint32(cdPos + 24, true)
    const nameLen = view.getUint16(cdPos + 28, true)
    const extraLen = view.getUint16(cdPos + 30, true)
    const commentLen = view.getUint16(cdPos + 32, true)
    const localOffset = view.getUint32(cdPos + 42, true)
    const fileName = decoder.decode(zipBytes.subarray(cdPos + 46, cdPos + 46 + nameLen))

    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compPayload = zipBytes.subarray(dataStart, dataStart + compSize)

    let rawBytes: Uint8Array
    if (method === 0) {
      rawBytes = compPayload
    } else if (method === 8 && DecompressionStreamCtor) {
      const ds = new DecompressionStreamCtor('deflate-raw')
      const writer = ds.writable.getWriter()
      const copy = new Uint8Array(compPayload.byteLength)
      copy.set(compPayload)
      const wp = writer.write(copy).then(() => writer.close())
      const reader = ds.readable.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          chunks.push(value)
          total += value.byteLength
        }
      }
      await wp
      rawBytes = new Uint8Array(total)
      let p = 0
      for (const c of chunks) {
        rawBytes.set(c, p)
        p += c.byteLength
      }
    } else {
      throw new Error(`Unsupported ZIP method ${method}`)
    }

    out.push({
      fileName,
      uncompressedSize: uncompSize,
      method,
      crc32,
      text: decoder.decode(rawBytes),
    })

    cdPos += 46 + nameLen + extraLen + commentLen
  }

  return out
}
