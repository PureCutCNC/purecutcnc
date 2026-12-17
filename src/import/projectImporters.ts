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

/**
 * Minimal contract for external project format importers (`Import Project…`).
 * Each adapter detects its files and converts one project/sheet into a new
 * unsaved PureCutCNC `Project` alongside an explicit `ProjectConversionReport`
 * listing everything that could not be carried over identically.
 */

export type ProjectConversionStatus = 'mapped' | 'omitted' | 'unsupported' | 'conflicting'

export type ProjectConversionCategoryCode =
  | 'stock'
  | 'vectors'
  | 'reliefs'
  | 'toolpaths'
  | 'tabs'
  | 'doubleSided'
  | 'otherSheets'
  | 'geometry'

export type ProjectConversionFindingCode =
  | 'stock-imported'
  | 'vectors-converted'
  | 'reliefs-tessellated'
  | 'relief-tolerance-relaxed'
  | 'reliefs-resampled'
  | 'reliefs-unsupported-model'
  | 'level-crop-omitted'
  | 'toolpaths-skipped'
  | 'tabs-converted'
  | 'tabs-rotary-unsupported'
  | 'bottom-setup-mapped'
  | 'other-sheets-omitted'
  | 'vector-warning'

export interface ProjectConversionFinding {
  status: ProjectConversionStatus
  category: ProjectConversionCategoryCode
  code: ProjectConversionFindingCode
  params?: Record<string, string | number>
}

export interface ProjectConversionReport {
  format: string
  sourceName: string
  sheetName: string
  findings: ProjectConversionFinding[]
}

export interface ProjectImportAdapter {
  id: 'crv3d'
  label: string
  extensions: readonly string[]
  accept: string
  matchesFile: (fileName: string) => boolean
}

export const PROJECT_IMPORT_ADAPTERS: readonly ProjectImportAdapter[] = [
  {
    id: 'crv3d',
    label: 'Vectric (.crv3d, .crv)',
    extensions: ['crv3d', 'crv'],
    accept: '.crv3d,.crv',
    matchesFile: (fileName: string) => /\.crv(?:3d)?$/i.test(fileName.trim()),
  },
]

export const PROJECT_IMPORT_ACCEPT = PROJECT_IMPORT_ADAPTERS.map((a) => a.accept).join(',')

export function detectProjectImportAdapter(fileName: string): ProjectImportAdapter | null {
  for (const adapter of PROJECT_IMPORT_ADAPTERS) {
    if (adapter.matchesFile(fileName)) return adapter
  }
  return null
}
