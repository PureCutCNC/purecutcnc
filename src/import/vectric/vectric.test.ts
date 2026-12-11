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

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_RELIEF_GRID_CELLS,
  TRANSPARENT_RELIEF_SENTINEL,
  combineModeFromCode,
  decodeClip3dComponentGrid,
  inspectClip3dBuffer,
  parseDecompressedReliefBytes,
  validateReliefGridDimensions,
  type DecodedReliefGrid,
} from './clip3d'
import {
  chooseOutputGridDimensions,
  combineHeights,
  materializeClip3dReliefs,
  sampleReliefBilinear,
} from './compositor'
import { VectricImportError } from './errors'
import { triangulateReliefGrid } from './heightfieldMesh'
import { MAX_LZMA_UNCOMPRESSED_BYTES, decodeLzmaRaw, parseLzmaProperties } from './lzma'
import { tessellateClip3dFile } from './vectricImportClient'

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__')

function readFixture(name: string): Uint8Array {
  const buf = readFileSync(join(FIXTURE_DIR, name))
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

test('Real .3dClip fixture decodes TLV metadata, EOS-less LZMA1 heightfields, and placed components', async () => {
  const clipBytes = readFixture('example.3dClip')

  const inspection = inspectClip3dBuffer(clipBytes)
  assert.equal(inspection.creator, 'Aspire')
  assert.equal(inspection.versionLabel, '12.010')
  assert.equal(inspection.sourceUnits, 'inch')
  assert.ok(inspection.previewPngDataUrl?.startsWith('data:image/png;base64,'))
  assert.equal(inspection.components.length, 2)
  assert.deepEqual(
    inspection.components.map((c) => c.name),
    ['Component 1', 'Component 2'],
  )
  assert.ok(inspection.estimatedGrid)
  assert.equal(inspection.estimatedGrid.nx, 421)
  assert.equal(inspection.estimatedGrid.ny, 421)

  // Verify LZMA properties and partial 64-byte header peek on real compressed stream
  const desc0 = inspection.components[0].stream
  const parsedProps = parseLzmaProperties(desc0.lzmaProps)
  assert.equal(parsedProps.lc, 3)
  assert.equal(parsedProps.lp, 0)
  assert.equal(parsedProps.pb, 2)
  const header64 = decodeLzmaRaw(
    desc0.lzmaProps,
    clipBytes.subarray(desc0.compressedOffset, desc0.compressedOffset + desc0.compressedLength),
    64,
  )
  assert.equal(header64.byteLength, 64)

  // Decode both component grids and verify finite non-sentinel Z ranges
  const grid1 = decodeClip3dComponentGrid(clipBytes, inspection.components[0].stream)
  const grid2 = decodeClip3dComponentGrid(clipBytes, inspection.components[1].stream)
  assert.equal(grid1.nx, 421)
  assert.equal(grid1.ny, 421)
  assert.ok(grid1.zMin >= 0 && grid1.zMax > 0.8 && grid1.zMax < 1.0)
  assert.equal(grid2.nx, 503)
  assert.equal(grid2.ny, 502)
  assert.ok(grid2.zMin >= 0 && Math.abs(grid2.zMax - 1.25) < 1e-4)

  // Verify scene-instance affine placement overlaps the two components in composited mode
  // without silently downsampling below the native component resolution.
  const compositedMats = materializeClip3dReliefs({
    fileBytes: clipBytes,
    inspection,
  })
  assert.equal(compositedMats.length, 1)
  const compGrid = compositedMats[0].grid
  assert.ok(compGrid.nx >= 503, `expected native composite width >= 503, got ${compGrid.nx}`)
  assert.ok(compGrid.nx * compGrid.ny > 240_000, `expected >240k native cells without downsampling, got ${compGrid.nx * compGrid.ny}`)
  assert.ok(compGrid.xMin > 4.2 && compGrid.xMin < 4.3, `expected placed xMin ≈ 4.26, got ${compGrid.xMin}`)
  assert.ok(compGrid.xMax > 7.8 && compGrid.xMax < 7.9, `expected placed xMax ≈ 7.81, got ${compGrid.xMax}`)
  assert.ok(compGrid.yMin > 2.2 && compGrid.yMin < 2.3, `expected placed yMin ≈ 2.23, got ${compGrid.yMin}`)
  assert.ok(compGrid.yMax > 5.2 && compGrid.yMax < 5.3, `expected placed yMax ≈ 5.24, got ${compGrid.yMax}`)
  assert.ok(Math.abs(compGrid.zMax - 1.25) < 0.01, `expected composited zMax ≈ 1.25, got ${compGrid.zMax}`)

  // Trailing bytes shorter than a 10-byte chunk header are ignored rather than rejected.
  const paddedClip = new Uint8Array(clipBytes.byteLength + 4)
  paddedClip.set(clipBytes, 0)
  const paddedInspection = inspectClip3dBuffer(paddedClip)
  assert.equal(paddedInspection.components.length, 2)

  // Tessellate composited relief via client
  const copyBuf = new Uint8Array(clipBytes).buffer
  const compositedRes = await tessellateClip3dFile(copyBuf, {
    surfaceToleranceInSourceUnits: 0.005,
  })
  assert.equal(compositedRes.sourceUnits, 'inch')
  assert.equal(compositedRes.bodies.length, 1)
  assert.ok(compositedRes.bodies[0].mesh.index.length >= 6)
})

test('Limits report VectricImportError rather than silently downsampling', () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)

  assert.throws(
    () =>
      materializeClip3dReliefs({
        fileBytes: clipBytes,
        inspection,
        maxCompositeCells: 50_000,
      }),
    (err: unknown) => err instanceof VectricImportError && err.code === 'out-of-memory',
  )

  assert.throws(
    () => chooseOutputGridDimensions(100, 100, 0.01),
    (err: unknown) => err instanceof VectricImportError && err.code === 'out-of-memory',
  )

  const grid = decodeClip3dComponentGrid(clipBytes, inspection.components[0].stream)
  assert.throws(
    () =>
      triangulateReliefGrid(grid, {
        surfaceTolerance: 0.001,
        maxTriangles: 100,
      }),
    (err: unknown) =>
      err instanceof VectricImportError &&
      err.code === 'too-many-triangles' &&
      err.limit === 100,
  )
})

test('Negative inputs: truncated streams, oversized headers, and corrupt LZMA throw VectricImportError', async () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)
  const desc0 = inspection.components[0].stream
  const compSlice = clipBytes.subarray(desc0.compressedOffset, desc0.compressedOffset + desc0.compressedLength)

  // 1. Truncated container (mid-chunk payload) and truncated LZMA stream
  assert.throws(
    () => inspectClip3dBuffer(clipBytes.subarray(0, 75)),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )
  assert.throws(
    () => inspectClip3dBuffer(clipBytes.subarray(0, desc0.compressedOffset + 16)),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )
  assert.throws(
    () => decodeLzmaRaw(desc0.lzmaProps, compSlice.subarray(0, 3), desc0.uncompressedLength),
    (err: unknown) => err instanceof VectricImportError && err.code === 'lzma-failed',
  )
  assert.throws(
    () => decodeLzmaRaw(desc0.lzmaProps, compSlice.subarray(0, Math.floor(compSlice.byteLength / 4)), desc0.uncompressedLength),
    (err: unknown) => err instanceof VectricImportError && err.code === 'lzma-failed',
  )

  // 2. Oversized uncompressed length (up to 4 GB) rejected before allocating
  assert.throws(
    () => decodeLzmaRaw(desc0.lzmaProps, compSlice, 0xffffffff),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )
  assert.throws(
    () => decodeLzmaRaw(desc0.lzmaProps, compSlice, MAX_LZMA_UNCOMPRESSED_BYTES + 1),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )
  const oversizedUncompClip = new Uint8Array(clipBytes)
  // In `(8, 0)` chunk, `uncompLen` lives at `compressedOffset - 9` (`chunkStart + 17`).
  new DataView(oversizedUncompClip.buffer).setUint32(desc0.compressedOffset - 9, 0xffffffff, true)
  assert.throws(
    () => inspectClip3dBuffer(oversizedUncompClip),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )
  await assert.rejects(
    () => tessellateClip3dFile(oversizedUncompClip.buffer.slice(0), { surfaceToleranceInSourceUnits: 0.005 }),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )

  // 3. Oversized grid dimensions (`nx * ny`) rejected before allocating/viewing heights
  assert.throws(
    () => validateReliefGridDimensions(50_000, 50_000),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )
  assert.throws(
    () => validateReliefGridDimensions(4001, 4001),
    (err: unknown) =>
      err instanceof VectricImportError &&
      err.code === 'corrupt-archive' &&
      (err.detail?.includes(MAX_RELIEF_GRID_CELLS.toLocaleString()) ?? false),
  )
  const bogusHeader = new Uint8Array(64)
  const bogusView = new DataView(bogusHeader.buffer)
  bogusView.setUint32(0, 2, true)
  bogusView.setUint32(4, 1, true)
  bogusView.setUint32(8, 50_000, true)
  bogusView.setUint32(12, 50_000, true)
  assert.throws(
    () => parseDecompressedReliefBytes(bogusHeader),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )

  // 4. Corrupt LZMA properties, range-coder header byte, and compressed bitstream
  assert.throws(
    () => decodeLzmaRaw(new Uint8Array([0xff, 0, 0, 0x10, 0]), compSlice, 64),
    (err: unknown) => err instanceof VectricImportError && err.code === 'lzma-failed',
  )
  const badHeaderByte = new Uint8Array(compSlice)
  badHeaderByte[0] = 0x01
  assert.throws(
    () => decodeLzmaRaw(desc0.lzmaProps, badHeaderByte, 64),
    (err: unknown) => err instanceof VectricImportError && err.code === 'lzma-failed',
  )
  const corruptClip = new Uint8Array(clipBytes)
  corruptClip[desc0.compressedOffset] = 0x7f
  assert.throws(
    () => inspectClip3dBuffer(corruptClip),
    (err: unknown) => err instanceof VectricImportError && err.code === 'lzma-failed',
  )
  const flippedPayload = new Uint8Array(compSlice)
  for (let i = 5; i < Math.min(flippedPayload.byteLength, 256); i += 1) {
    flippedPayload[i] ^= 0xa5
  }
  assert.throws(
    () => decodeLzmaRaw(desc0.lzmaProps, flippedPayload, desc0.uncompressedLength),
    (err: unknown) => err instanceof VectricImportError && err.code === 'lzma-failed',
  )
})

test('Sentinel exclusion in bilinear relief sampling and combine modes', () => {
  const sampleGrid: DecodedReliefGrid = {
    version: 5,
    units: 'inch',
    nx: 2,
    ny: 2,
    xMin: 0,
    yMin: 0,
    xMax: 2,
    yMax: 2,
    dx: 1,
    dy: 1,
    ox: 0,
    oy: 0,
    zMin: 0.5,
    zMax: 0.5,
    heights: new Float32Array([0.5, 0.5, 0.5, TRANSPARENT_RELIEF_SENTINEL]),
  }
  const nearCorner = sampleReliefBilinear(sampleGrid, 0.6, 0.6)
  assert.ok(Math.abs(nearCorner - 0.5) < 1e-6)
  const deepInTransparent = sampleReliefBilinear(sampleGrid, 0.9, 0.9)
  assert.equal(deepInTransparent, TRANSPARENT_RELIEF_SENTINEL)

  assert.equal(combineModeFromCode(0), 'add')
  assert.equal(combineModeFromCode(1), 'subtract')
  assert.equal(combineModeFromCode(2), 'merge-high')
  assert.equal(combineModeFromCode(3), 'merge-low')
  assert.equal(combineModeFromCode(4), 'multiply')

  assert.equal(combineHeights(0.4, 0.25, 'add'), 0.65)
  assert.ok(Math.abs(combineHeights(0.4, 0.25, 'subtract') - 0.15) < 1e-6)
  assert.equal(combineHeights(0.4, 0.25, 'merge-low'), 0.25)
  assert.equal(combineHeights(0.4, 0.25, 'merge-high'), 0.4)
  assert.ok(Math.abs(combineHeights(0.4, 0.25, 'multiply') - 0.1) < 1e-6)
  assert.equal(combineHeights(TRANSPARENT_RELIEF_SENTINEL, 0.25, 'multiply'), TRANSPARENT_RELIEF_SENTINEL)
})
