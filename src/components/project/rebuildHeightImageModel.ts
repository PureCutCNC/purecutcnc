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
 * Rebuilds a relief from its saved picture with new settings (issue #1508).
 *
 * The result is a whole prepared project, so the caller commits it as one
 * change and one undo step, or drops it. The feature, its placement, its
 * orientation and every linked copy stay; only the shape is new.
 */

import {
  computeMeshBounds,
  flipImportedMeshPlanY,
  loadPersistedTriangleMesh,
  normalizeImportedMeshForStorage,
  orientImportedMesh,
  primePersistedMeshCaches,
  serializeImportedMesh,
} from '../../engine/importedMesh'
import { rotatePointByModelOrientation } from '../../engine/importedModelTransform'
import { meshHeightImageInWorker, type MeshHeightImageFn } from '../../import/heightImage/heightImageClient'
import { assertHeightImageSettings, type HeightImage, type HeightImageSettings } from '../../import/heightImage/heightImage'
import { persistedSettings, savedHeightImage, scaledHeightImage } from '../../import/heightImage/savedHeightImage'
import { pruneUnusedModelAssets } from '../../store/helpers/modelAssets'
import type { PersistedHeightImage, Project } from '../../types/project'
import { deriveImportedModelArtifacts, recommendedSilhouetteZSteps } from './importedModelArtifacts'

/** The saved picture of a relief feature that can be edited, with its lengths in project units. */
export function editableHeightImage(project: Project, featureId: string): PersistedHeightImage | null {
  const instance = project.features.find((feature) => feature.id === featureId)
  const definition = instance && project.featureDefinitions[instance.definitionId]
  if (!definition?.stl?.meshAssetId || definition.operation !== 'model' || definition.canned) return null
  const saved = savedHeightImage(project.modelAssets?.[definition.stl.meshAssetId])
  if (!saved) return null
  // Converting a project's units rescales the model through `stl.scale` alone.
  return scaledHeightImage(saved, definition.stl.scale ?? 1)
}

export async function rebuildHeightImageModel(
  source: Project,
  featureId: string,
  image: HeightImage,
  settings: HeightImageSettings,
  options: { signal?: AbortSignal; meshHeightImage?: MeshHeightImageFn } = {},
): Promise<Project> {
  const saved = editableHeightImage(source, featureId)
  const instance = source.features.find((feature) => feature.id === featureId)
  const definition = instance && source.featureDefinitions[instance.definitionId]
  const previous = definition?.stl?.meshAssetId ? source.modelAssets[definition.stl.meshAssetId] : undefined
  if (!saved || !definition?.stl || !previous) throw new Error('This relief has no saved picture.')
  assertHeightImageSettings(settings)

  const units = source.meta.units
  const raw = await (options.meshHeightImage ?? meshHeightImageInWorker)({ image, settings, units }, options.signal)
  const mesh = normalizeImportedMeshForStorage(flipImportedMeshPlanY(raw, 'none'), 1)
  // Same lower-left corner and underside as before, whatever the new size.
  const scale = definition.stl.scale ?? 1
  const shift = [
    previous.bounds.minX * scale - mesh.bounds.minX,
    previous.bounds.maxY * scale - mesh.bounds.maxY,
    previous.bounds.minZ * scale - mesh.bounds.minZ,
  ]
  for (let i = 0; i < mesh.positions.length; i += 1) mesh.positions[i] += shift[i % 3]
  mesh.bounds = computeMeshBounds(mesh.positions)

  const { orientation } = definition.stl
  const oriented = orientImportedMesh(mesh, orientation)
  const height = oriented.bounds.maxZ - oriented.bounds.minZ
  const artifacts = await deriveImportedModelArtifacts(oriented, {
    silhouetteZSteps: recommendedSilhouetteZSteps(height, units),
    onProgress: () => options.signal?.throwIfAborted(),
  })
  if (!artifacts) throw new Error('The relief outline could not be built.')
  options.signal?.throwIfAborted()

  const asset = {
    ...serializeImportedMesh(mesh, previous.sourceFormat),
    heightImage: { ...saved, settings: persistedSettings(settings) },
  }
  primePersistedMeshCaches(asset, mesh)
  const assetId = `model-asset-${crypto.randomUUID()}`
  const previousMesh = loadPersistedTriangleMesh(previous)
  if (!previousMesh) throw new Error('The relief mesh could not be read.')
  const previousBounds = orientImportedMesh(previousMesh, orientation).bounds
  const oldHeight = (previousBounds.maxZ - previousBounds.minZ) * scale
  // The underside stays put; for a model turned face down that is the top of its span.
  const faceDown = orientation ? rotatePointByModelOrientation(orientation, 0, 0, 1).z < -0.5 : false

  return pruneUnusedModelAssets({
    ...source,
    modelAssets: { ...source.modelAssets, [assetId]: asset },
    featureDefinitions: {
      ...source.featureDefinitions,
      [definition.id]: {
        ...definition,
        profile: artifacts.profile,
        stl: {
          ...definition.stl,
          meshAssetId: assetId,
          scale: 1,
          silhouettePaths: artifacts.silhouettePaths,
          topViewDataUrl: artifacts.topViewDataUrl,
        },
      },
    },
    features: source.features.map((feature) => {
      if (feature.definitionId !== definition.id) return feature
      const { z_top: top, z_bottom: bottom } = feature
      if (typeof top !== 'number' || typeof bottom !== 'number') return feature
      // A height fitted by hand stays fitted by the same amount.
      const span = (top - bottom) * (height / oldHeight)
      return faceDown ? { ...feature, z_bottom: top - span } : { ...feature, z_top: bottom + span }
    }),
  })
}
