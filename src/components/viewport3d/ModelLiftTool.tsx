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
import { Matrix4, Vector3, type Object3D, type PerspectiveCamera } from 'three'
import type { ModelLiftRequest } from '../../app/useModelPlacementCommands'
import { useWindowEvent } from '../../hooks/useEventListener'
import { useI18n } from '../../i18n/i18nContext'
import { modelRotationFrame } from '../../store/helpers/modelLayFlat'
import { modelPlacementOverhang } from '../../store/helpers/modelPlacement'
import { resolveFeatureInstance } from '../../store/helpers/resolveFeatures'
import { useProjectStore } from '../../store/projectStore'
import { IDENTITY_MATRIX } from '../../types/project'
import { formatLength, parseLengthInput } from '../../utils/units'
import { CanvasWorkflowBack, CanvasWorkflowCancel, CanvasWorkflowConfirm } from '../canvas/CanvasWorkflowAction'
import { CanvasWorkflowPanel } from '../canvas/CanvasWorkflowPanel'
import { useCanvasWorkflowPanel } from '../canvas/useCanvasWorkflowPanel'
import { liftImportedModel, modelLiftPlacement } from '../project/importedModelArtifacts'
import { useModelMeshPreview } from './useModelMeshPreview'

interface Props {
  request: ModelLiftRequest
  containerRef: RefObject<HTMLDivElement | null>
  cameraRef: RefObject<PerspectiveCamera | null>
  featureMeshes: RefObject<Map<string, Object3D>>
  onClose: (overhang?: boolean) => void
  back?: boolean
}

export function ModelLiftTool({ request, containerRef, cameraRef, featureMeshes, onClose, back }: Props) {
  const { t } = useI18n()
  const project = request.source
  const units = project.meta.units
  const feature = useMemo(() => resolveFeatureInstance(project, request.ids[0]), [project, request.ids])
  const frame = useMemo(() => modelRotationFrame(project, request.ids), [project, request.ids])
  const placement = feature ? modelLiftPlacement(project, feature) : null
  const bottom = placement?.bottom ?? 0
  const height = placement?.height ?? 0
  const stockTop = project.stock.thickness
  const [field, setField] = useState(() => formatLength(bottom, units))
  const [value, setValue] = useState(bottom)
  const focus = useRef<HTMLInputElement>(null)
  const applied = useRef(false)
  const panel = useCanvasWorkflowPanel({
    open: true, phaseKey: null, containerRef, focusCanvasOnOpen: false, pageLevel: true,
  })

  const offset = value - bottom
  const transform = useMemo(() => frame
    ? new Matrix4().makeTranslation(frame.axes.z.clone().multiplyScalar(offset)) : null, [frame, offset])
  useModelMeshPreview(request.ids, transform, featureMeshes, applied)

  const overhangXY = useMemo(() => feature && modelPlacementOverhang(project, [feature], IDENTITY_MATRIX), [project, feature])
  const tolerance = 1e-7 * Math.max(1, stockTop, height, Math.abs(value))
  const overhang = !!overhangXY || value < -tolerance || value + height > stockTop + tolerance
  const valid = parseLengthInput(field, units) !== null
  const canApply = !!placement && valid && value !== bottom
  const title = t('featureTree.modelPlacement.lift')
  const step = units === 'inch' ? 0.01 : 0.1
  const min = Math.floor(Math.min(-height, bottom, value) / step) * step
  const max = Math.ceil(Math.max(stockTop, bottom, value) / step) * step
  const unitLabel = units === 'inch' ? 'in' : 'mm'

  useEffect(() => { focus.current?.focus({ preventScroll: true }) }, [])

  useWindowEvent('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      onClose()
    }
  })

  function setLift(next: number) {
    setValue(next)
    setField(formatLength(next, units))
  }

  function apply() {
    if (!feature || !canApply || useProjectStore.getState().project !== project) return
    applied.current = true
    liftImportedModel(feature.id, value)
    onClose(overhang)
  }

  return (
    <>
      {frame && feature?.visible && (
        <LiftAxisGuide
          cameraRef={cameraRef}
          center={frame.center}
          axis={frame.axes.z}
          radius={frame.radius}
          offset={offset}
          value={value}
          onChange={(next) => setLift(Math.min(max, Math.max(min, Math.round(next / step) * step)))}
        />
      )}
      <CanvasWorkflowPanel
        className="canvas-workflow-panel--edit canvas-workflow-panel--model-lift"
        title={title}
        step={t('featureTree.modelPlacement.liftDescription')}
        position={panel.position}
        panelRef={panel.panelRef}
        handleProps={panel.handleProps}
        actionRowProps={panel.actionRowProps}
        pageLevel
        dialogAria={{ label: title, modal: false }}
        actions={
          <>
            <CanvasWorkflowConfirm label={t('featureTree.modelPlacement.apply')} disabled={!canApply} onClick={apply} />
            {back
              ? <CanvasWorkflowBack label={t('featureTree.modelPlacement.back')} onClick={() => onClose()} />
              : <CanvasWorkflowCancel label={t('dialogs.common.close')} onClick={() => onClose()} />}
          </>
        }
      >
        <div className="model-placement-fields">
          <label className="properties-field">
            <span>{title}</span>
            <input
              ref={focus}
              type="text"
              inputMode="decimal"
              spellCheck={false}
              data-numeric-entry="true"
              title={t('featureTree.properties.model.liftStockTooltip')}
              value={field}
              aria-invalid={!valid}
              onChange={(event) => {
                const text = event.currentTarget.value
                setField(text)
                const next = parseLengthInput(text, units)
                if (next !== null) setValue(next)
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                event.stopPropagation()
                apply()
              }}
            />
          </label>
          <input
            className="model-placement-lift-slider"
            type="range"
            min={min}
            max={max}
            step={step}
            value={value}
            aria-label={title}
            aria-valuetext={`${formatLength(value, units)} ${unitLabel}`}
            onChange={(event) => setLift(event.currentTarget.valueAsNumber)}
          />
          {overhang && <span className="properties-warning" role="status">{t('featureTree.modelPlacement.layOverhang')}</span>}
          <div className="properties-model-hint">
            {t('featureTree.properties.model.heightHint', { height: `${formatLength(height, units)} ${unitLabel}` })}
          </div>
        </div>
        <div className="canvas-workflow-panel__tool-row">
          <button className="canvas-workflow-panel__tool" type="button" disabled={value === bottom && valid}
            onClick={() => setLift(bottom)}
          >{t('featureTree.modelPlacement.resetPreview')}</button>
        </div>
      </CanvasWorkflowPanel>
    </>
  )
}

interface AxisGuideProps {
  cameraRef: Props['cameraRef']
  center: Vector3
  axis: Vector3
  radius: number
  offset: number
  value: number
  onChange: (value: number) => void
}

interface ProjectedAxis {
  x: number
  y: number
  pixelsPerUnit: number
}

function LiftAxisGuide({ cameraRef, center, axis, radius, offset, value, onChange }: AxisGuideProps) {
  const overlay = useRef<SVGSVGElement>(null)
  const basis = useRef<ProjectedAxis | null>(null)
  const drag = useRef<{ pointerId: number; x: number; y: number; value: number; basis: ProjectedAxis } | null>(null)

  useEffect(() => {
    const svg = overlay.current
    const group = svg?.querySelector('g')
    const label = group?.querySelector('text')
    const lines = group?.querySelectorAll('line')
    if (!svg || !group || !label || !lines?.length) return
    const probe = Math.max(1e-6, radius / 50)
    const anchor = center.clone().addScaledVector(axis, offset)
    const origin = new Vector3()
    const next = new Vector3()
    let frame = 0

    function draw() {
      frame = requestAnimationFrame(draw)
      const camera = cameraRef.current
      if (!camera || !svg || !group || !label || !lines) return
      const { clientWidth: width, clientHeight: height } = svg
      if (!width || !height) return
      origin.copy(anchor).project(camera)
      next.copy(anchor).addScaledVector(axis, probe).project(camera)
      const dx = (next.x - origin.x) * width / 2
      const dy = (origin.y - next.y) * height / 2
      const pixels = Math.hypot(dx, dy)
      if (pixels < 1e-4 || Math.abs(origin.z) > 1 || !Number.isFinite(pixels)) {
        basis.current = null
        group.setAttribute('visibility', 'hidden')
        return
      }
      group.removeAttribute('visibility')
      const x = dx / pixels
      const y = dy / pixels
      basis.current = { x, y, pixelsPerUnit: pixels / probe }
      const cx = (origin.x + 1) * width / 2
      const cy = (1 - origin.y) * height / 2
      const halfLength = 58
      for (const line of lines) {
        line.setAttribute('x1', String(cx - x * halfLength))
        line.setAttribute('y1', String(cy - y * halfLength))
        line.setAttribute('x2', String(cx + x * halfLength))
        line.setAttribute('y2', String(cy + y * halfLength))
      }
      label.setAttribute('x', String(cx + x * (halfLength + 13)))
      label.setAttribute('y', String(cy + y * (halfLength + 13)))
    }

    draw()
    return () => cancelAnimationFrame(frame)
  }, [axis, cameraRef, center, offset, radius])

  return (
    <svg ref={overlay} className="model-rotation-rings model-lift-axis" aria-hidden="true">
      <g data-axis="z" data-selected="true" visibility="hidden">
        <line className="model-rotation-ring-track" />
        <line
          className="model-rotation-ring-hit"
          data-model-lift-axis
          onPointerDown={(event) => {
            if (event.button !== 0 || !basis.current) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, value, basis: basis.current }
          }}
          onPointerMove={(event) => {
            const start = drag.current
            if (start?.pointerId !== event.pointerId) return
            const distance = (event.clientX - start.x) * start.basis.x + (event.clientY - start.y) * start.basis.y
            onChange(start.value + distance / start.basis.pixelsPerUnit)
          }}
          onPointerUp={(event) => {
            if (drag.current?.pointerId === event.pointerId) drag.current = null
          }}
          onLostPointerCapture={(event) => {
            if (drag.current?.pointerId !== event.pointerId) return
            const original = drag.current.value
            drag.current = null
            onChange(original)
          }}
        />
        <text>Z</text>
      </g>
    </svg>
  )
}
