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

import type { FeatureOperation, SketchProfile } from '../types/project'
import type { Units } from '../utils/units'

export type ImportSourceType = 'svg' | 'dxf' | 'stl' | 'obj' | 'step' | '3dclip' | 'camj' | 'image'

/** Accepted file extensions; `stp` is the other spelling of `step`. Pictures are read as height images. */
export const SUPPORTED_IMPORT_EXTENSIONS = ['svg', 'dxf', 'stl', 'obj', 'step', 'stp', '3dclip', 'camj', 'png', 'jpg', 'jpeg'] as const

export type ImportExtension = typeof SUPPORTED_IMPORT_EXTENSIONS[number]

/** The file types a user can narrow the picker to (issue #1513). Labels are format names, not translated. */
export const IMPORT_FILE_TYPES: readonly { label: string; extensions: readonly ImportExtension[] }[] = [
  { label: 'SVG', extensions: ['svg'] },
  { label: 'DXF', extensions: ['dxf'] },
  { label: 'STL', extensions: ['stl'] },
  { label: 'OBJ', extensions: ['obj'] },
  { label: 'STEP', extensions: ['step', 'stp'] },
  { label: '.3dClip', extensions: ['3dclip'] },
  { label: '.camj', extensions: ['camj'] },
  { label: 'PNG', extensions: ['png'] },
  { label: 'JPG', extensions: ['jpg', 'jpeg'] },
]

/** Extensions the picker shows for the ticked types; none ticked means every supported one. */
export function importPickerExtensions(tickedLabels: readonly string[]): readonly ImportExtension[] {
  if (tickedLabels.length === 0) return SUPPORTED_IMPORT_EXTENSIONS
  return IMPORT_FILE_TYPES.filter((type) => tickedLabels.includes(type.label)).flatMap((type) => type.extensions)
}

/** A file input's `accept` for these extensions. */
export function importAccept(extensions: readonly ImportExtension[]): string {
  return '.' + extensions.join(',.')
}

/** Geometry import mode — how the importer assigns feature roles. */
export type ImportGeometryMode = 'auto' | 'paths' | 'solid-regions'

export interface ImportedShape {
  name: string
  sourceType: ImportSourceType
  layerName: string | null
  profile: SketchProfile
  /** SVG paint intent: element has visible fill (including inherited). */
  hasFill?: boolean
  /** SVG paint intent: element has visible stroke (including inherited). */
  hasStroke?: boolean
}

/** A shape with its resolved feature role after classification. */
export interface ClassifiedShape {
  name: string
  sourceType: ImportSourceType
  layerName: string | null
  profile: SketchProfile
  operation: FeatureOperation
  /** Index in the original source array (stable ordering reference). */
  sourceIndex: number
}

/** Pre-import analysis summary for the dialog. */
export interface ClassificationResult {
  totalImportable: number
  openLineCount: number
  closedLineCount: number
  addCount: number
  subtractCount: number
  warnings: string[]
}

export interface ImportInspection {
  detectedUnits: Units | null
  sourceUnitScale: number
  unitsReliable: boolean
  summary: string
  warnings: string[]
  /** Layer names present in the file, sorted. Empty for formats without layers (SVG). */
  layers: string[]
}

export interface ImportParseResult {
  shapes: ImportedShape[]
  warnings: string[]
}

export interface ImportContext {
  fileName: string
  targetUnits: Units
  sourceUnits?: Units
  sourceUnitScale?: number
  joinTolerance?: number
  allowCrossLayerJoins?: boolean
  /**
   * When set, only shapes whose layerName is in this list are imported.
   * Shapes with a null layerName are always included regardless of this filter.
   */
  layerFilter?: string[] | null
}

export function detectImportSourceType(fileName: string): ImportSourceType | null {
  const lowerName = fileName.toLowerCase()
  for (const ext of SUPPORTED_IMPORT_EXTENSIONS) {
    if (!lowerName.endsWith('.' + ext)) continue
    if (ext === 'stp') return 'step'
    if (ext === 'png' || ext === 'jpg' || ext === 'jpeg') return 'image'
    return ext
  }
  return null
}
