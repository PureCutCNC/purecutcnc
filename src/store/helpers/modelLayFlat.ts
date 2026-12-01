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

import { Box3, Euler, MathUtils, Quaternion, Vector3 } from 'three'
import { loadSTLTransformedGeometry } from '../../engine/csg'
import { computeMeshBounds, type ImportedTriangleMesh } from '../../engine/importedMesh'
import {
  IDENTITY_MODEL_ORIENTATION, importedModelInstanceTransform, isModelTurnedOver, rotatePointByModelOrientation,
} from '../../engine/importedModelTransform'
import { canonicalToSetupPoint, setupFrame, setupToCanonicalPoint, type SetupFrame } from '../../engine/setupOrientation'
import { IDENTITY_MATRIX, type Project } from '../../types/project'
import { activeSetup } from './activeFace'
import { modelPlacementFeatures, modelPlacementOverhang } from './modelPlacement'
import { modelRestingNormal } from './modelRestingPlane'

export const ROTATION_AXES = ['x', 'y', 'z'] as const
export type RotationAxis = typeof ROTATION_AXES[number]
export type ModelAxisTarget = '+X' | '−X' | '+Y' | '−Y'
type Model = NonNullable<ReturnType<typeof modelPlacementFeatures>>[number]
type LoadedMesh = NonNullable<ReturnType<typeof loadSTLTransformedGeometry>>

export interface ModelPoseMeshes {
  bodies: ReadonlyMap<string, ImportedTriangleMesh>
  /** Retain each body's local +Z when storing its new pose. */
  directions: ReadonlyMap<string, Vector3>
  orientations?: ReadonlyMap<string, Quaternion>
  zOverhang: boolean
  changed: boolean
}

export interface ModelLayFlatDraft {
  project: Project
  needsIndependentCopies: boolean
  overhang: boolean
  keptAngle?: boolean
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
  const bounds = modelPoseBounds(project, models)
  if (!bounds) return null
  const center = canonicalToSetupPoint(bounds.getCenter(new Vector3()), frame)
  return poseModels(project, models, frame, rotation, new Vector3(center.x, center.y, center.z), false)
}

/** Coordinate model used by the viewport, the drag rings and the committed pose. */
export function modelRotationFrame(project: Project, ids: readonly string[]) {
  const models = modelPlacementFeatures(project, ids)
  if (!models || models.some((model) => model.locked)) return null
  const bounds = modelPoseBounds(project, models)
  if (!bounds) return null
  const frame = setupFrame(activeSetup(project).orientation, project.stock)
  const toScene = (vector: Vector3) => new Vector3(vector.x, vector.z, vector.y)
  return {
    center: toScene(bounds.getCenter(new Vector3())),
    radius: bounds.getSize(new Vector3()).length() * 0.58,
    axes: {
      x: toScene(inSetupDirection(new Vector3(1, 0, 0), frame)),
      y: toScene(inSetupDirection(new Vector3(0, -1, 0), frame)),
      z: toScene(inSetupDirection(new Vector3(0, 0, 1), frame)),
    },
  }
}

export function modelRotationPose(project: Project, ids: readonly string[], sceneRotation: Quaternion): ModelPoseMeshes | null {
  const models = modelPlacementFeatures(project, ids)
  if (!models) return null
  const bounds = modelPoseBounds(project, models)
  if (!bounds) return null
  const frame = setupFrame(activeSetup(project).orientation, project.stock)
  const center = canonicalToSetupPoint(bounds.getCenter(new Vector3()), frame)
  const worldAxis = inSetupDirection(swapRotationCoordinates(sceneRotation).axis, frame)
  const rotation = new Quaternion(worldAxis.x, worldAxis.y, worldAxis.z, sceneRotation.w)
  return poseModels(project, models, frame, rotation, new Vector3(center.x, center.y, center.z), false, true)
}

export function modelRotationToReference(project: Project, id: string): Quaternion | null {
  const model = modelPlacementFeatures(project, [id])?.[0]
  if (!model) return null
  const planar = modelPlanarOrientation(model)
  const delta = planar.clone().multiply(modelStoredOrientation(model).invert()).multiply(planar.invert())
  if (Math.hypot(delta.x, delta.y, delta.z) <= 1e-7) return null
  const { axis, w } = swapRotationCoordinates(delta)
  return new Quaternion(axis.x, axis.y, axis.z, w)
}

// Swapping viewport Y and Z reflects coordinates, so a quaternion's vector
// part also changes sign. The mapping is its own inverse.
function swapRotationCoordinates(rotation: Quaternion) {
  return { axis: new Vector3(-rotation.x, -rotation.z, -rotation.y), w: rotation.w }
}

function modelPoseBounds(project: Project, models: readonly Model[]) {
  const bounds = new Box3()
  for (const model of models) {
    const mesh = loadSTLTransformedGeometry(model, project)
    if (!mesh?.positions.length) return null
    const box = computeMeshBounds(mesh.positions)
    bounds.expandByPoint(new Vector3(box.minX, box.minY, box.minZ))
    bounds.expandByPoint(new Vector3(box.maxX, box.maxY, box.maxZ))
  }
  return bounds.isEmpty() ? null : bounds
}

function modelStoredOrientation(model: Model): Quaternion {
  const { rx, ry, rz } = model.stl?.orientation ?? IDENTITY_MODEL_ORIENTATION
  return new Quaternion().setFromEuler(new Euler(
    MathUtils.degToRad(rx), MathUtils.degToRad(ry), MathUtils.degToRad(rz), 'ZYX',
  ))
}

function modelPlanarOrientation(model: Model): Quaternion {
  const { a, b } = importedModelInstanceTransform(model)
  return new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.atan2(b, a))
}

export function layFlatModelPlacement(project: Project, ids: readonly string[]):
  { pose: ModelPoseMeshes } | { draft: ModelLayFlatDraft } | null {
  const models = modelPlacementFeatures(project, ids)
  if (!models || models.some((model) => model.locked)) return null
  const frame = setupFrame(activeSetup(project).orientation, project.stock)
  const bounds = new Box3()
  const point = new Vector3()
  const meshes = []
  const spans = new Map<string, { minZ: number; maxZ: number }>()
  for (const model of models) {
    const mesh = loadSTLTransformedGeometry(model, project)
    if (!mesh?.positions.length) return null
    const { minZ, maxZ } = computeMeshBounds(mesh.positions)
    spans.set(model.id, { minZ, maxZ })
    const positions = new Float64Array(mesh.positions.length)
    for (let i = 0; i < positions.length; i += 3) {
      const { x, y, z } = canonicalToSetupPoint({
        x: mesh.positions[i], y: mesh.positions[i + 1], z: mesh.positions[i + 2],
      }, frame)
      point.set(x, y, z).toArray(positions, i)
      bounds.expandByPoint(point)
    }
    meshes.push({ positions, index: mesh.index })
  }
  if (!Number.isFinite(bounds.min.z) || !Number.isFinite(bounds.max.z)) return null

  const normal = modelRestingNormal(meshes, bounds)
  if (normal && Math.hypot(normal.x, normal.y) > 1e-7) {
    const rotation = new Quaternion().setFromUnitVectors(normal, new Vector3(0, 0, 1))
    const pose = poseModels(project, models, frame, rotation, bounds.getCenter(new Vector3()), true)
    return pose ? { pose } : null
  }

  // With no rotation, only change the instance's Z span. This keeps the
  // original mesh, orientation, and definition links intact.
  const delta = inSetupDirection(new Vector3(0, 0, -bounds.min.z), frame).z
  const shifted = Math.abs(delta) <= 1e-6 ? project : {
    ...project,
    features: project.features.map((feature) => {
      const span = spans.get(feature.id)
      return span ? { ...feature, z_bottom: span.minZ + delta, z_top: span.maxZ + delta } : feature
    }),
  }
  return {
    draft: {
      project: shifted,
      needsIndependentCopies: false,
      keptAngle: !normal,
      overhang: bounds.max.z - bounds.min.z > project.stock.thickness + 1e-6
        || modelPlacementOverhang(project, models, IDENTITY_MATRIX),
    },
  }
}

function poseModels(
  project: Project, models: readonly Model[], frame: SetupFrame, rotation: Quaternion, pivot: Vector3, seat: boolean,
  captureOrientation = false,
): ModelPoseMeshes | null {
  if (models.some((model) => model.locked)) return null
  const vertex = new Vector3()
  const bounds = new Box3()
  const drafts = new Map<string, { positions: Float64Array; index: Uint32Array }>()
  const directions = new Map<string, Vector3>()
  const orientations = captureOrientation ? new Map<string, Quaternion>() : undefined
  const canonicalAxis = inSetupDirection(new Vector3(rotation.x, rotation.y, rotation.z), frame)
  const canonicalRotation = new Quaternion(canonicalAxis.x, canonicalAxis.y, canonicalAxis.z, rotation.w)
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
      bounds.expandByPoint(vertex)
    }
    const sourceBounds = computeMeshBounds(mesh.positions)
    const axis = inSetupDirection(modelZDirection(model, mesh, sourceBounds.maxZ - sourceBounds.minZ), frame)
    if (axis.lengthSq() < 0.9) return null
    directions.set(model.id, inSetupDirection(axis.applyQuaternion(rotation), frame).normalize())
    const index = new Uint32Array(mesh.index)
    const { a, b, c, d } = importedModelInstanceTransform(model)
    const mirrored = a * d - b * c < 0
    if (orientations && !mirrored && !isModelTurnedOver(model.stl)) {
      orientations.set(model.id, canonicalRotation.clone().multiply(modelPlanarOrientation(model)).multiply(modelStoredOrientation(model)))
    }
    if (mirrored !== isModelTurnedOver(model.stl)) {
      for (let i = 0; i < index.length; i += 3) {
        const previous = index[i + 1]
        index[i + 1] = index[i + 2]
        index[i + 2] = previous
      }
    }
    drafts.set(model.id, { positions, index })
  }
  const { min, max } = bounds
  if (!Number.isFinite(min.z) || !Number.isFinite(max.z)) return null

  const base = seat ? min.z : 0
  const center = bounds.getCenter(vertex)
  const dx = seat ? pivot.x - center.x : 0
  const dy = seat ? pivot.y - center.y : 0
  const bodies = new Map<string, ImportedTriangleMesh>()
  for (const [id, draft] of drafts) {
    const positions = new Float32Array(draft.positions.length)
    for (let i = 0; i < draft.positions.length; i += 3) {
      const point = setupToCanonicalPoint({
        x: draft.positions[i] + dx, y: draft.positions[i + 1] + dy, z: draft.positions[i + 2] - base,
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
    orientations,
    zOverhang: min.z - base < -1e-6 || max.z - base > project.stock.thickness + 1e-6,
    changed: Math.abs(base) > 1e-6 || Math.hypot(rotation.x, rotation.y, rotation.z) > 1e-7,
  }
}
