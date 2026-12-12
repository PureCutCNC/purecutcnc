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
 * Dedicated Web Worker for Vectric `.3dClip` binary parsing,
 * EOS-less LZMA1 decompression, 2.5D relief compositing, and watertight
 * heightfield triangulation.
 *
 * Zero Three.js or DOM imports so Vite's worker bundle stays lightweight and
 * passes `check:worker-production`.
 */

import { inspectClip3dBuffer } from './clip3d'
import { materializeClip3dReliefs } from './compositor'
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
}

workerScope.onmessage = (event: MessageEvent<VectricWorkerRequest>) => {
  void handleRequest(event.data).catch((err: unknown) => {
    workerScope.postMessage({
      kind: 'error',
      error: toVectricImportErrorPayload(err),
    })
  })
}
