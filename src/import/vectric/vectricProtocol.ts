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
 * Worker message protocol shared between `vectric.worker.ts` and
 * `vectricImportClient.ts`. Free of DOM and Three.js dependencies.
 */

import type { TriangleMeshChunkBuffer } from '../../engine/meshChunking'
import type { ImportedMeshBounds } from '../../engine/persistedMeshCodec'
import type { FlatFace, PersistedImportedMesh } from '../../types/project'
import type { Units } from '../../utils/units'
import type { Crv3dInspection, VectricCadSheet } from './crv3d'
import type { VectricImportErrorPayload } from './errors'

export interface VectricMeshBodyTransfer {
  name: string
  face: FlatFace
  positions: Float32Array
  index: Uint32Array
  bounds?: ImportedMeshBounds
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

export interface Clip3dWorkerRequest {
  kind: 'clip3d-tessellate'
  buffer: ArrayBuffer
  /** Surface tolerance in the `.3dClip` file's source units (`inch` or `mm`). */
  surfaceToleranceInSourceUnits: number
  maxTriangles: number
}

export interface Crv3dInspectWorkerRequest {
  kind: 'crv3d-inspect'
  file: Blob
}

export interface Crv3dSheetReliefWorkerRequest {
  kind: 'crv3d-sheet-reliefs'
  file: Blob
  sheetUuid: string
  sheetOffsetXIn: number
  /** Surface tolerance in Vectric native inches (`> 0`). */
  surfaceToleranceIn: number
  maxTriangles: number
  /** Optional composited grid cell budget override (defaults to 16M). */
  maxCompositeCells?: number
  /** Pre-parsed sheet metadata from main thread so the worker can skip `2dDataV2`. */
  sheet?: VectricCadSheet
  /** When set, normalizes meshes into project space, base64-encodes, and pre-chunks in the worker. */
  targetUnits?: Units
}

export type VectricWorkerRequest =
  | Clip3dWorkerRequest
  | Crv3dInspectWorkerRequest
  | Crv3dSheetReliefWorkerRequest

export type VectricProgressCode =
  | 'reading-header'
  | 'parsing-document'
  | 'opening-archive'
  | 'reading-archive'
  | 'compositing-reliefs'
  | 'triangulating-relief'
  | 'projecting-silhouette'
  | 'complete'

export interface VectricProgressEvent {
  code: VectricProgressCode
  percent: number
  params?: Record<string, string | number>
}

export type VectricWorkerResponse =
  | {
      kind: 'progress'
      stage: string
      percent: number
      code?: VectricProgressCode
      params?: Record<string, string | number>
    }
  | { kind: 'crv3d-inspected'; inspection: Crv3dInspection }
  | { kind: 'meshes'; bodies: VectricMeshBodyTransfer[]; sourceUnits: Units }
  | { kind: 'error'; error: VectricImportErrorPayload }
