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
import { getManifoldModule, buildCombinedModelSolid } from '../../engine/csg'
import {
  clearImportedModelCaches,
  computeMeshBounds,
  flipImportedMeshPlanY,
  loadPersistedBufferGeometryChunks,
  loadPersistedTriangleMesh,
  normalizeImportedMeshForStorage,
  serializeImportedMesh,
} from '../../engine/importedMesh'
import { chunkIndexedMeshBuffers, computeVertexNormalsArray } from '../../engine/meshChunking'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { useProjectStore } from '../../store/projectStore'
import { getProfileBounds, getStockBounds } from '../../types/project'
import { CfbArchive, byteSliceSourceFromBytes } from './cfb'
import { AsyncArchiveReader } from './carchive'
import {
  MAX_RELIEF_GRID_CELLS,
  TRANSPARENT_RELIEF_SENTINEL,
  combineModeFromCode,
  decodeClip3dComponentGrid,
  inspectClip3dBuffer,
  parseDecompressedReliefBytes,
  readClip3dUtf16String,
  validateReliefGridDimensions,
  type DecodedReliefGrid,
} from './clip3d'
import {
  PoolReliefCache,
  chooseOutputGridDimensions,
  combineHeights,
  materializeClip3dReliefs,
  materializeCrv3dSheetReliefs,
  sampleReliefBilinear,
} from './compositor'
import {
  IDENTITY_MAT3,
  parseCrv3dArchive,
  parseVdContour,
  summarizeCrv3dDocument,
  type Crv3dDocumentData,
  type VectricCadContourEntity,
  type VectricCadSheet,
  type VectricPoolEntryDescriptor,
  type VectricSceneNode,
} from './crv3d'
import { VectricImportError } from './errors'
import {
  triangulateReliefGrid,
  triangulateReliefGridIslands,
  triangulateSheetReliefSurfaces,
  transformVectricReliefMeshInPlace,
  type RawMeshBuffers,
} from './heightfieldMesh'
import { MAX_LZMA_UNCOMPRESSED_BYTES, decodeLzmaRaw, parseLzmaProperties } from './lzma'
import {
  importCrv3dSheetProject,
  primeCrv3dImportCaches,
  serializeProjectAsCamj,
} from './buildCrv3dProjects'
import { convertVectricContourToProfile } from './vectorsAndTabs'
import { inspectCrv3dFile, tessellateClip3dFile, type VectricWorkerHandle } from './vectricImportClient'
import type { VectricProgressEvent, VectricWorkerRequest, VectricWorkerResponse } from './vectricProtocol'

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

test('Real .crv3d fixture parses lazily (skipping Toolpaths/ToolpathData) and converts cleanly as an unsaved project', async () => {
  const crvBytes = readFixture('torture_test.crv3d')

  const probe = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const tpInfo = probe.getStreamInfo('Toolpaths/ToolpathData')
  assert.ok(tpInfo && tpInfo.size > 0, 'expected Toolpaths/ToolpathData stream in fixture')

  const doc = await parseCrv3dArchive(probe)
  const summary = summarizeCrv3dDocument(doc)
  assert.equal(summary.productName, 'Aspire')
  assert.equal(summary.versionLabel, '12.010')
  assert.ok(summary.previewDataUrl?.startsWith('data:image/'))
  assert.equal(summary.sheets.length, 1)
  assert.equal(summary.totalLayers, 4)
  assert.equal(summary.totalPoolModels, 4)

  const sheet = summary.sheets[0]
  assert.equal(sheet.name, 'Sheet 1')
  assert.equal(sheet.widthIn, 10)
  assert.equal(sheet.heightIn, 10)
  assert.equal(sheet.thicknessIn, 1)
  assert.equal(sheet.vectorCount, 29)
  assert.equal(sheet.topComponentCount, 8)

  const blob = new Blob([crvBytes.slice().buffer])
  const compRes = await importCrv3dSheetProject(blob, {
    baseProjectName: 'torture_test',
    targetUnits: 'inch',
    sheetUuid: sheet.sheetUuid,
    surfaceTolerance: 0.005,
  })

  const serializedCamj = serializeProjectAsCamj(compRes.project)
  const decoded = decodeProjectFormat(JSON.parse(serializedCamj))
  assert.equal(decoded.convertedLegacy, false)

  const stockBounds = getStockBounds(compRes.project.stock)
  assert.equal(stockBounds.maxX - stockBounds.minX, 10)
  assert.equal(stockBounds.maxY - stockBounds.minY, 10)
  assert.equal(compRes.project.stock.thickness, 1)
  assert.deepEqual(
    compRes.project.featureFolders.map((f) => f.name),
    ['Layer 1', 'Layer 2', 'Layer 3'],
  )
  // 29 vector contours (17 plain contours + 12 outlined glyphs across 2 txtBlocks) + 3 split 3D relief islands = 32 features
  assert.equal(compRes.project.features.length, 32)
  for (const feat of compRes.project.features) {
    const def = compRes.project.featureDefinitions[feat.definitionId]
    assert.equal(def.operation, def.kind === 'stl' ? 'model' : 'line')
  }
  const assetIds = Object.keys(compRes.project.modelAssets)
  assert.equal(assetIds.length, 3)
  const reliefMeshes = assetIds.map((id) => loadPersistedTriangleMesh(compRes.project.modelAssets[id]))
  for (const reliefMesh of reliefMeshes) {
    assert.ok(reliefMesh && reliefMesh.index.length >= 6)
    assert.ok(reliefMesh.bounds.minX >= -1e-4, `expected sheet-clipped minX >= 0, got ${reliefMesh.bounds.minX}`)
  }
  const maxReliefZ = Math.max(...reliefMeshes.map((m) => m!.bounds.maxZ))
  assert.ok(
    maxReliefZ > 0.88 && maxReliefZ <= 0.91,
    `expected composited maxZ ≈ 0.899, got ${maxReliefZ}`,
  )

  assert.equal(compRes.report.sheetName, 'Sheet 1')
  assert.ok(compRes.report.findings.some((f) => f.category === 'stock' && f.code === 'stock-imported' && f.status === 'mapped'))
  assert.ok(compRes.report.findings.some((f) => f.category === 'vectors' && f.code === 'vectors-converted' && f.status === 'mapped'))
  assert.ok(compRes.report.findings.some((f) => f.category === 'reliefs' && f.code === 'reliefs-tessellated' && f.status === 'mapped'))
  assert.ok(compRes.report.findings.some((f) => f.category === 'toolpaths' && f.code === 'toolpaths-skipped' && f.status === 'unsupported'))

  // Loading an imported project directly into the store with `markDirty: true` leaves it unsaved with no file path,
  // primes the mesh/chunk caches, and still round-trips identically through `saveProject()` -> `openProjectFromText()`.
  useProjectStore.getState().loadProject(compRes.project, { filePath: null, markDirty: true })
  primeCrv3dImportCaches(compRes)
  const storeAfterImport = useProjectStore.getState()
  assert.equal(storeAfterImport.filePath, null)
  assert.equal(storeAfterImport.dirty, true)
  assert.equal(storeAfterImport.loadWarning, null)
  for (const id of assetIds) {
    const chunks = loadPersistedBufferGeometryChunks(storeAfterImport.project.modelAssets[id], false)
    assert.ok(chunks && chunks.length >= 1)
    for (const c of chunks) c.dispose()
  }
  const savedAfterImport = storeAfterImport.saveProject()
  useProjectStore.getState().openProjectFromText(savedAfterImport, null, { markDirty: true })
  assert.equal(Object.keys(useProjectStore.getState().project.modelAssets).length, assetIds.length)
  clearImportedModelCaches()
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

test('Negative inputs: truncated streams, oversized headers, and corrupt CFB/LZMA throw VectricImportError', async () => {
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

  // 5. Negative MS-CFB (.crv3d) tests: invalid magic, truncated header, oversized FAT sector claim
  const crvBytes = readFixture('torture_test.crv3d')
  await assert.rejects(
    () => CfbArchive.open(byteSliceSourceFromBytes(crvBytes.subarray(0, 128))),
    (err: unknown) => err instanceof VectricImportError && err.code === 'invalid-container',
  )
  const badMagic = new Uint8Array(crvBytes.subarray(0, 1024))
  badMagic[0] = 0x00
  await assert.rejects(
    () => CfbArchive.open(byteSliceSourceFromBytes(badMagic)),
    (err: unknown) => err instanceof VectricImportError && err.code === 'invalid-container',
  )
  const oversizedFat = new Uint8Array(crvBytes.subarray(0, 4096))
  new DataView(oversizedFat.buffer).setUint32(0x2c, 0x0fffffff, true)
  await assert.rejects(
    () => CfbArchive.open(byteSliceSourceFromBytes(oversizedFat)),
    (err: unknown) => err instanceof VectricImportError && err.code === 'corrupt-archive',
  )
  const badMiniShift = new Uint8Array(crvBytes.subarray(0, 4096))
  new DataView(badMiniShift.buffer).setUint16(0x20, 30, true)
  await assert.rejects(
    () => CfbArchive.open(byteSliceSourceFromBytes(badMiniShift)),
    (err: unknown) => err instanceof VectricImportError && err.code === 'unsupported-version',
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

function assertWatertightManifold(mesh: RawMeshBuffers): void {
  const { index, triangleCount, vertexCount } = mesh
  assert.equal(index.length, triangleCount * 3)
  assert.ok(triangleCount >= 4)
  // Pack directed half-edge `(a, b)` into a BigInt key for exact 2-manifold pairing
  const directed = new Map<bigint, number>()
  const stride = BigInt(vertexCount)
  for (let t = 0; t < triangleCount; t += 1) {
    const i0 = index[t * 3]
    const i1 = index[t * 3 + 1]
    const i2 = index[t * 3 + 2]
    assert.ok(i0 !== i1 && i1 !== i2 && i2 !== i0, `degenerate triangle ${t}`)
    const edges: [number, number][] = [
      [i0, i1],
      [i1, i2],
      [i2, i0],
    ]
    for (const [a, b] of edges) {
      const key = BigInt(a) * stride + BigInt(b)
      const prev = directed.get(key) ?? 0
      assert.equal(prev, 0, `duplicate directed half-edge (${a} -> ${b})`)
      directed.set(key, 1)
    }
  }
  for (const key of directed.keys()) {
    const a = key / stride
    const b = key % stride
    const rev = b * stride + a
    assert.equal(directed.get(rev), 1, `unpaired boundary half-edge (${a} -> ${b})`)
  }
}

function measureMaxVerticalDeviation(grid: DecodedReliefGrid, mesh: RawMeshBuffers): number {
  const { nx, ny, heights, xMin, yMin, xMax, yMax, ox, oy } = grid
  const { positions, index, triangleCount } = mesh
  const stepX = (xMax - xMin) / (nx - 1)
  const stepY = (yMax - yMin) / (ny - 1)
  const x0Origin = ox + xMin
  const y0Origin = oy + yMin

  let maxDev = 0
  let checkedSamples = 0

  for (let t = 0; t < triangleCount; t += 1) {
    const i0 = index[t * 3] * 3
    const i1 = index[t * 3 + 1] * 3
    const i2 = index[t * 3 + 2] * 3
    const ax = positions[i0]
    const ay = positions[i0 + 1]
    const az = positions[i0 + 2]
    const bx = positions[i1]
    const by = positions[i1 + 1]
    const bz = positions[i1 + 2]
    const cx = positions[i2]
    const cy = positions[i2 + 1]
    const cz = positions[i2 + 2]

    // Top-surface triangles have strictly positive +Z cross product
    const area2 = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
    if (area2 <= 1e-12) continue

    const gx0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - x0Origin) / stepX - 1e-4))
    const gx1 = Math.min(nx - 1, Math.ceil((Math.max(ax, bx, cx) - x0Origin) / stepX + 1e-4))
    const gy0 = Math.max(0, Math.floor((Math.min(ay, by, cy) - y0Origin) / stepY - 1e-4))
    const gy1 = Math.min(ny - 1, Math.ceil((Math.max(ay, by, cy) - y0Origin) / stepY + 1e-4))

    for (let iy = gy0; iy <= gy1; iy += 1) {
      const py = y0Origin + iy * stepY
      const row = iy * nx
      for (let ix = gx0; ix <= gx1; ix += 1) {
        const zRaw = heights[row + ix]
        if (!Number.isFinite(zRaw) || zRaw >= 1e6) continue
        const px = x0Origin + ix * stepX
        const w1 = ((px - ax) * (cy - ay) - (cx - ax) * (py - ay)) / area2
        const w2 = ((bx - ax) * (py - ay) - (px - ax) * (by - ay)) / area2
        const w0 = 1 - w1 - w2
        if (w0 < -1e-5 || w1 < -1e-5 || w2 < -1e-5) continue
        const zMesh = az + w1 * (bz - az) + w2 * (cz - az)
        const dev = Math.abs(zMesh - zRaw)
        if (dev > maxDev) maxDev = dev
        checkedSamples += 1
      }
    }
  }

  assert.ok(checkedSamples > 0, 'expected to check at least one heightfield sample')
  return maxDev
}

test('Adaptive quadtree mesher stays within surfaceTolerance and 2-manifold on real .3dClip fixture', () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)
  const [surface] = materializeClip3dReliefs({ fileBytes: clipBytes, inspection })
  const grid = surface.grid

  const fineTol = 0.0005
  const medTol = 0.005
  const coarseTol = 0.02

  const fineMesh = triangulateReliefGrid(grid, { surfaceTolerance: fineTol })
  const medMesh = triangulateReliefGrid(grid, { surfaceTolerance: medTol })
  const coarseMesh = triangulateReliefGrid(grid, { surfaceTolerance: coarseTol })

  assertWatertightManifold(fineMesh)
  assertWatertightManifold(medMesh)
  assertWatertightManifold(coarseMesh)

  assert.ok(
    fineMesh.triangleCount < 2_000_000,
    `expected fine mesh < 2M triangles, got ${fineMesh.triangleCount}`,
  )
  assert.ok(
    medMesh.triangleCount < fineMesh.triangleCount,
    `expected med (${medMesh.triangleCount}) < fine (${fineMesh.triangleCount})`,
  )
  assert.ok(
    coarseMesh.triangleCount < medMesh.triangleCount,
    `expected coarse (${coarseMesh.triangleCount}) < med (${medMesh.triangleCount})`,
  )

  const fineDev = measureMaxVerticalDeviation(grid, fineMesh)
  const medDev = measureMaxVerticalDeviation(grid, medMesh)
  const coarseDev = measureMaxVerticalDeviation(grid, coarseMesh)

  assert.ok(fineDev <= fineTol + 1e-5, `fine max deviation ${fineDev} exceeded ${fineTol}`)
  assert.ok(medDev <= medTol + 1e-5, `med max deviation ${medDev} exceeded ${medTol}`)
  assert.ok(coarseDev <= coarseTol + 1e-5, `coarse max deviation ${coarseDev} exceeded ${coarseTol}`)
})

test('Adaptive quadtree mesher handles dense 2920x1074 multi-scale relief under 2M triangles at 0.0005 in', () => {
  const nx = 2920
  const ny = 1074
  const width = 8.76
  const height = 3.22
  const heights = new Float32Array(nx * ny)
  heights.fill(TRANSPARENT_RELIEF_SENTINEL)

  // Smooth elliptical body with localized high-frequency fin ridges and spots
  const cx = (nx - 1) * 0.5
  const cy = (ny - 1) * 0.5
  const rx = nx * 0.44
  const ry = ny * 0.42
  for (let iy = 0; iy < ny; iy += 1) {
    const dy = (iy - cy) / ry
    const dy2 = dy * dy
    const row = iy * nx
    for (let ix = 0; ix < nx; ix += 1) {
      const dx = (ix - cx) / rx
      const r2 = dx * dx + dy2
      if (r2 > 1) continue
      let z = 0.65 * Math.sqrt(Math.max(0, 1 - r2))
      // Localized fin-ridge patch on the dorsal region
      if (dx > -0.25 && dx < 0.25 && dy > 0.45 && dy < 0.85) {
        z += 0.025 * Math.sin(ix * 0.45) * Math.sin(iy * 0.2)
      }
      // Small localized spots
      if (dx > -0.1 && dx < 0.35 && dy > -0.2 && dy < 0.25) {
        const sx = Math.sin(ix * 0.18)
        const sy = Math.sin(iy * 0.18)
        if (sx * sy > 0.85) z += 0.015
      }
      heights[row + ix] = z
    }
  }

  const denseGrid: DecodedReliefGrid = {
    version: 2,
    units: 'inch',
    nx,
    ny,
    xMin: 0,
    yMin: 0,
    xMax: width,
    yMax: height,
    dx: width / nx,
    dy: height / ny,
    ox: 0,
    oy: 0,
    zMin: 0,
    zMax: 0.675,
    heights,
  }

  const tol = 0.0005
  const mesh = triangulateReliefGrid(denseGrid, { surfaceTolerance: tol })
  assert.ok(
    mesh.triangleCount < 1_000_000,
    `expected dense 2920x1074 relief comfortably under 2M limit, got ${mesh.triangleCount}`,
  )
  assertWatertightManifold(mesh)
  const maxDev = measureMaxVerticalDeviation(denseGrid, mesh)
  assert.ok(maxDev <= tol + 1e-5, `dense grid max deviation ${maxDev} exceeded ${tol}`)
})

test('readClip3dUtf16String stops at the first embedded NUL before trailing junk bytes', () => {
  const payloadStr = 'Aspire\0\0\ud3e2\u2b6e\u5f00\u8000'
  const buf = new Uint8Array(3 + payloadStr.length * 2)
  buf[0] = 0x01
  new DataView(buf.buffer).setUint16(1, payloadStr.length, true)
  for (let i = 0; i < payloadStr.length; i += 1) {
    new DataView(buf.buffer).setUint16(3 + i * 2, payloadStr.charCodeAt(i), true)
  }
  const decoded = readClip3dUtf16String(buf, 0)
  assert.equal(decoded.value, 'Aspire')
  assert.equal(decoded.nextOffset, buf.byteLength)
})

test('PoolReliefCache normalizes metric .crv3d reliefs to canonical inches even when header u32[1] === 1', async () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)
  const desc = inspection.components[0].stream
  const guid = '00112233445566778899aabbccddeeff'
  const entries = new Map<string, VectricPoolEntryDescriptor>([
    [
      guid,
      {
        modelGuidHex: guid,
        name: 'Metric Component',
        reliefClass: 'rlfModelRelief',
        stlHint: null,
        streamOffset: desc.compressedOffset,
        compressedLength: desc.compressedLength,
        uncompressedLength: desc.uncompressedLength,
        lzmaProps: desc.lzmaProps,
      },
    ],
  ])

  const src = byteSliceSourceFromBytes(clipBytes)
  const inchGrid = await new PoolReliefCache(src, entries, 2, 'inch').get(guid)
  const mmGrid = await new PoolReliefCache(src, entries, 2, 'mm').get(guid)
  assert.ok(inchGrid && mmGrid)
  assert.equal(mmGrid.units, 'inch')
  assert.ok(Math.abs(mmGrid.xMax - inchGrid.xMax / 25.4) < 1e-6)
  assert.ok(Math.abs(mmGrid.yMax - inchGrid.yMax / 25.4) < 1e-6)
  assert.ok(Math.abs(mmGrid.dx - inchGrid.dx / 25.4) < 1e-7)
  assert.ok(Math.abs(mmGrid.zMax - inchGrid.zMax / 25.4) < 1e-6)

  // `.crv` embedded 3D clipart (`cmMeshModel`) decodes and normalizes identically; unknown classes return null.
  const meshGuid = '11223344556677889900aabbccddeeff'
  const unknownGuid = '22334455667788990011aabbccddeeff'
  entries.set(meshGuid, {
    ...entries.get(guid)!,
    modelGuidHex: meshGuid,
    name: 'Clipart Mesh Model',
    reliefClass: 'cmMeshModel',
  })
  entries.set(unknownGuid, {
    ...entries.get(guid)!,
    modelGuidHex: unknownGuid,
    name: 'Unsupported Pool Entry',
    reliefClass: 'unknownModelClass',
  })
  const meshMmGrid = await new PoolReliefCache(src, entries, 4, 'mm').get(meshGuid)
  assert.ok(meshMmGrid)
  assert.equal(meshMmGrid.units, 'inch')
  assert.ok(Math.abs(meshMmGrid.xMax - mmGrid.xMax) < 1e-6)
  assert.ok(Math.abs(meshMmGrid.zMax - mmGrid.zMax) < 1e-6)
  assert.equal(await new PoolReliefCache(src, entries, 4, 'mm').get(unknownGuid), null)
})

test('Real metric multi-sheet .crv3d fixture preserves sheet names, datum offset, vectors, and 3D relief in mm and inches', async () => {
  const crvBytes = readFixture('metric_test.crv3d')
  const probe = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const doc = await parseCrv3dArchive(probe)
  const summary = summarizeCrv3dDocument(doc)

  assert.equal(summary.productName, 'Aspire')
  assert.equal(summary.versionLabel, '12.010')
  assert.equal(summary.sourceUnits, 'mm')
  assert.equal(summary.sheets.length, 2)
  assert.equal(summary.totalPoolModels, 1)

  const sheet1 = summary.sheets.find((s) => s.name === 'first sheet')
  const sheet2 = summary.sheets.find((s) => s.name === 'Sheet 2')
  assert.ok(sheet1, 'expected sheet named "first sheet"')
  assert.ok(sheet2, 'expected sheet named "Sheet 2"')

  for (const s of [sheet1, sheet2]) {
    assert.equal(s.sourceUnits, 'mm')
    assert.ok(Math.abs(s.widthIn - 200 / 25.4) < 1e-6)
    assert.ok(Math.abs(s.heightIn - 200 / 25.4) < 1e-6)
    assert.ok(Math.abs(s.thicknessIn - 18 / 25.4) < 1e-6)
  }
  assert.equal(sheet1.vectorCount, 1)
  assert.equal(sheet1.topComponentCount, 1)
  assert.equal(sheet2.vectorCount, 1)
  assert.equal(sheet2.topComponentCount, 0)

  const blob = new Blob([crvBytes.slice().buffer])

  // Sheet 2 in mm: closed 9-segment nonagon, no 3D reliefs, 200×200×18 mm stock with (-10, +10) mm datum offset
  const resSheet2Mm = await importCrv3dSheetProject(blob, {
    baseProjectName: 'metric_test',
    targetUnits: 'mm',
    sheetUuid: sheet2.sheetUuid,
    surfaceTolerance: 0.05,
  })
  const stock2Mm = getStockBounds(resSheet2Mm.project.stock)
  assert.ok(Math.abs(stock2Mm.maxX - stock2Mm.minX - 200) < 1e-4)
  assert.ok(Math.abs(stock2Mm.maxY - stock2Mm.minY - 200) < 1e-4)
  assert.ok(Math.abs(resSheet2Mm.project.stock.thickness - 18) < 1e-4)
  assert.ok(Math.abs(resSheet2Mm.project.origin.x - 10) < 1e-4)
  assert.ok(Math.abs(resSheet2Mm.project.origin.y - 210) < 1e-4)
  assert.equal(resSheet2Mm.project.features.length, 1)
  assert.equal(Object.keys(resSheet2Mm.project.modelAssets).length, 0)
  const nonagonDef = resSheet2Mm.project.featureDefinitions[resSheet2Mm.project.features[0].definitionId]
  assert.equal(nonagonDef.kind, 'polygon')
  assert.equal(nonagonDef.operation, 'line')
  assert.ok(nonagonDef.profile?.closed)
  assert.equal(nonagonDef.profile.segments.length, 9)
  const nonagonBoundsMm = getProfileBounds(nonagonDef.profile)
  assert.ok(nonagonBoundsMm.minX > 22 && nonagonBoundsMm.maxX < 112)
  assert.ok(nonagonBoundsMm.minY > 32 && nonagonBoundsMm.maxY < 121)
  assert.ok(resSheet2Mm.report.findings.some((f) => f.category === 'otherSheets' && f.code === 'other-sheets-omitted'))

  // Sheet 1 ("first sheet") in mm: closed 14-segment 7-pointed star + 10 mm tall composited 3D relief
  const resSheet1Mm = await importCrv3dSheetProject(blob, {
    baseProjectName: 'metric_test',
    targetUnits: 'mm',
    sheetUuid: sheet1.sheetUuid,
    surfaceTolerance: 0.05,
  })
  assert.equal(resSheet1Mm.project.features.length, 2)
  const starDefMm = resSheet1Mm.project.featureDefinitions[resSheet1Mm.project.features[0].definitionId]
  assert.equal(starDefMm.kind, 'polygon')
  assert.equal(starDefMm.operation, 'line')
  assert.ok(starDefMm.profile?.closed)
  assert.equal(starDefMm.profile.segments.length, 14)
  const starBoundsMm = getProfileBounds(starDefMm.profile)
  assert.ok(starBoundsMm.minX > 99 && starBoundsMm.maxX < 159)
  assert.ok(starBoundsMm.minY > 28 && starBoundsMm.maxY < 86)

  const assetIdsMm = Object.keys(resSheet1Mm.project.modelAssets)
  assert.equal(assetIdsMm.length, 1)
  const reliefMeshMm = loadPersistedTriangleMesh(resSheet1Mm.project.modelAssets[assetIdsMm[0]])
  assert.ok(reliefMeshMm && reliefMeshMm.index.length >= 6)
  assert.ok(Math.abs(reliefMeshMm.bounds.minX - 23.6) < 0.25)
  assert.ok(Math.abs(reliefMeshMm.bounds.maxX - 102.1) < 0.25)
  assert.ok(Math.abs(reliefMeshMm.bounds.minY - 24.7) < 0.25)
  assert.ok(Math.abs(reliefMeshMm.bounds.maxY - 92.6) < 0.25)
  assert.ok(Math.abs(reliefMeshMm.bounds.minZ) < 1e-3)
  assert.ok(Math.abs(reliefMeshMm.bounds.maxZ - 10) < 0.05)

  // Converting the same metric sheet into an inch project scales stock, vectors, and relief by 1/25.4
  const resSheet1In = await importCrv3dSheetProject(blob, {
    baseProjectName: 'metric_test',
    targetUnits: 'inch',
    sheetUuid: sheet1.sheetUuid,
    surfaceTolerance: 0.002,
  })
  const stock1In = getStockBounds(resSheet1In.project.stock)
  assert.ok(Math.abs(stock1In.maxX - stock1In.minX - 200 / 25.4) < 1e-4)
  assert.ok(Math.abs(resSheet1In.project.stock.thickness - 18 / 25.4) < 1e-4)
  const starDefIn = resSheet1In.project.featureDefinitions[resSheet1In.project.features[0].definitionId]
  assert.ok(starDefIn.profile)
  const starBoundsIn = getProfileBounds(starDefIn.profile)
  assert.ok(Math.abs(starBoundsIn.minX - starBoundsMm.minX / 25.4) < 1e-4)
  assert.ok(Math.abs(starBoundsIn.maxX - starBoundsMm.maxX / 25.4) < 1e-4)
  const reliefMeshIn = loadPersistedTriangleMesh(Object.values(resSheet1In.project.modelAssets)[0])
  assert.ok(reliefMeshIn)
  assert.ok(Math.abs(reliefMeshIn.bounds.maxZ - 10 / 25.4) < 0.002)
})

test('PoolReliefCache decodes cmMeshModel pool entries identically to rlfModelRelief', async () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)
  const desc = inspection.components[0].stream
  const guid = 'aabbccddeeff00112233445566778899'
  const entries = new Map<string, VectricPoolEntryDescriptor>([
    [
      guid,
      {
        modelGuidHex: guid,
        name: 'Baked Mesh Model',
        reliefClass: 'cmMeshModel',
        stlHint: null,
        streamOffset: desc.compressedOffset,
        compressedLength: desc.compressedLength,
        uncompressedLength: desc.uncompressedLength,
        lzmaProps: desc.lzmaProps,
      },
    ],
  ])

  const grid = await new PoolReliefCache(byteSliceSourceFromBytes(clipBytes), entries, 2, 'inch').get(guid)
  assert.ok(grid)
  assert.equal(grid.nx, 421)
  assert.equal(grid.ny, 421)
})

test('Pre-Aspire 6.5 2dDataV2 schema (u1 < 2) is rejected with unsupported-version instead of corrupt-archive', async () => {
  const legacy2d = new Uint8Array(12)
  const dv = new DataView(legacy2d.buffer)
  dv.setUint32(0, 1, true)
  dv.setUint32(4, 1, true) // pre-Aspire 6.5 schema
  dv.setUint32(8, 0, true)
  const stubCfb = {
    getStreamInfo: (path: string) => (path === 'VectorData/2dDataV2' ? { path, size: legacy2d.byteLength } : undefined),
    readStream: async () => legacy2d,
    createStreamSliceSource: () => byteSliceSourceFromBytes(legacy2d),
    listStreams: () => [],
  } as unknown as CfbArchive
  await assert.rejects(
    () => parseCrv3dArchive(stubCfb),
    (err: unknown) => err instanceof VectricImportError && err.code === 'unsupported-version',
  )
})

test('Bottom-face contours un-mirror along bottomFlipAxis and reverse arc/circle winding', () => {
  const contour: VectricCadContourEntity = {
    kind: 'contour',
    entityGuidHex: '01',
    layerGuidHex: '02',
    sideUuid: 'bottom',
    sheetUuid: 'sheet-1',
    mat3: IDENTITY_MAT3,
    closed: true,
    spans: [
      { type: 'arc', x0: 2, y0: 5, x1: 4, y1: 5, bulge: 1 },
      { type: 'arc', x0: 4, y0: 5, x1: 2, y1: 5, bulge: 1 },
    ],
    tabs: [],
  }
  const placement = {
    sheetX0In: 0,
    sheetX1In: 10,
    sheetY0In: 0,
    sheetY1In: 20,
    bottomFlipAxis: 'y' as const,
    sheetOffsetXIn: 0,
    unitScale: 1,
    targetUnits: 'inch' as const,
    stockThickness: 1,
  }
  const topProfile = convertVectricContourToProfile(contour, IDENTITY_MAT3, placement, 'top')
  const bottomProfile = convertVectricContourToProfile(contour, IDENTITY_MAT3, placement, 'bottom')
  assert.ok(topProfile && bottomProfile)
  // Top circle centered at X=3, Y=(20-5)=15 (start at rightmost X=4); bottom un-mirrored across X=[0,10] centers at X=7, Y=15 (start at X=8) with flipped winding
  assert.ok(Math.abs(topProfile.start.x - 4) < 1e-6)
  assert.ok(Math.abs(bottomProfile.start.x - 8) < 1e-6)
  assert.ok(Math.abs(bottomProfile.start.y - 15) < 1e-6)
  const topSeg = topProfile.segments[0]
  const botSeg = bottomProfile.segments[0]
  assert.equal(topSeg.type, 'circle')
  assert.equal(botSeg.type, 'circle')
  assert.notEqual(topSeg.clockwise, botSeg.clockwise)
})

test('Multi-island bottom relief splits into per-island features, half-turns into stock space, and matches flip axis', async () => {
  const crvBytes = readFixture('metric_test.crv3d')
  const blob = new Blob([crvBytes.slice().buffer])
  const cfbProbe = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const doc = await parseCrv3dArchive(cfbProbe)
  const sheet = doc.sheets[0]

  // Two disjoint boxes in setup-local Y-down mm coordinates: [10..30, 10..30, 10..16] and [140..170, 120..150, 10..15]
  const makeBox = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => ({
    positions: new Float32Array([
      x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
      x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
    ]),
    index: new Uint32Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
      0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5,
      2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
    ]),
    bounds: { minX: x0, minY: y0, minZ: z0, maxX: x1, maxY: y1, maxZ: z1 },
  })
  // Two disjoint boxes in setup-local Y-up inch coordinates (normalized by 25.4 into [10..30] and [140..170] mm)
  const s = 1 / 25.4
  const b1 = makeBox(10 * s, -30 * s, 10 * s, 30 * s, -10 * s, 16 * s)
  const b2 = makeBox(140 * s, -150 * s, 10 * s, 170 * s, -120 * s, 15 * s)
  const combinedPositions = new Float32Array(b1.positions.length + b2.positions.length)
  combinedPositions.set(b1.positions, 0)
  combinedPositions.set(b2.positions, b1.positions.length)
  const combinedIndex = new Uint32Array(b1.index.length + b2.index.length)
  combinedIndex.set(b1.index, 0)
  for (let i = 0; i < b2.index.length; i += 1) combinedIndex[b1.index.length + i] = b2.index[i] + 8

  const res = await importCrv3dSheetProject(blob, {
    baseProjectName: 'island_test',
    targetUnits: 'mm',
    sheetUuid: sheet.sheetUuid,
    surfaceTolerance: 0.05,
    tessellateSheet: async () => [
      {
        name: 'Sheet 1 Relief (Bottom)',
        face: 'bottom',
        mesh: {
          positions: combinedPositions,
          index: combinedIndex,
          bounds: { minX: 10 * s, minY: -150 * s, minZ: 10 * s, maxX: 170 * s, maxY: -10 * s, maxZ: 16 * s },
        },
      },
    ],
  })

  const reliefFeatures = res.project.features.filter((f) => res.project.featureDefinitions[f.definitionId].kind === 'stl')
  assert.equal(reliefFeatures.length, 2)
  assert.equal(reliefFeatures[0].authoringFace, 'bottom')
  assert.equal(reliefFeatures[1].authoringFace, 'bottom')
  // Default bottomFlipAxis on metric_test is 'x': Y mirrors across 200mm and Z mirrors across 18mm
  const def0 = res.project.featureDefinitions[reliefFeatures[0].definitionId]
  const def1 = res.project.featureDefinitions[reliefFeatures[1].definitionId]
  const pb0 = getProfileBounds(def0.profile!)
  const pb1 = getProfileBounds(def1.profile!)
  assert.ok(pb0.maxX - pb0.minX < 35 && pb1.maxX - pb1.minX < 35, 'each island gets its own tight profile')
  assert.ok(Math.abs(pb0.minY - 170) < 1 && Math.abs(pb0.maxY - 190) < 1)
  assert.ok(Math.abs(pb1.minY - 50) < 1 && Math.abs(pb1.maxY - 80) < 1)
  assert.ok(
    Math.abs(Number(reliefFeatures[0].z_bottom) - 2) < 1e-4
    && Math.abs(Number(reliefFeatures[0].z_top) - 8) < 1e-4,
  )
  const bottomSetup = res.project.setups.find((s) => s.name === 'Bottom')
  assert.ok(bottomSetup)
  assert.equal(bottomSetup.orientation.axis, sheet.bottomFlipAxis)
})

class ByteBuilder {
  private readonly chunks: Uint8Array[] = []
  private total = 0

  pushBytes(b: Uint8Array): void {
    this.chunks.push(b)
    this.total += b.byteLength
  }

  u8(v: number): void {
    this.pushBytes(new Uint8Array([v & 0xff]))
  }

  u16(v: number): void {
    const b = new Uint8Array(2)
    new DataView(b.buffer).setUint16(0, v, true)
    this.pushBytes(b)
  }

  u32(v: number): void {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setUint32(0, v >>> 0, true)
    this.pushBytes(b)
  }

  i32(v: number): void {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setInt32(0, v | 0, true)
    this.pushBytes(b)
  }

  f32(v: number): void {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setFloat32(0, v, true)
    this.pushBytes(b)
  }

  f64(v: number): void {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setFloat64(0, v, true)
    this.pushBytes(b)
  }

  zeros(n: number): void {
    this.pushBytes(new Uint8Array(n))
  }

  newClass(name: string, schema = 1): void {
    this.u16(0xffff)
    this.u16(schema)
    this.u16(name.length)
    this.pushBytes(new TextEncoder().encode(name))
  }

  cstrW(s: string): void {
    this.pushBytes(new Uint8Array([0xff, 0xfe, 0xff, s.length]))
    const b = new Uint8Array(s.length * 2)
    const dv = new DataView(b.buffer)
    for (let i = 0; i < s.length; i += 1) dv.setUint16(i * 2, s.charCodeAt(i), true)
    this.pushBytes(b)
  }

  guid(seed: number): void {
    const b = new Uint8Array(16)
    for (let i = 0; i < 16; i += 1) b[i] = (seed + i * 17) & 0xff
    b[0] = seed || 1
    this.pushBytes(b)
  }

  mat3Identity(): void {
    for (const v of [1, 0, 0, 0, 1, 0, 0, 0, 1]) this.f64(v)
  }

  toUint8Array(): Uint8Array {
    const out = new Uint8Array(this.total)
    let off = 0
    for (const c of this.chunks) {
      out.set(c, off)
      off += c.byteLength
    }
    return out
  }
}

function buildStubMaterialSize(w = 10, h = 8, t = 0.75): Uint8Array {
  const b = new ByteBuilder()
  b.u32(5)
  b.u8(0) // inch
  b.u8(1)
  b.f64(0)
  b.f64(0)
  b.f64(-t)
  b.f64(w)
  b.f64(h)
  b.f64(0)
  b.zeros(8)
  return b.toUint8Array()
}

test('Aspire 6.5–8.0 2D (baseVer=5/6/7, MFC vdContour ver=3/4, charVer=3 txtBlock, preview resync) parses cleanly', async () => {
  const buildLegacy2d = (u1: number, baseVer: number, contourVer: number): Uint8Array => {
    const b = new ByteBuilder()
    b.u32(1)
    b.u32(u1)
    b.u32(1) // layerCount

    b.newClass('vcCadLayer')
    b.u32(4)
    b.guid(0x11)
    b.cstrW('Layer 1')
    b.zeros(9)
    b.u8(1) // visible
    b.u32(3) // preview + txtBlock + contour

    // 1. vcCadModelPreview with internal helper layerGuid=0 (must be skipped by resync)
    b.newClass('vcCadModelPreview')
    b.u32(baseVer)
    b.guid(0x22)
    b.guid(0x11)
    b.zeros(8)
    b.u32(0x80)
    b.u32(0x2a)
    b.u32(0)
    b.u32(0xffffffff)
    b.u16(0) // null utParameterList
    b.zeros(baseVer === 5 ? 4 : baseVer === 6 ? 24 : 28)
    b.u32(1) // subVer
    b.newClass('vcCadContour')
    b.u32(baseVer)
    b.guid(0x23)
    b.zeros(16) // internal helper layerGuid=0
    b.zeros(8)
    b.u32(0x82)
    b.u32(0x2a)
    b.u32(0)
    b.u32(0xffffffff)
    b.zeros(16)

    // 2. txtBlock with charVer=3 (73B tail) and lineVer=1 (32B line tail + 20B pre-baseCurve)
    b.newClass('txtBlock')
    b.u32(baseVer)
    b.guid(0x33)
    b.guid(0x11)
    b.zeros(8)
    b.u32(0x82)
    b.u32(0x2a)
    b.u32(0)
    b.u32(0xffffffff)
    b.u16(0) // null params
    if (baseVer === 5) b.zeros(4)
    else if (baseVer === 6) {
      b.zeros(4)
      b.u32(1)
      b.f64(0)
      b.f64(0)
    } else {
      b.zeros(4)
      b.u32(1)
      b.f64(0)
      b.f64(0)
      b.zeros(4)
    }
    b.u32(4) // subVer
    b.u32(1) // lineCount
    b.newClass('txtLine')
    b.u32(1) // lineVer=1
    b.u32(1) // wordCount
    b.newClass('txtWord')
    b.u32(1)
    b.u32(1) // charCount
    b.newClass('txtChar')
    b.u32(3) // charVer=3 -> 73B tail
    b.u32(0x41)
    b.cstrW('Arial')
    b.f64(0.5)
    b.newClass('vdContourGroup')
    b.u32(3)
    b.u32(1)
    b.newClass('vdContour')
    b.u32(contourVer)
    b.i32(0)
    b.f64(0.001)
    b.u8(1)
    b.zeros(9)
    b.u32(1)
    b.newClass('vdLineSpan')
    b.u32(2)
    b.u32(1)
    for (const v of [0, 0, 0, 1, 0, 0]) b.f64(v)
    b.u32(0)
    b.guid(0x44)
    b.i32(0)
    if (contourVer >= 4) b.u16(0)
    b.zeros(73) // charVer=3 tail
    b.f64(0) // lineOffsetY
    b.cstrW('Arial')
    b.zeros(32) // legacy line tail
    b.zeros(20) // legacy pre-baseCurve
    b.u16(0) // null txtBaseCurve
    b.zeros(12) // trailing txtBlock bytes skipped by resync

    // 3. vcCadPolyline with vdLineSpan + vdArcSpan + vdBezierSpan + vcToolpathTab
    b.newClass('vcCadPolyline')
    b.u32(baseVer)
    b.guid(0x55)
    b.guid(0x11)
    b.zeros(8)
    b.u32(0x82)
    b.u32(0x2a)
    b.u32(0)
    b.u32(0xffffffff)
    b.u16(0)
    if (baseVer === 5) b.zeros(4)
    else if (baseVer === 6) {
      b.zeros(4)
      b.u32(1)
      b.f64(0)
      b.f64(0)
    } else {
      b.zeros(4)
      b.u32(1)
      b.f64(0)
      b.f64(0)
      b.zeros(4)
    }
    b.u32(2) // subVer
    b.newClass('vdContour')
    b.u32(contourVer)
    b.i32(0)
    b.f64(0.001)
    b.u8(1)
    b.zeros(9)
    b.u32(3) // 3 spans
    // Line (0,0)->(2,0)
    b.newClass('vdLineSpan')
    b.u32(2)
    b.u32(1)
    for (const v of [0, 0, 0, 2, 0, 0]) b.f64(v)
    b.u32(0)
    // Arc (2,0)->(2,2) bulge=0.5
    b.newClass('vdArcSpan')
    b.u32(2)
    b.u32(0)
    for (const v of [2, 0, 0, 2, 2, 0]) b.f64(v)
    b.u32(0)
    b.f64(0.5)
    // Bezier (2,2)->(0,0)
    b.newClass('vdBezierSpan')
    b.u32(2)
    b.u32(6)
    for (const v of [2, 2, 0, 0, 0, 0]) b.f64(v)
    b.u32(0)
    for (const v of [1, 2, 0, 1]) b.f64(v)

    b.guid(0x66)
    b.i32(0)
    if (contourVer >= 4) b.u16(0)
    b.u32(1) // tabCount
    b.newClass('vcToolpathTab')
    b.u32(1)
    b.u32(0)
    b.f64(0.5)
    b.u32(1)
    b.u32(1) // polylineVer

    b.zeros(3) // layer trailer
    b.zeros(116) // legacy pre-sheet block
    b.u32(1) // sheetCount
    b.newClass('vcCadSheet')
    b.u32(2) // sheetVer=2
    b.zeros(16)
    return b.toUint8Array()
  }

  for (const [u1, baseVer, contourVer] of [
    [2, 5, 3],
    [3, 6, 4],
    [3, 7, 4],
  ] as const) {
    const d2 = buildLegacy2d(u1, baseVer, contourVer)
    const mat = buildStubMaterialSize()
    const stubCfb = {
      getStreamInfo: (p: string) =>
        p === 'VectorData/2dDataV2'
          ? { path: p, size: d2.byteLength }
          : p === 'VectorData/MaterialSize'
            ? { path: p, size: mat.byteLength }
            : undefined,
      readStream: async (p: string) => (p === 'VectorData/MaterialSize' ? mat : d2),
      createStreamSliceSource: (p: string) => byteSliceSourceFromBytes(p === 'VectorData/MaterialSize' ? mat : d2),
      listStreams: () => [],
    } as unknown as CfbArchive

    const doc = await parseCrv3dArchive(stubCfb)
    assert.equal(doc.sheets.length, 1)
    assert.equal(doc.layers[0].entities.length, 2, `u1=${u1} baseVer=${baseVer}: expected txtBlock + polyline`)
    const polyline = doc.layers[0].entities[1]
    assert.equal(polyline.kind, 'contour')
    assert.equal(polyline.spans.length, 3)
    assert.equal(polyline.tabs.length, 1)
  }
})

test('Aspire 6.5–8.0 3D ObjectData (scene-first, cmNode ver=11/12, modelVer=2/3, modelingPlaneZ footer) parses cleanly', async () => {
  const writeCmCommon = (
    b: ByteBuilder,
    ver: number,
    guidSeed: number,
    cmode: number,
    name: string,
    writeParent: () => void,
  ): void => {
    b.u32(ver)
    b.guid(guidSeed)
    b.u8(1)
    b.u32(cmode)
    b.mat3Identity()
    b.mat3Identity()
    writeParent()
    b.zeros(64) // bb1 + bb2
    b.f32(1) // fScale1
    b.f32(0) // fBaseZ
    b.u16(0) // null utParameterList
    b.zeros(94) // tail94
    b.cstrW(name)
    const postLen = ver === 11 ? 29 : 45
    const post = new Uint8Array(postLen)
    post[0] = 1 // visible
    b.pushBytes(post)
  }

  const buildLegacyObjectData = (cmVer: number, vmmVer: number, modelVer: number, mpZ: number): Uint8Array => {
    const b = new ByteBuilder()
    b.u32(2) // headVer
    b.newClass('VectricModelManager') // class 1, obj 2
    b.u32(vmmVer)
    writeCmCommon(b, cmVer, 0x01, 0, 'Root', () => b.u16(0))
    b.u32(3) // verGrp=3
    b.u32(1) // childCount
    if (vmmVer >= 3) {
      b.newClass('cmLevelNode') // class 3, obj 4
      writeCmCommon(b, cmVer, 0x02, 0, 'Level 1', () => {
        b.newClass('cmRootNode') // class 5, obj 6
        writeCmCommon(b, cmVer, 0x03, 0, 'Root', () => b.u16(0))
        b.u32(3)
        b.u32(1)
        b.u16(4) // OB_REF back-pointer to Level 1
        b.zeros(1 + 4) // verGrp=3 trailer + rootVer
      })
      b.u32(3)
      b.u32(1)
      b.newClass('cmInstanceNode')
      writeCmCommon(b, cmVer, 0x04, 2, 'Relief Inst', () => b.u16(4))
      b.u32(5)
      b.guid(0x77)
      b.zeros(5)
      b.zeros(1) // level verGrp=3 trailer
      b.u32(1) // levelVer=1
      b.u8(0) // level trailing byte
    } else {
      b.newClass('cmInstanceNode')
      writeCmCommon(b, cmVer, 0x04, 2, 'Relief Inst', () => b.u16(2))
      b.u32(5)
      b.guid(0x77)
      b.zeros(5)
    }
    b.zeros(vmmVer >= 3 ? 5 : 1) // VMM trailer

    b.u32(1) // poolCount
    b.newClass('vmmObjectNode')
    b.u32(1)
    b.u32(1)
    b.newClass('cmModelNode')
    writeCmCommon(b, cmVer, 0x77, 0, 'Pool Relief', () => b.u16(0))
    b.u32(modelVer)
    b.zeros(9)
    b.u32(64) // uncomp
    b.u32(5) // propsLen
    b.pushBytes(new Uint8Array([0x5d, 0, 0, 0x10, 0]))
    b.u32(4) // compLen
    b.zeros(4) // fake LZMA payload
    b.zeros(modelVer >= 3 ? 45 : 3)
    b.pushBytes(new Uint8Array([0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0x00]))
    b.f64(mpZ)
    b.cstrW('Canadian Maple')
    return b.toUint8Array()
  }

  for (const [cmVer, vmmVer, modelVer, mpZ] of [
    [11, 2, 2, -0.5],
    [12, 3, 3, -0.25],
  ] as const) {
    const objBytes = buildLegacyObjectData(cmVer, vmmVer, modelVer, mpZ)
    const d2Stub = new ByteBuilder()
    d2Stub.u32(1)
    d2Stub.u32(vmmVer >= 3 ? 3 : 2)
    d2Stub.u32(0)
    d2Stub.zeros(116)
    d2Stub.u32(1)
    d2Stub.newClass('vcCadSheet')
    d2Stub.u32(2)
    d2Stub.zeros(16)
    const mat = buildStubMaterialSize()
    const d2Bytes = d2Stub.toUint8Array()

    const stubCfb = {
      getStreamInfo: (p: string) =>
        p === 'VectorData/2dDataV2'
          ? { path: p, size: d2Bytes.byteLength }
          : p === 'VectorData/MaterialSize'
            ? { path: p, size: mat.byteLength }
            : p === 'ModelObjects/ObjectData'
              ? { path: p, size: objBytes.byteLength }
              : undefined,
      readStream: async (p: string) =>
        p === 'VectorData/MaterialSize' ? mat : p === 'ModelObjects/ObjectData' ? objBytes : d2Bytes,
      createStreamSliceSource: (p: string) =>
        byteSliceSourceFromBytes(p === 'VectorData/MaterialSize' ? mat : p === 'ModelObjects/ObjectData' ? objBytes : d2Bytes),
      listStreams: () => [],
    } as unknown as CfbArchive

    const doc = await parseCrv3dArchive(stubCfb)
    assert.equal(doc.poolEntries.size, 1)
    const scene = doc.sheetScenes.get(doc.activeSheetUuid)
    assert.ok(scene)
    assert.equal(scene.sides[0].modelingPlaneZ, mpZ)
    assert.equal(scene.sides[0].root.children.length, 1)
  }
})


test('PoolReliefCache.getHeader decodes dimensions without populating full heightfield cache', async () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)
  const desc = inspection.components[0].stream
  const guid = '11223344556677889900aabbccddeeff'
  const entries = new Map<string, VectricPoolEntryDescriptor>([
    [
      guid,
      {
        modelGuidHex: guid,
        name: 'Header Only',
        reliefClass: 'rlfModelRelief',
        stlHint: null,
        streamOffset: desc.compressedOffset,
        compressedLength: desc.compressedLength,
        uncompressedLength: desc.uncompressedLength,
        lzmaProps: desc.lzmaProps,
      },
    ],
  ])
  const cache = new PoolReliefCache(byteSliceSourceFromBytes(clipBytes), entries, 4, 'inch')
  const header = await cache.getHeader(guid)
  assert.ok(header)
  assert.equal(header.nx, 421)
  assert.equal(header.ny, 421)
  assert.equal((cache as unknown as { cache: Map<string, unknown> }).cache.size, 0)
  const full = await cache.get(guid)
  assert.ok(full)
  assert.equal(full.nx, header.nx)
  assert.equal((cache as unknown as { cache: Map<string, unknown> }).cache.size, 1)
})

test('triangulateReliefGrid autoRelaxTolerance fits tight maxTriangles while default throws', () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)
  const [surface] = materializeClip3dReliefs({ fileBytes: clipBytes, inspection })

  assert.throws(
    () => triangulateReliefGrid(surface.grid, { surfaceTolerance: 0.0005, maxTriangles: 100_000 }),
    (err: unknown) => err instanceof VectricImportError && err.code === 'too-many-triangles',
  )

  const relaxed = triangulateReliefGrid(surface.grid, {
    surfaceTolerance: 0.0005,
    maxTriangles: 100_000,
    autoRelaxTolerance: true,
  })
  assert.ok(relaxed.triangleCount <= 100_000)
  assert.ok(relaxed.appliedTolerance > 0.0005)
})

test('triangulateReliefGridIslands splits disjoint islands with simplified silhouettes and top-view RGBA', () => {
  const nx = 40
  const ny = 20
  const heights = new Float32Array(nx * ny)
  heights.fill(TRANSPARENT_RELIEF_SENTINEL)
  for (let y = 2; y <= 8; y += 1) {
    for (let x = 2; x <= 8; x += 1) heights[y * nx + x] = 0.25
    for (let x = 28; x <= 36; x += 1) heights[y * nx + x] = 0.35
  }
  const grid: DecodedReliefGrid = {
    version: 5,
    units: 'inch',
    nx,
    ny,
    xMin: 0,
    yMin: 0,
    xMax: 4,
    yMax: 2,
    dx: 0.1,
    dy: 0.1,
    ox: 0,
    oy: 0,
    zMin: 0.25,
    zMax: 0.35,
    heights,
  }
  const islands = triangulateReliefGridIslands(grid, {
    surfaceTolerance: 0.005,
    minSpeckSpanInGridUnits: 0.1,
  })
  assert.equal(islands.length, 2)
  for (const isl of islands) {
    assert.ok(isl.silhouetteLoops.length >= 1)
    assert.ok(isl.silhouetteLoops[0].length >= 6)
    assert.equal(isl.topViewRgba.length, isl.topViewWidth * isl.topViewHeight * 4)
  }
})

test('buildCombinedModelSolid skips model/line features without building solids', async () => {
  const crvBytes = readFixture('torture_test.crv3d')
  const blob = new Blob([crvBytes.slice().buffer])
  const cfb = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const doc = await parseCrv3dArchive(cfb)
  const res = await importCrv3dSheetProject(blob, {
    baseProjectName: 'skip_test',
    targetUnits: 'inch',
    sheetUuid: doc.sheets[0].sheetUuid,
    surfaceTolerance: 0.005,
  })
  const mod = await getManifoldModule()
  const solid = buildCombinedModelSolid(mod, res.project)
  assert.equal(solid, null)
})

test('Multi-component mixed-resolution sheet reliefs resample to budget and report resampledStepIn', async () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)
  const desc0 = inspection.components[0].stream
  const desc1 = inspection.components[1].stream
  const guidA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const guidB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

  const sheet: VectricCadSheet = {
    sheetUuid: 'sheet-mixed-dpi',
    name: 'Mixed DPI Sheet',
    sourceUnits: 'inch',
    x0: 0,
    y0: 0,
    x1: 12,
    y1: 12,
    thickness: 1,
    bottomFlipAxis: 'y',
    rotary: null,
  }

  const makeInstance = (guidHex: string, refPoolGuidHex: string, scaleXY: number): VectricSceneNode => ({
    className: 'cmInstanceNode',
    guidHex,
    name: refPoolGuidHex,
    visible: true,
    combineMode: 'add',
    combineModeCode: 0,
    m1: [scaleXY, 0, 0, 0, scaleXY, 0, 0, 0, 1],
    m2: IDENTITY_MAT3,
    fScale1: 1,
    fBaseZ: 0,
    fZScale: 1,
    tiltOn: false,
    tiltDeg: 0,
    tx0: 0,
    ty0: 0,
    tx1: 0,
    ty1: 0,
    fadeOn: false,
    fadeAmt: 0,
    placedZMin: 0,
    placedZMax: 1,
    children: [],
    levelEffects: [],
    refPoolGuidHex,
  })

  const root: VectricSceneNode = {
    className: 'VectricModelManager',
    guidHex: '00000000000000000000000000000001',
    name: 'Root',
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
    tx1: 0,
    ty1: 0,
    fadeOn: false,
    fadeAmt: 0,
    placedZMin: 0,
    placedZMax: 1,
    children: [
      makeInstance('inst-a', guidA, 2.0),
      makeInstance('inst-b', guidB, 0.25),
    ],
    levelEffects: [],
    refPoolGuidHex: null,
  }

  const poolEntries = new Map<string, VectricPoolEntryDescriptor>([
    [
      guidA,
      {
        modelGuidHex: guidA,
        name: 'Coarse Base',
        reliefClass: 'rlfModelRelief',
        stlHint: null,
        streamOffset: desc0.compressedOffset,
        compressedLength: desc0.compressedLength,
        uncompressedLength: desc0.uncompressedLength,
        lzmaProps: desc0.lzmaProps,
      },
    ],
    [
      guidB,
      {
        modelGuidHex: guidB,
        name: 'Fine Clipart',
        reliefClass: 'cmMeshModel',
        stlHint: null,
        streamOffset: desc1.compressedOffset,
        compressedLength: desc1.compressedLength,
        uncompressedLength: desc1.uncompressedLength,
        lzmaProps: desc1.lzmaProps,
      },
    ],
  ])

  const doc: Crv3dDocumentData = {
    productName: 'VCarve Desktop',
    versionLabel: '12.511',
    sourceUnits: 'inch',
    previewDataUrl: null,
    topSideUuid: 'top',
    bottomSideUuid: null,
    layers: [],
    sheets: [sheet],
    activeSheetUuid: sheet.sheetUuid,
    poolEntries,
    sheetScenes: new Map([[sheet.sheetUuid, { sheetUuid: sheet.sheetUuid, sides: [{ face: 'top', sideUuid: 'top', modelingPlaneZ: 0, root }] }]]),
    skippedToolpathBytes: 0,
  }

  const poolCache = new PoolReliefCache(byteSliceSourceFromBytes(clipBytes), poolEntries, 4, 'inch')
  const surfaces = await materializeCrv3dSheetReliefs({
    doc,
    sheet,
    poolCache,
    surfaceToleranceIn: 0.005,
    maxCompositeCells: 60_000,
  })
  assert.equal(surfaces.length, 1)
  assert.ok(surfaces[0].grid.nx * surfaces[0].grid.ny <= 60_000)
  assert.ok(
    surfaces[0].resampledStepIn !== undefined && surfaces[0].resampledStepIn > 0,
    'expected resampledStepIn to be populated when multi-component union exceeds maxCompositeCells',
  )
})

test('parseVdContour skips V13 <u16 1> + 16-byte aux GUID before tabCount', async () => {
  const bytes: number[] = []
  const pushU16 = (v: number): void => {
    bytes.push(v & 0xff, (v >> 8) & 0xff)
  }
  const pushU32 = (v: number): void => {
    bytes.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff)
  }
  const pushF64 = (v: number): void => {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setFloat64(0, v, true)
    bytes.push(...b)
  }

  pushU16(0xffff)
  pushU16(1)
  pushU16(9)
  for (const ch of 'vdContour') bytes.push(ch.charCodeAt(0))
  pushU32(7) // contourVer = 7
  pushU32(0) // i32
  pushF64(0.001) // tolerance
  bytes.push(0) // closed = false
  for (let i = 0; i < 9; i += 1) bytes.push(0) // 9-byte contour header padding
  pushU32(0) // spanCount = 0
  for (let i = 0; i < 16; i += 1) bytes.push(i + 1) // contour GUID
  pushU32(0) // i32
  pushU16(1) // V13 aux GUID flag
  for (let i = 0; i < 16; i += 1) bytes.push(0xaa)
  pushU32(0) // tabCount = 0

  const reader = new AsyncArchiveReader(byteSliceSourceFromBytes(new Uint8Array(bytes)), 1024, 'test-v13-contour')
  const contour = await parseVdContour(reader)
  assert.equal(contour.closed, false)
  assert.equal(contour.spans.length, 0)
  assert.equal(contour.tabs.length, 0)
  assert.equal(reader.remaining, 0)
})

test('parseVdContour handles legacy V7.0 base vdSpan (subSpanVer=5) without 4-byte spanFlags', async () => {
  const bytes: number[] = []
  const pushU16 = (v: number): void => {
    bytes.push(v & 0xff, (v >> 8) & 0xff)
  }
  const pushU32 = (v: number): void => {
    bytes.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff)
  }
  const pushF64 = (v: number): void => {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setFloat64(0, v, true)
    bytes.push(...b)
  }

  pushU16(0xffff)
  pushU16(1)
  pushU16(9)
  for (const ch of 'vdContour') bytes.push(ch.charCodeAt(0))
  pushU32(3) // contourVer = 3 (omits 2B aux before tabCount)
  pushU32(0) // i32
  pushF64(0.001) // tolerance
  bytes.push(0) // closed = false
  for (let i = 0; i < 9; i += 1) bytes.push(0) // 9-byte contour header padding
  pushU32(1) // spanCount = 1

  // CArchive new class vdSpan (baseSpanVer=2, subSpanVer=5) with degenerate p0 === p1
  pushU16(0xffff)
  pushU16(1)
  pushU16(6)
  for (const ch of 'vdSpan') bytes.push(ch.charCodeAt(0))
  pushU32(2) // baseSpanVer = 2
  pushU32(5) // subSpanVer = 5
  pushF64(0.799)
  pushF64(6.589)
  pushF64(0)
  pushF64(0.799)
  pushF64(6.589)
  pushF64(0)

  for (let i = 0; i < 16; i += 1) bytes.push(i + 1) // contour GUID
  pushU32(0xffffffff) // i32 -1
  pushU32(0) // tabCount = 0

  const reader = new AsyncArchiveReader(byteSliceSourceFromBytes(new Uint8Array(bytes)), 1024, 'test-v7-vdspan')
  const contour = await parseVdContour(reader)
  assert.equal(contour.closed, false)
  assert.equal(contour.spans.length, 0)
  assert.equal(contour.tabs.length, 0)
  assert.equal(reader.remaining, 0)
})

test('crv_test.crv imports real VCarve Pro 13.005 cmMeshModel and both sheets end-to-end', async () => {
  const crvBytes = readFixture('crv_test.crv')
  const cfb = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const doc = await parseCrv3dArchive(cfb)
  const summary = summarizeCrv3dDocument(doc)

  assert.equal(doc.productName, 'VCarve Pro')
  assert.equal(doc.versionLabel, '13.005')
  assert.equal(doc.sheets.length, 2)
  assert.ok(doc.skippedToolpathBytes > 0)
  assert.equal(doc.poolEntries.size, 1)
  const poolEntry = [...doc.poolEntries.values()][0]
  assert.equal(poolEntry.reliefClass, 'cmMeshModel')
  assert.equal(poolEntry.name, '1 inch Cube')

  const sheet1 = summary.sheets[0]
  assert.equal(sheet1.widthIn, 6)
  assert.equal(sheet1.heightIn, 4)
  assert.equal(sheet1.thicknessIn, 0.75)
  assert.equal(sheet1.vectorCount, 17)
  assert.equal(sheet1.tabCount, 2)
  assert.equal(sheet1.topComponentCount, 1)
  assert.ok(sheet1.layerNames.includes('Layer 1'))
  assert.ok(sheet1.layerNames.includes('Layer 2'))

  const sheet2 = summary.sheets[1]
  assert.equal(sheet2.widthIn, 6)
  assert.equal(sheet2.heightIn, 4)
  assert.equal(sheet2.thicknessIn, 0.75)
  assert.equal(sheet2.vectorCount, 1)
  assert.equal(sheet2.tabCount, 0)
  assert.equal(sheet2.topComponentCount, 0)

  const file = new File([crvBytes.slice().buffer], 'crv_test.crv')
  const res1 = await importCrv3dSheetProject(file, {
    baseProjectName: 'crv_test',
    targetUnits: 'inch',
    sheetUuid: sheet1.sheetUuid,
    surfaceTolerance: 0.0005,
  })
  assert.equal(res1.report.format, 'Vectric VCarve Pro (.crv)')
  const defs1 = Object.values(res1.project.featureDefinitions ?? {})
  assert.equal(defs1.length, 18)
  assert.equal(defs1.filter((d) => d.operation === 'model').length, 1)
  assert.equal(defs1.filter((d) => d.operation === 'line').length, 17)
  const assets1 = Object.values(res1.project.modelAssets ?? {})
  assert.equal(assets1.length, 1)
  assert.ok(assets1[0].triangleCount > 0)
  assert.equal(res1.project.tabs.length, 2)
  const codes1 = new Set(res1.report.findings.map((f) => f.code))
  for (const expected of [
    'stock-imported',
    'vectors-converted',
    'reliefs-tessellated',
    'toolpaths-skipped',
    'tabs-converted',
    'other-sheets-omitted',
  ] as const) {
    assert.ok(codes1.has(expected), `expected finding ${expected}`)
  }

  const mod = await getManifoldModule()
  assert.equal(buildCombinedModelSolid(mod, res1.project), null)

  const res2 = await importCrv3dSheetProject(file, {
    baseProjectName: 'crv_test',
    targetUnits: 'inch',
    sheetUuid: sheet2.sheetUuid,
    surfaceTolerance: 0.0005,
  })
  const defs2 = Object.values(res2.project.featureDefinitions ?? {})
  assert.equal(defs2.length, 1)
  assert.equal(defs2[0].operation, 'line')
  assert.equal(res2.project.tabs.length, 0)
  assert.ok(res2.report.findings.some((f) => f.code === 'other-sheets-omitted'))
})

test('triangulateSheetReliefSurfaces and triangulateReliefGridIslands enforce sheet-wide triangle cap across islands', () => {
  const clipBytes = readFixture('example.3dClip')
  const inspection = inspectClip3dBuffer(clipBytes)
  const [surface] = materializeClip3dReliefs({ fileBytes: clipBytes, inspection })
  const singleTris = triangulateReliefGrid(surface.grid, { surfaceTolerance: 0.0005 }).triangleCount
  const cap = Math.floor(singleTris * 1.5)

  const twoSurfaces = [
    { name: 'Top Relief', face: 'top' as const, grid: surface.grid, planeOffsetZ: 0 },
    { name: 'Bottom Relief', face: 'bottom' as const, grid: surface.grid, planeOffsetZ: 0 },
  ]
  assert.throws(
    () => triangulateSheetReliefSurfaces(twoSurfaces, {
      surfaceTolerance: 0.0005,
      maxTriangles: cap,
      autoRelaxTolerance: false,
    }),
    (err: unknown) => err instanceof VectricImportError && err.code === 'too-many-triangles',
  )

  const relaxed = triangulateSheetReliefSurfaces(twoSurfaces, {
    surfaceTolerance: 0.0005,
    maxTriangles: cap,
    autoRelaxTolerance: true,
  })
  assert.equal(relaxed.length, 2)
  const totalTris = relaxed.reduce((sum, b) => sum + b.triangleCount, 0)
  assert.ok(totalTris <= cap, `expected sheet total ${totalTris} <= ${cap}`)
  assert.ok(relaxed.every((b) => b.appliedTolerance > 0.0005))

  // Verify single-surface multi-island cap enforcement as well
  const g = surface.grid
  const gap = 4
  const wideNx = g.nx * 2 + gap
  const wideHeights = new Float32Array(wideNx * g.ny)
  wideHeights.fill(TRANSPARENT_RELIEF_SENTINEL)
  for (let y = 0; y < g.ny; y += 1) {
    wideHeights.set(g.heights.subarray(y * g.nx, (y + 1) * g.nx), y * wideNx)
    wideHeights.set(g.heights.subarray(y * g.nx, (y + 1) * g.nx), y * wideNx + g.nx + gap)
  }
  const wideGrid: DecodedReliefGrid = {
    ...g,
    nx: wideNx,
    xMax: g.xMin + (wideNx - 1) * g.dx,
    heights: wideHeights,
  }
  const islandsRelaxed = triangulateReliefGridIslands(wideGrid, {
    surfaceTolerance: 0.0005,
    maxTriangles: cap,
    autoRelaxTolerance: true,
  })
  assert.equal(islandsRelaxed.length, 2)
  const islandsTotal = islandsRelaxed.reduce((sum, b) => sum + b.triangleCount, 0)
  assert.equal(islandsTotal <= cap, true, `expected multi-island total ${islandsTotal} <= ${cap}`)
  assert.ok(islandsRelaxed.every((b) => b.appliedTolerance > 0.0005))
})

function buildTestCfbArchive(streams: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const sectorSize = 512
  const ENDOFCHAIN = 0xfffffffe
  const FREESECT = 0xffffffff
  const FATSECT = 0xfffffffd
  const NOSTREAM = 0xffffffff

  interface DirNode {
    name: string
    objectType: number
    childId: number
    rightSiblingId: number
    startSector: number
    size: number
  }

  const storages = new Map<string, Array<{ name: string; data: Uint8Array }>>()
  const rootStreams: Array<{ name: string; data: Uint8Array }> = []
  for (const [fullPath, data] of streams.entries()) {
    const slash = fullPath.indexOf('/')
    if (slash < 0) {
      rootStreams.push({ name: fullPath, data })
    } else {
      const storage = fullPath.slice(0, slash)
      const streamName = fullPath.slice(slash + 1)
      const list = storages.get(storage) ?? []
      list.push({ name: streamName, data })
      storages.set(storage, list)
    }
  }

  const dataSectors: Uint8Array[] = []
  const fatEntries: number[] = []

  const allocStream = (bytes: Uint8Array): { startSector: number; size: number } => {
    if (bytes.byteLength === 0) return { startSector: ENDOFCHAIN, size: 0 }
    const needed = Math.ceil(bytes.byteLength / sectorSize)
    const startSector = dataSectors.length
    for (let i = 0; i < needed; i += 1) {
      const sec = new Uint8Array(sectorSize)
      const slice = bytes.subarray(i * sectorSize, Math.min(bytes.byteLength, (i + 1) * sectorSize))
      sec.set(slice, 0)
      dataSectors.push(sec)
      fatEntries.push(i + 1 < needed ? startSector + i + 1 : ENDOFCHAIN)
    }
    return { startSector, size: bytes.byteLength }
  }

  const dirNodes: DirNode[] = [
    {
      name: 'Root Entry',
      objectType: 5,
      childId: NOSTREAM,
      rightSiblingId: NOSTREAM,
      startSector: ENDOFCHAIN,
      size: 0,
    },
  ]

  const topIds: number[] = []
  for (const [storageName, children] of storages.entries()) {
    const storageId = dirNodes.length
    topIds.push(storageId)
    dirNodes.push({
      name: storageName,
      objectType: 1,
      childId: NOSTREAM,
      rightSiblingId: NOSTREAM,
      startSector: 0,
      size: 0,
    })
    const childIds: number[] = []
    for (const child of children) {
      const { startSector, size } = allocStream(child.data)
      const cid = dirNodes.length
      childIds.push(cid)
      dirNodes.push({
        name: child.name,
        objectType: 2,
        childId: NOSTREAM,
        rightSiblingId: NOSTREAM,
        startSector,
        size,
      })
    }
    if (childIds.length > 0) {
      dirNodes[storageId].childId = childIds[0]
      for (let i = 0; i + 1 < childIds.length; i += 1) {
        dirNodes[childIds[i]].rightSiblingId = childIds[i + 1]
      }
    }
  }
  for (const rs of rootStreams) {
    const { startSector, size } = allocStream(rs.data)
    const id = dirNodes.length
    topIds.push(id)
    dirNodes.push({
      name: rs.name,
      objectType: 2,
      childId: NOSTREAM,
      rightSiblingId: NOSTREAM,
      startSector,
      size,
    })
  }
  if (topIds.length > 0) {
    dirNodes[0].childId = topIds[0]
    for (let i = 0; i + 1 < topIds.length; i += 1) {
      dirNodes[topIds[i]].rightSiblingId = topIds[i + 1]
    }
  }

  const dirSectorCount = Math.ceil(dirNodes.length / 4)
  const firstDirSector = dataSectors.length
  for (let s = 0; s < dirSectorCount; s += 1) {
    const sec = new Uint8Array(sectorSize)
    const dv = new DataView(sec.buffer)
    for (let slot = 0; slot < 4; slot += 1) {
      const idx = s * 4 + slot
      const base = slot * 128
      dv.setUint32(base + 0x44, NOSTREAM, true)
      dv.setUint32(base + 0x48, NOSTREAM, true)
      dv.setUint32(base + 0x4c, NOSTREAM, true)
      if (idx >= dirNodes.length) continue
      const node = dirNodes[idx]
      for (let c = 0; c < node.name.length; c += 1) {
        dv.setUint16(base + c * 2, node.name.charCodeAt(c), true)
      }
      dv.setUint16(base + 0x40, (node.name.length + 1) * 2, true)
      dv.setUint8(base + 0x42, node.objectType)
      dv.setUint8(base + 0x43, 1)
      dv.setUint32(base + 0x48, node.rightSiblingId, true)
      dv.setUint32(base + 0x4c, node.childId, true)
      dv.setUint32(base + 0x74, node.startSector, true)
      dv.setUint32(base + 0x78, node.size, true)
    }
    dataSectors.push(sec)
    fatEntries.push(s + 1 < dirSectorCount ? firstDirSector + s + 1 : ENDOFCHAIN)
  }

  const intsPerFatSector = sectorSize / 4
  const numFatSectors = Math.max(1, Math.ceil((fatEntries.length + 16) / intsPerFatSector))
  const fatSectorIds: number[] = []
  for (let f = 0; f < numFatSectors; f += 1) {
    fatSectorIds.push(dataSectors.length + f)
    fatEntries.push(FATSECT)
  }
  for (let f = 0; f < numFatSectors; f += 1) {
    const sec = new Uint8Array(sectorSize)
    const dv = new DataView(sec.buffer)
    for (let j = 0; j < intsPerFatSector; j += 1) {
      const idx = f * intsPerFatSector + j
      dv.setUint32(j * 4, idx < fatEntries.length ? fatEntries[idx] : FREESECT, true)
    }
    dataSectors.push(sec)
  }

  const out = new Uint8Array((1 + dataSectors.length) * sectorSize)
  out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0)
  const hv = new DataView(out.buffer)
  hv.setUint16(0x18, 0x003e, true)
  hv.setUint16(0x1a, 3, true)
  hv.setUint16(0x1c, 0xfffe, true)
  hv.setUint16(0x1e, 9, true)
  hv.setUint16(0x20, 6, true)
  hv.setUint32(0x2c, numFatSectors, true)
  hv.setUint32(0x30, firstDirSector, true)
  hv.setUint32(0x38, 0, true) // miniStreamCutoffSize = 0 so all streams use regular sectors
  hv.setUint32(0x3c, ENDOFCHAIN, true)
  hv.setUint32(0x40, 0, true)
  hv.setUint32(0x44, ENDOFCHAIN, true)
  hv.setUint32(0x48, 0, true)
  for (let i = 0; i < 109; i += 1) {
    hv.setUint32(0x4c + i * 4, i < fatSectorIds.length ? fatSectorIds[i] : FREESECT, true)
  }
  for (let i = 0; i < dataSectors.length; i += 1) {
    out.set(dataSectors[i], (i + 1) * sectorSize)
  }
  return out
}

test('Truncated .crv files reject with VectricImportError in inspectCrv3dFile and importCrv3dSheetProject', async () => {
  const crvBytes = readFixture('crv_test.crv')
  const fullCfb = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const fullDoc = await parseCrv3dArchive(fullCfb)
  const sheetUuid = fullDoc.sheets[0].sheetUuid

  for (const [label, cutLen, expectedCode] of [
    ['truncated header', 200, 'invalid-container'],
    ['truncated FAT/directory', 4096, 'corrupt-archive'],
    ['truncated mid-stream', Math.floor(crvBytes.byteLength / 2), 'corrupt-archive'],
  ] as const) {
    const truncatedFile = new File([crvBytes.subarray(0, cutLen).slice().buffer], 'truncated.crv')
    await assert.rejects(
      () => inspectCrv3dFile(truncatedFile),
      (err: unknown) => err instanceof VectricImportError && err.code === expectedCode,
      `inspectCrv3dFile (${label}) should fail with ${expectedCode}`,
    )
    await assert.rejects(
      () =>
        importCrv3dSheetProject(truncatedFile, {
          baseProjectName: 'truncated',
          targetUnits: 'inch',
          sheetUuid,
          surfaceTolerance: 0.005,
        }),
      (err: unknown) => err instanceof VectricImportError && err.code === expectedCode,
      `importCrv3dSheetProject (${label}) should fail with ${expectedCode}`,
    )
  }
})

test('End-to-end .crv import surfaces reliefs-resampled, reliefs-unsupported-model, and level-crop-omitted', async () => {
  const crvBytes = readFixture('crv_test.crv')
  const baseCfb = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const baseDoc = await parseCrv3dArchive(baseCfb)
  const sheet1 = baseDoc.sheets[0]

  const baseStreams = new Map<string, Uint8Array>()
  for (const entry of baseCfb.listStreams()) {
    if (entry.path.startsWith('Toolpaths/')) continue
    baseStreams.set(entry.path, await baseCfb.readStream(entry.path))
  }

  // 1. Patching crv_test.crv's real ObjectData `cmMeshModel` -> `cmBrepModel` preserves 2D vectors and reports `reliefs-unsupported-model`
  const origObj = baseStreams.get('ModelObjects/ObjectData')!
  const patchedObj = new Uint8Array(origObj)
  const meshMagic = new TextEncoder().encode('cmMeshModel')
  const brepMagic = new TextEncoder().encode('cmBrepModel')
  let replacedCount = 0
  for (let i = 0; i + meshMagic.byteLength <= patchedObj.byteLength; i += 1) {
    let match = true
    for (let j = 0; j < meshMagic.byteLength; j += 1) {
      if (patchedObj[i + j] !== meshMagic[j]) {
        match = false
        break
      }
    }
    if (match) {
      patchedObj.set(brepMagic, i)
      replacedCount += 1
    }
  }
  assert.ok(replacedCount >= 1, 'expected cmMeshModel in crv_test.crv ObjectData')

  const unsupportedStreams = new Map(baseStreams)
  unsupportedStreams.set('ModelObjects/ObjectData', patchedObj)
  const unsupportedCfbBytes = buildTestCfbArchive(unsupportedStreams)
  const unsupportedRes = await importCrv3dSheetProject(
    new File([unsupportedCfbBytes.slice().buffer], 'unsupported_pool.crv'),
    {
      baseProjectName: 'unsupported_pool',
      targetUnits: 'inch',
      sheetUuid: sheet1.sheetUuid,
      surfaceTolerance: 0.005,
    },
  )
  const unsupportedOnlyFinding = unsupportedRes.report.findings.find((f) => f.code === 'reliefs-unsupported-model')
  assert.ok(unsupportedOnlyFinding, 'expected reliefs-unsupported-model finding')
  assert.equal(unsupportedOnlyFinding.status, 'unsupported')
  assert.equal(unsupportedOnlyFinding.params?.count, 1)
  assert.equal(Object.keys(unsupportedRes.project.modelAssets).length, 0)
  assert.equal(
    Object.values(unsupportedRes.project.featureDefinitions).filter((d) => d.operation === 'line').length,
    17,
  )

  // 2. Build a multi-component ObjectData stream combining mixed-DPI cmMeshModel reliefs, an unsupported pool entry, and LevelEffectCrop
  const clipBytes = readFixture('example.3dClip')
  const clipInspect = inspectClip3dBuffer(clipBytes)
  const d0 = clipInspect.components[0].stream
  const d1 = clipInspect.components[1].stream
  const comp0 = clipBytes.subarray(d0.compressedOffset, d0.compressedOffset + d0.compressedLength)
  const comp1 = clipBytes.subarray(d1.compressedOffset, d1.compressedOffset + d1.compressedLength)

  const b = new ByteBuilder()
  const writeLenAscii = (s: string): void => {
    const enc = new TextEncoder().encode(s)
    b.u32(enc.byteLength)
    b.pushBytes(enc)
  }
  const writeUtUuid = (uuid: string): void => {
    writeLenAscii('utUuid')
    writeLenAscii('Vectric__Version')
    b.u32(1)
    writeLenAscii(uuid)
  }
  const writeCmNode14 = (
    guidSeed: number,
    name: string,
    scaleXY = 1,
  ): void => {
    b.u32(14) // ver = 14
    b.guid(guidSeed)
    b.u8(1)
    b.u32(0) // combineMode = add
    const inv = 1 / scaleXY
    for (const v of [scaleXY, 0, 0, 0, scaleXY, 0, 0, 0, 1]) b.f64(v)
    for (const v of [inv, 0, 0, 0, inv, 0, 0, 0, 1]) b.f64(v)
    b.u16(0) // m_pParent = NULL
    b.zeros(64) // bb1 + bb2
    b.f32(1) // fScale1
    b.f32(0) // fBaseZ
    b.u16(0) // utParameterList = NULL
    const tail94 = new Uint8Array(94)
    new DataView(tail94.buffer).setFloat32(8, 1, true) // fZScale = 1
    b.pushBytes(tail94)
    b.cstrW(name)
    const post45 = new Uint8Array(45)
    post45[0] = 1 // visible
    new DataView(post45.buffer).setFloat32(25, 0.5, true)
    b.pushBytes(post45)
    b.u8(0)
    b.u32(0) // metaCnt = 0
  }

  // Part A: sdModelManager (sdVer = 2, poolCount = 3)
  b.u32(3)
  b.guid(0x90)
  b.zeros(5)
  writeLenAscii('sdModelManager')
  writeLenAscii('Vectric__Version')
  b.u32(2)
  b.u32(3)

  const poolSpecs = [
    { seed: 0xa1, name: 'Coarse Mesh', cls: 'cmMeshModel', desc: d0, comp: comp0 },
    { seed: 0xa2, name: 'Fine Clipart', cls: 'cmMeshModel', desc: d1, comp: comp1 },
    { seed: 0xa3, name: 'NURBS Solid', cls: 'cmBrepModel', desc: d0, comp: comp0 },
  ] as const
  for (let i = 0; i < poolSpecs.length; i += 1) {
    const spec = poolSpecs[i]
    if (i === 0) b.newClass('vmmObjectNode') // slot 1 class, slot 2 obj
    else b.u16(0x8001)
    b.u32(1)
    b.u32(1)
    if (i === 0) b.newClass('cmModelNode') // slot 3 class, slot 4 obj
    else b.u16(0x8003)
    writeCmNode14(spec.seed, spec.name)
    b.zeros(14)
    writeLenAscii(spec.cls)
    b.u32(0)
    b.u32(spec.desc.uncompressedLength)
    b.u32(5)
    b.pushBytes(spec.desc.lzmaProps)
    b.u32(spec.comp.byteLength)
    b.pushBytes(spec.comp)
    b.zeros(45)
  }

  // Part B: 1 sheet (sheet1.sheetUuid), 1 top side, cmLevelNode with LevelEffectCrop + 3 cmInstanceNodes
  b.u32(1) // sheetCount
  b.zeros(5)
  writeUtUuid(sheet1.sheetUuid)
  b.u32(1) // sideCount

  b.newClass('VectricModelManager')
  b.u32(4) // vmmVer = 4
  writeCmNode14(0xb0, 'Root')
  b.u32(6) // verGrp = 6
  b.u32(1) // 1 level

  b.newClass('cmLevelNode')
  writeCmNode14(0xb1, 'Level 1')
  b.u32(6) // verGrp = 6
  b.u32(3) // 3 instances

  const instSpecs = [
    { instSeed: 0xc1, poolSeed: 0xa1, scale: 0.9 },
    { instSeed: 0xc2, poolSeed: 0xa2, scale: 0.15 },
    { instSeed: 0xc3, poolSeed: 0xa3, scale: 0.5 },
  ] as const
  let instClassSlot = 0
  for (let i = 0; i < instSpecs.length; i += 1) {
    if (i === 0) {
      // Previous slots: (1,2 vmm), (3,4 cmModel), (5 vmm#2), (6 cmModel#2), (7 vmm#3), (8 cmModel#3),
      // (9,10 VMM), (11,12 cmLevelNode) -> newClass('cmInstanceNode') gets class slot 13
      b.newClass('cmInstanceNode')
      instClassSlot = 13
    } else {
      b.u16(0x8000 | instClassSlot)
    }
    writeCmNode14(instSpecs[i].instSeed, `Inst ${i + 1}`, instSpecs[i].scale)
    b.u32(5)
    b.guid(instSpecs[i].poolSeed)
    b.zeros(5)
  }

  // cmLevelNode trailer (verGrp=6 -> 2B) + levelVer=4 + u8 + effectCount=1 + LevelEffectCrop
  b.zeros(2)
  b.u32(4)
  b.u8(0)
  b.u32(1)
  b.newClass('LevelEffectCrop')
  b.u32(1) // effectVer = 1
  b.zeros(8) // mode + enabled
  b.newClass('vdContourGroup')
  b.u32(3)
  b.u32(0) // contourCount = 0
  b.u32(1)
  b.zeros(13) // 17B crop trailer
  b.newClass('veEntityGroup')
  b.u32(2)
  b.u8(0)
  b.u32(0) // guidCount = 0

  // VectricModelManager trailer (2 + 4 = 6B) + 80B side footer
  b.zeros(6)
  b.u32(10)
  b.f64(0)
  b.zeros(68)

  const combinedStreams = new Map(baseStreams)
  combinedStreams.set('ModelObjects/ObjectData', b.toUint8Array())
  const combinedCfbBytes = buildTestCfbArchive(combinedStreams)
  const combinedRes = await importCrv3dSheetProject(
    new File([combinedCfbBytes.slice().buffer], 'combined_findings.crv'),
    {
      baseProjectName: 'combined_findings',
      targetUnits: 'inch',
      sheetUuid: sheet1.sheetUuid,
      surfaceTolerance: 0.005,
      maxCompositeCells: 40_000,
    },
  )

  assert.equal(combinedRes.report.format, 'Vectric VCarve Pro (.crv)')
  assert.ok(Object.keys(combinedRes.project.modelAssets).length >= 1, 'expected composited 3D relief asset')
  const resampledFinding = combinedRes.report.findings.find((f) => f.code === 'reliefs-resampled')
  assert.ok(resampledFinding, 'expected reliefs-resampled finding end-to-end')
  assert.equal(resampledFinding.status, 'conflicting')
  assert.equal(resampledFinding.category, 'reliefs')
  assert.equal(resampledFinding.params?.unit, 'in')
  assert.ok(Number(resampledFinding.params?.step) > 0)

  const unsupportedFinding = combinedRes.report.findings.find((f) => f.code === 'reliefs-unsupported-model')
  assert.ok(unsupportedFinding, 'expected reliefs-unsupported-model finding end-to-end')
  assert.equal(unsupportedFinding.status, 'unsupported')
  assert.equal(unsupportedFinding.params?.count, 1)

  const cropFinding = combinedRes.report.findings.find((f) => f.code === 'level-crop-omitted')
  assert.ok(cropFinding, 'expected level-crop-omitted finding end-to-end')
  assert.equal(cropFinding.status, 'conflicting')
  assert.equal(cropFinding.category, 'reliefs')
})

test('vectric.worker posts per-island triangulating-relief progress across multi-island sheets', async () => {
  const prevSelf = (globalThis as Record<string, unknown>).self
  const scope: {
    onmessage: ((event: MessageEvent<VectricWorkerRequest>) => void) | null
    postMessage: (message: VectricWorkerResponse) => void
  } = {
    onmessage: null,
    postMessage: () => {},
  }
  ;(globalThis as Record<string, unknown>).self = scope
  try {
    await import('./vectric.worker')
    assert.equal(typeof scope.onmessage, 'function')

    const crvBytes = readFixture('torture_test.crv3d')
    const cfb = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
    const doc = await parseCrv3dArchive(cfb)
    const events: VectricProgressEvent[] = []

    const createWorker = (): VectricWorkerHandle => {
      const handle: VectricWorkerHandle = {
        onmessage: null,
        onerror: null,
        terminate: () => {},
        postMessage: (msg) => {
          scope.postMessage = (resp) => {
            handle.onmessage?.({ data: resp } as MessageEvent<VectricWorkerResponse>)
          }
          scope.onmessage?.({ data: msg } as MessageEvent<VectricWorkerRequest>)
        },
      }
      return handle
    }

    const file = new Blob([crvBytes.slice().buffer])
    const res = await importCrv3dSheetProject(file, {
      baseProjectName: 'worker_progress_test',
      targetUnits: 'inch',
      sheetUuid: doc.sheets[0].sheetUuid,
      surfaceTolerance: 0.005,
      onProgress: (ev) => events.push(ev),
      tessellateSheet: (f, opts) =>
        import('./vectricImportClient').then((m) =>
          m.tessellateCrv3dSheetReliefs(f, { ...opts, createWorker }),
        ),
    })

    assert.equal(Object.keys(res.project.modelAssets).length, 3)
    const triangulateEvents = events.filter((e) => e.code === 'triangulating-relief')
    assert.equal(triangulateEvents.length, 3, 'expected one triangulating-relief progress update per island')
    assert.deepEqual(
      triangulateEvents.map((e) => e.params?.name),
      ['Sheet 1 Relief 1', 'Sheet 1 Relief 2', 'Sheet 1 Relief 3'],
    )
    for (let i = 1; i < triangulateEvents.length; i += 1) {
      assert.ok(
        triangulateEvents[i].percent >= triangulateEvents[i - 1].percent,
        `expected monotonic progress: ${triangulateEvents[i - 1].percent} -> ${triangulateEvents[i].percent}`,
      )
    }
  } finally {
    if (prevSelf === undefined) {
      delete (globalThis as Record<string, unknown>).self
    } else {
      ;(globalThis as Record<string, unknown>).self = prevSelf
    }
  }
})

test('baseVer=10 dynamic subVer=1 entities distinguish vcCadObjectGroup from non-group subVer=1 entities', async () => {
  const sideUuid = '00000000-0000-0000-0000-000000000001'
  const sheetUuid = '00000000-0000-0000-0000-000000000010'
  const b = new ByteBuilder()
  const writeLenAscii = (s: string): void => {
    const enc = new TextEncoder().encode(s)
    b.u32(enc.byteLength)
    b.pushBytes(enc)
  }
  const writeUtUuid = (uuid: string): void => {
    writeLenAscii('Vectric__Version')
    b.u32(1)
    writeLenAscii(uuid)
  }
  const writeCadHeader10 = (guidSeed: number, subVer: number): void => {
    b.u32(10) // baseVer = 10
    b.guid(guidSeed)
    b.guid(0x11)
    b.zeros(24)
    b.u16(0) // null utParameterList
    b.u32(1) // ptVer = 1
    b.f64(0)
    b.f64(0)
    writeUtUuid(sideUuid)
    b.u32(1) // boxVer = 1
    b.zeros(32) // bb4
    b.mat3Identity()
    writeUtUuid(sheetUuid)
    b.u32(subVer)
  }

  b.u32(2)
  b.u32(5)
  b.u32(1) // 1 layer
  b.newClass('vcCadLayer') // class 1, obj 2
  b.guid(0x11)
  b.cstrW('Layer 1')
  b.zeros(9)
  b.u8(1)
  b.u32(3) // 1 skipped preview + 1 dynamic subVer=1 dimension + 1 dynamic subVer=1 group

  // Entity 0: vcCadModelPreview (class 3, obj 4) whose opaque body hides 2 class registrations (slots 5..8)
  b.newClass('vcCadModelPreview')
  writeCadHeader10(0x21, 6)
  b.zeros(32)

  // Entity 1: shifted class tag 0x8005 -> `vcCadDynamic#5` with subVer=1 (e.g. vcCadLinearDimensioningObject)
  b.u16(0x8005)
  writeCadHeader10(0x22, 1)
  b.f64(1.25) // non-group dimension payload (must NOT be misread as childCount)
  b.f64(3.75)
  b.zeros(24)

  // Entity 2: shifted class tag 0x8007 -> `vcCadDynamic#7` with subVer=1 (`vcCadObjectGroup` with 1 child contour)
  b.u16(0x8007)
  writeCadHeader10(0x23, 1)
  b.u32(1) // childCount = 1
  b.newClass('vcCadPolyline')
  writeCadHeader10(0x24, 2)
  b.newClass('vdContour')
  b.u32(7)
  b.i32(0)
  b.f64(0.001)
  b.u8(1)
  b.zeros(9)
  b.u32(1) // 1 line span
  b.u8(0) // spanType = 0 (line)
  b.u32(2) // baseSpanVer = 2
  b.u32(1) // subSpanVer = 1
  for (const v of [1, 1, 0, 4, 1, 0]) b.f64(v)
  b.u32(0)
  b.guid(0x25)
  b.i32(0)
  b.u16(0) // aux = 0
  b.u32(0) // tabCount = 0
  b.u32(1) // polylineVer = 1

  b.zeros(3) // layer trailer
  b.guid(0x11) // active_layer_guid
  b.u32(2) // u2 = 2
  b.u32(1) // sheetCount = 1
  b.newClass('vcCadSheet')
  b.u32(3)
  writeUtUuid(sheetUuid)
  b.cstrW('Sheet 1')
  b.u32(8)
  b.u8(0)
  b.u8(1)
  for (const v of [0, 0, -0.75, 10, 8, 0]) b.f64(v)
  b.zeros(20)
  writeUtUuid(sheetUuid)

  const d2Bytes = b.toUint8Array()
  const mat = buildStubMaterialSize(10, 8, 0.75)
  const cfbBytes = buildTestCfbArchive(
    new Map([
      ['VectorData/MaterialSize', mat],
      ['VectorData/2dDataV2', d2Bytes],
    ]),
  )
  const cfb = await CfbArchive.open(byteSliceSourceFromBytes(cfbBytes))
  const doc = await parseCrv3dArchive(cfb)
  assert.equal(doc.layers.length, 1)
  assert.equal(doc.layers[0].entities.length, 1, 'dimension skipped while dynamic group is preserved')
  const grp = doc.layers[0].entities[0]
  assert.equal(grp.kind, 'group')
  assert.equal(grp.children.length, 1)
  assert.equal(grp.children[0].kind, 'contour')
  assert.equal(grp.children[0].spans.length, 1)
})

test('transformVectricReliefMeshInPlace matches fallback plan-Y, scale, Bottom flip, and chunk normals', () => {
  const basePositions = new Float32Array([
    0.1, 0.2, 0.0,
    1.1, 0.2, 0.0,
    1.1, 1.2, 0.5,
    0.1, 1.2, 0.25,
  ])
  const baseIndex = new Uint32Array([0, 1, 2, 0, 2, 3])

  for (const cfg of [
    { face: 'top' as const, unitScale: 1, bottomFlipAxis: 'x' as const, stockW: 10, stockH: 8, stockT: 1 },
    { face: 'bottom' as const, unitScale: 25.4, bottomFlipAxis: 'x' as const, stockW: 254, stockH: 203.2, stockT: 25.4 },
    { face: 'bottom' as const, unitScale: 25.4, bottomFlipAxis: 'y' as const, stockW: 254, stockH: 203.2, stockT: 25.4 },
  ]) {
    const posCopy = new Float32Array(basePositions)
    const idxCopy = new Uint32Array(baseIndex)
    const inPlaceBounds = transformVectricReliefMeshInPlace(posCopy, idxCopy, cfg)

    const flipped = flipImportedMeshPlanY(
      { positions: new Float32Array(basePositions), index: new Uint32Array(baseIndex), bounds: computeMeshBounds(basePositions) },
      'none',
    )
    const normalized = normalizeImportedMeshForStorage(flipped, cfg.unitScale)
    if (cfg.face === 'bottom') {
      const p = normalized.positions
      for (let k = 0; k < p.length; k += 3) {
        if (cfg.bottomFlipAxis === 'y') p[k] = cfg.stockW - p[k]
        else p[k + 1] = cfg.stockH - p[k + 1]
        p[k + 2] = cfg.stockT - p[k + 2]
      }
      normalized.bounds = computeMeshBounds(p)
    }

    assert.deepEqual(Array.from(idxCopy), Array.from(normalized.index))
    assert.deepEqual(Array.from(posCopy), Array.from(normalized.positions))
    assert.deepEqual(inPlaceBounds, normalized.bounds)

    const workerPersisted = serializeImportedMesh({ positions: posCopy, index: idxCopy, bounds: inPlaceBounds }, 'crv3d')
    const fallbackPersisted = serializeImportedMesh(normalized, 'crv3d')
    assert.deepEqual(workerPersisted, fallbackPersisted)

    const normals = computeVertexNormalsArray(posCopy, idxCopy)
    const chunks = chunkIndexedMeshBuffers(posCopy, normals, idxCopy, true)
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].indices.length, idxCopy.length)
  }
})
