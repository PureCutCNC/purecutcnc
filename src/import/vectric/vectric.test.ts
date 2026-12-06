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
import { loadPersistedTriangleMesh } from '../../engine/importedMesh'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { getStockBounds } from '../../types/project'
import { CArchiveWriter } from './carchive'
import { CfbArchive, buildCfbContainerForTest, byteSliceSourceFromBytes } from './cfb'
import {
  TRANSPARENT_RELIEF_SENTINEL,
  buildClip3dContainerForTest,
  decodeClip3dComponentGrid,
  inspectClip3dBuffer,
  trimWasteStockAtZMax,
} from './clip3d'
import {
  PoolReliefCache,
  combineHeights,
  materializeClip3dReliefs,
  materializeCrv3dSheetReliefs,
  sampleReliefBilinear,
} from './compositor'
import { buildCrv3dContainerForTest, parseCrv3dArchive, summarizeCrv3dDocument } from './crv3d'
import { VectricImportError } from './errors'
import { triangulateReliefGrid } from './heightfieldMesh'
import { decodeLzmaRaw, encodeLzmaRawForTest, parseLzmaProperties } from './lzma'
import { importCrv3dProjects } from './buildCrv3dProjects'
import { tessellateClip3dFile } from './vectricImportClient'
import { buildZipArchive, listZipEntriesForTest } from './zipArchive'

test('LZMA1 EOS-less stream round-trips flat plateaus, float32 ramps, and exact truncation', () => {
  const floats = new Float32Array(256)
  for (let i = 0; i < 64; i += 1) floats[i] = TRANSPARENT_RELIEF_SENTINEL
  for (let i = 64; i < 192; i += 1) floats[i] = Math.sin(i * 0.13) * 0.375
  for (let i = 192; i < 256; i += 1) floats[i] = 0.25

  const rawBytes = new Uint8Array(floats.buffer)
  const { props, compressed } = encodeLzmaRawForTest(rawBytes)
  const parsedProps = parseLzmaProperties(props)
  assert.equal(parsedProps.lc, 3)
  assert.equal(parsedProps.lp, 0)
  assert.equal(parsedProps.pb, 2)
  assert.equal(parsedProps.dictionarySize, 0x00100000)

  const decoded = decodeLzmaRaw(props, compressed, rawBytes.byteLength)
  assert.deepEqual(decoded, rawBytes)

  // Peeking only the first 64 bytes (as inspectClip3dBuffer does) stops cleanly without reading the rest
  const prefix64 = decodeLzmaRaw(props, compressed, 64)
  assert.deepEqual(prefix64, rawBytes.subarray(0, 64))
})

test('MS-CFB reads MiniFAT (< 4096 B) and regular FAT (>= 4096 B) streams and skips Toolpaths/ToolpathData', async () => {
  const smallPayload = new TextEncoder().encode('Aspire 12.010 MiniStream Header')
  const largePayload = new Uint8Array(9000)
  for (let i = 0; i < largePayload.length; i += 1) largePayload[i] = (i * 31 + 7) & 0xff

  const cfbBytes = buildCfbContainerForTest({
    'VersionData/Version': smallPayload,
    'Large/DataStream': largePayload,
  })

  const cfb = await CfbArchive.open(byteSliceSourceFromBytes(cfbBytes))
  assert.equal(cfb.getStreamInfo('VersionData/Version')?.isMiniStream, true)
  assert.equal(cfb.getStreamInfo('Large/DataStream')?.isMiniStream, false)
  assert.deepEqual(await cfb.readStream('VersionData/Version'), smallPayload)
  assert.deepEqual(await cfb.readStream('Large/DataStream'), largePayload)

  // Verify `parseCrv3dArchive` touches 0 bytes of `Toolpaths/ToolpathData`
  const crvBytes = buildCrv3dContainerForTest({
    layerSpecs: [{ name: 'Cutouts' }],
    contours: [
      {
        layerName: 'Cutouts',
        sheetUuid: '11111111-1111-4111-8111-111111111111',
        closed: true,
        spans: [
          { type: 'line', x0: 1, y0: 1, x1: 5, y1: 1 },
          { type: 'line', x0: 5, y0: 1, x1: 5, y1: 4 },
          { type: 'line', x0: 5, y0: 4, x1: 1, y1: 4 },
          { type: 'line', x0: 1, y0: 4, x1: 1, y1: 1 },
        ],
      },
    ],
    sheets: [
      {
        sheetUuid: '11111111-1111-4111-8111-111111111111',
        name: 'Sheet 1',
        widthIn: 8,
        heightIn: 6,
        thicknessIn: 0.75,
      },
    ],
    dummyToolpathBytes: 32768,
  })

  // Locate where the Toolpaths/ToolpathData regular sectors sit inside `crvBytes`
  const probeArchive = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const tpInfo = probeArchive.getStreamInfo('Toolpaths/ToolpathData')
  assert.ok(tpInfo && !tpInfo.isMiniStream && tpInfo.size === 32768)
  const tpStartOffset = (tpInfo.startSector + 1) * probeArchive.sectorSize
  const tpEndOffset = tpStartOffset + tpInfo.size

  let toolpathBytesTouched = 0
  const spySource = byteSliceSourceFromBytes(crvBytes, (offset, length) => {
    const overlapStart = Math.max(offset, tpStartOffset)
    const overlapEnd = Math.min(offset + length, tpEndOffset)
    if (overlapEnd > overlapStart) {
      toolpathBytesTouched += overlapEnd - overlapStart
    }
  })

  const lazyCfb = await CfbArchive.open(spySource)
  const doc = await parseCrv3dArchive(lazyCfb)
  assert.equal(doc.skippedToolpathBytes, 32768)
  assert.equal(toolpathBytesTouched, 0)
})

test('.3dClip TLV parser handles (+4B) trailers, 64B header peek, and cliff-aware waste-stock trimming', async () => {
  const nx = 16
  const ny = 16
  const heightsA = new Float32Array(nx * ny)
  const heightsB = new Float32Array(nx * ny)

  // Component A: outer 2-cell border is unmachined waste stock at zMax = 0.75 with a steep 0.65" cliff drop
  // down to 0.10, while the center has a smooth dome kissing zMax = 0.75 with gentle neighbor slopes!
  const zMax = 0.75
  for (let iy = 0; iy < ny; iy += 1) {
    for (let ix = 0; ix < nx; ix += 1) {
      const idx = iy * nx + ix
      const onBorder = ix < 2 || ix >= nx - 2 || iy < 2 || iy >= ny - 2
      if (onBorder) {
        heightsA[idx] = zMax
      } else {
        const dx = ix - 7.5
        const dy = iy - 7.5
        const distSq = dx * dx + dy * dy
        // Center 4 pixels kiss 0.75 smoothly with only ~0.005" neighbor drop
        heightsA[idx] = distSq <= 0.6 ? zMax : Math.max(0.1, zMax - distSq * 0.006)
      }
      heightsB[idx] = 0.05
    }
  }

  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const clipBytes = buildClip3dContainerForTest({
    creator: 'Aspire',
    versionMajor: 12,
    versionMinor: 10,
    previewPngBytes: fakePng,
    components: [
      {
        name: 'Carved Medallion',
        combineModeCode: 0, // Add
        nx,
        ny,
        xMin: 0,
        yMin: 0,
        xMax: 4,
        yMax: 4,
        zMin: 0.1,
        zMax,
        heights: heightsA,
      },
      {
        name: 'Recessed Dish',
        combineModeCode: 1, // Subtract
        nx,
        ny,
        xMin: 0,
        yMin: 0,
        xMax: 4,
        yMax: 4,
        zMin: 0,
        zMax: 0.05,
        heights: heightsB,
      },
    ],
  })

  const inspection = inspectClip3dBuffer(clipBytes)
  assert.equal(inspection.creator, 'Aspire')
  assert.equal(inspection.versionLabel, '12.010')
  assert.ok(inspection.previewPngDataUrl?.startsWith('data:image/png;base64,'))
  assert.equal(inspection.components.length, 2)
  assert.equal(inspection.hasNonAdditiveCombineModes, true)
  assert.ok(inspection.estimatedGrid)
  assert.equal(inspection.estimatedGrid.nx, 16)
  assert.equal(inspection.estimatedGrid.ny, 16)

  const gridA = decodeClip3dComponentGrid(clipBytes, inspection.components[0].stream)
  const trimStats = trimWasteStockAtZMax(gridA)
  // Border cells: 16*16 - 12*12 = 256 - 144 = 112 waste-stock cells removed
  assert.equal(trimStats.trimmedCells, 112)
  // Smooth dome peak cells at center (4 cells) preserved!
  assert.equal(trimStats.preservedPeakCells, 4)
  assert.equal(gridA.heights[0], TRANSPARENT_RELIEF_SENTINEL)
  assert.ok(Math.abs(gridA.heights[7 * nx + 7] - zMax) < 1e-5)

  // Separate vs Composited tessellation via client
  const copyBuf = new Uint8Array(clipBytes).buffer
  const separateRes = await tessellateClip3dFile(copyBuf, {
    mode: 'separate',
    trimWasteStock: true,
    surfaceToleranceInSourceUnits: 0.001,
  })
  assert.equal(separateRes.bodies.length, 2)

  const compositedRes = await tessellateClip3dFile(copyBuf, {
    mode: 'composited',
    trimWasteStock: false,
    surfaceToleranceInSourceUnits: 0.001,
  })
  assert.equal(compositedRes.bodies.length, 1)
  assert.ok(compositedRes.bodies[0].mesh.index.length >= 6)

  // Verify `materializeClip3dReliefs` subtracted 0.05 from 0.75 -> maxZ ≈ 0.70
  const mats = materializeClip3dReliefs({
    fileBytes: clipBytes,
    inspection,
    mode: 'composited',
  })
  assert.equal(mats.length, 1)
  assert.ok(Math.abs(mats[0].grid.zMax - 0.7) < 1e-4)
})

test('Sentinel exclusion in bilinear relief sampling, combine modes, cyclic m_pParent, and LevelEffectMirror', async () => {
  // 1. Bilinear sampling next to `0x4B18967F` sentinel never spikes toward 9999999
  const sampleHeights = new Float32Array([
    0.5, 0.5,
    0.5, TRANSPARENT_RELIEF_SENTINEL,
  ])
  const sampleGrid = {
    version: 5,
    units: 'inch' as const,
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
    heights: sampleHeights,
  }
  const nearCorner = sampleReliefBilinear(sampleGrid, 1.1, 1.1)
  assert.ok(Math.abs(nearCorner - 0.5) < 1e-6)
  const deepInTransparent = sampleReliefBilinear(sampleGrid, 1.9, 1.9)
  assert.equal(deepInTransparent, TRANSPARENT_RELIEF_SENTINEL)

  // 2. All 5 Vectric combine modes
  assert.equal(combineHeights(0.4, 0.25, 'add'), 0.65)
  assert.ok(Math.abs(combineHeights(0.4, 0.25, 'subtract') - 0.15) < 1e-6)
  assert.equal(combineHeights(0.4, 0.25, 'merge-low'), 0.25)
  assert.equal(combineHeights(0.4, 0.25, 'merge-high'), 0.4)
  assert.ok(Math.abs(combineHeights(0.4, 0.25, 'multiply') - 0.1) < 1e-6)

  // 3. `.crv3d` cyclic `m_pParent` scene graph + X-axis `LevelEffectMirror` across sheet centerline
  const poolHeights = new Float32Array(8 * 8).fill(0.3)
  const crvBytes = buildCrv3dContainerForTest({
    layerSpecs: [{ name: 'Layer 1' }],
    contours: [],
    sheets: [
      {
        sheetUuid: '22222222-2222-4222-8222-222222222222',
        name: 'Mirrored Plaque',
        widthIn: 10,
        heightIn: 6,
        thicknessIn: 0.75,
        topModelingPlaneZ: 0.1,
        topLevels: [
          {
            guidHex: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            name: 'Symmetry Level',
            combineModeCode: 3, // Merge High
            mirrorAxis: 1, // Vertical centerline X = 5.0"
            instances: [
              {
                guidHex: 'cccccccccccccccccccccccccccccccc',
                name: 'Left Scroll',
                refPoolGuidHex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                combineModeCode: 0,
                // Place [0..2] x [0..2] at (1, 2) -> [1..3] on left side; mirror creates [7..9] on right side!
                m1: [1, 0, 1, 0, 1, 2, 0, 0, 1],
                fZScale: 2, // 0.3 * 2 = 0.6 + modelingPlaneZ (0.1) = 0.7!
              },
            ],
          },
        ],
      },
    ],
    poolModels: [
      {
        guidHex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        name: 'Scroll Pool',
        nx: 8,
        ny: 8,
        xMin: 0,
        yMin: 0,
        xMax: 2,
        yMax: 2,
        zMin: 0,
        zMax: 0.3,
        heights: poolHeights,
      },
    ],
  })

  const cfb = await CfbArchive.open(byteSliceSourceFromBytes(crvBytes))
  const doc = await parseCrv3dArchive(cfb)
  const summary = summarizeCrv3dDocument(doc)
  assert.equal(summary.sheets[0].topComponentCount, 1)
  assert.equal(summary.sheets[0].hasNonAdditiveOrMirrorReliefs, true)

  const objSource = cfb.createStreamSliceSource('ModelObjects/ObjectData')
  const poolCache = new PoolReliefCache(objSource, doc.poolEntries, 4)
  const surfaces = await materializeCrv3dSheetReliefs({
    doc,
    sheet: doc.sheets[0],
    poolCache,
    mode: 'composited',
    surfaceToleranceIn: 0.01,
  })
  assert.equal(surfaces.length, 1)
  const compGrid = surfaces[0].grid
  // Footprint spans from left instance (x ≈ 1) across sheet center X = 5 to mirrored right copy (x ≈ 9)!
  assert.ok(compGrid.xMin <= 1.05)
  assert.ok(compGrid.xMax >= 8.95)
  assert.ok(Math.abs(compGrid.zMax - 0.7) < 1e-4)

  // Triangulate & verify triangle budget enforcement (`too-many-triangles`)
  assert.throws(
    () => triangulateReliefGrid(compGrid, { surfaceTolerance: 0.001, maxTriangles: 4 }),
    (err: unknown) => err instanceof VectricImportError && err.code === 'too-many-triangles',
  )
})

test('Multi-sheet .crv3d builds valid .camj 3.3 projects in Per-Sheet (.zip batch) and Side-by-Side Combined modes', async () => {
  const sheet1Uuid = '33333333-3333-4333-8333-333333333331'
  const sheet2Uuid = '33333333-3333-4333-8333-333333333332'
  const reliefHeights = new Float32Array(10 * 10)
  for (let i = 0; i < reliefHeights.length; i += 1) {
    reliefHeights[i] = 0.15 + 0.1 * Math.sin(i * 0.2)
  }

  const crvBytes = buildCrv3dContainerForTest({
    productName: 'Aspire',
    versionLabel: '12.010',
    layerSpecs: [
      { name: 'Outer Border' },
      { name: 'Inner Pocket' },
      { name: 'Guide Curves' },
    ],
    contours: [
      // Sheet 1: Outer Border rectangle (0.5, 0.5) -> (9.5, 7.5) with 1 rectangular tab & 1 3D ramp tab
      {
        layerName: 'Outer Border',
        sheetUuid: sheet1Uuid,
        closed: true,
        spans: [
          { type: 'line', x0: 0.5, y0: 0.5, x1: 9.5, y1: 0.5 },
          { type: 'line', x0: 9.5, y0: 0.5, x1: 9.5, y1: 7.5 },
          { type: 'line', x0: 9.5, y0: 7.5, x1: 0.5, y1: 7.5 },
          { type: 'line', x0: 0.5, y0: 7.5, x1: 0.5, y1: 0.5 },
        ],
        tabs: [
          { spanIndex: 0, paramT: 0.5, length: 0.5, thickness: 0.125, is3dRamp: false },
          { spanIndex: 2, paramT: 0.5, length: 0.6, thickness: 0.15, is3dRamp: true },
        ],
      },
      // Sheet 1: Inner Pocket exact circle (2 opposing semicircle bulge = 1 arcs) -> classified as `subtract`!
      {
        layerName: 'Inner Pocket',
        sheetUuid: sheet1Uuid,
        closed: true,
        spans: [
          { type: 'arc', x0: 4, y0: 4, x1: 6, y1: 4, bulge: 1 },
          { type: 'arc', x0: 6, y0: 4, x1: 4, y1: 4, bulge: 1 },
        ],
      },
      // Sheet 1: Open cubic Bezier path -> classified as `line`!
      {
        layerName: 'Guide Curves',
        sheetUuid: sheet1Uuid,
        closed: false,
        spans: [
          { type: 'bezier', x0: 1.5, y0: 2, c1x: 3, y1: 2, c1y: 3.5, c2x: 7, c2y: 0.5, x1: 8.5 },
        ],
      },
      // Sheet 2: Closed frame on Sheet 2
      {
        layerName: 'Outer Border',
        sheetUuid: sheet2Uuid,
        closed: true,
        spans: [
          { type: 'line', x0: 1, y0: 1, x1: 5, y1: 1 },
          { type: 'line', x0: 5, y0: 1, x1: 5, y1: 5 },
          { type: 'line', x0: 5, y0: 5, x1: 1, y1: 5 },
          { type: 'line', x0: 1, y0: 5, x1: 1, y1: 1 },
        ],
      },
    ],
    sheets: [
      {
        sheetUuid: sheet1Uuid,
        name: 'Front Panel',
        widthIn: 10,
        heightIn: 8,
        thicknessIn: 0.75,
        topLevels: [
          {
            guidHex: 'd1111111111111111111111111111111',
            name: 'Level 1',
            instances: [
              {
                guidHex: 'e1111111111111111111111111111111',
                name: 'Rosette',
                refPoolGuidHex: 'f1111111111111111111111111111111',
                m1: [1, 0, 2, 0, 1, 2, 0, 0, 1],
              },
            ],
          },
        ],
      },
      {
        sheetUuid: sheet2Uuid,
        name: 'Back Brace',
        widthIn: 6,
        heightIn: 6,
        thicknessIn: 0.5,
      },
    ],
    poolModels: [
      {
        guidHex: 'f1111111111111111111111111111111',
        name: 'Rosette Pool',
        nx: 10,
        ny: 10,
        xMin: 0,
        yMin: 0,
        xMax: 3,
        yMax: 3,
        zMin: 0.05,
        zMax: 0.25,
        heights: reliefHeights,
      },
    ],
  })

  const blob = new Blob([crvBytes.slice().buffer])

  // A. One Project per Sheet with both sheets selected -> primary project + 2 batch `.camj` files + `.zip` round-trip
  const perSheetRes = await importCrv3dProjects(blob, {
    baseProjectName: 'Heirloom Box',
    targetUnits: 'inch',
    selectedSheetUuids: [sheet1Uuid, sheet2Uuid],
    multiSheetMode: 'per-sheet',
    primarySheetUuid: sheet1Uuid,
    sheetGutter: 2,
    reliefMode: 'composited',
    include3dReliefs: true,
    geometryMode: 'auto',
    importTabs: true,
    surfaceTolerance: 0.005,
    silhouetteZSteps: 16,
  })

  assert.equal(perSheetRes.batchFiles.length, 2)
  assert.equal(perSheetRes.batchFiles[0].fileName, 'Heirloom Box - Front Panel.camj')
  assert.equal(perSheetRes.batchFiles[1].fileName, 'Heirloom Box - Back Brace.camj')

  // Package into a `.zip` archive and decode every `.camj` strictly via `decodeProjectFormat`
  const zipBytes = await buildZipArchive(perSheetRes.batchFiles)
  const unzipped = await listZipEntriesForTest(zipBytes)
  assert.equal(unzipped.length, 2)
  for (const entry of unzipped) {
    const decoded = decodeProjectFormat(JSON.parse(entry.text))
    assert.equal(decoded.convertedLegacy, false)
  }

  // Verify Sheet 1 geometry: 1 `stl` relief + 3 sketch features (`add` border, `subtract` circle pocket, `line` bezier) + 2 tabs (`rect` & `smooth`)
  const p1 = perSheetRes.primaryProject
  assert.equal(p1.stock.thickness, 0.75)
  assert.equal(p1.tabs.length, 2)
  assert.equal(p1.tabs[0].shape, 'rect')
  assert.equal(p1.tabs[1].shape, 'smooth')
  const ops1 = Object.values(p1.featureDefinitions ?? {}).map((d) => d.operation)
  assert.ok(ops1.includes('model'))
  assert.ok(ops1.includes('add'))
  assert.ok(ops1.includes('subtract'))
  assert.ok(ops1.includes('line'))

  // B. Combine Selected Sheets Side-by-Side on One Stock (`10 + 2 gutter + 6 = 18"` wide, reference thickness `0.5"`)
  const combinedRes = await importCrv3dProjects(blob, {
    baseProjectName: 'Heirloom Box',
    targetUnits: 'inch',
    selectedSheetUuids: [sheet1Uuid, sheet2Uuid],
    multiSheetMode: 'side-by-side',
    sheetGutter: 2,
    referenceThicknessSheetUuid: sheet2Uuid,
    reliefMode: 'composited',
    include3dReliefs: true,
    geometryMode: 'auto',
    importTabs: true,
    surfaceTolerance: 0.005,
    silhouetteZSteps: 16,
  })

  assert.equal(combinedRes.batchFiles.length, 0)
  const combinedBounds = getStockBounds(combinedRes.primaryProject.stock)
  assert.equal(combinedBounds.maxX - combinedBounds.minX, 18)
  assert.equal(combinedBounds.maxY - combinedBounds.minY, 8)
  assert.equal(combinedRes.primaryProject.stock.thickness, 0.5)
  const folderNames = combinedRes.primaryProject.featureFolders.map((f) => f.name)
  assert.ok(folderNames.includes('Front Panel / Outer Border'))
  assert.ok(folderNames.includes('Back Brace / Outer Border'))
})

test('Hardened CArchive parser handles unprefixed vcCadModelPreview, variable mcMaterialSideData (0x7461), CreateShape metadata, shifted m_pLoadArray slots, and DIFAT chains', async () => {
  const topUuid = '00f2b281-1111-4444-8888-000000000001'
  const bottomUuid = '8de3e0a6-2222-4444-8888-000000000002'
  const sheetIds = Array.from({ length: 4 }, (_, i) => `44444444-4444-4444-8444-44444444440${i + 1}`)

  // 1. Build a realistic Aspire 12.010 `VectorData/2dDataV2` stream where:
  //    - Layer 0 has an unprefixed `vcCadModelPreview` embedding raw bitmap pixels + internal `CObject`s
  //      (shifting `m_pLoadArray` slots ahead before `vcCadContour` and `vcCadSheet` are registered!)
  //    - Layer 1 has a `vcCadContour` with a non-null `utParameterList*` containing internal `utParameter` objects,
  //      followed by a second `vcCadContour` using `0x8000 | realClassSlot`!
  //    - Footer has 4 `vcCadSheet`s whose `mcMaterialSideData` is 5 bytes (NOT 12 bytes) followed by
  //      `mcRotaryMaterialData` — the exact byte pattern that previously hit `"at"` (`0x7461 = 29793`)!
  const vecW = new CArchiveWriter()
  vecW.writeU32(2)
  vecW.writeU32(5)
  vecW.writeU32(2) // 2 layers

  // Layer 0: Zero Plane with unprefixed `vcCadModelPreview` + internal `CObject`s
  vecW.writeNewObjectTag('vcCadLayer')
  vecW.writeGuidHex('01'.repeat(16))
  vecW.writeCStringW('Zero Plane')
  vecW.writeZeroes(9)
  vecW.writeU8(1)
  vecW.writeU32(1) // 1 entity: vcCadModelPreview

  vecW.writeNewObjectTag('vcCadModelPreview')
  vecW.writeU32(10)
  vecW.writeGuidHex('11'.repeat(16))
  vecW.writeGuidHex('01'.repeat(16))
  vecW.writeZeroes(24)
  vecW.writeNullObject()
  vecW.writeUtUuid(topUuid)
  vecW.writeF64Array([0, 0, 20, 20])
  vecW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
  vecW.writeUtUuid(sheetIds[0])
  vecW.writeU32(6) // sub_ver = 6 (NO <u32 payloadBytes> prefix — raw DIB + internal CObjects!)
  vecW.writeNewObjectTag('vcDibPreviewBitmap')
  vecW.writeU32(7) // looks like vdContour ver=7 if mistakenly treated as byteLen!
  const dibNoise = new Uint8Array(512)
  for (let i = 0; i < dibNoise.length; i += 1) dibNoise[i] = (i * 73 + 0x61) & 0xff
  vecW.writeBytes(dibNoise)
  vecW.writeNewObjectTag('vcDibPreviewBitmap') // another internal CObject slot!
  vecW.writeZeroes(32)
  vecW.writeZeroes(3) // 3B layer trailer

  // Layer 1: Trim Vectors with 2 contours (first has non-null `utParameterList*`!)
  vecW.writeNewObjectTag('vcCadLayer')
  vecW.writeGuidHex('02'.repeat(16))
  vecW.writeCStringW('Trim Vectors')
  vecW.writeZeroes(9)
  vecW.writeU8(1)
  vecW.writeU32(2)

  for (let c = 0; c < 2; c += 1) {
    vecW.writeNewObjectTag('vcCadContour')
    vecW.writeU32(10)
    vecW.writeGuidHex(`2${c}`.repeat(16))
    vecW.writeGuidHex('02'.repeat(16))
    vecW.writeZeroes(24)
    if (c === 0) {
      // Non-null `utParameterList*` with nested `utRealParameter` CObjects!
      vecW.writeNewObjectTag('utParameterList')
      vecW.writeVectricVersion(2)
      vecW.writeU32(1)
      vecW.writeNewObjectTag('utRealParameter')
      vecW.writeCStringW('CornerRadius')
      vecW.writeF64(0.25)
    } else {
      vecW.writeNullObject()
    }
    vecW.writeUtUuid(c === 1 ? bottomUuid : topUuid)
    vecW.writeF64Array([0, 0, 12, 8])
    vecW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
    vecW.writeUtUuid(sheetIds[c])
    vecW.writeU32(2)
    // vdContour
    vecW.writeU32(7)
    vecW.writeI32(0)
    vecW.writeF64(0)
    vecW.writeU8(1)
    vecW.writeZeroes(9)
    vecW.writeU32(4)
    const pts: Array<[number, number, number, number]> = [
      [1, 1, 11, 1],
      [11, 1, 11, 7],
      [11, 7, 1, 7],
      [1, 7, 1, 1],
    ]
    for (const seg of pts) {
      vecW.writeU8(0)
      vecW.writeF64Array(seg)
    }
    vecW.writeZeroes(16)
    vecW.writeI32(0)
    vecW.writeU16(0)
    vecW.writeU32(0) // 0 tabs
  }
  vecW.writeZeroes(3) // 3B layer trailer

  // Footer: 4 sheets where `mcMaterialSideData` is 5 bytes + non-null `mcRotaryMaterialData`!
  vecW.writeZeroes(16)
  vecW.writeU32(2)
  vecW.writeU32(sheetIds.length)
  sheetIds.forEach((sid, idx) => {
    vecW.writeNewObjectTag('vcCadSheet')
    vecW.writeU32(3)
    vecW.writeUtUuid(sid)
    vecW.writeCStringW(`Bookcase Sheet ${idx + 1}`)
    vecW.writeZeroes(6)
    vecW.writeF64Array([0, 0, -1.5, 48 + idx * 12, 24, 0])
    vecW.writeZeroes(16)
    vecW.writeU32(2)
    for (let sd = 0; sd < 2; sd += 1) {
      vecW.writeNewObjectTag('mcMaterialSideData')
      vecW.writeU32(1)
      vecW.writeU8(sd) // 5B body (NOT 12B!)
    }
    vecW.writeNewObjectTag('mcRotaryMaterialData')
    vecW.writeU32(1)
    vecW.writeU8(0) // flat sheet (`isRotary = 0`)
    vecW.writeU8(0)
    vecW.writeF64(0)
    vecW.writeF64(0)
    vecW.writeU32(0x12345678) // extra Aspire 12 sheet tail field
  })
  vecW.writeUtUuid(sheetIds[2])

  // 2. Build `ModelObjects/ObjectData` where Pool #0 has `"CreateShape"` metadata with
  //    an internal CObject (`+2` slot shift — verifying the exact self-ref cycle guard!),
  //    non-zero `(ox, oy)` pool origin, `LevelEffectMirror(ma=1, mb=2)` overlapping centerline,
  //    and extended 16-byte Part B side footers!
  const objW = new CArchiveWriter()
  objW.writeU32(3)
  objW.writeZeroes(16)
  objW.writeZeroes(5)
  objW.writeLengthPrefixedAscii('sdModelManager')
  objW.writeVectricVersion(2)
  objW.writeU32(1) // 1 pool entry

  objW.writeNewObjectTag('vmmObjectNode')
  objW.writeU32(1)
  objW.writeU32(0)
  objW.writeNewObjectTag('cmModelNode')
  objW.writeU32(14)
  objW.writeGuidHex('aa'.repeat(16))
  objW.writeZeroes(5)
  objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
  objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
  objW.writeNullObject()
  objW.writeZeroes(64)
  objW.writeF32(1)
  objW.writeF32(0)
  objW.writeNullObject()
  const poolTail94 = new Uint8Array(94)
  new DataView(poolTail94.buffer).setFloat32(8, 1, true)
  objW.writeBytes(poolTail94)
  objW.writeCStringW('Bookcase Trim Profile')
  const poolPost45 = new Uint8Array(45)
  poolPost45[0] = 1
  objW.writeBytes(poolPost45)
  objW.writeU8(1)
  objW.writeU32(2) // 2 metadata entries: ModelImport + CreateShape (with internal CObject = +2 slots!)
  objW.writeLengthPrefixedAscii('ModelImport')
  objW.writeVectricVersion(1)
  objW.writeCStringW('D:\\3d assets\\bookcase_trim.stl')
  objW.writeU32(99) // extra ModelImport field
  objW.writeLengthPrefixedAscii('CreateShape')
  objW.writeVectricVersion(3)
  objW.writeNewObjectTag('cmCreateShapeProfile') // allocates +2 slots inside skipped metadata!
  objW.writeZeroes(44)
  objW.writeZeroes(14) // <IBIIB>
  objW.writeLengthPrefixedAscii('rlfModelRelief')

  const nx = 8
  const ny = 8
  const rawRelief = new Uint8Array(64 + nx * ny * 4)
  const rv = new DataView(rawRelief.buffer)
  rv.setUint32(0, 5, true)
  rv.setUint32(4, 1, true)
  rv.setUint32(8, nx, true)
  rv.setUint32(12, ny, true)
  rv.setFloat32(16, 0, true)
  rv.setFloat32(20, 0, true)
  rv.setFloat32(24, 30, true)
  rv.setFloat32(28, 10, true)
  rv.setFloat32(32, 30 / nx, true)
  rv.setFloat32(36, 10 / ny, true)
  rv.setFloat32(40, 10, true) // ox = 10 -> spans [10..40] on a [0..48] sheet (overlaps centerline X=24!)
  rv.setFloat32(44, 2, true) // oy = 2
  rv.setFloat32(52, 0.2, true)
  rv.setFloat32(56, 0.8, true)
  const hArr = new Float32Array(rawRelief.buffer, 64, nx * ny)
  for (let ix = 0; ix < nx; ix += 1) {
    // Slope from 0.2 on left to 0.8 on right so centerline overlap distinguishes Merge High (0.8) from Merge Low (0.2)!
    const z = 0.2 + (0.6 * ix) / (nx - 1)
    for (let iy = 0; iy < ny; iy += 1) hArr[iy * nx + ix] = z
  }
  const { props, compressed } = encodeLzmaRawForTest(rawRelief)
  objW.writeU32(0)
  objW.writeU32(rawRelief.byteLength)
  objW.writeU32(5)
  objW.writeBytes(props)
  objW.writeU32(compressed.byteLength)
  objW.writeBytes(compressed)
  objW.writeZeroes(78)

  // Part B: 1 sheet × 2 sides with cyclic `m_pParent` + extended side footers
  objW.writeU32(1)
  objW.writeZeroes(5)
  objW.writeUtUuid(sheetIds[0])
  objW.writeU32(2)
  for (let sd = 0; sd < 2; sd += 1) {
    const vmmSlot = objW.writeNewObjectTag('VectricModelManager')
    objW.writeU32(14)
    objW.writeGuidHex(`b${sd}`.repeat(16))
    objW.writeZeroes(5)
    objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
    objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
    objW.writeNullObject()
    objW.writeZeroes(64)
    objW.writeF32(1)
    objW.writeF32(0)
    objW.writeNullObject()
    objW.writeBytes(poolTail94)
    objW.writeCStringW('ModelManager')
    objW.writeBytes(poolPost45)
    objW.writeU8(0)
    objW.writeU32(0)
    objW.writeU32(6)
    objW.writeU32(sd === 0 ? 1 : 0)

    if (sd === 0) {
      const lvlSlot = objW.writeNewObjectTag('cmLevelNode')
      objW.writeU32(14)
      objW.writeGuidHex('cc'.repeat(16))
      objW.writeZeroes(5)
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeObjectRef(vmmSlot) // cyclic back-pointer shifted by +2 from CreateShape!
      objW.writeZeroes(64)
      objW.writeF32(1)
      objW.writeF32(0)
      objW.writeNullObject()
      objW.writeBytes(poolTail94)
      objW.writeCStringW('Mirrored Trim')
      objW.writeBytes(poolPost45)
      objW.writeU8(0)
      objW.writeU32(0)
      objW.writeU32(6)
      objW.writeU32(1)

      objW.writeNewObjectTag('cmInstanceNode')
      objW.writeU32(14)
      objW.writeGuidHex('dd'.repeat(16))
      objW.writeZeroes(5)
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeObjectRef(lvlSlot)
      objW.writeZeroes(64)
      objW.writeF32(1)
      objW.writeF32(0)
      objW.writeNullObject()
      objW.writeBytes(poolTail94)
      objW.writeCStringW('Trim Instance')
      objW.writeBytes(poolPost45)
      objW.writeU8(0)
      objW.writeU32(0)
      objW.writeU32(5)
      objW.writeGuidHex('aa'.repeat(16))
      objW.writeZeroes(5)

      objW.writeZeroes(7)
      objW.writeU32(1)
      objW.writeNewObjectTag('LevelEffectMirror')
      objW.writeU32(1)
      objW.writeU32(1) // ma = 1 (X mirror across sheet center X=24)
      objW.writeU32(2) // mb = 2 (Merge High!)
    }

    // Extended side footer: `<u32 ver=1><f64 modelingPlaneZ><u32 extraFlags>` (no utUuid!)
    objW.writeU32(1)
    objW.writeF64(sd === 0 ? 0.2 : 0)
    objW.writeU32(0)
  }

  // 3. Force DIFAT chaining (`> 109` FAT sectors -> > 7 MB container) with an untouched `Toolpaths/ToolpathData` stream
  const bigToolpath = new Uint8Array(7_500_000)
  const cfbBytes = buildCfbContainerForTest({
    'VersionData/Version': new TextEncoder().encode('Aspire 12.010'),
    'SideData/Sides': new CArchiveWriter().toUint8Array(),
    'VectorData/2dDataV2': vecW.toUint8Array(),
    'ModelObjects/ObjectData': objW.toUint8Array(),
    'Toolpaths/ToolpathData': bigToolpath,
  })

  const cfb = await CfbArchive.open(byteSliceSourceFromBytes(cfbBytes))
  const doc = await parseCrv3dArchive(cfb)
  assert.equal(doc.sheets.length, 4)
  assert.equal(doc.activeSheetUuid, sheetIds[2])
  assert.equal(doc.layers.length, 2)
  assert.equal(doc.layers[0].entities.length, 0) // preview skipped!
  assert.equal(doc.layers[1].entities.length, 2) // both contours preserved!
  assert.equal(doc.poolEntries.get('aa'.repeat(16))?.stlHint, 'D:\\3d assets\\bookcase_trim.stl')

  // Verify `(ox, oy)` placement + `LevelEffectMirror(ma=1, mb=2)` Merge High + `+0.2` modelingPlaneZ => maxZ ≈ 1.0!
  const poolCache = new PoolReliefCache(cfb.createStreamSliceSource('ModelObjects/ObjectData'), doc.poolEntries, 2)
  const surfaces = await materializeCrv3dSheetReliefs({
    doc,
    sheet: doc.sheets[0],
    poolCache,
    mode: 'composited',
    surfaceToleranceIn: 0.05,
  })
  assert.equal(surfaces.length, 1)
  assert.ok(surfaces[0].grid.xMin <= 8.5) // mirrored right edge (48 - 40 = 8)
  assert.ok(surfaces[0].grid.xMax >= 39.5) // original right edge (10 + 30 = 40)
  assert.ok(Math.abs(surfaces[0].grid.zMax - 1.0) < 0.05)
})

test('Aspire 12.010 native inline utUuid, 60B 3D vdSpan, vcCadPolyline, 20B vcToolpathTab, skipped preview vdContour class reuse, and cmRootNode cyclic Part B', async () => {
  const topSideUuid = '00f2b281-01ac-4709-a426-7607868eb405'
  const botSideUuid = '8de3e0a6-05d3-4f3d-b3d1-2f543df9b3ab'
  const sheetUuid = 'bc2c88bb-cf94-4f12-97ed-a2c845bef01c'

  const writeInlineUuid = (w: CArchiveWriter, uuid: string): void => {
    w.writeVectricVersion(1)
    w.writeLengthPrefixedAscii(uuid.toLowerCase())
  }

  const writeAspire12CadHeader = (
    w: CArchiveWriter,
    entityHex: string,
    layerHex: string,
    sUuid: string,
    shUuid: string,
    subVer: number,
  ): void => {
    w.writeU32(10)
    w.writeGuidHex(entityHex)
    w.writeGuidHex(layerHex)
    w.writeZeroes(24)
    w.writeNullObject()
    // 20B `<u32 ptVer=1><f64 px><f64 py>`
    w.writeU32(1)
    w.writeF64(8.0)
    w.writeF64(26.0)
    writeInlineUuid(w, sUuid)
    // 36B `<u32 boxVer=1><4d bb4>`
    w.writeU32(1)
    w.writeF64Array([0, 0, 75, 8])
    w.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
    writeInlineUuid(w, shUuid)
    w.writeU32(subVer)
  }

  const vecW = new CArchiveWriter()
  vecW.writeU32(2)
  vecW.writeU32(5)
  vecW.writeU32(2) // 2 layers: Layer 0 = Toolpath Previews, Layer 1 = Outline

  // Layer 0: Toolpath Previews (registers `vdContour` at an early slot inside skipped preview, then reuses preview class!)
  vecW.writeNewObjectTag('vcCadLayer')
  vecW.writeGuidHex('10'.repeat(16))
  vecW.writeCStringW('Toolpath Previews')
  vecW.writeZeroes(9)
  vecW.writeU8(1)
  vecW.writeU32(2) // 2 preview entities so post-skip objects sit on top of skipped slot indices!
  for (let p = 0; p < 2; p += 1) {
    vecW.writeNewObjectTag('vcCadModelPreview')
    writeAspire12CadHeader(vecW, `2${p}`.repeat(16), '10'.repeat(16), topSideUuid, sheetUuid, 6)
    if (p === 0) {
      // Internal crop contour with ZERO_UUIDs registers `vcCadContour` and `vdContour` inside skipped payload!
      vecW.writeNewObjectTag('vcCadContour')
      writeAspire12CadHeader(
        vecW,
        '29'.repeat(16),
        '00'.repeat(16),
        '00000000-0000-0000-0000-000000000000',
        '00000000-0000-0000-0000-000000000000',
        2,
      )
      vecW.writeNewObjectTag('vdContour')
      vecW.writeZeroes(64)
    }
    vecW.writeZeroes(128) // opaque LZMA bitmap payload
  }
  vecW.writeZeroes(3)

  // Layer 1: Outline with 2 `vcCadPolyline`s using `vdContour` (`0x8000 | slot` from Layer 0!), 60B 3D spans, and 20B `vcToolpathTab` CObjects
  vecW.writeNewObjectTag('vcCadLayer')
  vecW.writeGuidHex('11'.repeat(16))
  vecW.writeCStringW('Outline')
  vecW.writeZeroes(9)
  vecW.writeU8(1)
  vecW.writeU32(2)

  // Entity 0: Closed `vcCadPolyline` rectangle (Line + Arc + Bezier + Line) with 2 `vcToolpathTab` CObjects
  vecW.writeNewObjectTag('vcCadPolyline')
  writeAspire12CadHeader(vecW, '30'.repeat(16), '11'.repeat(16), topSideUuid, sheetUuid, 2)
  vecW.writeNewObjectTag('vdContour') // emits `0x8000 | slot` referencing `vdContour` from skipped preview!
  vecW.writeU32(7)
  vecW.writeI32(-1)
  vecW.writeF64(0)
  vecW.writeU8(0) // Aspire 12 leaves flagByte=0 even on closed contours; endpoint coincidence closes it!
  vecW.writeZeroes(9)
  vecW.writeU32(4) // 4 spans
  // Span 0: Line (0,0)->(20,0) with 60B Aspire 12 header
  vecW.writeU8(0)
  vecW.writeU32(2)
  vecW.writeU32(1)
  vecW.writeF64Array([0, 0, 0, 20, 0, 0])
  vecW.writeU32(1)
  // Span 1: Arc (20,0)->(20,6) with bulge=0.25
  vecW.writeU8(1)
  vecW.writeU32(2)
  vecW.writeU32(0)
  vecW.writeF64Array([20, 0, 0, 20, 6, 0])
  vecW.writeU32(1)
  vecW.writeF64(0.25)
  // Span 2: Bezier (20,6)->(0,6) with control points in derived suffix
  vecW.writeU8(2)
  vecW.writeU32(2)
  vecW.writeU32(6)
  vecW.writeF64Array([20, 6, 0, 0, 6, 0])
  vecW.writeU32(1)
  vecW.writeF64Array([14, 6.5, 6, 6.5])
  // Span 3: Line (0,6)->(0,0)
  vecW.writeU8(0)
  vecW.writeU32(2)
  vecW.writeU32(1)
  vecW.writeF64Array([0, 6, 0, 0, 0, 0])
  vecW.writeU32(1)
  vecW.writeGuidHex('30'.repeat(16))
  vecW.writeI32(-1)
  vecW.writeNullObject()
  vecW.writeU32(2) // 2 `vcToolpathTab` CObjects
  for (let t = 0; t < 2; t += 1) {
    vecW.writeNewObjectTag('vcToolpathTab')
    vecW.writeU32(1) // ver = 1
    vecW.writeU32(t * 2) // spanIndex 0 and 2
    vecW.writeF64(0.5) // paramT = 0.5
    vecW.writeU32(1) // enabled = 1
  }
  vecW.writeU32(1) // `vcCadPolyline` trailing `polylineVer = 1` (`4B`)

  // Entity 1: Second `vcCadPolyline` (open line) verifying exact cursor alignment (`0x8000 | polylineSlot`)
  vecW.writeNewObjectTag('vcCadPolyline')
  writeAspire12CadHeader(vecW, '31'.repeat(16), '11'.repeat(16), topSideUuid, sheetUuid, 2)
  vecW.writeNewObjectTag('vdContour')
  vecW.writeU32(7)
  vecW.writeI32(-1)
  vecW.writeF64(0)
  vecW.writeU8(0)
  vecW.writeZeroes(9)
  vecW.writeU32(1)
  vecW.writeU8(0)
  vecW.writeU32(2)
  vecW.writeU32(1)
  vecW.writeF64Array([2, 3, 0, 18, 3, 0])
  vecW.writeU32(1)
  vecW.writeGuidHex('31'.repeat(16))
  vecW.writeI32(-1)
  vecW.writeNullObject()
  vecW.writeU32(0)
  vecW.writeU32(1) // `vcCadPolyline` trailing `polylineVer = 1`

  vecW.writeZeroes(3) // Layer 1 tail

  // Sheet table: 1 flat sheet with inline `utUuid` + `mcRotaryMaterialData` (`isRotary = 0` with placeholder diam=48, len=8)
  vecW.writeZeroes(16)
  vecW.writeU32(2)
  vecW.writeU32(1)
  vecW.writeNewObjectTag('vcCadSheet')
  vecW.writeU32(3)
  writeInlineUuid(vecW, sheetUuid)
  vecW.writeCStringW('rear fence revised')
  vecW.writeZeroes(6)
  vecW.writeF64Array([0, 0, -1.25, 75, 8, 0])
  vecW.writeZeroes(16)
  vecW.writeU32(2)
  vecW.writeZeroes(24) // opaque `mcMaterialSideData`
  // Polymorphic `<u32=1><u8=0>"mcRotaryMaterialData"` with `isRotary = 0`
  vecW.writeU32(1)
  vecW.writeU8(0)
  vecW.writeLengthPrefixedAscii('mcRotaryMaterialData')
  vecW.writeVectricVersion(2)
  vecW.writeU8(0) // isRotary = 0 -> flat block sheet!
  vecW.writeF64(48)
  vecW.writeF64(8)
  vecW.writeU32(0)
  vecW.writeU8(0)
  vecW.writeU8(1)
  writeInlineUuid(vecW, sheetUuid) // activeSheetUuid

  // `ModelObjects/ObjectData` with Part A `CreateShape` shifting Part B + `VectricModelManager` (`vmmVer=4` + `6B` `<HI>`) + `cmRootNode` cyclic `m_pParent` + `ver=10` side footer
  const objW = new CArchiveWriter()
  objW.writeU32(3)
  objW.writeZeroes(16)
  objW.writeZeroes(5)
  objW.writeLengthPrefixedAscii('sdModelManager')
  objW.writeVectricVersion(2)
  objW.writeU32(1)
  const poolTail94 = new Uint8Array(94)
  new DataView(poolTail94.buffer).setFloat32(8, 1, true)
  const poolPost45 = new Uint8Array(45)
  poolPost45[0] = 1

  objW.writeNewObjectTag('vmmObjectNode')
  objW.writeU32(1)
  objW.writeU32(0)
  objW.writeNewObjectTag('cmModelNode')
  objW.writeU32(14)
  objW.writeGuidHex('aa'.repeat(16))
  objW.writeZeroes(5)
  objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
  objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
  objW.writeNullObject()
  objW.writeZeroes(64)
  objW.writeF32(1)
  objW.writeF32(0)
  objW.writeNullObject()
  objW.writeBytes(poolTail94)
  objW.writeCStringW('Flourish')
  objW.writeBytes(poolPost45)
  objW.writeU8(0)
  objW.writeU32(1)
  objW.writeLengthPrefixedAscii('CreateShape')
  objW.writeVectricVersion(1)
  objW.writeNewObjectTag('cmCreateShapeInternal') // shifts MFC `m_pLoadArray` by +2!
  objW.writeZeroes(24)

  objW.writeZeroes(14)
  objW.writeLengthPrefixedAscii('cmMeshModel')

  const rawRelief = new Uint8Array(64 + 16 * 4)
  const rv = new DataView(rawRelief.buffer)
  rv.setUint32(0, 2, true) // Aspire 12 writes `ver=2` with `(ox, oy)` at offsets 40..48!
  rv.setUint32(4, 1, true)
  rv.setUint32(8, 4, true)
  rv.setUint32(12, 4, true)
  rv.setFloat32(16, 0, true)
  rv.setFloat32(20, 0, true)
  rv.setFloat32(24, 10, true)
  rv.setFloat32(28, 4, true)
  rv.setFloat32(32, 2.5, true)
  rv.setFloat32(36, 1.0, true)
  rv.setFloat32(40, 20, true) // ox = 20 -> [20..30] mirrored across x=37.5 -> [20..55]
  rv.setFloat32(44, 2, true) // oy = 2 -> [2..6] in Y-up [0..8] -> [2..6] in Y-down!
  rv.setFloat32(52, 0.5, true)
  rv.setFloat32(56, 0.5, true)
  new Float32Array(rawRelief.buffer, 64, 16).fill(0.5)
  const { props, compressed } = encodeLzmaRawForTest(rawRelief)
  objW.writeU32(0)
  objW.writeU32(rawRelief.byteLength)
  objW.writeU32(5)
  objW.writeBytes(props)
  objW.writeU32(compressed.byteLength)
  objW.writeBytes(compressed)
  objW.writeZeroes(78)

  // Part B: 1 sheet, polymorphic `<u32=1><u8=0>"utUuid"`, 2 sides
  objW.writeU32(1)
  objW.writeU32(1)
  objW.writeU8(0)
  objW.writeUtUuid(sheetUuid)
  objW.writeU32(2)

  for (let sd = 0; sd < 2; sd += 1) {
    objW.writeNewObjectTag('VectricModelManager')
    objW.writeU32(4) // Aspire 12 `vmmVer = 4` before `cmNodeVer = 14`!
    objW.writeU32(14)
    objW.writeGuidHex(`b${sd}`.repeat(16))
    objW.writeZeroes(5)
    objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
    objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
    objW.writeNullObject()
    objW.writeZeroes(64)
    objW.writeF32(1)
    objW.writeF32(0)
    objW.writeNullObject()
    objW.writeBytes(poolTail94)
    objW.writeCStringW(sheetUuid)
    objW.writeBytes(poolPost45)
    objW.writeU8(0)
    objW.writeU32(0)
    objW.writeU32(6)

    if (sd === 0) {
      objW.writeU32(2) // 2 levels on Top side
      // Child 0: `cmLevelNode #0` whose `m_pParent` serializes `cmRootNode` inline!
      const lvl0Slot = objW.writeNewObjectTag('cmLevelNode')
      objW.writeU32(14)
      objW.writeGuidHex('c0'.repeat(16))
      objW.writeZeroes(5)
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      // `m_pParent` = `cmRootNode` (`0xFFFF`)!
      const rootSlot = objW.writeNewObjectTag('cmRootNode')
      objW.writeU32(14)
      objW.writeGuidHex('c9'.repeat(16))
      objW.writeZeroes(5)
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeNullObject()
      objW.writeZeroes(64)
      objW.writeF32(1)
      objW.writeF32(0)
      objW.writeNullObject()
      objW.writeBytes(poolTail94)
      objW.writeCStringW(sheetUuid)
      objW.writeBytes(poolPost45)
      objW.writeU8(0)
      objW.writeU32(0)
      objW.writeU32(6)
      objW.writeU32(2) // `cmRootNode` has 2 children: `OB_REF(lvl0Slot)` and `cmLevelNode #1`!
      objW.writeObjectRef(lvl0Slot) // FIRST cyclic `OB_REF` in Part B — targets `cmLevelNode #0`, NOT `VectricModelManager`!
      const lvl1Slot = objW.writeNewObjectTag('cmLevelNode')
      objW.writeU32(14)
      objW.writeGuidHex('c1'.repeat(16))
      objW.writeZeroes(5)
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeObjectRef(rootSlot)
      objW.writeZeroes(64)
      objW.writeF32(1)
      objW.writeF32(0)
      objW.writeNullObject()
      objW.writeBytes(poolTail94)
      objW.writeCStringW('Fence Unmirrored')
      objW.writeBytes(poolPost45)
      objW.writeU8(0)
      objW.writeU32(0)
      objW.writeU32(6)
      objW.writeU32(1) // 1 `cmInstanceNode` inside `cmLevelNode #1`
      objW.writeNewObjectTag('cmInstanceNode')
      objW.writeU32(14)
      objW.writeGuidHex('d1'.repeat(16))
      objW.writeZeroes(5)
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeF64Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
      objW.writeObjectRef(lvl1Slot) // back-pointer to `cmLevelNode #1`!
      objW.writeZeroes(64)
      objW.writeF32(1)
      objW.writeF32(0)
      objW.writeNullObject()
      objW.writeBytes(poolTail94)
      objW.writeCStringW('Flourish Instance')
      objW.writeBytes(poolPost45)
      objW.writeU8(0)
      objW.writeU32(0)
      objW.writeU32(5)
      objW.writeGuidHex('aa'.repeat(16))
      objW.writeZeroes(5)
      // `cmLevelNode #1` tail (`7B` + `effectCount=1`: `LevelEffectMirror(ma=1, mb=2)`)
      objW.writeZeroes(7)
      objW.writeU32(1)
      objW.writeNewObjectTag('LevelEffectMirror')
      objW.writeU32(1)
      objW.writeU32(1) // mirrorAxis = 1 (vertical centerline X = 37.5)
      objW.writeU32(2) // combineModeCode = 2 (Merge High)
      // `cmRootNode` `<HI>` (`6B`) suffix!
      objW.writeZeroes(6)
      // Resume `cmLevelNode #0` after `m_pParent` (`cmRootNode`) finishes!
      objW.writeZeroes(64)
      objW.writeF32(1)
      objW.writeF32(0)
      objW.writeNullObject()
      objW.writeBytes(poolTail94)
      objW.writeCStringW('Level 1')
      objW.writeBytes(poolPost45)
      objW.writeU8(0)
      objW.writeU32(0)
      objW.writeU32(6)
      objW.writeU32(0) // 0 children in `cmLevelNode #0`
      objW.writeZeroes(7)
      objW.writeU32(0)
      // `VectricModelManager` child[1] is `OB_REF(lvl1Slot)`!
      objW.writeObjectRef(lvl1Slot)
    } else {
      objW.writeU32(0)
    }
    // `VectricModelManager` `6B` `<HI>` suffix!
    objW.writeU16(0)
    objW.writeU32(0)

    // Aspire 12 `<u32 ver=10><f64 modelingPlaneZ><CStringW mat><u32 color><inline sideUuid><CStringW cat><inline sheetUuid><u32 flags>`
    objW.writeU32(10)
    objW.writeF64(sd === 0 ? -1.0 : 0) // -1.0 on 1.25" stock => +0.25" base offset above bottom!
    objW.writeCStringW('Canadian Maple')
    objW.writeU32(0xffffff)
    writeInlineUuid(objW, sd === 0 ? topSideUuid : botSideUuid)
    objW.writeCStringW('Hardwood')
    writeInlineUuid(objW, sheetUuid)
    objW.writeU32(1)
  }

  const sideW = new CArchiveWriter()
  sideW.writeU32(2)
  sideW.writeU32(1)
  sideW.writeU8(0)
  sideW.writeUtUuid(topSideUuid)
  sideW.writeU32(1)
  sideW.writeU8(0)
  sideW.writeUtUuid(botSideUuid)

  const cfbBytes = buildCfbContainerForTest({
    'VersionData/Version': new TextEncoder().encode('Aspire 12.010'),
    'SideData/Sides': sideW.toUint8Array(),
    'VectorData/2dDataV2': vecW.toUint8Array(),
    'ModelObjects/ObjectData': objW.toUint8Array(),
  })

  const blob = new Blob([cfbBytes.slice()])
  const imported = await importCrv3dProjects(blob, {
    baseProjectName: 'Aspire12Native',
    targetUnits: 'inch',
    selectedSheetUuids: [sheetUuid],
    multiSheetMode: 'per-sheet',
    sheetGutter: 1,
    reliefMode: 'composited',
    include3dReliefs: true,
    geometryMode: 'auto',
    importTabs: true,
    surfaceTolerance: 0.01,
    silhouetteZSteps: null,
  })

  assert.notEqual(imported.primaryProject.stock.shape, 'round')
  assert.equal(imported.primaryProject.stock.thickness, 1.25)
  const bounds = getStockBounds(imported.primaryProject.stock)
  assert.equal(bounds.maxX - bounds.minX, 75)
  assert.equal(bounds.maxY - bounds.minY, 8)
  assert.equal(imported.primaryProject.tabs.length, 2)
  const assetIds = Object.keys(imported.primaryProject.modelAssets)
  assert.equal(assetIds.length, 1)
  assert.equal(imported.primaryProject.features.length, 3) // 1 3D relief + 1 closed contour + 1 open path

  const reliefFeature = imported.primaryProject.features.find(
    (f) => imported.primaryProject.featureDefinitions[f.definitionId]?.operation === 'model',
  )
  assert.ok(reliefFeature, 'expected imported 3D relief feature')
  // Height 0.5 + modelingPlaneZ (-1.0 + 1.25 = +0.25) => z_top ≈ 0.75 inside 1.25" stock!
  const zTopNum = typeof reliefFeature.z_top === 'number' ? reliefFeature.z_top : -1
  assert.ok(Math.abs(zTopNum - 0.75) < 0.02, `expected z_top ≈ 0.75, got ${String(reliefFeature.z_top)}`)
  const reliefMesh = loadPersistedTriangleMesh(imported.primaryProject.modelAssets[assetIds[0]])
  assert.ok(reliefMesh, 'expected decodable persisted triangle mesh')
  // `ox=20..30` mirrored across X=37.5 spans `[20..55]`; `oy=2..6` in 8" stock spans `[2..6]`; `maxZ ≈ 0.75`!
  assert.ok(reliefMesh.bounds.minX >= 19.5 && reliefMesh.bounds.minX <= 21.5, `unexpected minX ${reliefMesh.bounds.minX}`)
  assert.ok(reliefMesh.bounds.maxX >= 53.5 && reliefMesh.bounds.maxX <= 55.5, `unexpected maxX ${reliefMesh.bounds.maxX}`)
  assert.ok(reliefMesh.bounds.minY >= 1.5 && reliefMesh.bounds.maxY <= 6.5, `unexpected Y [${reliefMesh.bounds.minY}, ${reliefMesh.bounds.maxY}]`)
  assert.ok(Math.abs(reliefMesh.bounds.maxZ - 0.75) < 0.02, `expected maxZ ≈ 0.75, got ${reliefMesh.bounds.maxZ}`)
})


