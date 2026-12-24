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
 * A small PNG reader for height images (issue #1506).
 *
 * A browser canvas hands back 8 bits per channel, which turns a 16-bit depth
 * map into visible steps, so the samples are read here instead. Every colour
 * type, bit depth and Adam7 interlacing is supported. Sample values are taken
 * as they are: gamma and colour profiles describe how a picture should look,
 * not how high a surface is.
 */

import { HeightImageError } from './errors'

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const ADAM7 = [
  { x0: 0, y0: 0, dx: 8, dy: 8 },
  { x0: 4, y0: 0, dx: 8, dy: 8 },
  { x0: 0, y0: 4, dx: 4, dy: 8 },
  { x0: 2, y0: 0, dx: 4, dy: 4 },
  { x0: 0, y0: 2, dx: 2, dy: 4 },
  { x0: 1, y0: 0, dx: 2, dy: 2 },
  { x0: 0, y0: 1, dx: 1, dy: 2 },
] as const
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
}

export interface PngHeader {
  width: number
  height: number
  bitDepth: number
  colorType: number
  interlaced: boolean
}

/** Receives every pixel once; channels and alpha run 0 to 1. */
export type PixelSink = (x: number, y: number, r: number, g: number, b: number, a: number) => void

function unreadable(detail: string): HeightImageError {
  return new HeightImageError({ code: 'unreadable', detail })
}

export function isPng(bytes: Uint8Array): boolean {
  return bytes.length > 8 && SIGNATURE.every((value, i) => bytes[i] === value)
}

export function readPngHeader(bytes: Uint8Array): PngHeader {
  if (!isPng(bytes) || bytes.length < 33) throw unreadable('not a PNG file')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(12) !== 0x49484452) throw unreadable('the PNG header is missing')
  const header = {
    width: view.getUint32(16),
    height: view.getUint32(20),
    bitDepth: bytes[24],
    colorType: bytes[25],
    interlaced: bytes[28] === 1,
  }
  if (
    header.width === 0 || header.height === 0
    || !BIT_DEPTHS[header.colorType]?.includes(header.bitDepth)
    || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1
  ) throw unreadable('the PNG header is not valid')
  return header
}

/** Inflates a zlib stream, stopping as soon as it holds more than `expected` bytes. */
async function inflate(parts: Uint8Array[], expected: number): Promise<Uint8Array> {
  const out = new Uint8Array(expected)
  let length = 0
  try {
    const source = new Blob(parts as BlobPart[]).stream().pipeThrough(new DecompressionStream('deflate'))
    const reader = source.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const room = expected - length
      out.set(value.length > room ? value.subarray(0, room) : value, length)
      length += Math.min(room, value.length)
      if (length === expected) {
        void reader.cancel().catch(() => {})
        break
      }
    }
  } catch (error: unknown) {
    throw unreadable(error instanceof Error ? error.message : String(error))
  }
  if (length < expected) throw unreadable('the PNG image data is incomplete')
  return out
}

/** Undoes the row filters of one pass in place. `data` holds rows of `1 + rowBytes`. */
function unfilter(data: Uint8Array, offset: number, rows: number, rowBytes: number, bpp: number): void {
  const stride = rowBytes + 1
  for (let y = 0; y < rows; y += 1) {
    const row = offset + y * stride + 1
    const up = y > 0 ? row - stride : -1
    const filter = data[row - 1]
    if (filter > 4) throw unreadable('a PNG row uses an unknown filter')
    if (filter === 0) continue
    for (let i = 0; i < rowBytes; i += 1) {
      const a = i >= bpp ? data[row + i - bpp] : 0
      const b = up >= 0 ? data[up + i] : 0
      let predicted: number
      if (filter === 1) predicted = a
      else if (filter === 2) predicted = b
      else if (filter === 3) predicted = (a + b) >> 1
      else {
        const c = up >= 0 && i >= bpp ? data[up + i - bpp] : 0
        const pa = Math.abs(b - c)
        const pb = Math.abs(a - c)
        const pc = Math.abs(a + b - 2 * c)
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      data[row + i] = (data[row + i] + predicted) & 0xff
    }
  }
}

export async function decodePng(bytes: Uint8Array, sink: PixelSink): Promise<PngHeader> {
  const header = readPngHeader(bytes)
  const { width, height, bitDepth, colorType, interlaced } = header
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const idat: Uint8Array[] = []
  let palette: Uint8Array | null = null
  let transparency: Uint8Array | null = null
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at)
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8))
    if (at + 12 + length > bytes.length) throw unreadable('the PNG file is cut short')
    const body = bytes.subarray(at + 8, at + 8 + length)
    if (type === 'IDAT') idat.push(body)
    else if (type === 'PLTE') palette = body
    else if (type === 'tRNS') transparency = body
    else if (type === 'IEND') break
    at += 12 + length
  }
  if (idat.length === 0) throw unreadable('the PNG has no image data')
  if (colorType === 3 && !palette) throw unreadable('the PNG palette is missing')

  const channels = CHANNELS[colorType]
  const bpp = Math.max(1, (channels * bitDepth) >> 3)
  const passes = (interlaced ? ADAM7 : [{ x0: 0, y0: 0, dx: 1, dy: 1 }])
    .map((pass) => ({
      ...pass,
      cols: Math.ceil(Math.max(0, width - pass.x0) / pass.dx),
      rows: Math.ceil(Math.max(0, height - pass.y0) / pass.dy),
    }))
    .filter((pass) => pass.cols > 0 && pass.rows > 0)
    .map((pass) => ({ ...pass, rowBytes: Math.ceil((pass.cols * channels * bitDepth) / 8) }))
  const data = await inflate(idat, passes.reduce((sum, pass) => sum + pass.rows * (pass.rowBytes + 1), 0))

  const max = 2 ** bitDepth - 1
  const sample = (row: number, index: number): number => {
    if (bitDepth === 8) return data[row + index]
    if (bitDepth === 16) return (data[row + index * 2] << 8) | data[row + index * 2 + 1]
    const bit = index * bitDepth
    return (data[row + (bit >> 3)] >> (8 - bitDepth - (bit & 7))) & max
  }
  // Grey and RGB pictures can name one exact colour as transparent.
  const key = transparency && (colorType === 0 || colorType === 2) && transparency.length >= channels * 2
    ? Array.from({ length: channels }, (_, i) => (transparency[i * 2] << 8) | transparency[i * 2 + 1])
    : null

  let offset = 0
  for (const pass of passes) {
    unfilter(data, offset, pass.rows, pass.rowBytes, bpp)
    for (let py = 0; py < pass.rows; py += 1) {
      const row = offset + py * (pass.rowBytes + 1) + 1
      const y = pass.y0 + py * pass.dy
      for (let px = 0; px < pass.cols; px += 1) {
        const x = pass.x0 + px * pass.dx
        const at = px * channels
        const first = sample(row, at)
        if (colorType === 3) {
          if (!palette || first * 3 + 2 >= palette.length) throw unreadable('a PNG pixel is outside the palette')
          const alpha = transparency && first < transparency.length ? transparency[first] / 255 : 1
          sink(x, y, palette[first * 3] / 255, palette[first * 3 + 1] / 255, palette[first * 3 + 2] / 255, alpha)
        } else if (channels <= 2) {
          const alpha = channels === 2 ? sample(row, at + 1) / max : key && first === key[0] ? 0 : 1
          sink(x, y, first / max, first / max, first / max, alpha)
        } else {
          const g = sample(row, at + 1)
          const b = sample(row, at + 2)
          const alpha = channels === 4
            ? sample(row, at + 3) / max
            : key && first === key[0] && g === key[1] && b === key[2] ? 0 : 1
          sink(x, y, first / max, g / max, b / max, alpha)
        }
      }
    }
    offset += pass.rows * (pass.rowBytes + 1)
  }
  return header
}
