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

export * from './types'
export * from './normalize'
export { importSvgString, inspectSvgString } from './svg'
export { importDxfString, inspectDxfString } from './dxf'
export { classifyImportShapes } from './classifier'
export {
  inspectCamjString,
  mergeCamjFolders,
  type CamjInspection,
  type MergeCamjFoldersInput,
  type MergeCamjFoldersResult,
} from './camj'
export {
  inspectClip3dBuffer,
  type Clip3dInspection,
  type Clip3dComponentSummary,
} from './vectric/clip3d'
export {
  inspectCrv3dFile,
  tessellateClip3dFile,
  tessellateCrv3dSheetReliefs,
  type VectricMeshBody,
} from './vectric/vectricImportClient'
export {
  importCrv3dSheetProject,
  primeCrv3dImportCaches,
  type Crv3dImportOptions,
  type Crv3dImportResult,
} from './vectric/buildCrv3dProjects'
export {
  PROJECT_IMPORT_ADAPTERS,
  PROJECT_IMPORT_ACCEPT,
  detectProjectImportAdapter,
  type ProjectImportAdapter,
  type ProjectConversionReport,
  type ProjectConversionFinding,
  type ProjectConversionCategoryCode,
  type ProjectConversionFindingCode,
  type ProjectConversionStatus,
} from './projectImporters'
export type { VectricProgressCode, VectricProgressEvent } from './vectric/vectricProtocol'
export { VectricImportError, type VectricImportErrorCode } from './vectric/errors'
export type { Crv3dInspection, Crv3dSheetSummary } from './vectric/crv3d'
