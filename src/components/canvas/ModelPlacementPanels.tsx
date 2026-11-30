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

import { useState } from 'react'
import { canonicalToSetupPoint, setupFrame, setupToCanonicalPoint } from '../../engine/setupOrientation'
import { useI18n } from '../../i18n/i18nContext'
import { activeSetup } from '../../store/helpers/activeFace'
import {
  modelAlignmentDelta, modelPlacementFeatures, modelPlacementOverhang, stockAxisTarget,
  type StockAlignmentAxis,
} from '../../store/helpers/modelPlacement'
import type { PendingTransformTool } from '../../store/types'
import { getStockBounds, type Point, type Project } from '../../types/project'
import { formatLength, parseLengthInput } from '../../utils/units'
import { CanvasWorkflowAction, CanvasWorkflowBack } from './CanvasWorkflowAction'
import { CanvasWorkflowPanel } from './CanvasWorkflowPanel'
import type { useCanvasWorkflowPanel } from './useCanvasWorkflowPanel'

interface PanelProps {
  project: Project
  panel: ReturnType<typeof useCanvasWorkflowPanel>
  back?: boolean
  onCancel: () => void
  onPreview: (point: Point) => void
  onApply: (point?: Point) => void
}

export function ModelPositionPanel({ project, from, panel, overhang, back, onCancel, onPreview, onApply }: PanelProps & {
  from: Point
  overhang: boolean
}) {
  const { t } = useI18n()
  const stock = getStockBounds(project.stock)
  const frame = setupFrame(activeSetup(project).orientation, project.stock)
  const units = project.meta.units
  const center = canonicalToSetupPoint({ ...from, z: 0 }, frame)
  const [draft, setDraft] = useState({
    x: formatLength(center.x - stock.minX, units),
    y: formatLength(stock.maxY - center.y, units),
  })
  const [edited, setEdited] = useState(false)

  function target(value: typeof draft): Point | undefined {
    const x = parseLengthInput(value.x, units)
    const y = parseLengthInput(value.y, units)
    if (x === null || y === null) return undefined
    const canonical = setupToCanonicalPoint({ x: stock.minX + x, y: stock.maxY - y, z: 0 }, frame)
    return { x: canonical.x, y: canonical.y }
  }

  function change(axis: 'x' | 'y', value: string) {
    const next = { ...draft, [axis]: value }
    setDraft(next)
    setEdited(true)
    const point = target(next)
    if (point) onPreview(point)
  }

  const typed = edited ? target(draft) : undefined
  const canApply = !edited || !!typed
  const title = t('featureTree.modelPlacement.position')
  return (
    <CanvasWorkflowPanel
      title={title}
      dialogAria={{ label: title, modal: false }}
      step={t('featureTree.modelPlacement.target')}
      position={panel.position}
      panelRef={panel.panelRef}
      handleProps={panel.handleProps}
      actionRowProps={panel.actionRowProps}
      pageLevel
      className="canvas-workflow-panel--move"
      actions={<>
        <CanvasWorkflowAction label={t('featureTree.modelPlacement.apply')} variant="confirm" disabled={!canApply} onClick={() => onApply()} />
        {back
          ? <CanvasWorkflowBack label={t('featureTree.modelPlacement.back')} onClick={onCancel} />
          : <CanvasWorkflowAction label={t('canvas.move.cancel')} variant="cancel" onClick={onCancel} />}
      </>}
    >
      {overhang && <div className="properties-warning" role="status">{t('featureTree.modelPlacement.overhang')}</div>}
      <div className="canvas-workflow-panel__meta">
        {(['x', 'y'] as const).map((axis) => (
          <label className="canvas-workflow-panel__field" key={axis}>
            <span>{axis.toUpperCase()} ({units})</span>
            <input
              className="canvas-workflow-panel__count-input canvas-workflow-panel__distance-input"
              type="text"
              inputMode="decimal"
              value={draft[axis]}
              onChange={(event) => change(axis, event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation()
                  onCancel()
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  event.stopPropagation()
                  if (canApply) onApply()
                }
              }}
            />
          </label>
        ))}
      </div>
    </CanvasWorkflowPanel>
  )
}

export function ModelAlignmentPanel({ project, pending, panel, back, onCancel, onPreview, onApply }: PanelProps & {
  pending: PendingTransformTool
}) {
  const { t } = useI18n()
  const [axis, setAxis] = useState<StockAlignmentAxis>('x')
  const [reverse, setReverse] = useState(false)
  const { referenceStart: start, referenceEnd: end } = pending
  const target = start && end ? stockAxisTarget(start, end, axis, reverse) : null
  const features = modelPlacementFeatures(project, pending.entityIds)
  const overhang = start && end && target && features
    ? modelPlacementOverhang(project, features, modelAlignmentDelta(start, end, target))
    : false
  const title = t('featureTree.modelPlacement.align')

  function changeAxis(nextAxis: StockAlignmentAxis, nextReverse: boolean) {
    setAxis(nextAxis)
    setReverse(nextReverse)
    const point = start && end ? stockAxisTarget(start, end, nextAxis, nextReverse) : null
    if (point) onPreview(point)
  }

  return (
    <CanvasWorkflowPanel
      title={title}
      dialogAria={{ label: title, modal: false }}
      step={t(!start ? 'featureTree.modelPlacement.axisFirst'
        : !end ? 'featureTree.modelPlacement.axisSecond' : 'featureTree.modelPlacement.axisChoose')}
      position={panel.position}
      panelRef={panel.panelRef}
      handleProps={panel.handleProps}
      actionRowProps={panel.actionRowProps}
      pageLevel
      className="canvas-workflow-panel--transform"
      actions={<>
        <CanvasWorkflowAction label={t('featureTree.modelPlacement.apply')} variant="confirm" disabled={!target} onClick={() => target && onApply(target)} />
        {back
          ? <CanvasWorkflowBack label={t('featureTree.modelPlacement.back')} onClick={onCancel} />
          : <CanvasWorkflowAction label={t('canvas.move.cancel')} variant="cancel" onClick={onCancel} />}
      </>}
    >
      {overhang && <div className="properties-warning" role="status">{t('featureTree.modelPlacement.overhang')}</div>}
      {target && (
        <div className="canvas-workflow-panel__meta">
          <button className="tablet-cmd-btn" type="button" aria-pressed={axis === 'x'} onClick={() => changeAxis('x', reverse)}>X</button>
          <button className="tablet-cmd-btn" type="button" aria-pressed={axis === 'y'} onClick={() => changeAxis('y', reverse)}>Y</button>
          <label className="canvas-workflow-panel__field">
            <input type="checkbox" checked={reverse} onChange={(event) => changeAxis(axis, event.target.checked)} />
            <span>{t('featureTree.modelPlacement.reverse')}</span>
          </label>
        </div>
      )}
    </CanvasWorkflowPanel>
  )
}
