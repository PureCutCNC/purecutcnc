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

import { VectricImportError } from '../../import'
import type { MessageParams } from '../../i18n/catalog'
import type { dialogsEn } from '../../i18n/locales/en/dialogs'

export type DialogTranslateFn = (key: keyof typeof dialogsEn, params?: MessageParams) => string

function vectricErrorBaseText(
  error: VectricImportError,
  td: DialogTranslateFn,
  languageTag: string,
): string {
  switch (error.code) {
    case 'invalid-tolerance':
      return td('dialogs.importGeometry.error.vectricTolerance')
    case 'invalid-container':
      return td('dialogs.importGeometry.error.vectricInvalidContainer')
    case 'unsupported-version':
      return td('dialogs.importGeometry.error.vectricUnsupportedVersion')
    case 'corrupt-archive':
      return td('dialogs.importGeometry.error.vectricCorruptArchive')
    case 'lzma-failed':
      return td('dialogs.importGeometry.error.vectricLzmaFailed')
    case 'no-geometry':
      return td('dialogs.importGeometry.error.vectricNoGeometry')
    case 'too-many-triangles':
      return td('dialogs.importGeometry.error.vectricTooManyTriangles', {
        limit: (error.limit ?? 0).toLocaleString(languageTag),
      })
    case 'out-of-memory':
      return td('dialogs.importGeometry.error.vectricOutOfMemory')
    case 'worker-failed':
    case 'worker-crashed':
      return td('dialogs.importGeometry.error.vectricWorkerFailed')
    case 'cancelled':
      return td('dialogs.importGeometry.error.importFailed')
  }
}

export function vectricImportErrorMessage(
  error: VectricImportError,
  td: DialogTranslateFn,
  languageTag: string,
): string {
  const message = vectricErrorBaseText(error, td, languageTag)
  return error.detail
    ? td('dialogs.importGeometry.error.vectricDetail', { message, detail: error.detail })
    : message
}
