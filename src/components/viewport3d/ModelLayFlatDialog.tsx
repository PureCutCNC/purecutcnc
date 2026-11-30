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
import type { ModelLayFlatDraft } from '../../store/helpers/modelLayFlat'
import { CanvasWorkflowBack, CanvasWorkflowCancel, CanvasWorkflowConfirm } from '../canvas/CanvasWorkflowAction'
import { CanvasWorkflowPanel } from '../canvas/CanvasWorkflowPanel'
import { useCanvasWorkflowPanel } from '../canvas/useCanvasWorkflowPanel'

interface Props {
  containerRef: RefObject<HTMLDivElement | null>
  failed: boolean
  preview?: ModelLayFlatDraft
  onClose: () => void
  back?: boolean
  onApply: () => void
}

export function ModelLayFlatDialog({ containerRef, failed, preview, onClose, back, onApply }: Props) {
  const { t } = useI18n()
  const statusRef = useRef<HTMLDivElement>(null)
  const panel = useCanvasWorkflowPanel({
    open: true, phaseKey: null, containerRef, focusCanvasOnOpen: false, pageLevel: true,
  })

  useEffect(() => {
    const previous = document.activeElement
    const viewport = containerRef.current?.closest('.viewport-3d')
    statusRef.current?.focus({ preventScroll: true })
    return () => {
      const returnTo = previous instanceof HTMLElement && previous !== document.body && previous.isConnected
        ? previous
        : viewport?.querySelector<HTMLElement>('.viewport-presets button')
      returnTo?.focus({ preventScroll: true })
    }
  }, [containerRef])

  useWindowEvent('keydown', (event) => {
    if (event.key === 'Enter' && !event.defaultPrevented && preview && event.target === statusRef.current) {
      event.preventDefault()
      onApply()
    }
  })

  const title = t('featureTree.modelPlacement.layFlat')
  const message = failed ? 'layFailed' : !preview ? 'layPreparing' : preview.keptAngle ? 'layDropped' : 'layPreview'
  return (
    <CanvasWorkflowPanel
      className="canvas-workflow-panel--edit"
      title={title}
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
      <div className="canvas-workflow-panel__summary" ref={statusRef} tabIndex={-1} role="status">
        {t(`featureTree.modelPlacement.${message}`)}
      </div>
      {preview?.overhang && <div className="properties-warning" role="status">{t('featureTree.modelPlacement.layOverhang')}</div>}
      {preview?.needsIndependentCopies && <div className="properties-warning">{t('featureTree.modelPlacement.layIndependent')}</div>}
    </CanvasWorkflowPanel>
  )
}
