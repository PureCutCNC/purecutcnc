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
 * Writes small PNG files for the height-image tests (#1506). Node-only.
 * Every row uses a different filter, so a reader has to undo all five.
 */

import { crc32, deflateSync } from 'node:zlib'

export interface PngFixture {
  width: number
  height: number
  bitDepth: 1 | 2 | 4 | 8 | 16
  /** 0 grey, 2 RGB, 3 palette, 4 grey + alpha, 6 RGBA. */
  colorType: 0 | 2 | 3 | 4 | 6
  /** Raw channel values of one pixel, row 0 at the top. */
  pixel: (x: number, y: number) => number[]
  palette?: number[]
  transparency?: number[]
  interlaced?: boolean
}

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(body.length + 12)
  out.writeUInt32BE(body.length, 0)
  out.write(type, 4, 'latin1')
  out.set(body, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
  return out
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

export function pngFile(fixture: PngFixture): Uint8Array<ArrayBuffer> {
  const { width, height, bitDepth, colorType, pixel, interlaced = false } = fixture
  const passes = interlaced
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]]
  const rows: Buffer[] = []
  for (const [x0, y0, dx, dy] of passes) {
    let previous: number[] | null = null
    let rowNumber = 0
    for (let y = y0; y < height && x0 < width; y += dy) {
      const bits: string[] = []
      let channels = 1
      for (let x = x0; x < width; x += dx) {
        const values = pixel(x, y)
        channels = values.length
        for (const value of values) bits.push(value.toString(2).padStart(bitDepth, '0'))
      }
      const text = bits.join('')
      const bytes = Array.from({ length: Math.ceil(text.length / 8) }, (_, i) => parseInt(text.slice(i * 8, i * 8 + 8).padEnd(8, '0'), 2))
      const bpp = Math.max(1, (channels * bitDepth) >> 3)
      const filter = rowNumber % 5
      const encoded = bytes.map((value, i) => {
        const a = bytes[i - bpp] ?? 0
        const b = previous?.[i] ?? 0
        const c = previous?.[i - bpp] ?? 0
        return (value - [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter]) & 0xff
      })
      rows.push(Buffer.from([filter, ...encoded]))
      previous = bytes
      rowNumber += 1
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([bitDepth, colorType, 0, 0, interlaced ? 1 : 0], 8)
  const data = deflateSync(Buffer.concat(rows))
  const middle = data.length >> 1
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    ...(fixture.palette ? [chunk('PLTE', Uint8Array.from(fixture.palette))] : []),
    ...(fixture.transparency ? [chunk('tRNS', Uint8Array.from(fixture.transparency))] : []),
    // Two IDAT chunks: real files split their data.
    chunk('IDAT', data.subarray(0, middle)),
    chunk('IDAT', data.subarray(middle)),
    chunk('IEND', new Uint8Array(0)),
  ]))
}
