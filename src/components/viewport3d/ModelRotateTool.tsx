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

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { MathUtils, Matrix4, Quaternion, type Object3D, type PerspectiveCamera } from 'three'
import type { ModelRotateRequest } from '../../app/useModelPlacementCommands'
import { useWindowEvent } from '../../hooks/useEventListener'
import { useI18n } from '../../i18n/i18nContext'
import { modelRotationFrame, modelRotationToReference, ROTATION_AXES, type RotationAxis } from '../../store/helpers/modelLayFlat'
import { useProjectStore } from '../../store/projectStore'
import { CanvasWorkflowBack, CanvasWorkflowConfirm } from '../canvas/CanvasWorkflowAction'
import { CanvasWorkflowPanel } from '../canvas/CanvasWorkflowPanel'
import { useCanvasWorkflowPanel } from '../canvas/useCanvasWorkflowPanel'
import { Icon } from '../Icon'
import { prepareModelRotation } from '../project/prepareModelLayFlat'
import { ModelRotationRings } from './ModelRotationRings'
import { useModelMeshPreview } from './useModelMeshPreview'

const NO_ROTATION = new Quaternion()

interface Turn {
  rotation: Quaternion
  angle?: { axis: RotationAxis; degrees: number }
}

interface Props {
  request: ModelRotateRequest
  containerRef: RefObject<HTMLDivElement | null>
  cameraRef: RefObject<PerspectiveCamera | null>
  featureMeshes: RefObject<Map<string, Object3D>>
  onClose: (overhang?: boolean) => void
}

export function ModelRotateTool({ request, containerRef, cameraRef, featureMeshes, onClose }: Props) {
  const { t } = useI18n()
  const [axis, setAxis] = useState<RotationAxis>('z')
  const [angle, setAngle] = useState('')
  const [history, setHistory] = useState<Turn[]>([])
  const [dragging, setDragging] = useState<Turn | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const focus = useRef<HTMLButtonElement>(null)
  const dragTurn = useRef<Turn | null>(null)
  const preparing = useRef<AbortController | null>(null)
  const applied = useRef(false)
  const frame = useMemo(() => modelRotationFrame(request.source, request.ids), [request])
  const reset = useMemo(() => request.ids.length === 1
    ? modelRotationToReference(request.source, request.ids[0]) : null, [request])
  const last = history.at(-1)
  const visible = dragging ?? last
  const rotation = visible?.rotation ?? NO_ROTATION
  const needsIndependent = request.ids.some((id) => {
    const row = request.source.features.find((feature) => feature.id === id)
    return row && request.source.features.some((feature) => feature.id !== id && feature.definitionId === row.definitionId)
  })
  const panel = useCanvasWorkflowPanel({
    open: true, phaseKey: null, containerRef, focusCanvasOnOpen: false, pageLevel: true,
  })
  const parsed = angle.trim() ? Number(angle.replace(',', '.')) : NaN
  const canApply = !!frame && !busy && !dragging && Math.abs(rotation.w) < 1 - 1e-12
  const available = !!frame && !busy && !dragging

  const transform = useMemo(() => {
    if (!frame) return null
    const matrix = new Matrix4().makeRotationFromQuaternion(rotation)
    const offset = frame.center.clone().sub(frame.center.clone().applyMatrix4(matrix))
    return matrix.setPosition(offset)
  }, [frame, rotation])
  useModelMeshPreview(request.ids, transform, featureMeshes, applied)

  useEffect(() => {
    focus.current?.focus({ preventScroll: true })
    return () => preparing.current?.abort()
  }, [])

  function close(overhang?: boolean) {
    preparing.current?.abort()
    onClose(overhang)
  }

  useWindowEvent('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      close()
    } else if (event.key === 'Enter' && !event.defaultPrevented && canApply
      && event.target instanceof HTMLButtonElement && event.target.dataset.rotationAxis === axis) {
      event.preventDefault()
      void apply()
    }
  })

  function makeTurn(nextAxis: RotationAxis, degrees: number): Turn {
    const delta = new Quaternion().setFromAxisAngle(frame!.axes[nextAxis], MathUtils.degToRad(degrees % 360))
    return { rotation: delta.multiply(last?.rotation ?? NO_ROTATION).normalize(), angle: { axis: nextAxis, degrees } }
  }

  function addTurn(turn: Turn) {
    if (Math.abs(turn.rotation.dot(last?.rotation ?? NO_ROTATION)) >= 1 - 1e-12) return
    setHistory((previous) => [...previous, turn])
    setFailed(false)
  }

  function turnExact() {
    if (!available || !Number.isFinite(parsed) || parsed === 0) return
    addTurn(makeTurn(axis, parsed))
    setAngle('')
  }

  async function apply() {
    if (!canApply || preparing.current) return
    const controller = new AbortController()
    preparing.current = controller
    setBusy(true)
    setFailed(false)
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    try {
      controller.signal.throwIfAborted()
      const result = await prepareModelRotation(request.source, request.ids, rotation, controller.signal)
      if (controller.signal.aborted) return
      if (result) {
        applied.current = true
        if (useProjectStore.getState().applyModelLayFlat(request.source, result, needsIndependent)) {
          close(result.overhang)
          return
        }
        applied.current = false
      }
      setFailed(true)
    } catch {
      applied.current = false
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      preparing.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const title = t('featureTree.modelPlacement.stockRotate')
  return (
    <>
      {frame && (
        <ModelRotationRings
          cameraRef={cameraRef}
          center={frame.center}
          radius={frame.radius}
          axes={frame.axes}
          selected={axis}
          disabled={busy}
          onStart={(next) => {
            setAxis(next)
            dragTurn.current = makeTurn(next, 0)
            setDragging(dragTurn.current)
          }}
          onTurn={(next, degrees) => {
            dragTurn.current = makeTurn(next, degrees)
            setDragging(dragTurn.current)
          }}
          onFinish={() => {
            if (dragTurn.current) addTurn(dragTurn.current)
            dragTurn.current = null
            setDragging(null)
          }}
          onCancel={() => {
            dragTurn.current = null
            setDragging(null)
          }}
        />
      )}
      <CanvasWorkflowPanel
        className="canvas-workflow-panel--edit canvas-workflow-panel--model-rotate"
        title={title}
        step={t('featureTree.modelPlacement.rotateGuide')}
        position={panel.position}
        panelRef={panel.panelRef}
        handleProps={panel.handleProps}
        actionRowProps={panel.actionRowProps}
        pageLevel
        dialogAria={{ label: title, modal: false }}
        actions={
          <>
            <CanvasWorkflowConfirm
              label={t(needsIndependent ? 'featureTree.modelPlacement.layConfirm' : 'featureTree.modelPlacement.apply')}
              disabled={!canApply}
              onClick={() => { void apply() }}
            />
            <CanvasWorkflowBack label={t('featureTree.modelPlacement.back')} onClick={() => close()} />
          </>
        }
      >
        <div className="model-rotation-axis-row" role="group" aria-label={t('featureTree.modelPlacement.stockAxes')}>
          {ROTATION_AXES.map((option) => (
            <button
              key={option}
              className="canvas-workflow-panel__tool model-rotation-axis"
              type="button"
              data-axis={option}
              data-rotation-axis={option}
              aria-pressed={axis === option}
              ref={option === 'z' ? focus : undefined}
              disabled={!available}
              onClick={() => setAxis(option)}
            >
              {option.toUpperCase()}
            </button>
          ))}
        </div>
        <div className="model-rotation-step-row">
          <button className="canvas-workflow-panel__tool" type="button" disabled={!available}
            aria-label={t('featureTree.modelPlacement.quarterCounterclockwise')} title={t('featureTree.modelPlacement.quarterCounterclockwise')}
            onClick={() => addTurn(makeTurn(axis, 90))}
          ><Icon id="undo" size={18} />90°</button>
          <button className="canvas-workflow-panel__tool" type="button" disabled={!available}
            aria-label={t('featureTree.modelPlacement.quarterClockwise')} title={t('featureTree.modelPlacement.quarterClockwise')}
            onClick={() => addTurn(makeTurn(axis, -90))}
          ><Icon id="redo" size={18} />90°</button>
        </div>
        <div className="model-rotation-exact-row">
          <label className="canvas-workflow-panel__field">
            <span>{t('featureTree.modelPlacement.turnAngle')}</span>
            <input
              className="canvas-workflow-panel__count-input"
              inputMode="decimal"
              data-numeric-entry="true"
              value={angle}
              disabled={!available}
              onChange={(event) => setAngle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                event.stopPropagation()
                turnExact()
              }}
            />
          </label>
          <button className="canvas-workflow-panel__tool" type="button"
            disabled={!available || !Number.isFinite(parsed) || parsed === 0} onClick={turnExact}
          >{t('featureTree.modelPlacement.turn')}</button>
        </div>
        <div className="model-rotation-feedback">
          {visible?.angle && t('featureTree.modelPlacement.lastTurn', {
            axis: visible.angle.axis.toUpperCase(), degrees: Math.round(visible.angle.degrees * 10) / 10,
          })}
        </div>
        <div className="canvas-workflow-panel__tool-row">
          <button className="canvas-workflow-panel__tool" type="button" disabled={!available || !history.length}
            onClick={() => { setHistory((previous) => previous.slice(0, -1)); setFailed(false) }}
          >{t('featureTree.modelPlacement.undoTurn')}</button>
          <button className="canvas-workflow-panel__tool" type="button"
            disabled={!available || (!history.length && !angle && !failed)}
            onClick={() => { setHistory([]); setAngle(''); setFailed(false) }}
          >{t('featureTree.modelPlacement.resetPreview')}</button>
          {reset && (
            <button className="canvas-workflow-panel__tool" type="button" disabled={!available}
              onClick={() => addTurn({ rotation: reset })}
            >{t('featureTree.properties.model.resetOrientation')}</button>
          )}
        </div>
        {busy && <div className="canvas-workflow-panel__summary" role="status">{t('featureTree.modelPlacement.rotateApplying')}</div>}
        {(failed || !frame) && <div className="properties-warning" role="alert">{t('featureTree.properties.model.rotateFailed')}</div>}
        {needsIndependent && <div className="properties-warning">{t('featureTree.modelPlacement.layIndependent')}</div>}
      </CanvasWorkflowPanel>
    </>
  )
}
