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

/** Module worker: meshes one height image and ends (issue #1506). */

import { HeightImageError } from './errors'
import { meshHeightImage } from './heightImageMesh'
import type { HeightImageRequest, HeightImageResponse } from './heightImageClient'

interface DedicatedWorkerGlobal {
  onmessage: ((event: MessageEvent<HeightImageRequest>) => void) | null
  postMessage: (message: HeightImageResponse, transfer?: Transferable[]) => void
}

const workerScope = self as unknown as DedicatedWorkerGlobal

workerScope.onmessage = ({ data }) => {
  try {
    const mesh = meshHeightImage(data.image, data.settings, data.units)
    workerScope.postMessage({ kind: 'mesh', mesh }, [mesh.positions.buffer, mesh.index.buffer])
  } catch (error: unknown) {
    workerScope.postMessage({
      kind: 'failed',
      error: error instanceof HeightImageError
        ? error.toPayload()
        : { code: 'worker-failed', detail: error instanceof Error ? error.message : String(error) },
    })
  }
}
