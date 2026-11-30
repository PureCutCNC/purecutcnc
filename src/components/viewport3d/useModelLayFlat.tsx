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

import { useEffect, useRef, useState, type RefObject } from 'react'
import { ArrowHelper, Vector3, type Scene } from 'three'
import type { ModelLayFlatRequest } from '../../app/useModelPlacementCommands'
import { useWindowEvent } from '../../hooks/useEventListener'
import { modelZAxisMarker, type ModelAxisTarget, type ModelLayFlatDraft } from '../../store/helpers/modelLayFlat'
import { useProjectStore } from '../../store/projectStore'
import { prepareModelAxisAlignment, prepareModelLayFlat } from '../project/prepareModelLayFlat'
import { ModelAxisDialog } from './ModelAxisDialog'
import { ModelLayFlatDialog } from './ModelLayFlatDialog'

type DraftState = {
  request: ModelLayFlatRequest
  axis?: { referenceId: string; target?: ModelAxisTarget }
  preview?: ModelLayFlatDraft
  previousPreview?: ModelLayFlatDraft
  failure?: boolean
}

interface Inputs {
  request: ModelLayFlatRequest | null
  onClose?: () => void
  back?: boolean
  containerRef: RefObject<HTMLDivElement | null>
  sceneRef: RefObject<Scene | null>
  markerColor: number
  webglReady: boolean
}

export function useModelLayFlat({ request, onClose, back, containerRef, sceneRef, markerColor, webglReady }: Inputs) {
  const [draft, setDraft] = useState<DraftState | null>(null)
  const prepare = useRef<AbortController | null>(null)
  const live = request && draft?.request === request ? draft : null
  const preview = live?.preview
  const visiblePreview = preview ?? live?.previousPreview
  const aligningZ = request?.mode === 'alignZ'
  const referenceId = live?.axis?.referenceId ?? request?.ids[0]
  const target = live?.axis?.target
  const axisProject = aligningZ ? visiblePreview?.project ?? request?.source : undefined
  const preparing = !!target && !preview && !live?.failure

  useEffect(() => () => prepare.current?.abort(), [request])

  useEffect(() => {
    if (request?.mode !== 'layFlat') return
    const controller = new AbortController()
    prepare.current = controller
    void buildPreview({ request }, controller.signal,
      (signal) => prepareModelLayFlat(request.source, request.ids, signal), setDraft)
    return () => controller.abort()
  }, [request])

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

  function close() {
    prepare.current?.abort()
    prepare.current = null
    setDraft(null)
    onClose?.()
  }

  useWindowEvent('keydown', (event) => {
    if (request && event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      close()
    }
  })

  function chooseAxis(id: string, nextTarget?: ModelAxisTarget) {
    if (!request) return
    prepare.current?.abort()
    // Show the last result while preparing this target. Only the ready
    // preview may be applied, and each target still starts from the source.
    const nextState: DraftState = {
      request, axis: { referenceId: id, target: nextTarget }, previousPreview: nextTarget ? visiblePreview : undefined,
    }
    setDraft(nextState)
    if (!nextTarget) return

    const controller = new AbortController()
    prepare.current = controller
    void buildPreview(nextState, controller.signal,
      (signal) => prepareModelAxisAlignment(request.source, request.ids, id, nextTarget, signal), setDraft)
  }

  function apply() {
    if (!request || !preview) return
    const ok = useProjectStore.getState().applyModelLayFlat(request.source, preview, preview.needsIndependentCopies)
    if (ok) close()
    else setDraft({ request, axis: live?.axis, failure: true })
  }

  const panel = request && (aligningZ && referenceId ? (
    <ModelAxisDialog
      containerRef={containerRef}
      bodies={request.source.features.filter((feature) => request.ids.includes(feature.id))}
      referenceId={referenceId}
      target={target}
      preparing={preparing}
      failed={!!live?.failure}
      preview={preview}
      onChoose={chooseAxis}
      onClose={close}
        back={back}
      onApply={apply}
    />
  ) : (
    <ModelLayFlatDialog
      containerRef={containerRef}
      failed={!!live?.failure}
      preview={preview}
      onClose={close}
      back={back}
      onApply={apply}
    />
  ))

  return { panel, previewProject: visiblePreview?.project }
}

async function buildPreview(
  state: DraftState,
  signal: AbortSignal,
  build: (signal: AbortSignal) => Promise<ModelLayFlatDraft | null>,
  setDraft: (draft: DraftState) => void,
) {
  // Let the preparing status paint before scanning or deriving the mesh.
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  try {
    signal.throwIfAborted()
    const preview = await build(signal)
    if (!signal.aborted) setDraft(preview
      ? { request: state.request, axis: state.axis, preview }
      : { ...state, failure: true })
  } catch {
    if (!signal.aborted) setDraft({ ...state, failure: true })
  }
}
