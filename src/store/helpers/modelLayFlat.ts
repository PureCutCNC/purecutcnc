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
import { canonicalToSetupPoint, setupFrame, setupToCanonicalPoint } from '../../engine/setupOrientation'
import type { Project } from '../../types/project'
import { activeSetup } from './activeFace'
import { modelPlacementFeatures } from './modelPlacement'

type Point3 = { x: number; y: number; z: number }
export type ModelPlane = readonly [Point3, Point3, Point3]

export interface LayFlatMeshes {
  bodies: ReadonlyMap<string, ImportedTriangleMesh>
  height: number
  changed: boolean
}

export interface ModelLayFlatDraft {
  project: Project
  needsIndependentCopies: boolean
  overhang: boolean
}

export function layFlatModelMeshes(project: Project, ids: readonly string[], plane: ModelPlane): LayFlatMeshes | null {
  const models = modelPlacementFeatures(project, ids)
  if (!models || models.some((model) => model.locked)) return null
  const frame = setupFrame(activeSetup(project).orientation, project.stock)
  const setupPlane = plane.map((point) => canonicalToSetupPoint(point, frame))
  const [pivot, second, third] = setupPlane.map(({ x, y, z }) => new Vector3(x, y, z))
  const edge = second.sub(pivot)
  const other = third.sub(pivot)
  const normal = new Vector3().crossVectors(edge, other)
  const normalLength = normal.length()
  if (!Number.isFinite(normalLength) || !(normalLength > edge.length() * other.length() * 1e-6)) return null

  normal.divideScalar(normalLength)
  if (normal.z < 0) normal.negate()
  const tilt = new Quaternion().setFromUnitVectors(normal, new Vector3(0, 0, 1))
  const vertex = new Vector3()
  let minZ = Infinity
  let maxZ = -Infinity
  const drafts = new Map<string, { positions: Float64Array; index: Uint32Array }>()
  for (const model of models) {
    const mesh = loadSTLTransformedGeometry(model, project)
    if (!mesh?.positions.length) return null
    const positions = new Float64Array(mesh.positions.length)
    for (let i = 0; i < positions.length; i += 3) {
      const point = canonicalToSetupPoint({ x: mesh.positions[i], y: mesh.positions[i + 1], z: mesh.positions[i + 2] }, frame)
      vertex.set(point.x, point.y, point.z).sub(pivot).applyQuaternion(tilt).add(pivot)
      positions[i] = vertex.x
      positions[i + 1] = vertex.y
      positions[i + 2] = vertex.z
      minZ = Math.min(minZ, vertex.z)
      maxZ = Math.max(maxZ, vertex.z)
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

  const bodies = new Map<string, ImportedTriangleMesh>()
  for (const [id, draft] of drafts) {
    const positions = new Float32Array(draft.positions.length)
    for (let i = 0; i < draft.positions.length; i += 3) {
      const point = setupToCanonicalPoint({
        x: draft.positions[i], y: draft.positions[i + 1], z: draft.positions[i + 2] - minZ,
      }, frame)
      positions[i] = point.x
      positions[i + 1] = point.y
      positions[i + 2] = point.z
    }
    bodies.set(id, { positions, index: draft.index, bounds: computeMeshBounds(positions) })
  }
  return {
    bodies,
    height: maxZ - minZ,
    changed: Math.abs(minZ) > 1e-6 || Math.hypot(tilt.x, tilt.y, tilt.z) > 1e-7,
  }
}
