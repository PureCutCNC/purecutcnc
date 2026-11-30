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

import { Quaternion, Vector3 } from 'three'
import { loadSTLTransformedGeometry } from '../../engine/csg'
import { computeMeshBounds, type ImportedTriangleMesh } from '../../engine/importedMesh'
import {
  IDENTITY_MODEL_ORIENTATION, importedModelInstanceTransform, rotatePointByModelOrientation,
} from '../../engine/importedModelTransform'
import { canonicalToSetupPoint, setupFrame, setupToCanonicalPoint, type SetupFrame } from '../../engine/setupOrientation'
import type { Project } from '../../types/project'
import { activeSetup } from './activeFace'
import { modelPlacementFeatures } from './modelPlacement'

type Point3 = { x: number; y: number; z: number }
export type ModelPlane = readonly [Point3, Point3, Point3]
export type ModelAxisTarget = '+X' | '−X' | '+Y' | '−Y'
type Model = NonNullable<ReturnType<typeof modelPlacementFeatures>>[number]
type LoadedMesh = NonNullable<ReturnType<typeof loadSTLTransformedGeometry>>

export interface ModelPoseMeshes {
  bodies: ReadonlyMap<string, ImportedTriangleMesh>
  /** For axis alignment, retain every body's local +Z after storing its pose. */
  directions?: ReadonlyMap<string, Vector3>
  zOverhang: boolean
  changed: boolean
}

export interface ModelLayFlatDraft {
  project: Project
  needsIndependentCopies: boolean
  overhang: boolean
}

const STOCK_AXES: Record<ModelAxisTarget, Vector3> = {
  '+X': new Vector3(1, 0, 0),
  '−X': new Vector3(-1, 0, 0),
  '+Y': new Vector3(0, -1, 0),
  '−Y': new Vector3(0, 1, 0),
}

function modelZDirection(model: Model, mesh: LoadedMesh, height: number): Vector3 {
  const axis = rotatePointByModelOrientation(model.stl?.orientation ?? IDENTITY_MODEL_ORIENTATION, 0, 0, 1)
  const { a, b, c, d } = importedModelInstanceTransform(model)
  return new Vector3(
    a * axis.x + c * axis.y,
    b * axis.x + d * axis.y,
    axis.z * height / mesh.meshHeight,
  ).normalize()
}

/** The Top and Bottom transforms are involutions. Their linear part converts a
 * direction both to and from the active setup without moving its origin. */
function inSetupDirection(direction: Vector3, frame: SetupFrame): Vector3 {
  const origin = canonicalToSetupPoint({ x: 0, y: 0, z: 0 }, frame)
  const point = canonicalToSetupPoint({ x: direction.x, y: direction.y, z: direction.z }, frame)
  return new Vector3(point.x - origin.x, point.y - origin.y, point.z - origin.z)
}

export function modelZAxisMarker(project: Project, referenceId: string) {
  const model = modelPlacementFeatures(project, [referenceId])?.[0]
  const mesh = model && loadSTLTransformedGeometry(model, project)
  if (!model || !mesh?.positions.length) return null
  const bounds = computeMeshBounds(mesh.positions)
  const direction = modelZDirection(model, mesh, bounds.maxZ - bounds.minZ)
  if (direction.lengthSq() < 0.9) return null
  return {
    direction,
    origin: new Vector3((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, (bounds.minZ + bounds.maxZ) / 2),
    length: Math.hypot(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, bounds.maxZ - bounds.minZ) * 0.65,
  }
}

export function alignModelZMeshes(
  project: Project, ids: readonly string[], referenceId: string, target: ModelAxisTarget,
): ModelPoseMeshes | null {
  if (!ids.includes(referenceId)) return null
  const models = modelPlacementFeatures(project, ids)
  const marker = modelZAxisMarker(project, referenceId)
  if (!models || !marker) return null
  const frame = setupFrame(activeSetup(project).orientation, project.stock)
  const rotation = new Quaternion().setFromUnitVectors(inSetupDirection(marker.direction, frame), STOCK_AXES[target])
  const bounds = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity }
  for (const model of models) {
    const mesh = loadSTLTransformedGeometry(model, project)
    if (!mesh?.positions.length) return null
    const box = computeMeshBounds(mesh.positions)
    bounds.minX = Math.min(bounds.minX, box.minX)
    bounds.minY = Math.min(bounds.minY, box.minY)
    bounds.minZ = Math.min(bounds.minZ, box.minZ)
    bounds.maxX = Math.max(bounds.maxX, box.maxX)
    bounds.maxY = Math.max(bounds.maxY, box.maxY)
    bounds.maxZ = Math.max(bounds.maxZ, box.maxZ)
  }
  const center = canonicalToSetupPoint({
    x: (bounds.minX + bounds.maxX) / 2,
    y: (bounds.minY + bounds.maxY) / 2,
    z: (bounds.minZ + bounds.maxZ) / 2,
  }, frame)
  return poseModels(project, models, frame, rotation, new Vector3(center.x, center.y, center.z), false)
}

export function layFlatModelMeshes(project: Project, ids: readonly string[], plane: ModelPlane): ModelPoseMeshes | null {
  const models = modelPlacementFeatures(project, ids)
  if (!models) return null
  const frame = setupFrame(activeSetup(project).orientation, project.stock)
  const [pivot, second, third] = plane.map((point) => {
    const { x, y, z } = canonicalToSetupPoint(point, frame)
    return new Vector3(x, y, z)
  })
  const edge = second.sub(pivot)
  const other = third.sub(pivot)
  const normal = new Vector3().crossVectors(edge, other)
  const normalLength = normal.length()
  if (!Number.isFinite(normalLength) || !(normalLength > edge.length() * other.length() * 1e-6)) return null

  normal.divideScalar(normalLength)
  if (normal.z < 0) normal.negate()
  const rotation = new Quaternion().setFromUnitVectors(normal, new Vector3(0, 0, 1))
  return poseModels(project, models, frame, rotation, pivot, true)
}

function poseModels(
  project: Project, models: readonly Model[], frame: SetupFrame, rotation: Quaternion, pivot: Vector3, seat: boolean,
): ModelPoseMeshes | null {
  if (models.some((model) => model.locked)) return null
  const vertex = new Vector3()
  let minZ = Infinity
  let maxZ = -Infinity
  const drafts = new Map<string, { positions: Float64Array; index: Uint32Array }>()
  const directions = seat ? undefined : new Map<string, Vector3>()
  for (const model of models) {
    const mesh = loadSTLTransformedGeometry(model, project)
    if (!mesh?.positions.length) return null
    const positions = new Float64Array(mesh.positions.length)
    for (let i = 0; i < positions.length; i += 3) {
      const point = canonicalToSetupPoint({ x: mesh.positions[i], y: mesh.positions[i + 1], z: mesh.positions[i + 2] }, frame)
      vertex.set(point.x, point.y, point.z).sub(pivot).applyQuaternion(rotation).add(pivot)
      positions[i] = vertex.x
      positions[i + 1] = vertex.y
      positions[i + 2] = vertex.z
      minZ = Math.min(minZ, vertex.z)
      maxZ = Math.max(maxZ, vertex.z)
    }
    if (directions) {
      const bounds = computeMeshBounds(mesh.positions)
      const axis = inSetupDirection(modelZDirection(model, mesh, bounds.maxZ - bounds.minZ), frame)
      if (axis.lengthSq() < 0.9) return null
      directions.set(model.id, inSetupDirection(axis.applyQuaternion(rotation), frame).normalize())
    }
    const index = new Uint32Array(mesh.index)
    const { a, b, c, d } = model.transform
    if (a * d - b * c < 0) {
      for (let i = 0; i < index.length; i += 3) {
        const previous = index[i + 1]
        index[i + 1] = index[i + 2]
        index[i + 2] = previous
      }
    }
    drafts.set(model.id, { positions, index })
  }
  if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) return null

  const base = seat ? minZ : 0
  const bodies = new Map<string, ImportedTriangleMesh>()
  for (const [id, draft] of drafts) {
    const positions = new Float32Array(draft.positions.length)
    for (let i = 0; i < draft.positions.length; i += 3) {
      const point = setupToCanonicalPoint({
        x: draft.positions[i], y: draft.positions[i + 1], z: draft.positions[i + 2] - base,
      }, frame)
      positions[i] = point.x
      positions[i + 1] = point.y
      positions[i + 2] = point.z
    }
    bodies.set(id, { positions, index: draft.index, bounds: computeMeshBounds(positions) })
  }
  return {
    bodies,
    directions,
    zOverhang: minZ - base < -1e-6 || maxZ - base > project.stock.thickness + 1e-6,
    changed: Math.abs(base) > 1e-6 || Math.hypot(rotation.x, rotation.y, rotation.z) > 1e-7,
  }
}
