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

import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { Matrix4, Object3D } from 'three'

/** Preview an uncommitted model transform on the scene meshes, without rebuilding them. */
export function useModelMeshPreview(
  ids: readonly string[],
  transform: Matrix4 | null,
  featureMeshes: RefObject<Map<string, Object3D>>,
  applied: RefObject<boolean>,
) {
  const liveTransform = useRef(transform)
  useLayoutEffect(() => { liveTransform.current = transform }, [transform])

  useLayoutEffect(() => {
    const models = new Map<Object3D, { matrix: Matrix4; autoUpdate: boolean }>()
    let lastMeshes: Map<string, Object3D> | undefined
    let lastTransform: Matrix4 | null | undefined
    let frame = 0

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
      const current = liveTransform.current
      const meshes = featureMeshes.current
      if (lastMeshes === meshes && lastTransform === current) return
      if (!current || lastMeshes !== meshes || !lastTransform) {
        restore()
        if (current) {
          for (const id of ids) {
            const model = meshes.get(id)
            if (!model) continue
            if (model.matrixAutoUpdate) model.updateMatrix()
            models.set(model, { matrix: model.matrix.clone(), autoUpdate: model.matrixAutoUpdate })
            model.matrixAutoUpdate = false
          }
        }
      }
      lastMeshes = meshes
      lastTransform = current
      if (!current) return
      for (const [model, { matrix }] of models) {
        model.matrix.multiplyMatrices(current, matrix)
        model.matrixWorldNeedsUpdate = true
      }
    }

    update()
    return () => {
      cancelAnimationFrame(frame)
      // After Apply, keep the outgoing mesh at the committed pose until the rebuilt scene arrives.
      if (!applied.current) restore()
    }
  }, [applied, ids, featureMeshes])
}
