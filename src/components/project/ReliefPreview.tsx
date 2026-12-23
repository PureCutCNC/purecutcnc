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

import { useEffect, useRef } from 'react'
import { assertHeightImageSettings, type HeightImage, type HeightImageSettings } from '../../import/heightImage/heightImage'
import { shadeHeightImage } from '../../import/heightImage/heightImagePreview'
import { useI18n } from '../../i18n/i18nContext'

/** The relief as a shaded picture, redrawn as the settings change (issue #1508). `image` is already reduced. */
export function ReliefPreview({ image, settings }: { image: HeightImage; settings: HeightImageSettings }) {
  const { t } = useI18n()
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const context = canvasRef.current?.getContext('2d')
    if (!context) return
    try {
      assertHeightImageSettings(settings)
    } catch {
      // Half-typed numbers: keep the last good picture.
      return
    }
    const pixels = context.createImageData(image.cols, image.rows)
    shadeHeightImage(image, settings).forEach((value, i) => {
      pixels.data.fill(value * 255, i * 4, i * 4 + 3)
      pixels.data[i * 4 + 3] = 255
    })
    context.putImageData(pixels, 0, 0)
  })

  return (
    <div className="relief-preview">
      <div className="height-curve__title">{t('dialogs.relief.preview')}</div>
      <canvas
        ref={canvasRef}
        className="relief-preview__canvas"
        width={image.cols}
        height={image.rows}
        role="img"
        aria-label={t('dialogs.relief.preview')}
        data-testid="relief-preview"
      />
    </div>
  )
}
