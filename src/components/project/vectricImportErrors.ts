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

import {
  VectricImportError,
  type ProjectConversionCategoryCode,
  type ProjectConversionFinding,
  type ProjectConversionStatus,
  type VectricProgressEvent,
} from '../../import'
import type { MessageParams } from '../../i18n/catalog'
import type { dialogsEn } from '../../i18n/locales/en/dialogs'

export type DialogTranslateFn = (key: keyof typeof dialogsEn, params?: MessageParams) => string

export function formatImportByteSize(bytes: number, td: DialogTranslateFn): string {
  if (bytes >= 1024 * 1024 * 0.1) {
    return td('dialogs.importProject.sizeMb', { value: (bytes / (1024 * 1024)).toFixed(1) })
  }
  return td('dialogs.importProject.sizeKb', { value: Math.max(0.1, bytes / 1024).toFixed(1) })
}

export function projectImportProgressMessage(
  event: VectricProgressEvent,
  td: DialogTranslateFn,
): string {
  switch (event.code) {
    case 'reading-header':
      return td('dialogs.importProject.progress.readingHeader')
    case 'parsing-document':
      return td('dialogs.importProject.progress.parsingDocument')
    case 'opening-archive':
      return td('dialogs.importProject.progress.openingArchive')
    case 'reading-archive':
      return td('dialogs.importProject.progress.readingArchive')
    case 'compositing-reliefs':
      return td('dialogs.importProject.progress.compositingReliefs', { name: event.params?.name ?? '' })
    case 'triangulating-relief':
      return td('dialogs.importProject.progress.triangulatingRelief', { name: event.params?.name ?? '' })
    case 'projecting-silhouette':
      return td('dialogs.importProject.progress.projectingSilhouette', { name: event.params?.name ?? '' })
    case 'complete':
      return td('dialogs.importProject.progress.complete')
  }
}

export function projectConversionStatusLabel(
  status: ProjectConversionStatus,
  td: DialogTranslateFn,
): string {
  switch (status) {
    case 'mapped':
      return td('dialogs.importProject.status.mapped')
    case 'omitted':
      return td('dialogs.importProject.status.omitted')
    case 'unsupported':
      return td('dialogs.importProject.status.unsupported')
    case 'conflicting':
      return td('dialogs.importProject.status.conflicting')
  }
}

export function projectConversionCategoryLabel(
  category: ProjectConversionCategoryCode,
  td: DialogTranslateFn,
): string {
  switch (category) {
    case 'stock':
      return td('dialogs.importProject.category.stock')
    case 'vectors':
      return td('dialogs.importProject.category.vectors')
    case 'reliefs':
      return td('dialogs.importProject.category.reliefs')
    case 'toolpaths':
      return td('dialogs.importProject.category.toolpaths')
    case 'tabs':
      return td('dialogs.importProject.category.tabs')
    case 'doubleSided':
      return td('dialogs.importProject.category.doubleSided')
    case 'otherSheets':
      return td('dialogs.importProject.category.otherSheets')
    case 'geometry':
      return td('dialogs.importProject.category.geometry')
  }
}

export function projectConversionFindingMessage(
  finding: ProjectConversionFinding,
  td: DialogTranslateFn,
  languageTag?: string,
): string {
  const p = finding.params ?? {}
  switch (finding.code) {
    case 'stock-imported':
      return td('dialogs.importProject.finding.stockImported', {
        sheetName: p.sheetName ?? '',
        width: p.width ?? '',
        height: p.height ?? '',
        thickness: p.thickness ?? '',
        unit: p.unit ?? '',
      })
    case 'vectors-converted':
      return td('dialogs.importProject.finding.vectorsConverted', { count: p.count ?? 0 })
    case 'reliefs-tessellated':
      return td('dialogs.importProject.finding.reliefsTessellated', {
        count: p.count ?? 0,
        tolerance: p.tolerance ?? '',
        unit: p.unit ?? '',
      })
    case 'relief-tolerance-relaxed':
      return td('dialogs.importProject.finding.reliefToleranceRelaxed', {
        requested: p.requested ?? '',
        applied: p.applied ?? '',
        unit: p.unit ?? '',
        limit: Number(p.limit ?? 2_000_000).toLocaleString(languageTag),
      })
    case 'reliefs-resampled':
      return td('dialogs.importProject.finding.reliefsResampled', {
        step: p.step ?? '',
        unit: p.unit ?? '',
      })
    case 'reliefs-unsupported-model':
      return td('dialogs.importProject.finding.reliefsUnsupportedModel', { count: p.count ?? 0 })
    case 'level-crop-omitted':
      return td('dialogs.importProject.finding.levelCropOmitted')
    case 'toolpaths-skipped':
      return td('dialogs.importProject.finding.toolpathsSkipped', {
        size: formatImportByteSize(Number(p.bytes ?? 0), td),
      })
    case 'tabs-converted':
      return td('dialogs.importProject.finding.tabsConverted', { count: p.count ?? 0 })
    case 'tabs-rotary-unsupported':
      return td('dialogs.importProject.finding.tabsRotaryUnsupported')
    case 'bottom-setup-mapped':
      return td('dialogs.importProject.finding.bottomSetupMapped')
    case 'other-sheets-omitted':
      return td('dialogs.importProject.finding.otherSheetsOmitted', {
        sheetCount: p.sheetCount ?? 0,
        sheetName: p.sheetName ?? '',
      })
    case 'vector-warning':
      return td('dialogs.importProject.finding.vectorWarning', { warning: p.warning ?? '' })
  }
}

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
