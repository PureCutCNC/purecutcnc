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
  TRANSPARENT_RELIEF_SENTINEL,
  combineModeFromCode,
  decodeClip3dComponentGrid,
  inspectClip3dBuffer,
  type DecodedReliefGrid,
} from './clip3d'
import {
  combineHeights,
  materializeClip3dReliefs,
  sampleReliefBilinear,
} from './compositor'
import { decodeLzmaRaw, parseLzmaProperties } from './lzma'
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
  const compositedMats = materializeClip3dReliefs({
    fileBytes: clipBytes,
    inspection,
  })
  assert.equal(compositedMats.length, 1)
  const compGrid = compositedMats[0].grid
  assert.ok(compGrid.xMin > 4.2 && compGrid.xMin < 4.3, `expected placed xMin ≈ 4.26, got ${compGrid.xMin}`)
  assert.ok(compGrid.xMax > 7.8 && compGrid.xMax < 7.9, `expected placed xMax ≈ 7.81, got ${compGrid.xMax}`)
  assert.ok(compGrid.yMin > 2.2 && compGrid.yMin < 2.3, `expected placed yMin ≈ 2.23, got ${compGrid.yMin}`)
  assert.ok(compGrid.yMax > 5.2 && compGrid.yMax < 5.3, `expected placed yMax ≈ 5.24, got ${compGrid.yMax}`)
  assert.ok(Math.abs(compGrid.zMax - 1.25) < 0.01, `expected composited zMax ≈ 1.25, got ${compGrid.zMax}`)

  // Tessellate composited relief via client
  const copyBuf = new Uint8Array(clipBytes).buffer
  const compositedRes = await tessellateClip3dFile(copyBuf, {
    surfaceToleranceInSourceUnits: 0.005,
  })
  assert.equal(compositedRes.sourceUnits, 'inch')
  assert.equal(compositedRes.bodies.length, 1)
  assert.ok(compositedRes.bodies[0].mesh.index.length >= 6)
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
