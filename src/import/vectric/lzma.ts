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
 * Pure TypeScript LZMA1 (`FORMAT_ALONE`) decoder.
 *
 * Written from scratch from the published LZMA format description (range coder,
 * literal/match/rep state machine, and bit-tree length/distance models) without
 * copying third-party decoder code.
 *
 * Vectric `.3dClip` chunk `(8, 0)` and `.crv3d` `ModelObjects/ObjectData` pool
 * streams store 5-byte LZMA1 properties (`5d 00 00 10 00`: `lc=3, lp=0, pb=2`,
 * 1 MiB dictionary) followed by a raw LZMA1 range-coded stream **without** an
 * End-Of-Stream marker, paired with an explicit `uncompressedLength`.
 *
 * Normalizing the range coder lazily *before* each bit decode ensures the
 * decoder stops cleanly at `outPos === uncompressedLength` without reading past
 * `compressedStream.byteLength`.
 */

import { VectricImportError } from './errors'

const TOP_VALUE = 0x01000000
const BIT_MODEL_TOTAL = 2048
const MOVE_BITS = 5

const NUM_STATES = 12
const NUM_POS_BITS_MAX = 4
const NUM_POS_STATES_MAX = 1 << NUM_POS_BITS_MAX
const NUM_LEN_TO_POS_STATES = 4
const NUM_ALIGN_BITS = 4
const ALIGN_TABLE_SIZE = 1 << NUM_ALIGN_BITS
const START_POS_MODEL_INDEX = 4
const END_POS_MODEL_INDEX = 14
const FULL_DISTANCES = 1 << (END_POS_MODEL_INDEX >> 1) // 128
const MATCH_MIN_LEN = 2

/**
 * Hard ceiling on uncompressed bytes allocated by `decodeLzmaRaw` (`64 MiB`).
 * Prevents crafted or corrupt headers (which store a 32-bit length up to 4 GB)
 * from crashing the worker tab before decompression starts.
 */
export const MAX_LZMA_UNCOMPRESSED_BYTES = 64 * 1024 * 1024

export interface LzmaProperties {
  lc: number
  lp: number
  pb: number
  dictionarySize: number
}

export function parseLzmaProperties(props: Uint8Array): LzmaProperties {
  if (props.byteLength < 5) {
    throw new VectricImportError({
      code: 'lzma-failed',
      detail: `LZMA properties require 5 bytes, received ${props.byteLength}`,
    })
  }
  let d = props[0]
  if (d >= 9 * 5 * 5) {
    throw new VectricImportError({
      code: 'lzma-failed',
      detail: `Invalid LZMA properties byte 0x${d.toString(16)}`,
    })
  }
  const lc = d % 9
  d = Math.floor(d / 9)
  const lp = d % 5
  const pb = Math.floor(d / 5)
  const view = new DataView(props.buffer, props.byteOffset, 5)
  const dictionarySize = Math.max(4096, view.getUint32(1, true))
  return { lc, lp, pb, dictionarySize }
}

function initProbs(count: number): Uint16Array {
  const probs = new Uint16Array(count)
  probs.fill(BIT_MODEL_TOTAL >> 1)
  return probs
}

function updateStateLiteral(state: number): number {
  if (state < 4) return 0
  if (state < 10) return state - 3
  return state - 6
}

function updateStateMatch(state: number): number {
  return state < 7 ? 7 : 10
}

function updateStateRep(state: number): number {
  return state < 7 ? 8 : 11
}

function updateStateShortRep(state: number): number {
  return state < 7 ? 9 : 11
}

interface LenDecoderTables {
  choice: Uint16Array // 2
  low: Uint16Array // NUM_POS_STATES_MAX * 8
  mid: Uint16Array // NUM_POS_STATES_MAX * 8
  high: Uint16Array // 256
}

function createLenDecoder(): LenDecoderTables {
  return {
    choice: initProbs(2),
    low: initProbs(NUM_POS_STATES_MAX << 3),
    mid: initProbs(NUM_POS_STATES_MAX << 3),
    high: initProbs(256),
  }
}

/**
 * Decode a raw EOS-less (or EOS-terminated) LZMA1 bitstream given its 5-byte
 * properties header and exact uncompressed byte length.
 */
export function decodeLzmaRaw(
  propsBytes: Uint8Array,
  compressed: Uint8Array,
  uncompressedLength: number,
  maxUncompressedLength = MAX_LZMA_UNCOMPRESSED_BYTES,
): Uint8Array {
  if (!Number.isInteger(uncompressedLength) || uncompressedLength < 0) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Invalid LZMA uncompressed length: ${uncompressedLength}`,
    })
  }
  if (uncompressedLength > maxUncompressedLength) {
    throw new VectricImportError({
      code: 'corrupt-archive',
      detail: `Uncompressed relief stream (${uncompressedLength.toLocaleString()} bytes) exceeds the ${maxUncompressedLength.toLocaleString()}-byte limit`,
    })
  }
  if (uncompressedLength === 0) {
    return new Uint8Array(0)
  }
  if (compressed.byteLength < 5) {
    throw new VectricImportError({
      code: 'lzma-failed',
      detail: `Compressed LZMA stream is truncated (${compressed.byteLength} bytes)`,
    })
  }
  if (compressed[0] !== 0x00) {
    throw new VectricImportError({
      code: 'lzma-failed',
      detail: `Invalid LZMA range-coder header byte 0x${compressed[0].toString(16)}`,
    })
  }

  const { lc, lp, pb } = parseLzmaProperties(propsBytes)
  let out: Uint8Array
  try {
    out = new Uint8Array(uncompressedLength)
  } catch {
    throw new VectricImportError({
      code: 'out-of-memory',
      detail: `Could not allocate ${uncompressedLength} bytes for relief heightfield`,
    })
  }

  let inPos = 5
  let range = 0xffffffff >>> 0
  let code = (
    (compressed[1] << 24)
    | (compressed[2] << 16)
    | (compressed[3] << 8)
    | compressed[4]
  ) >>> 0

  const decodeBit = (probs: Uint16Array, index: number): number => {
    if (range < TOP_VALUE) {
      range = (range << 8) >>> 0
      const nextByte = inPos < compressed.byteLength ? compressed[inPos] : 0
      inPos += 1
      if (inPos > compressed.byteLength + 4) {
        throw new VectricImportError({
          code: 'lzma-failed',
          detail: 'Unexpected end of compressed LZMA stream',
        })
      }
      code = ((code << 8) | nextByte) >>> 0
    }
    const prob = probs[index]
    const bound = ((range >>> 11) * prob) >>> 0
    if (code < bound) {
      range = bound
      probs[index] = prob + ((BIT_MODEL_TOTAL - prob) >>> MOVE_BITS)
      return 0
    }
    range = (range - bound) >>> 0
    code = (code - bound) >>> 0
    probs[index] = prob - (prob >>> MOVE_BITS)
    return 1
  }

  const decodeDirectBits = (numBits: number): number => {
    let result = 0
    for (let i = numBits; i > 0; i -= 1) {
      if (range < TOP_VALUE) {
        range = (range << 8) >>> 0
        const nextByte = inPos < compressed.byteLength ? compressed[inPos] : 0
        inPos += 1
        if (inPos > compressed.byteLength + 4) {
          throw new VectricImportError({
            code: 'lzma-failed',
            detail: 'Unexpected end of compressed LZMA stream in direct bits',
          })
        }
        code = ((code << 8) | nextByte) >>> 0
      }
      range = range >>> 1
      result = (result << 1) >>> 0
      if (code >= range) {
        code = (code - range) >>> 0
        result = (result | 1) >>> 0
      }
    }
    return result >>> 0
  }

  const decodeBitTree = (probs: Uint16Array, offset: number, numBits: number): number => {
    let m = 1
    const limit = 1 << numBits
    while (m < limit) {
      m = (m << 1) | decodeBit(probs, offset + m)
    }
    return m - limit
  }

  const decodeReverseBitTree = (probs: Uint16Array, offset: number, numBits: number): number => {
    let m = 1
    let symbol = 0
    for (let i = 0; i < numBits; i += 1) {
      const bit = decodeBit(probs, offset + m)
      m = (m << 1) | bit
      symbol |= bit << i
    }
    return symbol >>> 0
  }

  const decodeLength = (lenDec: LenDecoderTables, posState: number): number => {
    if (decodeBit(lenDec.choice, 0) === 0) {
      return decodeBitTree(lenDec.low, posState << 3, 3)
    }
    if (decodeBit(lenDec.choice, 1) === 0) {
      return 8 + decodeBitTree(lenDec.mid, posState << 3, 3)
    }
    return 16 + decodeBitTree(lenDec.high, 0, 8)
  }

  const isMatch = initProbs(NUM_STATES << NUM_POS_BITS_MAX)
  const isRep = initProbs(NUM_STATES)
  const isRepG0 = initProbs(NUM_STATES)
  const isRepG1 = initProbs(NUM_STATES)
  const isRepG2 = initProbs(NUM_STATES)
  const isRep0Long = initProbs(NUM_STATES << NUM_POS_BITS_MAX)
  const posSlotDecoder = initProbs(NUM_LEN_TO_POS_STATES << 6)
  const posDecoders = initProbs(1 + FULL_DISTANCES - END_POS_MODEL_INDEX) // 115
  const alignDecoder = initProbs(ALIGN_TABLE_SIZE)
  const lenDecoder = createLenDecoder()
  const repLenDecoder = createLenDecoder()
  const literalProbs = initProbs(0x300 << (lc + lp))

  const posStateMask = (1 << pb) - 1
  const litPosMask = (1 << lp) - 1

  let state = 0
  let rep0 = 0
  let rep1 = 0
  let rep2 = 0
  let rep3 = 0
  let outPos = 0
  let prevByte = 0

  while (outPos < uncompressedLength) {
    const posState = outPos & posStateMask
    if (decodeBit(isMatch, (state << NUM_POS_BITS_MAX) + posState) === 0) {
      // Literal byte
      const litState = ((outPos & litPosMask) << lc) + (prevByte >>> (8 - lc))
      const litBase = 0x300 * litState
      let symbol = 1
      if (state >= 7) {
        let matchByte = outPos > rep0 ? out[outPos - rep0 - 1] : 0
        do {
          const matchBit = (matchByte >>> 7) & 1
          matchByte = (matchByte << 1) & 0xff
          const bit = decodeBit(literalProbs, litBase + ((1 + matchBit) << 8) + symbol)
          symbol = (symbol << 1) | bit
          if (matchBit !== bit) {
            while (symbol < 0x100) {
              symbol = (symbol << 1) | decodeBit(literalProbs, litBase + symbol)
            }
            break
          }
        } while (symbol < 0x100)
      } else {
        while (symbol < 0x100) {
          symbol = (symbol << 1) | decodeBit(literalProbs, litBase + symbol)
        }
      }
      prevByte = symbol & 0xff
      out[outPos] = prevByte
      outPos += 1
      state = updateStateLiteral(state)
      continue
    }

    let len = 0
    if (decodeBit(isRep, state) === 1) {
      if (decodeBit(isRepG0, state) === 0) {
        if (decodeBit(isRep0Long, (state << NUM_POS_BITS_MAX) + posState) === 0) {
          state = updateStateShortRep(state)
          if (rep0 >= outPos) {
            throw new VectricImportError({
              code: 'lzma-failed',
              detail: `LZMA short-rep distance ${rep0 + 1} exceeds output position ${outPos}`,
            })
          }
          prevByte = out[outPos - rep0 - 1]
          out[outPos] = prevByte
          outPos += 1
          continue
        }
      } else {
        let dist: number
        if (decodeBit(isRepG1, state) === 0) {
          dist = rep1
        } else {
          if (decodeBit(isRepG2, state) === 0) {
            dist = rep2
          } else {
            dist = rep3
            rep3 = rep2
          }
          rep2 = rep1
        }
        rep1 = rep0
        rep0 = dist
      }
      len = decodeLength(repLenDecoder, posState) + MATCH_MIN_LEN
      state = updateStateRep(state)
    } else {
      rep3 = rep2
      rep2 = rep1
      rep1 = rep0
      const decodedLen = decodeLength(lenDecoder, posState)
      len = decodedLen + MATCH_MIN_LEN
      state = updateStateMatch(state)

      const lenToPosState = decodedLen < NUM_LEN_TO_POS_STATES - 1 ? decodedLen : NUM_LEN_TO_POS_STATES - 1
      const posSlot = decodeBitTree(posSlotDecoder, lenToPosState << 6, 6)
      if (posSlot >= START_POS_MODEL_INDEX) {
        const numDirectBits = (posSlot >> 1) - 1
        let dist = ((2 | (posSlot & 1)) << numDirectBits) >>> 0
        if (posSlot < END_POS_MODEL_INDEX) {
          dist = (dist + decodeReverseBitTree(posDecoders, dist - posSlot, numDirectBits)) >>> 0
        } else {
          dist = (dist + ((decodeDirectBits(numDirectBits - NUM_ALIGN_BITS) << NUM_ALIGN_BITS) >>> 0)) >>> 0
          dist = (dist + decodeReverseBitTree(alignDecoder, 0, NUM_ALIGN_BITS)) >>> 0
          if (dist === 0xffffffff) {
            // EOS marker encountered cleanly
            break
          }
        }
        rep0 = dist
      } else {
        rep0 = posSlot
      }
    }

    if (rep0 >= outPos) {
      throw new VectricImportError({
        code: 'lzma-failed',
        detail: `LZMA match distance ${rep0 + 1} exceeds output position ${outPos}`,
      })
    }

    const copyCount = Math.min(len, uncompressedLength - outPos)
    const distance = rep0 + 1
    for (let i = 0; i < copyCount; i += 1) {
      prevByte = out[outPos - distance]
      out[outPos] = prevByte
      outPos += 1
    }
  }

  if (outPos !== uncompressedLength) {
    throw new VectricImportError({
      code: 'lzma-failed',
      detail: `LZMA stream ended after ${outPos} of ${uncompressedLength} expected bytes`,
    })
  }

  return out
}
