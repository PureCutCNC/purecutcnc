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

import { chunkIndexedMeshBuffers, computeVertexNormalsArray, type TriangleMeshChunkBuffer } from '../../engine/meshChunking'
import { computeMeshBounds, serializeImportedMesh, type ImportedTriangleMesh } from '../../engine/persistedMeshCodec'
import type { FlatFace, PersistedImportedMesh } from '../../types/project'
import type { Units } from '../../utils/units'
import { MAX_STEP_TRIANGLES } from '../stepImportClient'
import { CfbArchive, byteSliceSourceFromBlob } from './cfb'
import { inspectClip3dBuffer } from './clip3d'
import { PoolReliefCache, materializeClip3dReliefs, materializeCrv3dSheetReliefs } from './compositor'
import { parseCrv3dArchive, summarizeCrv3dDocument, type Crv3dInspection, type VectricCadSheet } from './crv3d'
import { VectricImportError } from './errors'
import {
  transformVectricReliefMeshInPlace,
  triangulateReliefGrid,
  triangulateSheetReliefSurfaces,
} from './heightfieldMesh'
import type {
  VectricProgressEvent,
  VectricWorkerRequest,
  VectricWorkerResponse,
} from './vectricProtocol'

export interface VectricMeshBody {
  name: string
  face: FlatFace
  mesh: ImportedTriangleMesh
  persistedMesh?: PersistedImportedMesh
  chunkBuffers?: TriangleMeshChunkBuffer[]
  meshInProjectSpace?: boolean
  appliedToleranceIn?: number
  resampledStepIn?: number
  silhouetteLoops?: Float32Array[]
  topViewRgba?: Uint8ClampedArray
  topViewWidth?: number
  topViewHeight?: number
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
    onProgressEvent?: (event: VectricProgressEvent) => void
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
        if (data.code) {
          options?.onProgressEvent?.({
            code: data.code,
            percent: data.percent,
            ...(data.params ? { params: data.params } : {}),
          })
        }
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

export async function inspectCrv3dFile(
  file: Blob,
  options?: {
    signal?: AbortSignal
    onProgress?: (event: VectricProgressEvent) => void
    createWorker?: () => VectricWorkerHandle
  },
): Promise<Crv3dInspection> {
  if (!options?.createWorker && !hasBrowserWorkerSupport()) {
    options?.signal?.throwIfAborted()
    const cfb = await CfbArchive.open(byteSliceSourceFromBlob(file))
    const doc = await parseCrv3dArchive(cfb)
    return summarizeCrv3dDocument(doc)
  }

  return runVectricWorker(
    { kind: 'crv3d-inspect', file },
    [],
    (res) => (res.kind === 'crv3d-inspected' ? res.inspection : null),
    {
      signal: options?.signal,
      onProgressEvent: options?.onProgress,
      createWorker: options?.createWorker,
    },
  )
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
          ...(b.resampledStepIn !== undefined ? { resampledStepIn: b.resampledStepIn } : {}),
        })),
      }
    },
    options,
  )
}

export interface TessellateCrv3dSheetOptions {
  sheetUuid: string
  sheetOffsetXIn: number
  surfaceToleranceIn: number
  maxTriangles?: number
  maxCompositeCells?: number
  sheet?: VectricCadSheet
  targetUnits?: Units
  signal?: AbortSignal
  onProgress?: (event: VectricProgressEvent) => void
  createWorker?: () => VectricWorkerHandle
}

export async function tessellateCrv3dSheetReliefs(
  file: Blob,
  options: TessellateCrv3dSheetOptions,
): Promise<VectricMeshBody[]> {
  const maxTriangles = options.maxTriangles ?? MAX_STEP_TRIANGLES
  if (!Number.isFinite(options.surfaceToleranceIn) || options.surfaceToleranceIn <= 0) {
    throw new VectricImportError({ code: 'invalid-tolerance' })
  }

  if (!options.createWorker && !hasBrowserWorkerSupport()) {
    options.signal?.throwIfAborted()
    options.onProgress?.({ code: 'opening-archive', percent: 8 })
    const cfb = await CfbArchive.open(byteSliceSourceFromBlob(file))
    const doc = await parseCrv3dArchive(
      cfb,
      options.sheet ? { skip2d: { sheet: options.sheet } } : undefined,
    )
    const sheet = options.sheet ?? doc.sheets.find((s) => s.sheetUuid === options.sheetUuid)
    if (!sheet || !cfb.getStreamInfo('ModelObjects/ObjectData')) return []
    const objSource = cfb.createStreamSliceSource('ModelObjects/ObjectData')
    const poolCache = new PoolReliefCache(objSource, doc.poolEntries, 16, sheet.sourceUnits)
    options.onProgress?.({ code: 'compositing-reliefs', percent: 30, params: { name: sheet.name } })
    const surfaces = await materializeCrv3dSheetReliefs({
      doc,
      sheet,
      poolCache,
      surfaceToleranceIn: options.surfaceToleranceIn,
      ...(options.maxCompositeCells !== undefined ? { maxCompositeCells: options.maxCompositeCells } : {}),
      onProgress: (pct) => {
        options.onProgress?.({
          code: 'compositing-reliefs',
          percent: 30 + Math.round(pct * 0.35),
          params: { name: sheet.name },
        })
      },
    })
    poolCache.clear()
    let lastTriangulatePct = 65
    const islands = triangulateSheetReliefSurfaces(surfaces, {
      surfaceTolerance: options.surfaceToleranceIn,
      maxTriangles,
      autoRelaxTolerance: true,
      worldShiftX: -sheet.x0 + options.sheetOffsetXIn,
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
        options.onProgress?.({
          code: 'triangulating-relief',
          percent: pct,
          params: { name },
        })
      },
    })
    const targetUnits = options.targetUnits
    const unitScale = targetUnits === 'inch' ? 1 : 25.4
    const stockW = Math.max(0.001, (sheet.x1 - sheet.x0) * unitScale)
    const stockH = Math.max(0.001, (sheet.y1 - sheet.y0) * unitScale)
    const stockT = Math.max(0.001, sheet.thickness * unitScale)

    return islands.map((island) => {
      if (targetUnits) {
        const bounds = transformVectricReliefMeshInPlace(island.positions, island.index, {
          face: island.face,
          unitScale,
          bottomFlipAxis: sheet.bottomFlipAxis,
          stockW,
          stockH,
          stockT,
        })
        const mesh: ImportedTriangleMesh = {
          positions: island.positions,
          index: island.index,
          bounds,
        }
        const persistedMesh = serializeImportedMesh(mesh, 'crv3d')
        const normals = computeVertexNormalsArray(island.positions, island.index)
        const chunkBuffers = chunkIndexedMeshBuffers(island.positions, normals, island.index, true)
        return {
          name: island.name,
          face: island.face,
          mesh,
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
      }
      return {
        name: island.name,
        face: island.face,
        mesh: {
          positions: island.positions,
          index: island.index,
          bounds: computeMeshBounds(island.positions),
        },
        appliedToleranceIn: island.appliedTolerance,
        ...(island.resampledStepIn !== undefined ? { resampledStepIn: island.resampledStepIn } : {}),
        silhouetteLoops: island.silhouetteLoops,
        topViewRgba: island.topViewRgba,
        topViewWidth: island.topViewWidth,
        topViewHeight: island.topViewHeight,
      }
    })
  }

  return runVectricWorker(
    {
      kind: 'crv3d-sheet-reliefs',
      file,
      sheetUuid: options.sheetUuid,
      sheetOffsetXIn: options.sheetOffsetXIn,
      surfaceToleranceIn: options.surfaceToleranceIn,
      maxTriangles,
      ...(options.maxCompositeCells !== undefined ? { maxCompositeCells: options.maxCompositeCells } : {}),
      ...(options.sheet ? { sheet: options.sheet } : {}),
      ...(options.targetUnits ? { targetUnits: options.targetUnits } : {}),
    },
    [],
    (res) => {
      if (res.kind !== 'meshes') return null
      return res.bodies.map((b) => ({
        name: b.name,
        face: b.face,
        mesh: {
          positions: b.positions,
          index: b.index,
          bounds: b.bounds ?? computeMeshBounds(b.positions),
        },
        ...(b.persistedMesh ? { persistedMesh: b.persistedMesh } : {}),
        ...(b.chunkBuffers ? { chunkBuffers: b.chunkBuffers } : {}),
        ...(b.meshInProjectSpace ? { meshInProjectSpace: b.meshInProjectSpace } : {}),
        appliedToleranceIn: b.appliedToleranceIn,
        ...(b.resampledStepIn !== undefined ? { resampledStepIn: b.resampledStepIn } : {}),
        silhouetteLoops: b.silhouetteLoops,
        topViewRgba: b.topViewRgba,
        topViewWidth: b.topViewWidth,
        topViewHeight: b.topViewHeight,
      }))
    },
    {
      signal: options.signal,
      onProgressEvent: options.onProgress,
      createWorker: options.createWorker,
    },
  )
}
