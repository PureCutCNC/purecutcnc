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

/** Main-thread side of the height-image worker: one worker per picture read or mesh built, ended on abort (issues #1506, #1606). */

import { computeMeshBounds, type ImportedTriangleMesh } from '../../engine/persistedMeshCodec'
import type { Units } from '../../utils/units'
import { HeightImageError, type HeightImageErrorPayload } from './errors'
import { readHeightImage, type HeightImage, type HeightImageSettings } from './heightImage'
import type { HeightImageMesh } from './heightImageMesh'
import { isPng } from './png'

export interface HeightImageRequest {
  image: HeightImage
  settings: HeightImageSettings
  units: Units
}

export type HeightImageWorkerRequest =
  | { kind: 'read'; bytes: ArrayBuffer }
  | ({ kind: 'mesh' } & HeightImageRequest)

export type HeightImageResponse =
  | { kind: 'image'; image: HeightImage }
  | { kind: 'mesh'; mesh: HeightImageMesh }
  | { kind: 'failed'; error: HeightImageErrorPayload }

export type MeshHeightImageFn = (request: HeightImageRequest, signal?: AbortSignal) => Promise<ImportedTriangleMesh>

/** Runs one request in a worker of its own. `accept` takes the answer, or returns null for one of the wrong kind. */
function runInWorker<T>(
  request: HeightImageWorkerRequest,
  accept: (response: HeightImageResponse) => T | null,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new HeightImageError({ code: 'cancelled' }))
      return
    }
    const worker = new Worker(new URL('./heightImage.worker.ts', import.meta.url), { type: 'module' })
    const settle = (outcome: () => void): void => {
      worker.terminate()
      signal?.removeEventListener('abort', onAbort)
      outcome()
    }
    const fail = (payload: HeightImageErrorPayload): void => settle(() => reject(new HeightImageError(payload)))
    const onAbort = (): void => fail({ code: 'cancelled' })
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.onmessage = ({ data }: MessageEvent<HeightImageResponse>) => {
      if (data.kind === 'failed') {
        fail(data.error)
        return
      }
      const result = accept(data)
      if (result === null) fail({ code: 'worker-failed' })
      else settle(() => resolve(result))
    }
    worker.onerror = (event) => fail({ code: 'worker-failed', detail: event.message || undefined })
    worker.onmessageerror = () => fail({ code: 'worker-failed' })
    worker.postMessage(request)
  })
}

export const meshHeightImageInWorker: MeshHeightImageFn = (request, signal) => runInWorker(
  { kind: 'mesh', ...request },
  (response) => {
    if (response.kind !== 'mesh') return null
    const { positions, index } = response.mesh
    return { positions, index, bounds: computeMeshBounds(positions) }
  },
  signal,
)

/** Reads a PNG or JPG off the main thread. The bytes are copied to the worker, so the caller can still save them. */
export async function readHeightImageInWorker(bytes: ArrayBuffer, signal?: AbortSignal): Promise<HeightImage> {
  // A JPG needs a canvas, which a worker only has where OffscreenCanvas exists.
  if (typeof OffscreenCanvas === 'undefined' && !isPng(new Uint8Array(bytes))) {
    const image = await readHeightImage(bytes)
    if (signal?.aborted) throw new HeightImageError({ code: 'cancelled' })
    return image
  }
  return runInWorker({ kind: 'read', bytes }, (response) => (response.kind === 'image' ? response.image : null), signal)
}
