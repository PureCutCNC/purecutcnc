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

import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import { ArrowHelper, BufferGeometry, Points, PointsMaterial, Raycaster, Vector2, Vector3, type Object3D, type PerspectiveCamera, type Scene } from 'three'
import type { ModelLayFlatRequest } from '../../app/useModelPlacementCommands'
import { useWindowEvent } from '../../hooks/useEventListener'
import { useI18n } from '../../i18n/i18nContext'
import { modelZAxisMarker, type ModelAxisTarget, type ModelLayFlatDraft, type ModelPlane } from '../../store/helpers/modelLayFlat'
import { useProjectStore } from '../../store/projectStore'
import { CanvasWorkflowAction } from '../canvas/CanvasWorkflowAction'
import { prepareModelAxisAlignment, prepareModelLayFlat } from '../project/prepareModelLayFlat'

type PickedPoint = ModelPlane[number]
type DraftState = {
  request: ModelLayFlatRequest
  points: readonly PickedPoint[]
  axis?: { referenceId: string; target?: ModelAxisTarget }
  preview?: ModelLayFlatDraft
  failure?: boolean
}
const TARGETS = ['+X', '−X', '+Y', '−Y'] as const
const EMPTY_POINTS: readonly PickedPoint[] = []

interface Inputs {
  request: ModelLayFlatRequest | null
  onClose?: () => void
  cameraRef: RefObject<PerspectiveCamera | null>
  sceneRef: RefObject<Scene | null>
  featureMeshesRef: RefObject<Map<string, Object3D>>
  markerColor: number
  webglReady: boolean
}

export function useModelLayFlat({ request, onClose, cameraRef, sceneRef, featureMeshesRef, markerColor, webglReady }: Inputs) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<DraftState | null>(null)
  const pointer = useRef<{ x: number; y: number; id: number } | null>(null)
  const prepare = useRef<AbortController | null>(null)
  const live = request && draft?.request === request ? draft : null
  const points = live?.points ?? EMPTY_POINTS
  const preview = live?.preview
  const aligningZ = request?.mode === 'alignZ'
  const referenceId = live?.axis?.referenceId ?? request?.ids[0]
  const target = live?.axis?.target
  const axisProject = aligningZ ? preview?.project ?? request?.source : undefined
  const preparing = (points.length === 3 || !!target) && !preview && !live?.failure
  const picking = request?.mode === 'layFlat' && points.length < 3 && webglReady

  useEffect(() => () => prepare.current?.abort(), [request])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene || !points.length || preview) return
    const positions = points.map((point) => new Vector3(point.x, point.z, point.y))
    const geometry = new BufferGeometry().setFromPoints(positions)
    const material = new PointsMaterial({ color: markerColor, size: 9, sizeAttenuation: false, depthTest: false })
    const markers = new Points(geometry, material)
    markers.renderOrder = 10
    scene.add(markers)
    return () => {
      scene.remove(markers)
      geometry.dispose()
      material.dispose()
    }
  }, [markerColor, points, preview, sceneRef, webglReady])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene || !axisProject || !referenceId || !webglReady) return
    const marker = modelZAxisMarker(axisProject, referenceId)
    if (!marker) return
    const direction = new Vector3(marker.direction.x, marker.direction.z, marker.direction.y)
    const origin = new Vector3(marker.origin.x, marker.origin.z, marker.origin.y)
    const arrow = new ArrowHelper(direction, origin, marker.length, markerColor)
    for (const material of [arrow.line.material, arrow.cone.material].flat()) material.depthTest = false
    arrow.line.renderOrder = 10
    arrow.cone.renderOrder = 10
    scene.add(arrow)
    return () => {
      scene.remove(arrow)
      arrow.dispose()
    }
  }, [axisProject, markerColor, referenceId, sceneRef, webglReady])

  function reset() {
    prepare.current?.abort()
    prepare.current = null
    pointer.current = null
    setDraft(null)
  }

  function close() {
    reset()
    onClose?.()
  }

  useWindowEvent('keydown', (event) => {
    if (request && event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      close()
    }
  })

  async function addPoint(point: PickedPoint) {
    if (!request || !picking) return
    if (points.some((other) => Math.hypot(point.x - other.x, point.y - other.y, point.z - other.z) < 1e-6)) return
    if (points.length < 2) {
      setDraft({ request, points: [...points, point] })
      return
    }

    const plane: ModelPlane = [points[0], points[1], point]
    await preparePreview({ request, points: plane }, (signal) =>
      prepareModelLayFlat(request.source, request.ids, plane, signal))
  }

  async function preparePreview(nextState: DraftState, build: (signal: AbortSignal) => Promise<ModelLayFlatDraft | null>) {
    prepare.current?.abort()
    const controller = new AbortController()
    prepare.current = controller
    setDraft(nextState)
    // Let the preparing status paint before deriving the projected outlines.
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    try {
      controller.signal.throwIfAborted()
      const next = await build(controller.signal)
      if (!controller.signal.aborted) setDraft({ ...nextState, preview: next ?? undefined, failure: !next })
    } catch {
      if (!controller.signal.aborted) setDraft({ ...nextState, failure: true })
    }
  }

  function chooseAxis(id: string, nextTarget?: ModelAxisTarget) {
    if (!request) return
    const nextState = { request, points: EMPTY_POINTS, axis: { referenceId: id, target: nextTarget } }
    if (nextTarget) {
      void preparePreview(nextState, (signal) =>
        prepareModelAxisAlignment(request.source, request.ids, id, nextTarget, signal))
    } else {
      setDraft(nextState)
    }
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    pointer.current = picking && event.isPrimary && event.button === 0
      ? { x: event.clientX, y: event.clientY, id: event.pointerId }
      : null
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    const start = pointer.current
    pointer.current = null
    const camera = cameraRef.current
    if (!request || !picking || !camera || !start || start.id !== event.pointerId
      || Math.hypot(start.x - event.clientX, start.y - event.clientY) > 5) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!(rect.width && rect.height)) return
    const objects = request.ids.flatMap((id) => {
      const object = featureMeshesRef.current.get(id)
      return object ? [object] : []
    })
    if (!objects.length) return
    camera.updateMatrixWorld()
    for (const object of objects) object.updateWorldMatrix(true, true)
    const raycaster = new Raycaster()
    raycaster.setFromCamera(new Vector2(
      (event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2,
    ), camera)
    const intersection = raycaster.intersectObjects(objects, true)[0]
    if (intersection) {
      const { x, y, z } = intersection.point
      void addPoint({ x, y: z, z: y })
    }
  }

  function apply() {
    if (!request || !preview) return
    const ok = useProjectStore.getState().applyModelLayFlat(request.source, preview, preview.needsIndependentCopies)
    if (ok) close()
    else setDraft({ request, points, axis: live?.axis, failure: true })
  }

  const title = t(aligningZ ? 'featureTree.modelPlacement.alignZ' : 'featureTree.modelPlacement.layFlat')
  const panel = request ? (
    <div className="canvas-workflow-panel model-lay-flat-panel" role="dialog" aria-label={title} aria-modal={false}>
      <div className="canvas-workflow-panel__body">
        <strong>{title}</strong>
        <div className="canvas-workflow-panel__summary" role="status">
          {live?.failure ? t(aligningZ ? 'featureTree.modelPlacement.alignZFailed' : 'featureTree.modelPlacement.layFailed')
            : preparing ? t('featureTree.modelPlacement.layPreparing')
              : aligningZ ? t('featureTree.modelPlacement.alignZGuide')
                : preview ? t('featureTree.modelPlacement.layPreview')
                  : t('featureTree.modelPlacement.layPick', { count: points.length })}
        </div>
        {aligningZ && referenceId && (
          <>
            {request.ids.length > 1 && (
              <label className="canvas-workflow-panel__field">
                <span>{t('featureTree.modelPlacement.alignZReference')}</span>
                <select value={referenceId} onChange={(event) => chooseAxis(event.target.value, target)}>
                  {request.source.features.filter((feature) => request.ids.includes(feature.id)).map((feature) => (
                    <option key={feature.id} value={feature.id}>{feature.name}</option>
                  ))}
                </select>
              </label>
            )}
            <div className="canvas-workflow-panel__meta">
              {TARGETS.map((axis) => (
                <button
                  className="tablet-cmd-btn"
                  type="button"
                  key={axis}
                  aria-pressed={target === axis}
                  onClick={() => chooseAxis(referenceId, axis)}
                >{axis}</button>
              ))}
            </div>
          </>
        )}
        {preview?.overhang && <div className="properties-warning" role="status">{t('featureTree.modelPlacement.layOverhang')}</div>}
        {preview?.needsIndependentCopies && <div className="properties-warning">{t('featureTree.modelPlacement.layIndependent')}</div>}
        <div className="canvas-workflow-panel__actions">
          {preview && <CanvasWorkflowAction
            label={t(preview.needsIndependentCopies ? 'featureTree.modelPlacement.layConfirm' : 'featureTree.modelPlacement.apply')}
            variant="confirm"
            onClick={apply}
          />}
          {(!!points.length && !preparing) && <CanvasWorkflowAction label={t('featureTree.modelPlacement.layRepick')} onClick={reset} />}
          <CanvasWorkflowAction label={t('canvas.move.cancel')} variant="cancel" onClick={close} />
        </div>
      </div>
    </div>
  ) : null

  return { onPointerDown, onPointerUp, picking, panel, previewProject: preview?.project }
}
