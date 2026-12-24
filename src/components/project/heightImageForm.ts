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

/** The height-image settings as typed in the Import geometry dialog (issue #1506). */

import { heightImageLength, type HeightImage, type HeightImageSettings } from '../../import/heightImage/heightImage'
import type { HeightImageError } from '../../import/heightImage/errors'
import { LINEAR_HEIGHT_CURVE, type HeightCurve } from '../../import/heightImage/heightCurve'
import type { dialogsEn } from '../../i18n/locales/en/dialogs'
import type { MessageParams } from '../../i18n/catalog'
import { getStockBounds, type Stock } from '../../types/project'
import type { Units } from '../../utils/units'

export interface HeightImageForm {
  width: string
  relief: string
  base: string
  smoothing: string
  invert: boolean
  curve: HeightCurve
}

export const EMPTY_HEIGHT_IMAGE_FORM: HeightImageForm = { width: '', relief: '', base: '', smoothing: '0', invert: false, curve: LINEAR_HEIGHT_CURVE }

/** Rounded down, so a relief sized from the stock never stands outside it. */
function lengthText(value: number, units: Units): string {
  const factor = units === 'inch' ? 1000 : 100
  return String(Math.floor(value * factor + 1e-6) / factor)
}

/**
 * The largest picture that fits the stock and fills its thickness. The relief
 * is a tenth of the shorter side, because a taller one looks stretched, and
 * never more than three quarters of the stock, so a base is left.
 */
export function defaultHeightImageForm(image: Pick<HeightImage, 'width' | 'height'>, stock: Stock, units: Units): HeightImageForm {
  const bounds = getStockBounds(stock)
  const stockWidth = bounds.maxX - bounds.minX
  const stockLength = bounds.maxY - bounds.minY
  const width = Math.min(stockWidth, stockLength / heightImageLength(image, 1))
  const relief = Math.min(stock.thickness * 0.75, Math.min(width, heightImageLength(image, width)) / 10)
  return {
    width: lengthText(width, units),
    relief: lengthText(relief, units),
    base: lengthText(stock.thickness - relief, units),
    smoothing: '0',
    invert: false,
    curve: LINEAR_HEIGHT_CURVE,
  }
}

/** Saved settings back as fields. Rounded far below any tolerance, so a converted length reads cleanly. */
export function formFromSettings(settings: HeightImageSettings): HeightImageForm {
  const text = (value: number): string => String(Number(value.toFixed(5)))
  return {
    width: text(settings.width),
    relief: text(settings.relief),
    base: text(settings.base),
    smoothing: text(settings.smoothing),
    invert: settings.invert,
    curve: settings.curve ?? LINEAR_HEIGHT_CURVE,
  }
}

/** Blank or malformed numbers become NaN, which the importer refuses with its own message. */
export function parseHeightImageForm(form: HeightImageForm): HeightImageSettings {
  const number = (text: string): number => (text.trim() === '' ? Number.NaN : Number(text))
  return {
    width: number(form.width),
    relief: number(form.relief),
    base: number(form.base),
    smoothing: number(form.smoothing),
    invert: form.invert,
    curve: form.curve,
  }
}

export function heightImageErrorMessage(
  error: HeightImageError,
  td: (key: keyof typeof dialogsEn, params?: MessageParams) => string,
  languageTag: string,
): string {
  switch (error.code) {
    case 'unreadable':
      return td('dialogs.importGeometry.error.imageUnreadable')
    case 'too-large':
      return td('dialogs.importGeometry.error.imageTooLarge', { limit: (error.limit ?? 0).toLocaleString(languageTag) })
    case 'invalid-size':
      return td('dialogs.importGeometry.error.imageSize')
    case 'invalid-smoothing':
      return td('dialogs.importGeometry.error.imageSmoothing')
    case 'too-detailed':
      return td('dialogs.importGeometry.error.imageTooDetailed')
    case 'worker-failed':
      return td('dialogs.importGeometry.error.imageWorkerFailed')
    case 'cancelled':
      return td('dialogs.importGeometry.error.importFailed')
  }
}
