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

/** Module worker: reads one picture or meshes one height image, and ends (issues #1506, #1606). */

import { HeightImageError } from './errors'
import { readHeightImage } from './heightImage'
import { meshHeightImage } from './heightImageMesh'
import type { HeightImageResponse, HeightImageWorkerRequest } from './heightImageClient'

interface DedicatedWorkerGlobal {
  onmessage: ((event: MessageEvent<HeightImageWorkerRequest>) => void) | null
  postMessage: (message: HeightImageResponse, transfer?: Transferable[]) => void
}

const workerScope = self as unknown as DedicatedWorkerGlobal

async function run(request: HeightImageWorkerRequest): Promise<void> {
  if (request.kind === 'read') {
    const image = await readHeightImage(request.bytes)
    workerScope.postMessage({ kind: 'image', image }, [image.gray.buffer, ...(image.alpha ? [image.alpha.buffer] : [])])
    return
  }
  const mesh = meshHeightImage(request.image, request.settings, request.units)
  workerScope.postMessage({ kind: 'mesh', mesh }, [mesh.positions.buffer, mesh.index.buffer])
}

workerScope.onmessage = ({ data }) => {
  run(data).catch((error: unknown) => {
    workerScope.postMessage({
      kind: 'failed',
      error: error instanceof HeightImageError
        ? error.toPayload()
        : { code: 'worker-failed', detail: error instanceof Error ? error.message : String(error) },
    })
  })
}
