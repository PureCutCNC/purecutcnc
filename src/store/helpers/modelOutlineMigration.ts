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
 * Puts the saved outline of a rotated model back on its mesh (issue #1503).
 *
 * #832 moved the point a model rotates around from its file's origin to the
 * centre of its bounds. The rotated mesh is worked out on every load, but the
 * outline is saved, so files rotated before #832 carry an outline in the old
 * position. The saved geometry decides, not the format version: such a file
 * keeps the old outline when a newer build saves it.
 */

import { loadPersistedTriangleMesh, orientImportedMesh } from '../../engine/importedMesh'
import {
  modelOrientationAroundBoundsMatrix4,
  modelOrientationKey,
  normalizeModelOrientation,
} from '../../engine/importedModelTransform'
import {
  getProfileBounds,
  type FeatureDefinition,
  type FeatureInstance,
  type ModelOrientation,
  type PersistedImportedMesh,
  type Point,
  type Project,
} from '../../types/project'
import { transformProfileAffine, transformStlFeatureData } from './transform'

interface Extents {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

interface RotatedMeshPlacement {
  /** XY extents of the mesh rotated the way it is today, before `stl.scale`. */
  extents: Extents
  /** What #832 added to every rotated point, before `stl.scale`. */
  shift: Point
}

/**
 * An outline is the mesh seen from above, so it never reaches past the mesh by
 * more than rounding. Large meshes are projected from Z slices, which can miss
 * the tips between two slices, so it may well stop short. Both limits are
 * fractions of the model's larger side.
 */
const MAX_OUTSIDE = 1e-3
const MAX_SHORT = 0.05

/**
 * Undo, redo and save normalize the project too. Remembering the answer per
 * stored mesh keeps them from rotating every vertex again.
 */
const placementCache = new WeakMap<PersistedImportedMesh, { key: string, placement: RotatedMeshPlacement | null }>()

function rotatedMeshPlacement(
  asset: PersistedImportedMesh,
  orientation: ModelOrientation,
): RotatedMeshPlacement | null {
  const key = modelOrientationKey(orientation)
  const cached = placementCache.get(asset)
  if (cached?.key === key) return cached.placement

  const mesh = loadPersistedTriangleMesh(asset)
  let placement: RotatedMeshPlacement | null = null
  if (mesh) {
    const matrix = modelOrientationAroundBoundsMatrix4(orientation, mesh.bounds)
    placement = {
      // No cache id: asset ids repeat between projects, and this runs before
      // the previous project's caches are cleared.
      extents: orientImportedMesh(mesh, orientation).bounds,
      shift: { x: matrix[12], y: matrix[13] },
    }
  }
  placementCache.set(asset, { key, placement })
  return placement
}

function outlineExtents(definition: FeatureDefinition): Extents {
  const extents = { ...getProfileBounds(definition.profile) }
  for (const path of definition.stl?.silhouettePaths ?? []) {
    for (const point of path) {
      extents.minX = Math.min(extents.minX, point.x)
      extents.maxX = Math.max(extents.maxX, point.x)
      extents.minY = Math.min(extents.minY, point.y)
      extents.maxY = Math.max(extents.maxY, point.y)
    }
  }
  return extents
}

/** The move that puts an old outline on its mesh, or null when none is due. */
function outlineCorrection(
  definition: FeatureDefinition,
  modelAssets: Record<string, PersistedImportedMesh>,
): Point | null {
  const stl = definition.stl
  // Canned models regenerate their outline from parameters on every load.
  if (!stl || definition.canned) return null
  const orientation = normalizeModelOrientation(stl.orientation)
  const asset = stl.meshAssetId ? modelAssets[stl.meshAssetId] : undefined
  if (!orientation || !asset) return null
  const placement = rotatedMeshPlacement(asset, orientation)
  if (!placement) return null

  const scale = stl.scale ?? 1
  const dx = placement.shift.x * scale
  const dy = placement.shift.y * scale
  const outline = outlineExtents(definition)
  const mesh = {
    minX: placement.extents.minX * scale,
    maxX: placement.extents.maxX * scale,
    minY: placement.extents.minY * scale,
    maxY: placement.extents.maxY * scale,
  }
  const size = Math.max(mesh.maxX - mesh.minX, mesh.maxY - mesh.minY)
  /** How far each outline side, moved by the offset, stops short of the mesh side. */
  const gaps = (offsetX: number, offsetY: number) => [
    outline.minX + offsetX - mesh.minX,
    mesh.maxX - outline.maxX - offsetX,
    outline.minY + offsetY - mesh.minY,
    mesh.maxY - outline.maxY - offsetY,
  ]
  if (gaps(0, 0).every((gap) => gap >= -size * MAX_OUTSIDE)) return null
  const matchesOldRotation = gaps(dx, dy)
    .every((gap) => gap >= -size * MAX_OUTSIDE && gap <= size * MAX_SHORT)
  return matchesOldRotation ? { x: dx, y: dy } : null
}

/**
 * Move every old outline onto its mesh and each copy's placement the opposite
 * way, so outlines stay where they were on the stock and the meshes join them.
 * Returns the same project object when there is nothing to correct.
 */
export function alignRotatedModelOutlines(project: Project): { project: Project, corrected: number } {
  const corrections = new Map<string, Point>()
  const featureDefinitions = { ...project.featureDefinitions }
  for (const [id, definition] of Object.entries(project.featureDefinitions)) {
    const shift = outlineCorrection(definition, project.modelAssets ?? {})
    if (!shift) continue
    const movePoint = (point: Point): Point => ({ x: point.x + shift.x, y: point.y + shift.y })
    corrections.set(id, shift)
    featureDefinitions[id] = {
      ...definition,
      profile: transformProfileAffine(definition.profile, movePoint),
      stl: transformStlFeatureData(definition.stl, movePoint),
    }
  }
  if (corrections.size === 0) return { project, corrected: 0 }

  const holdInPlace = (instance: FeatureInstance): FeatureInstance => {
    const shift = corrections.get(instance.definitionId)
    if (!shift) return instance
    const { a, b, c, d, e, f } = instance.transform
    return {
      ...instance,
      transform: {
        ...instance.transform,
        e: e - (a * shift.x + c * shift.y),
        f: f - (b * shift.x + d * shift.y),
      },
    }
  }
  const { sourceFeature } = project.stock
  return {
    project: {
      ...project,
      featureDefinitions,
      features: project.features.map(holdInPlace),
      stock: sourceFeature
        ? { ...project.stock, sourceFeature: holdInPlace(sourceFeature) }
        : project.stock,
    },
    corrected: corrections.size,
  }
}
