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

import { useEffect, useRef, type RefObject } from 'react'
import { useWindowEvent } from '../../hooks/useEventListener'
import { useI18n } from '../../i18n/i18nContext'
import type { ModelAxisTarget, ModelLayFlatDraft } from '../../store/helpers/modelLayFlat'
import { CanvasWorkflowBack, CanvasWorkflowCancel, CanvasWorkflowConfirm } from '../canvas/CanvasWorkflowAction'
import { CanvasWorkflowPanel } from '../canvas/CanvasWorkflowPanel'
import { useCanvasWorkflowPanel } from '../canvas/useCanvasWorkflowPanel'

const TARGETS = ['+X', '−X', '+Y', '−Y'] as const

interface Props {
  containerRef: RefObject<HTMLDivElement | null>
  bodies: readonly { id: string; name: string }[]
  referenceId: string
  target?: ModelAxisTarget
  preparing: boolean
  failed: boolean
  preview?: ModelLayFlatDraft
  onChoose: (id: string, target?: ModelAxisTarget) => void
  onClose: () => void
  back?: boolean
  onApply: () => void
}

export function ModelAxisDialog({
  containerRef, bodies, referenceId, target, preparing, failed, preview, onChoose, onClose, back, onApply,
}: Props) {
  const { t } = useI18n()
  const initialControl = useRef<HTMLSelectElement | HTMLButtonElement | null>(null)
  const panel = useCanvasWorkflowPanel({
    open: true,
    phaseKey: null,
    containerRef,
    focusCanvasOnOpen: false,
    pageLevel: true,
  })

  useEffect(() => {
    const previous = document.activeElement
    const viewport = containerRef.current?.closest('.viewport-3d')
    initialControl.current?.focus({ preventScroll: true })
    return () => {
      const returnTo = previous instanceof HTMLElement && previous !== document.body && previous.isConnected
        ? previous
        : viewport?.querySelector<HTMLElement>('.viewport-presets button')
      returnTo?.focus({ preventScroll: true })
    }
  }, [containerRef])

  // Enter applies the selected direction after its preview is ready. On a
  // different direction button it first selects that direction as usual.
  useWindowEvent('keydown', (event) => {
    const active = event.target
    if (event.key === 'Enter' && !event.defaultPrevented && preview && target
      && active instanceof HTMLButtonElement && active.dataset.modelAxisTarget === target
      && panel.panelRef.current?.contains(active)) {
      event.preventDefault()
      onApply()
    }
  })

  const title = t('featureTree.modelPlacement.alignZ')
  return (
    <CanvasWorkflowPanel
      className="canvas-workflow-panel--edit"
      title={title}
      step={t('featureTree.modelPlacement.alignZGuide')}
      position={panel.position}
      panelRef={panel.panelRef}
      handleProps={panel.handleProps}
      actionRowProps={panel.actionRowProps}
      pageLevel
      dialogAria={{ label: title, modal: false }}
      actions={(
        <>
          <CanvasWorkflowConfirm
            label={t(preview?.needsIndependentCopies ? 'featureTree.modelPlacement.layConfirm' : 'featureTree.modelPlacement.apply')}
            disabled={!preview}
            onClick={onApply}
          />
          {back
            ? <CanvasWorkflowBack label={t('featureTree.modelPlacement.back')} onClick={onClose} />
            : <CanvasWorkflowCancel label={t('canvas.common.cancel')} onClick={onClose} />}
        </>
      )}
    >
      {bodies.length > 1 && (
        <label className="canvas-workflow-panel__field">
          <span>{t('featureTree.modelPlacement.alignZReference')}</span>
          <select
            className="canvas-workflow-panel__select-input"
            value={referenceId}
            ref={(node) => { initialControl.current = node }}
            onChange={(event) => onChoose(event.target.value, target)}
          >
            {bodies.map((body) => <option key={body.id} value={body.id}>{body.name}</option>)}
          </select>
        </label>
      )}
      <div className="canvas-workflow-panel__tool-row" role="group" aria-label={t('featureTree.modelPlacement.alignZGuide')}>
        {TARGETS.map((axis, index) => (
          <button
            className={`tablet-cmd-btn canvas-workflow-panel__tool${target === axis ? ' canvas-workflow-panel__tool--active' : ''}`}
            type="button"
            key={axis}
            ref={index === 0 && bodies.length === 1 ? (node) => { initialControl.current = node } : undefined}
            data-model-axis-target={axis}
            aria-pressed={target === axis}
            onClick={() => onChoose(referenceId, axis)}
          >{axis}</button>
        ))}
      </div>
      {preparing && <div className="canvas-workflow-panel__summary" role="status">{t('featureTree.modelPlacement.layPreparing')}</div>}
      {failed && <div className="properties-warning" role="alert">{t('featureTree.modelPlacement.alignZFailed')}</div>}
      {preview?.overhang && <div className="properties-warning" role="status">{t('featureTree.modelPlacement.layOverhang')}</div>}
      {preview?.needsIndependentCopies && <div className="properties-warning">{t('featureTree.modelPlacement.layIndependent')}</div>}
    </CanvasWorkflowPanel>
  )
}
