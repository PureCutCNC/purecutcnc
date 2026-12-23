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

/** Main-thread side of the height-image worker: one worker per import, ended on abort (issue #1506). */

import { computeMeshBounds, type ImportedTriangleMesh } from '../../engine/persistedMeshCodec'
import type { Units } from '../../utils/units'
import { HeightImageError, type HeightImageErrorPayload } from './errors'
import type { HeightImage, HeightImageSettings } from './heightImage'
import type { HeightImageMesh } from './heightImageMesh'

export interface HeightImageRequest {
  image: HeightImage
  settings: HeightImageSettings
  units: Units
}

export type HeightImageResponse =
  | { kind: 'mesh'; mesh: HeightImageMesh }
  | { kind: 'failed'; error: HeightImageErrorPayload }

export type MeshHeightImageFn = (request: HeightImageRequest, signal?: AbortSignal) => Promise<ImportedTriangleMesh>

export const meshHeightImageInWorker: MeshHeightImageFn = (request, signal) => new Promise((resolve, reject) => {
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
  worker.onmessage = (event: MessageEvent<HeightImageResponse>) => {
    const { data } = event
    if (data.kind === 'failed') fail(data.error)
    else {
      const { positions, index } = data.mesh
      settle(() => resolve({ positions, index, bounds: computeMeshBounds(positions) }))
    }
  }
  worker.onerror = (event) => fail({ code: 'worker-failed', detail: event.message || undefined })
  worker.onmessageerror = () => fail({ code: 'worker-failed' })
  worker.postMessage(request)
})
