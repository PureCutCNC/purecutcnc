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
 * Main-thread client for `vectric.worker.ts` (plus direct in-process helpers for
 * Node unit tests where browser `new Worker(import.meta.url)` is unavailable).
 *
 * Mirrors `src/import/stepImportClient.ts`: one fresh worker per operation so
 * `AbortSignal` terminates LZMA decompression / heightfield meshing immediately
 * and releases all worker heap pages when the import completes.
 */

import { computeMeshBounds, type ImportedTriangleMesh } from '../../engine/importedMesh'
import type { FlatFace } from '../../types/project'
import type { Units } from '../../utils/units'
import { MAX_STEP_TRIANGLES } from '../stepImportClient'
import { inspectClip3dBuffer } from './clip3d'
import { materializeClip3dReliefs } from './compositor'
import { VectricImportError } from './errors'
import { triangulateReliefGrid } from './heightfieldMesh'
import type { VectricWorkerRequest, VectricWorkerResponse } from './vectricProtocol'

export interface VectricMeshBody {
  name: string
  face: FlatFace
  mesh: ImportedTriangleMesh
}

export interface VectricWorkerHandle {
  postMessage: (message: VectricWorkerRequest, transfer: Transferable[]) => void
  terminate: () => void
  onmessage: ((event: MessageEvent<VectricWorkerResponse>) => void) | null
  onerror: ((event: { message?: string }) => void) | null
}

function createDefaultVectricWorker(): VectricWorkerHandle {
  return new Worker(new URL('./vectric.worker.ts', import.meta.url), { type: 'module' }) as unknown as VectricWorkerHandle
}

function hasBrowserWorkerSupport(): boolean {
  return typeof Worker === 'function'
}

function runVectricWorker<T>(
  request: VectricWorkerRequest,
  transfer: Transferable[],
  extractResult: (response: VectricWorkerResponse) => T | null,
  options?: {
    signal?: AbortSignal
    onProgress?: (stage: string, percent: number) => void
    createWorker?: () => VectricWorkerHandle
  },
): Promise<T> {
  const signal = options?.signal
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }

  return new Promise<T>((resolve, reject) => {
    const worker = (options?.createWorker ?? createDefaultVectricWorker)()
    let settled = false

    const cleanup = (): void => {
      settled = true
      signal?.removeEventListener('abort', onAbort)
      worker.terminate()
    }

    const onAbort = (): void => {
      if (settled) return
      cleanup()
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }

    signal?.addEventListener('abort', onAbort, { once: true })

    worker.onmessage = (event: MessageEvent<VectricWorkerResponse>) => {
      if (settled) return
      const data = event.data
      if (data.kind === 'progress') {
        options?.onProgress?.(data.stage, data.percent)
        return
      }
      if (data.kind === 'error') {
        cleanup()
        reject(new VectricImportError(data.error))
        return
      }
      const extracted = extractResult(data)
      if (extracted !== null) {
        cleanup()
        resolve(extracted)
      }
    }

    worker.onerror = (event) => {
      if (settled) return
      cleanup()
      reject(
        new VectricImportError({
          code: 'worker-crashed',
          detail: event.message || undefined,
        }),
      )
    }

    worker.postMessage(request, transfer)
  })
}

export interface TessellateClip3dOptions {
  surfaceToleranceInSourceUnits: number
  maxTriangles?: number
  signal?: AbortSignal
  onProgress?: (stage: string, percent: number) => void
  createWorker?: () => VectricWorkerHandle
}

export async function tessellateClip3dFile(
  buffer: ArrayBuffer,
  options: TessellateClip3dOptions,
): Promise<{ bodies: VectricMeshBody[]; sourceUnits: Units }> {
  const maxTriangles = options.maxTriangles ?? MAX_STEP_TRIANGLES
  if (!Number.isFinite(options.surfaceToleranceInSourceUnits) || options.surfaceToleranceInSourceUnits <= 0) {
    throw new VectricImportError({ code: 'invalid-tolerance' })
  }

  if (!options.createWorker && !hasBrowserWorkerSupport()) {
    options.signal?.throwIfAborted()
    const fileBytes = new Uint8Array(buffer)
    const inspection = inspectClip3dBuffer(fileBytes)
    const surfaces = materializeClip3dReliefs({
      fileBytes,
      inspection,
    })
    const bodies: VectricMeshBody[] = surfaces.map(({ name, grid }) => {
      const raw = triangulateReliefGrid(grid, {
        surfaceTolerance: options.surfaceToleranceInSourceUnits,
        maxTriangles,
      })
      return {
        name,
        face: 'top',
        mesh: {
          positions: raw.positions,
          index: raw.index,
          bounds: computeMeshBounds(raw.positions),
        },
      }
    })
    return { bodies, sourceUnits: inspection.sourceUnits }
  }

  const workerCopy = buffer.slice(0)
  return runVectricWorker(
    {
      kind: 'clip3d-tessellate',
      buffer: workerCopy,
      surfaceToleranceInSourceUnits: options.surfaceToleranceInSourceUnits,
      maxTriangles,
    },
    [workerCopy],
    (res) => {
      if (res.kind !== 'meshes') return null
      return {
        sourceUnits: res.sourceUnits,
        bodies: res.bodies.map((b) => ({
          name: b.name,
          face: b.face,
          mesh: {
            positions: b.positions,
            index: b.index,
            bounds: computeMeshBounds(b.positions),
          },
        })),
      }
    },
    options,
  )
}
