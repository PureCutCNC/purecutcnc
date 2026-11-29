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

import { serializeImportedMesh } from '../../engine/importedMesh'
import { gcOrphanedDefinitions } from '../../store/helpers/featureDefinitions'
import { layFlatModelMeshes, type ModelLayFlatDraft, type ModelPlane } from '../../store/helpers/modelLayFlat'
import { modelPlacementFeatures, modelPlacementOverhang } from '../../store/helpers/modelPlacement'
import { pruneUnusedModelAssets } from '../../store/helpers/modelAssets'
import { IDENTITY_MATRIX, type Project } from '../../types/project'
import { deriveImportedModelArtifacts, recommendedSilhouetteZSteps } from './importedModelArtifacts'

export async function prepareModelLayFlat(
  source: Project, ids: readonly string[], plane: ModelPlane, signal: AbortSignal,
): Promise<ModelLayFlatDraft | null> {
  const geometry = layFlatModelMeshes(source, ids, plane)
  const models = modelPlacementFeatures(source, ids)
  if (!geometry || !models) return null
  const zOverhang = geometry.height > source.stock.thickness + 1e-6
  if (!geometry.changed) {
    return { project: source, needsIndependentCopies: false, overhang: zOverhang || modelPlacementOverhang(source, models, IDENTITY_MATRIX) }
  }

  const featureDefinitions = { ...source.featureDefinitions }
  const modelAssets = { ...source.modelAssets }
  const prepared = new Map<string, Project['features'][number]>()
  const instanceCounts = new Map<string, number>()
  for (const row of source.features) {
    instanceCounts.set(row.definitionId, (instanceCounts.get(row.definitionId) ?? 0) + 1)
  }

  let needsIndependentCopies = false
  for (const row of source.features) {
    signal.throwIfAborted()
    const mesh = geometry.bodies.get(row.id)
    if (!mesh) continue
    const definition = featureDefinitions[row.definitionId]
    const height = mesh.bounds.maxZ - mesh.bounds.minZ
    const artifacts = await deriveImportedModelArtifacts(mesh, {
      silhouetteZSteps: recommendedSilhouetteZSteps(height, source.meta.units),
      onProgress: () => signal.throwIfAborted(),
    })
    if (!artifacts || !definition?.stl) return null
    signal.throwIfAborted()

    const linked = (instanceCounts.get(row.definitionId) ?? 0) > 1
    needsIndependentCopies ||= linked
    const definitionId = linked ? crypto.randomUUID() : row.definitionId
    const assetId = `model-asset-${crypto.randomUUID()}`
    // The current-format asset stores the exact rigidly posed mesh, even when
    // the instance or its Z range previously scaled it. Its pose becomes the
    // reference for future edits to model orientation.
    modelAssets[assetId] = serializeImportedMesh(mesh, definition.stl.format)
    featureDefinitions[definitionId] = {
      ...definition,
      id: definitionId,
      profile: artifacts.profile,
      stl: {
        format: definition.stl.format,
        meshAssetId: assetId,
        scale: 1,
        axisSwap: 'none',
        silhouettePaths: artifacts.silhouettePaths,
        topViewDataUrl: artifacts.topViewDataUrl,
      },
    }
    prepared.set(row.id, {
      ...row,
      definitionId,
      transform: IDENTITY_MATRIX,
      z_top: mesh.bounds.maxZ,
      z_bottom: mesh.bounds.minZ,
    })
  }
  const features = source.features.map((feature) => prepared.get(feature.id) ?? feature)
  const project = pruneUnusedModelAssets({
    ...source,
    features,
    featureDefinitions: gcOrphanedDefinitions(features, featureDefinitions, source.stock.sourceFeature).definitions,
    modelAssets,
  })
  const placed = modelPlacementFeatures(project, ids)
  if (!placed) return null

  return { project, needsIndependentCopies, overhang: zOverhang || modelPlacementOverhang(project, placed, IDENTITY_MATRIX) }
}
