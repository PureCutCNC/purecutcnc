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

import { CfbArchive, byteSliceSourceFromBlob } from './cfb'
import { inspectClip3dBuffer, trimWasteStockAtZMax } from './clip3d'
import { PoolReliefCache, materializeClip3dReliefs, materializeCrv3dSheetReliefs } from './compositor'
import { parseCrv3dArchive, summarizeCrv3dDocument } from './crv3d'
import { toVectricImportErrorPayload } from './errors'
import { triangulateReliefGrid } from './heightfieldMesh'
import type {
  VectricMeshBodyTransfer,
  VectricWorkerRequest,
  VectricWorkerResponse,
} from './vectricProtocol'

interface DedicatedWorkerGlobal {
  onmessage: ((event: MessageEvent<VectricWorkerRequest>) => void) | null
  postMessage: (message: VectricWorkerResponse, transfer?: Transferable[]) => void
}

const workerScope = self as unknown as DedicatedWorkerGlobal

function postProgress(stage: string, percent: number): void {
  workerScope.postMessage({ kind: 'progress', stage, percent })
}

async function handleRequest(request: VectricWorkerRequest): Promise<void> {
  if (request.kind === 'crv3d-inspect') {
    postProgress('Reading Vectric project header', 15)
    const cfb = await CfbArchive.open(byteSliceSourceFromBlob(request.file))
    postProgress('Parsing sheets, layers, and 3D scene tree', 55)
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
      mode: request.mode,
    })

    const bodies: VectricMeshBodyTransfer[] = []
    const transfer: Transferable[] = []

    for (let i = 0; i < surfaces.length; i += 1) {
      const { name, grid } = surfaces[i]
      if (request.trimWasteStock) {
        postProgress(`Trimming unmachined stock (${i + 1}/${surfaces.length})`, 55)
        trimWasteStockAtZMax(grid)
      }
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
  postProgress('Opening .crv3d archive', 8)
  const cfb = await CfbArchive.open(byteSliceSourceFromBlob(request.file))
  const doc = await parseCrv3dArchive(cfb)
  const sheet = doc.sheets.find((s) => s.sheetUuid === request.sheetUuid)
  if (!sheet || !cfb.getStreamInfo('ModelObjects/ObjectData')) {
    workerScope.postMessage({ kind: 'meshes', bodies: [], sourceUnits: 'inch' })
    return
  }

  const objSource = cfb.createStreamSliceSource('ModelObjects/ObjectData')
  const poolCache = new PoolReliefCache(objSource, doc.poolEntries, 4)

  postProgress(`Compositing 3D reliefs for ${sheet.name}`, 30)
  const surfaces = await materializeCrv3dSheetReliefs({
    doc,
    sheet,
    poolCache,
    mode: request.mode,
    surfaceToleranceIn: request.surfaceToleranceIn,
    onProgress: (pct) => {
      postProgress(`Compositing 3D reliefs for ${sheet.name}`, 30 + Math.round(pct * 0.35))
    },
  })
  poolCache.clear()

  const bodies: VectricMeshBodyTransfer[] = []
  const transfer: Transferable[] = []

  for (let i = 0; i < surfaces.length; i += 1) {
    const surface = surfaces[i]
    postProgress(`Triangulating ${surface.name}`, 68 + Math.round(((i + 1) / surfaces.length) * 27))
    const mesh = triangulateReliefGrid(surface.grid, {
      surfaceTolerance: request.surfaceToleranceIn,
      maxTriangles: request.maxTriangles,
      worldShiftX: -sheet.x0 + request.sheetOffsetXIn,
      worldShiftY: -sheet.y1,
      stockThicknessInGridUnits: sheet.thickness,
    })
    bodies.push({
      name: surface.name,
      face: surface.face,
      positions: mesh.positions,
      index: mesh.index,
    })
    transfer.push(mesh.positions.buffer, mesh.index.buffer)
  }

  workerScope.postMessage({ kind: 'meshes', bodies, sourceUnits: 'inch' }, transfer)
}

workerScope.onmessage = (event: MessageEvent<VectricWorkerRequest>) => {
  void handleRequest(event.data).catch((err: unknown) => {
    workerScope.postMessage({
      kind: 'error',
      error: toVectricImportErrorPayload(err),
    })
  })
}
