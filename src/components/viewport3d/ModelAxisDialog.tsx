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

import { useEffect, useId, useRef } from 'react'
import { useI18n } from '../../i18n/i18nContext'
import type { ModelAxisTarget, ModelLayFlatDraft } from '../../store/helpers/modelLayFlat'

const TARGETS = ['+X', '−X', '+Y', '−Y'] as const

interface Props {
  bodies: readonly { id: string; name: string }[]
  referenceId: string
  target?: ModelAxisTarget
  preparing: boolean
  failed: boolean
  preview?: ModelLayFlatDraft
  onChoose: (id: string, target?: ModelAxisTarget) => void
  onClose: () => void
  onApply: () => void
}

export function ModelAxisDialog({ bodies, referenceId, target, preparing, failed, preview, onChoose, onClose, onApply }: Props) {
  const { t } = useI18n()
  const titleId = useId()
  const guideId = useId()
  const referenceControlId = useId()
  const initialControl = useRef<HTMLSelectElement | HTMLButtonElement | null>(null)

  useEffect(() => {
    const previous = document.activeElement
    const control = initialControl.current
    const viewport = control?.closest('.viewport-3d')
    control?.focus({ preventScroll: true })
    return () => {
      const returnTo = previous instanceof HTMLElement && previous !== document.body && previous.isConnected
        ? previous
        : viewport?.querySelector<HTMLElement>('.viewport-presets button')
      returnTo?.focus({ preventScroll: true })
    }
  }, [])

  return (
    <div className="dialog dialog--model-axis" role="dialog" aria-modal={false} aria-labelledby={titleId} aria-describedby={guideId}>
      <div className="dialog-header">
        <h2 className="dialog-title" id={titleId}>{t('featureTree.modelPlacement.alignZ')}</h2>
        <button className="dialog-close" type="button" aria-label={t('dialogs.common.close')} onClick={onClose}>✕</button>
      </div>
      <div className="dialog-body">
        <p id={guideId}>{t('featureTree.modelPlacement.alignZGuide')}</p>
        {bodies.length > 1 && (
          <div className="dialog-section-group">
            <label className="dialog-section-title" htmlFor={referenceControlId}>{t('featureTree.modelPlacement.alignZReference')}</label>
            <div className="properties-field">
              <select id={referenceControlId} value={referenceId} ref={(node) => { initialControl.current = node }} onChange={(event) => onChoose(event.target.value, target)}>
                {bodies.map((body) => <option key={body.id} value={body.id}>{body.name}</option>)}
              </select>
            </div>
          </div>
        )}
        <div className="model-axis-targets" role="group" aria-labelledby={guideId}>
          {TARGETS.map((axis, index) => (
            <button
              className={target === axis ? 'btn-primary' : 'btn-secondary'}
              type="button"
              key={axis}
              ref={index === 0 && bodies.length === 1 ? (node) => { initialControl.current = node } : undefined}
              aria-pressed={target === axis}
              onClick={() => onChoose(referenceId, axis)}
            >{axis}</button>
          ))}
        </div>
        {preparing && <div role="status">{t('featureTree.modelPlacement.layPreparing')}</div>}
        {failed && <div className="properties-warning" role="alert">{t('featureTree.modelPlacement.alignZFailed')}</div>}
        {preview?.overhang && <div className="properties-warning" role="status">{t('featureTree.modelPlacement.layOverhang')}</div>}
        {preview?.needsIndependentCopies && <div className="properties-warning">{t('featureTree.modelPlacement.layIndependent')}</div>}
      </div>
      <div className="dialog-footer">
        <button className="btn-secondary" type="button" onClick={onClose}>{t('dialogs.common.cancel')}</button>
        <button className="btn-primary" type="button" disabled={!preview} onClick={onApply}>
          {t(preview?.needsIndependentCopies ? 'featureTree.modelPlacement.layConfirm' : 'featureTree.modelPlacement.apply')}
        </button>
      </div>
    </div>
  )
}
