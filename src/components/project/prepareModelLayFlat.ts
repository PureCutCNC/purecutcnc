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

import { Euler, MathUtils, Quaternion, Vector3 } from 'three'
import { computeMeshBounds, loadPersistedTriangleMesh, orientImportedMesh, serializeImportedMesh, type ImportedTriangleMesh } from '../../engine/importedMesh'
import { normalizeModelOrientation } from '../../engine/importedModelTransform'
import { savedHeightImage, scaledHeightImage } from '../../import/heightImage/savedHeightImage'
import { gcOrphanedDefinitions } from '../../store/helpers/featureDefinitions'
import {
  alignModelZMeshes, layFlatModelPlacement, modelRotationPose, type ModelAxisTarget, type ModelLayFlatDraft, type ModelPoseMeshes,
} from '../../store/helpers/modelLayFlat'
import { modelPlacementFeatures, modelPlacementOverhang } from '../../store/helpers/modelPlacement'
import { pruneUnusedModelAssets } from '../../store/helpers/modelAssets'
import { IDENTITY_MATRIX, type PersistedImportedMesh, type Project } from '../../types/project'
import { deriveImportedModelArtifacts, recommendedSilhouetteZSteps } from './importedModelArtifacts'

export async function prepareModelLayFlat(
  source: Project, ids: readonly string[], signal: AbortSignal,
): Promise<ModelLayFlatDraft | null> {
  const placement = layFlatModelPlacement(source, ids)
  if (!placement) return null
  return 'draft' in placement ? placement.draft : prepareModelPose(source, ids, placement.pose, signal)
}

export async function prepareModelAxisAlignment(
  source: Project, ids: readonly string[], referenceId: string, target: ModelAxisTarget, signal: AbortSignal,
): Promise<ModelLayFlatDraft | null> {
  return prepareModelPose(source, ids, alignModelZMeshes(source, ids, referenceId, target), signal)
}

export async function prepareModelRotation(
  source: Project, ids: readonly string[], sceneRotation: Quaternion, signal: AbortSignal,
): Promise<ModelLayFlatDraft | null> {
  return prepareModelPose(source, ids, modelRotationPose(source, ids, sceneRotation), signal)
}

function storePosedMesh(mesh: ImportedTriangleMesh, direction: Vector3 | undefined, orientationBasis: Quaternion | undefined) {
  const rotation = orientationBasis?.clone()
    ?? (direction && new Quaternion().setFromUnitVectors(new Vector3(0, 0, 1), direction))
  if (!rotation) return { asset: mesh, oriented: mesh, orientation: undefined, transform: IDENTITY_MATRIX }
  const angles = new Euler().setFromQuaternion(rotation, 'ZYX')
  const orientation = normalizeModelOrientation({
    rx: MathUtils.radToDeg(angles.x),
    ry: MathUtils.radToDeg(angles.y),
    rz: MathUtils.radToDeg(angles.z),
  }) ?? undefined
  if (!orientation) return { asset: mesh, oriented: mesh, orientation, transform: IDENTITY_MATRIX }

  // Persist the aligned +Z as an ordinary model orientation. Store the mesh
  // in that basis so subsequent alignment still sees the same local axis,
  // even when the original instance was mirrored or had its Z height fitted.
  rotation.invert()
  const vertex = new Vector3()
  const positions = new Float32Array(mesh.positions.length)
  for (let i = 0; i < positions.length; i += 3) {
    vertex.fromArray(mesh.positions, i).applyQuaternion(rotation).toArray(positions, i)
  }
  const asset = { positions, index: mesh.index, bounds: computeMeshBounds(positions) }
  const oriented = orientImportedMesh(asset, orientation)
  const transform = {
    ...IDENTITY_MATRIX,
    e: mesh.bounds.minX - oriented.bounds.minX,
    f: mesh.bounds.minY - oriented.bounds.minY,
  }
  return { asset, oriented, orientation, transform }
}

/** Whether `next` is the stored mesh, scaled as its definition says, only shifted: equal to well under any machining tolerance. */
function isMovedMesh(previous: PersistedImportedMesh, next: ImportedTriangleMesh, scale: number): boolean {
  const before = loadPersistedTriangleMesh(previous)
  if (!before || before.positions.length !== next.positions.length) return false
  const { bounds } = before
  const tolerance = 1e-5 * scale * Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, bounds.maxZ - bounds.minZ)
  const shift = [
    next.bounds.minX - bounds.minX * scale, next.bounds.minY - bounds.minY * scale, next.bounds.minZ - bounds.minZ * scale,
  ]
  return next.positions.every((value, i) => Math.abs(value - before.positions[i] * scale - shift[i % 3]) <= tolerance)
}

async function prepareModelPose(
  source: Project, ids: readonly string[], geometry: ModelPoseMeshes | null, signal: AbortSignal,
): Promise<ModelLayFlatDraft | null> {
  const models = modelPlacementFeatures(source, ids)
  if (!geometry || !models) return null
  const { zOverhang } = geometry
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
    const stored = storePosedMesh(mesh, geometry.directions.get(row.id), geometry.orientations?.get(row.id))
    const height = mesh.bounds.maxZ - mesh.bounds.minZ
    const artifacts = await deriveImportedModelArtifacts(stored.oriented, {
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
    const scale = definition.stl.scale ?? 1
    const previous = definition.stl.meshAssetId ? modelAssets[definition.stl.meshAssetId] : undefined
    const picture = savedHeightImage(previous)
    modelAssets[assetId] = {
      ...serializeImportedMesh(stored.asset, definition.stl.format),
      // A relief stays editable while its own shape is only moved: the pose is
      // then all in the orientation. Any other stored mesh is no longer the picture's.
      ...(picture && previous && isMovedMesh(previous, stored.asset, scale)
        ? { heightImage: scaledHeightImage(picture, scale) } : {}),
    }
    featureDefinitions[definitionId] = {
      ...definition,
      id: definitionId,
      profile: artifacts.profile,
      stl: {
        format: definition.stl.format,
        meshAssetId: assetId,
        scale: 1,
        axisSwap: 'none',
        orientation: stored.orientation,
        silhouettePaths: artifacts.silhouettePaths,
        topViewDataUrl: artifacts.topViewDataUrl,
      },
    }
    prepared.set(row.id, {
      ...row,
      definitionId,
      transform: stored.transform,
      z_top: mesh.bounds.maxZ,
      z_bottom: mesh.bounds.minZ,
    })
  }
  const features = source.features.map((feature) => prepared.get(feature.id) ?? feature)
  const project = pruneUnusedModelAssets({
    ...source,
    features,
    featureDefinitions: gcOrphanedDefinitions(features, featureDefinitions, source.stock.sourceFeature, source.stock.shaped?.side).definitions,
    modelAssets,
  })
  const placed = modelPlacementFeatures(project, ids)
  if (!placed) return null

  return { project, needsIndependentCopies, overhang: zOverhang || modelPlacementOverhang(project, placed, IDENTITY_MATRIX) }
}
