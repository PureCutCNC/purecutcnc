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

import { Box3, Vector3 } from 'three'

interface MeshInSetup {
  positions: Float64Array
  index: Uint32Array
}

const MIN_UPWARD_COMPONENT = Math.cos(Math.PI / 6)
const NORMAL_STEP = 0.005
const MIN_CONTACT_FRACTION = 0.2

/** Find a broad supporting plane near the current underside, without rolling
 * the model onto a side. Plane support is checked against the entire selection. */
export function modelRestingNormal(meshes: readonly MeshInSetup[], bounds: Box3): Vector3 | undefined {
  const origin = bounds.getCenter(new Vector3())
  const planeStep = bounds.getSize(new Vector3()).length() * 2e-4
  if (!(planeStep > 0)) return undefined

  const planes = new Map<string, { area: number; normal: Vector3; offset: number }>()
  const a = new Vector3()
  const b = new Vector3()
  const c = new Vector3()
  const normal = new Vector3()
  let projectedArea = 0
  for (const { positions, index } of meshes) {
    for (let i = 0; i < index.length; i += 3) {
      a.fromArray(positions, index[i] * 3)
      b.fromArray(positions, index[i + 1] * 3).sub(a)
      c.fromArray(positions, index[i + 2] * 3).sub(a)
      normal.crossVectors(b, c)
      const area = normal.length() / 2
      const projected = Math.abs(normal.z) / 2
      if (!(area > 0)) continue
      projectedArea += projected
      if (projected < MIN_UPWARD_COMPONENT * area) continue

      // Use the same normal for either triangle winding. An upper face will
      // subsequently fail the support test because vertices lie below it.
      normal.divideScalar(normal.z < 0 ? -2 * area : 2 * area)
      const offset = normal.dot(a.sub(origin))
      const key = [Math.round(normal.x / NORMAL_STEP), Math.round(normal.y / NORMAL_STEP),
        Math.round(offset / planeStep)].join(',')
      const plane = planes.get(key)
      if (plane) {
        plane.area += area
        plane.normal.addScaledVector(normal, area)
        plane.offset += offset * area
      } else {
        planes.set(key, { area, normal: normal.clone().multiplyScalar(area), offset: offset * area })
      }
    }
  }

  // The front and back of a closed mesh both contribute to its XY projection.
  // Use an area cutoff so small chamfers and typical curved facets cannot win.
  const minimumArea = projectedArea / 2 * MIN_CONTACT_FRACTION
  const candidates = [...planes.values()].filter((plane) => plane.area >= minimumArea)
  for (const plane of candidates) plane.normal.normalize()
  candidates.sort((left, right) => right.area - left.area || right.normal.z - left.normal.z)
  for (const { area, normal, offset } of candidates) {
    const floor = offset / area + normal.dot(origin)
    const tolerance = planeStep * 2
    const supported = meshes.every(({ positions }) => {
      for (let i = 0; i < positions.length; i += 3) {
        if (normal.dot(a.fromArray(positions, i)) < floor - tolerance) return false
      }
      return true
    })
    if (supported) return normal
  }
  return undefined
}
