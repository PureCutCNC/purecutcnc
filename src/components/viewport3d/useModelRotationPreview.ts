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

import { useLayoutEffect, type RefObject } from 'react'
import { Matrix4, Vector3, type Object3D, type Quaternion } from 'three'

/** Transform the renderer's own model objects. Both the draft and restoration
 * are matrix-only, so dragging a tessellated import does not rebuild its mesh. */
export function useModelRotationPreview(
  ids: readonly string[],
  center: Vector3 | undefined,
  rotation: RefObject<Quaternion>,
  featureMeshes: RefObject<Map<string, Object3D>>,
  applied: RefObject<boolean>,
) {
  useLayoutEffect(() => {
    if (!center) return
    const models = new Map<Object3D, { matrix: Matrix4; autoUpdate: boolean }>()
    const offset = new Matrix4().makeTranslation(-center.x, -center.y, -center.z)
    const delta = new Matrix4()
    const displacement = new Vector3()
    let lastMeshes: Map<string, Object3D> | undefined
    let lastRotation: Quaternion | undefined
    let frame = 0
    const wasApplied = () => applied.current

    function restore() {
      for (const [model, snapshot] of models) {
        model.matrix.copy(snapshot.matrix)
        model.matrixAutoUpdate = snapshot.autoUpdate
        model.matrixWorldNeedsUpdate = true
      }
      models.clear()
    }

    function update() {
      frame = requestAnimationFrame(update)
      const current = rotation.current
      const meshes = featureMeshes.current
      if (lastMeshes === meshes && lastRotation === current) return
      if (lastMeshes !== meshes) {
        restore()
        for (const id of ids) {
          const model = meshes.get(id)
          if (!model) continue
          if (model.matrixAutoUpdate) model.updateMatrix()
          models.set(model, { matrix: model.matrix.clone(), autoUpdate: model.matrixAutoUpdate })
          model.matrixAutoUpdate = false
        }
      }
      lastMeshes = meshes
      lastRotation = current
      delta.makeRotationFromQuaternion(current).multiply(offset)
      displacement.setFromMatrixPosition(delta).add(center!)
      delta.setPosition(displacement)
      for (const [model, { matrix }] of models) {
        model.matrix.multiplyMatrices(delta, matrix)
        model.matrixWorldNeedsUpdate = true
      }
    }

    update()
    return () => {
      cancelAnimationFrame(frame)
      // On Apply, the next scene already represents this pose. Leave the
      // outgoing meshes at the committed angle until that scene replaces them.
      if (!wasApplied()) restore()
    }
  }, [applied, ids, center, featureMeshes, rotation])
}
