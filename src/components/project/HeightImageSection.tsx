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

import { useMemo } from 'react'
import { heightImageLength, type HeightImage } from '../../import/heightImage/heightImage'
import { heightImageHistogram, reduceHeightImage } from '../../import/heightImage/heightImagePreview'
import { useI18n } from '../../i18n/i18nContext'
import type { Units } from '../../utils/units'
import { HeightCurveEditor } from './HeightCurveEditor'
import { ReliefPreview } from './ReliefPreview'
import { parseHeightImageForm, type HeightImageForm } from './heightImageForm'

interface HeightImageSectionProps {
  image: HeightImage
  previewUrl: string
  form: HeightImageForm
  units: Units
  onChange: (form: HeightImageForm) => void
}

const PREVIEW_SIDE = 320
const HISTOGRAM_BINS = 64

const FIELDS = [
  { key: 'width', label: 'dialogs.importGeometry.imageWidth' },
  { key: 'relief', label: 'dialogs.importGeometry.imageRelief' },
  { key: 'base', label: 'dialogs.importGeometry.imageBase' },
  { key: 'smoothing', label: 'dialogs.importGeometry.imageSmoothing' },
] as const

/** Settings for a PNG or JPG read as heights, at import (issue #1506) and when editing the relief (issue #1508). */
export function HeightImageSection({ image, previewUrl, form, units, onChange }: HeightImageSectionProps) {
  const { t, languageTag } = useI18n()
  const unit = units === 'inch' ? 'in' : 'mm'
  const digits = units === 'inch' ? 3 : 2
  const settings = parseHeightImageForm(form)
  const { width, relief, base, smoothing } = settings
  const reduced = useMemo(() => reduceHeightImage(image, PREVIEW_SIDE), [image])
  const histogram = useMemo(() => heightImageHistogram(reduced, form.invert, HISTOGRAM_BINS), [reduced, form.invert])
  const length = (value: number, places = digits) => (
    Number.isFinite(value) && value > 0 ? value.toLocaleString(languageTag, { maximumFractionDigits: places }) : '–'
  )
  const showSteps = image.bitDepth <= 8 && relief > 0 && !(smoothing > 0)

  return (
    <>
      <div className="vectric-clip-summary" data-testid="import-image-summary">
        <img
          className={`vectric-clip-summary__thumb${form.invert ? ' import-dialog__image-thumb--inverted' : ''}`}
          src={previewUrl}
          alt={t('dialogs.importGeometry.imagePreviewAlt')}
        />
        <div className="vectric-clip-summary__meta">
          <div className="vectric-clip-summary__line">
            {t('dialogs.importGeometry.imageMeta', { width: image.width, height: image.height, bits: image.bitDepth })}
          </div>
          <div className="vectric-clip-summary__line vectric-clip-summary__line--nums" data-testid="import-image-size">
            {t('dialogs.importGeometry.imageSize', {
              width: length(width), length: length(heightImageLength(image, width)), height: length(relief + base), unit,
            })}
          </div>
        </div>
      </div>
      <div className="import-dialog__field-note">{t('dialogs.importGeometry.imageNote')}</div>
      {image.colored ? (
        <div className="import-dialog__field-note import-dialog__field-note--warn" data-testid="import-image-colored">
          {t('dialogs.importGeometry.imageColored')}
        </div>
      ) : null}
      {FIELDS.map(({ key, label }) => (
        <label key={key} className="import-dialog__info-row">
          <span>{t(label, { unit })}</span>
          <input
            type="number"
            min="0"
            step={units === 'inch' ? '0.01' : '0.1'}
            value={form[key]}
            onChange={(event) => onChange({ ...form, [key]: event.target.value })}
            data-testid={`import-image-${key}`}
          />
        </label>
      ))}
      {showSteps ? (
        <div className="import-dialog__field-note" data-testid="import-image-steps">
          {t('dialogs.importGeometry.imageSteps', {
            bits: image.bitDepth, step: length(relief / (2 ** image.bitDepth - 1), digits + 1), unit,
          })}
        </div>
      ) : null}
      <label className="import-dialog__toggle-row">
        <span className="import-dialog__toggle-label">{t('dialogs.importGeometry.imageInvert')}</span>
        <input
          className="import-dialog__toggle-input"
          type="checkbox"
          checked={form.invert}
          onChange={(event) => onChange({ ...form, invert: event.target.checked })}
        />
      </label>
      <div className="relief-shape">
        <HeightCurveEditor curve={form.curve} histogram={histogram} onChange={(curve) => onChange({ ...form, curve })} />
        <ReliefPreview image={reduced} settings={settings} />
      </div>
      <div className="import-dialog__field-note">{t('dialogs.relief.curveHint')}</div>
    </>
  )
}
