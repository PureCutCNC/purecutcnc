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
 * Dedicated Web Worker for Vectric `.crv3d` and `.3dClip` binary parsing,
 * EOS-less LZMA1 decompression, 2.5D relief compositing, and watertight
 * heightfield triangulation.
 *
 * Zero Three.js or DOM imports so Vite's worker bundle stays lightweight and
 * passes `check:worker-production`.
 */

import { chunkIndexedMeshBuffers, computeVertexNormalsArray } from '../../engine/meshChunking'
import { serializeImportedMesh } from '../../engine/persistedMeshCodec'
import { CfbArchive, byteSliceSourceFromBlob } from './cfb'
import { inspectClip3dBuffer } from './clip3d'
import { PoolReliefCache, materializeClip3dReliefs, materializeCrv3dSheetReliefs } from './compositor'
import { parseCrv3dArchive, summarizeCrv3dDocument } from './crv3d'
import { toVectricImportErrorPayload } from './errors'
import {
  transformVectricReliefMeshInPlace,
  triangulateReliefGrid,
  triangulateSheetReliefSurfaces,
} from './heightfieldMesh'
import type {
  VectricMeshBodyTransfer,
  VectricProgressCode,
  VectricWorkerRequest,
  VectricWorkerResponse,
} from './vectricProtocol'

interface DedicatedWorkerGlobal {
  onmessage: ((event: MessageEvent<VectricWorkerRequest>) => void) | null
  postMessage: (message: VectricWorkerResponse, transfer?: Transferable[]) => void
}

const workerScope = self as unknown as DedicatedWorkerGlobal

function postProgress(
  stage: string,
  percent: number,
  code?: VectricProgressCode,
  params?: Record<string, string | number>,
): void {
  workerScope.postMessage({
    kind: 'progress',
    stage,
    percent,
    ...(code ? { code } : {}),
    ...(params ? { params } : {}),
  })
}

async function handleRequest(request: VectricWorkerRequest): Promise<void> {
  if (request.kind === 'crv3d-inspect') {
    postProgress('reading-header', 15, 'reading-header')
    const cfb = await CfbArchive.open(byteSliceSourceFromBlob(request.file))
    postProgress('parsing-document', 55, 'parsing-document')
    const doc = await parseCrv3dArchive(cfb)
    const inspection = summarizeCrv3dDocument(doc)
    workerScope.postMessage({ kind: 'crv3d-inspected', inspection })
    return
  }

  if (request.kind === 'clip3d-tessellate') {
    postProgress('Inspecting .3dClip relief container', 10)
    const fileBytes = new Uint8Array(request.buffer)
    const inspection = inspectClip3dBuffer(fileBytes)

    postProgress('Decompressing LZMA heightfield', 35)
    const surfaces = materializeClip3dReliefs({
      fileBytes,
      inspection,
    })

    const bodies: VectricMeshBodyTransfer[] = []
    const transfer: Transferable[] = []

    for (let i = 0; i < surfaces.length; i += 1) {
      const { name, grid } = surfaces[i]
      postProgress(`Triangulating 3D relief (${i + 1}/${surfaces.length})`, 75)
      const mesh = triangulateReliefGrid(grid, {
        surfaceTolerance: request.surfaceToleranceInSourceUnits,
        maxTriangles: request.maxTriangles,
      })
      bodies.push({
        name,
        face: 'top',
        positions: mesh.positions,
        index: mesh.index,
      })
      transfer.push(mesh.positions.buffer, mesh.index.buffer)
    }

    workerScope.postMessage(
      { kind: 'meshes', bodies, sourceUnits: inspection.sourceUnits },
      transfer,
    )
    return
  }

  // `crv3d-sheet-reliefs`
  postProgress('opening-archive', 8, 'opening-archive')
  const cfb = await CfbArchive.open(byteSliceSourceFromBlob(request.file))
  const doc = await parseCrv3dArchive(
    cfb,
    request.sheet ? { skip2d: { sheet: request.sheet } } : undefined,
  )
  const sheet = request.sheet ?? doc.sheets.find((s) => s.sheetUuid === request.sheetUuid)
  if (!sheet || !cfb.getStreamInfo('ModelObjects/ObjectData')) {
    workerScope.postMessage({ kind: 'meshes', bodies: [], sourceUnits: 'inch' })
    return
  }

  const objSource = cfb.createStreamSliceSource('ModelObjects/ObjectData')
  const poolCache = new PoolReliefCache(objSource, doc.poolEntries, 16, sheet.sourceUnits)

  postProgress('compositing-reliefs', 30, 'compositing-reliefs', { name: sheet.name })
  const surfaces = await materializeCrv3dSheetReliefs({
    doc,
    sheet,
    poolCache,
    surfaceToleranceIn: request.surfaceToleranceIn,
    ...(request.maxCompositeCells !== undefined ? { maxCompositeCells: request.maxCompositeCells } : {}),
    onProgress: (pct) => {
      postProgress('compositing-reliefs', 30 + Math.round(pct * 0.35), 'compositing-reliefs', { name: sheet.name })
    },
  })
  poolCache.clear()

  const bodies: VectricMeshBodyTransfer[] = []
  const transferSet = new Set<ArrayBuffer>()
  const addTransfer = (buffer: ArrayBufferLike): void => {
    if (buffer instanceof ArrayBuffer) transferSet.add(buffer)
  }

  let lastTriangulatePct = 65
  const islands = triangulateSheetReliefSurfaces(surfaces, {
    surfaceTolerance: request.surfaceToleranceIn,
    maxTriangles: request.maxTriangles,
    autoRelaxTolerance: true,
    worldShiftX: -sheet.x0 + request.sheetOffsetXIn,
    worldShiftY: -sheet.y1,
    stockThicknessInGridUnits: sheet.thickness,
    minSpeckSpanInGridUnits: 0.5 / 25.4,
    maxIslands: 64,
    onIslandProgress: ({ index, total, name }) => {
      const pct = Math.max(
        lastTriangulatePct,
        68 + Math.round(((index + 0.5) / Math.max(1, total)) * 27),
      )
      lastTriangulatePct = pct
      postProgress('triangulating-relief', pct, 'triangulating-relief', { name })
    },
  })
  surfaces.length = 0

  const targetUnits = request.targetUnits
  const unitScale = targetUnits === 'inch' ? 1 : 25.4
  const stockW = Math.max(0.001, (sheet.x1 - sheet.x0) * unitScale)
  const stockH = Math.max(0.001, (sheet.y1 - sheet.y0) * unitScale)
  const stockT = Math.max(0.001, sheet.thickness * unitScale)

  for (const island of islands) {
    let bodyTransfer: VectricMeshBodyTransfer
    if (targetUnits) {
      const bounds = transformVectricReliefMeshInPlace(island.positions, island.index, {
        face: island.face,
        unitScale,
        bottomFlipAxis: sheet.bottomFlipAxis,
        stockW,
        stockH,
        stockT,
      })
      const persistedMesh = serializeImportedMesh(
        { positions: island.positions, index: island.index, bounds },
        'crv3d',
      )
      const normals = computeVertexNormalsArray(island.positions, island.index)
      const chunkBuffers = chunkIndexedMeshBuffers(island.positions, normals, island.index, true)
      bodyTransfer = {
        name: island.name,
        face: island.face,
        positions: island.positions,
        index: island.index,
        bounds,
        persistedMesh,
        chunkBuffers,
        meshInProjectSpace: true,
        appliedToleranceIn: island.appliedTolerance,
        ...(island.resampledStepIn !== undefined ? { resampledStepIn: island.resampledStepIn } : {}),
        silhouetteLoops: island.silhouetteLoops,
        topViewRgba: island.topViewRgba,
        topViewWidth: island.topViewWidth,
        topViewHeight: island.topViewHeight,
      }
      for (const chunk of chunkBuffers) {
        addTransfer(chunk.positions.buffer)
        addTransfer(chunk.normals.buffer)
        addTransfer(chunk.indices.buffer)
      }
    } else {
      bodyTransfer = {
        name: island.name,
        face: island.face,
        positions: island.positions,
        index: island.index,
        appliedToleranceIn: island.appliedTolerance,
        ...(island.resampledStepIn !== undefined ? { resampledStepIn: island.resampledStepIn } : {}),
        silhouetteLoops: island.silhouetteLoops,
        topViewRgba: island.topViewRgba,
        topViewWidth: island.topViewWidth,
        topViewHeight: island.topViewHeight,
      }
    }
    bodies.push(bodyTransfer)
    addTransfer(island.positions.buffer)
    addTransfer(island.index.buffer)
    addTransfer(island.topViewRgba.buffer)
    for (const loop of island.silhouetteLoops) {
      addTransfer(loop.buffer)
    }
  }

  workerScope.postMessage({ kind: 'meshes', bodies, sourceUnits: 'inch' }, Array.from(transferSet))
}

workerScope.onmessage = (event: MessageEvent<VectricWorkerRequest>) => {
  void handleRequest(event.data).catch((err: unknown) => {
    workerScope.postMessage({
      kind: 'error',
      error: toVectricImportErrorPayload(err),
    })
  })
}
