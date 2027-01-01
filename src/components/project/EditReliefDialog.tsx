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

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { HeightImageError } from '../../import/heightImage/errors'
import type { HeightImage } from '../../import/heightImage/heightImage'
import { readHeightImageInWorker } from '../../import/heightImage/heightImageClient'
import { savedHeightImageBytes } from '../../import/heightImage/savedHeightImage'
import { useI18n } from '../../i18n/i18nContext'
import { useProjectStore } from '../../store/projectStore'
import { useRestoreCanvasFocus } from '../../utils/useRestoreCanvasFocus'
import { HeightImageSection } from './HeightImageSection'
import { formFromSettings, heightImageErrorMessage, parseHeightImageForm, type HeightImageForm } from './heightImageForm'
import { editableHeightImage, rebuildHeightImageModel } from './rebuildHeightImageModel'

interface LoadedRelief {
  image: HeightImage
  previewUrl: string
}

/** The Properties entry to a relief's height settings; nothing for any other feature (issue #1508). */
export function EditReliefButton({ featureId }: { featureId: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const offered = useProjectStore((state) => editableHeightImage(state.project, featureId) !== null)
  const locked = useProjectStore((state) => state.project.features.some((row) => row.id === featureId && row.locked))
  if (!offered) return null

  return (
    <div className="properties-actions">
      <button className="feat-btn" type="button" aria-haspopup="dialog" disabled={locked} onClick={() => setOpen(true)} data-testid="edit-relief-open">
        {t('dialogs.relief.edit')}
      </button>
      {open ? <EditReliefDialog featureId={featureId} onClose={() => setOpen(false)} /> : null}
    </div>
  )
}

function EditReliefDialog({ featureId, onClose }: { featureId: string; onClose: () => void }) {
  useRestoreCanvasFocus()
  const { t, languageTag } = useI18n()
  // The project the dialog was opened on: a rebuild made for it is refused if it changed meanwhile.
  const [source] = useState(() => useProjectStore.getState().project)
  const [saved] = useState(() => editableHeightImage(source, featureId))
  const [form, setForm] = useState<HeightImageForm | null>(() => (saved ? formFromSettings(saved.settings) : null))
  const [relief, setRelief] = useState<LoadedRelief | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const rebuild = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let previewUrl: string | null = null
    async function load() {
      const bytes = saved ? savedHeightImageBytes(saved) : null
      if (!bytes) throw new HeightImageError({ code: 'unreadable' })
      const image = await readHeightImageInWorker(bytes, signal)
      if (signal.aborted) return
      previewUrl = URL.createObjectURL(new Blob([bytes]))
      setRelief({ image, previewUrl })
    }
    load().catch(() => {
      if (!signal.aborted) setMessage(t('dialogs.importGeometry.error.imageUnreadable'))
    })
    return () => {
      controller.abort()
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [saved, t])

  useEffect(() => () => rebuild.current?.abort(), [])

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  async function apply() {
    if (!relief || !form) return
    const controller = new AbortController()
    rebuild.current = controller
    setBusy(true)
    setMessage(null)
    try {
      const project = await rebuildHeightImageModel(source, featureId, relief.image, parseHeightImageForm(form), { signal: controller.signal })
      if (controller.signal.aborted) return
      const draft = { project, needsIndependentCopies: false, overhang: false }
      if (useProjectStore.getState().applyModelLayFlat(source, draft, false)) onClose()
      else setMessage(t('dialogs.relief.projectChanged'))
    } catch (error) {
      if (controller.signal.aborted) return
      setMessage(error instanceof HeightImageError
        ? heightImageErrorMessage(error, t, languageTag)
        : t('dialogs.importGeometry.error.imageWorkerFailed'))
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return createPortal(
    <div className="dialog-backdrop">
      <div className="dialog dialog--import" role="dialog" aria-modal="true" aria-labelledby="edit-relief-title" data-testid="edit-relief-dialog">
        <div className="dialog-header">
          <h2 className="dialog-title" id="edit-relief-title">{t('dialogs.relief.title')}</h2>
          <button className="dialog-close" onClick={onClose} aria-label={t('dialogs.common.close')} type="button">✕</button>
        </div>
        <div className="dialog-body dialog-body--import">
          <div className="dialog-section">
            {message ? <div className="cam-field-message" role="alert">{message}</div> : null}
            {!relief && !message ? (
              <div className="import-progress-label" role="status">{t('dialogs.importGeometry.readingImage')}</div>
            ) : null}
            {relief && form ? (
              <div className="dialog-section-group">
                <HeightImageSection
                  image={relief.image}
                  previewUrl={relief.previewUrl}
                  form={form}
                  units={source.meta.units}
                  onChange={setForm}
                />
              </div>
            ) : null}
          </div>
        </div>
        <div className="dialog-footer">
          <button className="btn-secondary" onClick={onClose} type="button">{t('dialogs.common.cancel')}</button>
          <button className="btn-primary" onClick={() => void apply()} type="button" disabled={!relief || busy}>
            {busy ? t('dialogs.importGeometry.meshingImage') : t('dialogs.relief.apply')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
