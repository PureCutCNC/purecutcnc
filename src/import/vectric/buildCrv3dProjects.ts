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
 * Orchestrates building canonical PureCutCNC `Project`s (`LATEST_PROJECT_VERSION`)
 * from a Vectric `.crv3d` file in either:
 *  - **One Project per Sheet** mode (single sheet directly into `ProjectStore`, or
 *    `N > 1` sheets opening the primary sheet while serializing all `N` sheets as
 *    standalone `.camj` files one sheet at a time to bound peak RAM)
 *  - **Combine Selected Sheets Side-by-Side on One Stock** mode (checked sheets
 *    arranged along `+X` separated by `gutter` on a unified `BlockStock`)
 */

import {
  deriveImportedModelArtifacts,
  recommendedSilhouetteZSteps,
} from '../../components/project/importedModelArtifacts'
import {
  flipImportedMeshPlanY,
  normalizeImportedMeshForStorage,
  serializeImportedMesh,
} from '../../engine/importedMesh'
import { orientationForFace } from '../../engine/setupOrientation'
import { pruneUnusedModelAssets } from '../../store/helpers/modelAssets'
import { normalizeProject, type ProjectFormatInput } from '../../store/helpers/projectFormat'
import {
  LATEST_PROJECT_VERSION,
  defaultGrid,
  defaultOrigin,
  defaultStock,
  defaultTopSetup,
  newProject,
  normalizeRoundStock,
  rectProfile,
  type FeatureFolder,
  type MachiningSetup,
  type MachineOrigin,
  type Project,
  type SketchFeature,
  type Stock,
  type Tab,
} from '../../types/project'
import { convertLength, type Units } from '../../utils/units'
import type { ImportGeometryMode } from '../types'
import { CfbArchive, byteSliceSourceFromBlob } from './cfb'
import type { ReliefImportMode } from './compositor'
import { parseCrv3dArchive, type Crv3dDocumentData, type VectricCadSheet } from './crv3d'
import { VectricImportError } from './errors'
import { translateSheetVectorsAndTabs } from './vectorsAndTabs'
import { tessellateCrv3dSheetReliefs, type VectricMeshBody } from './vectricImportClient'

export type MultiSheetImportMode = 'per-sheet' | 'side-by-side'

export interface Crv3dImportOptions {
  baseProjectName: string
  targetUnits: Units
  selectedSheetUuids: string[]
  multiSheetMode: MultiSheetImportMode
  /** Sheet UUID to open in the live editor when `multiSheetMode === 'per-sheet'` and `> 1` sheets are selected. */
  primarySheetUuid?: string
  /** Spacing between sheets in `targetUnits` when `multiSheetMode === 'side-by-side'`. */
  sheetGutter: number
  /** Sheet UUID whose thickness sets the combined stock thickness in `'side-by-side'` mode. */
  referenceThicknessSheetUuid?: string
  reliefMode: ReliefImportMode
  include3dReliefs: boolean
  geometryMode: ImportGeometryMode
  importTabs: boolean
  /** Surface tolerance in `targetUnits` (`> 0`). */
  surfaceTolerance: number
  /** Explicit silhouette Z steps (`8..512`) or `null` for automatic height-scaled resolution. */
  silhouetteZSteps: number | null
  signal?: AbortSignal
  onProgress?: (stage: string, percent: number) => void
  /** Test seam for overriding relief tessellation. */
  tessellateSheet?: (
    file: Blob,
    opts: Parameters<typeof tessellateCrv3dSheetReliefs>[1],
  ) => Promise<VectricMeshBody[]>
}

export interface BatchExportedCamjFile {
  sheetUuid: string
  sheetName: string
  fileName: string
  content: string
}

export interface Crv3dImportResult {
  primaryProject: Project
  batchFiles: BatchExportedCamjFile[]
  warnings: string[]
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[\\/:*?"<>|\0]+/g, '-').replace(/\s+/g, ' ').trim() || 'Sheet'
}

function serializeProjectAsCamj(project: Project): string {
  const { nests: _nests, ...clean } = pruneUnusedModelAssets(project)
  void _nests
  return JSON.stringify(
    {
      ...clean,
      version: LATEST_PROJECT_VERSION,
      meta: { ...clean.meta, modified: new Date().toISOString() },
    },
    null,
    2,
  )
}

function computeSheetMachineOrigin(
  sheet: VectricCadSheet,
  stock: Stock,
  unitScale: number,
): MachineOrigin {
  const height = Math.max(0.001, (sheet.y1 - sheet.y0) * unitScale)

  // Vectric XY datum `(0, 0)` mapped into PureCutCNC sheet coordinates:
  const ox = (0 - sheet.x0) * unitScale
  const oy = (sheet.y1 - 0) * unitScale

  // Keep origin inside reasonable proximity; avoid `(0, 0)` + `'Origin'` legacy migration trigger (`projectFormat.ts`)
  const clampedX = Number.isFinite(ox) ? ox : 0
  const clampedY = Number.isFinite(oy) ? oy : height
  const isTopLeftCorner = Math.abs(clampedX) < 1e-9 && Math.abs(clampedY) < 1e-9

  if (Math.abs(clampedX) < 1e-9 && Math.abs(clampedY - height) < 1e-9) {
    return defaultOrigin(stock)
  }

  return {
    name: isTopLeftCorner ? 'Sheet Datum' : 'Origin',
    x: clampedX,
    y: clampedY,
    z: stock.thickness,
    visible: true,
  }
}

function buildStockForSingleSheet(sheet: VectricCadSheet, targetUnits: Units, unitScale: number): Stock {
  const width = Math.max(convertLength(1, 'mm', targetUnits), (sheet.x1 - sheet.x0) * unitScale)
  const height = Math.max(convertLength(1, 'mm', targetUnits), (sheet.y1 - sheet.y0) * unitScale)
  const thickness = Math.max(convertLength(0.5, 'mm', targetUnits), sheet.thickness * unitScale)
  const baseStock = defaultStock(width, height, thickness, targetUnits)

  if (sheet.rotary?.isRotary) {
    const diameter = Math.max(convertLength(1, 'mm', targetUnits), sheet.rotary.diameter * unitScale)
    const length = Math.max(convertLength(1, 'mm', targetUnits), sheet.rotary.length * unitScale)
    const axis = sheet.rotary.axis
    const w = axis === 'x' ? length : diameter
    const h = axis === 'x' ? diameter : length
    return normalizeRoundStock({
      shape: 'round',
      axis,
      material: baseStock.material,
      color: baseStock.color,
      visible: true,
      thickness: diameter,
      origin: { x: 0, y: 0 },
      profile: rectProfile(0, 0, w, h),
    })
  }

  return {
    material: baseStock.material,
    color: baseStock.color,
    visible: true,
    thickness,
    origin: { x: 0, y: 0 },
    profile: rectProfile(0, 0, width, height),
  }
}

async function materializeReliefFeaturesForSheet(params: {
  file: Blob
  sheet: VectricCadSheet
  sheetOffsetXIn: number
  unitScale: number
  targetUnits: Units
  reliefMode: ReliefImportMode
  surfaceToleranceIn: number
  silhouetteZSteps: number | null
  folderId: string | null
  idCounters: { featureSeq: number }
  signal?: AbortSignal
  onProgress?: (stage: string, pct: number) => void
  tessellateSheet: (
    file: Blob,
    opts: Parameters<typeof tessellateCrv3dSheetReliefs>[1],
  ) => Promise<VectricMeshBody[]>
}): Promise<{ features: SketchFeature[]; hasBottomModels: boolean }> {
  const {
    file,
    sheet,
    sheetOffsetXIn,
    unitScale,
    targetUnits,
    reliefMode,
    surfaceToleranceIn,
    silhouetteZSteps,
    folderId,
    idCounters,
    signal,
    onProgress,
    tessellateSheet,
  } = params

  const bodies = await tessellateSheet(file, {
    sheetUuid: sheet.sheetUuid,
    sheetOffsetXIn,
    mode: reliefMode,
    surfaceToleranceIn,
    signal,
    onProgress,
  })
  if (bodies.length === 0) return { features: [], hasBottomModels: false }

  const features: SketchFeature[] = []
  let hasBottomModels = false

  for (let i = 0; i < bodies.length; i += 1) {
    signal?.throwIfAborted()
    const body = bodies[i]
    if (body.face === 'bottom') hasBottomModels = true

    // Convert Y-up world coordinates `(xs - x0 + offset, ys - y1, z)` into Y-down project coordinates `(X, Y, Z)`
    const flipped = flipImportedMeshPlanY(body.mesh, 'none')
    const normalizedMesh = normalizeImportedMeshForStorage(flipped, unitScale)
    const modelHeight = Math.max(0.01, normalizedMesh.bounds.maxZ - normalizedMesh.bounds.minZ)
    const zSteps = silhouetteZSteps ?? recommendedSilhouetteZSteps(modelHeight, targetUnits)

    onProgress?.(`Projecting silhouette for ${body.name}`, 75 + Math.round(((i + 1) / bodies.length) * 20))
    const artifacts = await deriveImportedModelArtifacts(normalizedMesh, {
      silhouetteZSteps: zSteps,
    })
    if (!artifacts) continue

    idCounters.featureSeq += 1
    const featureId = `f${String(idCounters.featureSeq).padStart(4, '0')}`
    const persistedMesh = serializeImportedMesh(normalizedMesh, 'crv3d')

    features.push({
      id: featureId,
      name: body.name,
      kind: 'stl',
      folderId,
      authoringFace: body.face,
      stl: {
        format: 'crv3d',
        mesh: persistedMesh,
        scale: 1,
        axisSwap: 'none',
        silhouettePaths: artifacts.silhouettePaths,
        topViewDataUrl: artifacts.topViewDataUrl,
      },
      sketch: {
        profile: artifacts.profile,
        origin: { x: 0, y: 0 },
        orientationAngle: 0,
        dimensions: [],
        constraints: [],
      },
      operation: 'model',
      z_top: artifacts.meshZTop,
      z_bottom: artifacts.meshZBottom,
      visible: true,
      locked: false,
    })
  }

  return { features, hasBottomModels }
}

function createSetupsForFaces(hasBottomContent: boolean, stock: Stock): {
  setups: MachiningSetup[]
  activeSetupId: string
} {
  const topSetup = defaultTopSetup()
  if (!hasBottomContent) {
    return { setups: [topSetup], activeSetupId: topSetup.id }
  }
  const flipAxis = stock.shape === 'round' ? stock.axis : 'x'
  const bottomSetup: MachiningSetup = {
    id: 'su0002',
    name: 'Bottom',
    orientation: orientationForFace('bottom', flipAxis),
    indexing: 'manual',
    registration: [],
    notes: '',
    operationIds: [],
  }
  return {
    setups: [topSetup, bottomSetup],
    activeSetupId: topSetup.id,
  }
}

async function buildSingleSheetProject(params: {
  file: Blob
  doc: Crv3dDocumentData
  sheet: VectricCadSheet
  projectName: string
  options: Crv3dImportOptions
  surfaceToleranceIn: number
  unitScale: number
  tessellateSheet: (
    file: Blob,
    opts: Parameters<typeof tessellateCrv3dSheetReliefs>[1],
  ) => Promise<VectricMeshBody[]>
  onProgress?: (stage: string, pct: number) => void
}): Promise<{ project: Project; warnings: string[] }> {
  const { file, doc, sheet, projectName, options, surfaceToleranceIn, unitScale, tessellateSheet, onProgress } = params
  const stock = buildStockForSingleSheet(sheet, options.targetUnits, unitScale)
  const origin = computeSheetMachineOrigin(sheet, stock, unitScale)

  const idCounters = { folderSeq: 0, featureSeq: 0, tabSeq: 0 }
  const vecResult = translateSheetVectorsAndTabs({
    doc,
    sheet,
    placement: {
      sheetX0In: sheet.x0,
      sheetY1In: sheet.y1,
      sheetOffsetXIn: 0,
      unitScale,
      targetUnits: options.targetUnits,
      stockThickness: stock.thickness,
    },
    geometryMode: options.geometryMode,
    importTabs: options.importTabs && stock.shape !== 'round',
    folderPrefix: null,
    idCounters,
  })

  const folders: FeatureFolder[] = [...vecResult.folders]
  const features: SketchFeature[] = [...vecResult.features]
  let hasBottomContent = vecResult.hasBottomContent

  if (options.include3dReliefs) {
    let modelFolderId: string | null = null
    if (options.reliefMode === 'separate') {
      idCounters.folderSeq += 1
      modelFolderId = `fd${String(idCounters.folderSeq).padStart(4, '0')}`
      folders.unshift({
        id: modelFolderId,
        name: '3D Relief Components',
        section: 'features',
        collapsed: false,
        grouped: false,
      })
    }

    const reliefRes = await materializeReliefFeaturesForSheet({
      file,
      sheet,
      sheetOffsetXIn: 0,
      unitScale,
      targetUnits: options.targetUnits,
      reliefMode: options.reliefMode,
      surfaceToleranceIn,
      silhouetteZSteps: options.silhouetteZSteps,
      folderId: modelFolderId,
      idCounters,
      signal: options.signal,
      onProgress,
      tessellateSheet,
    })

    if (reliefRes.features.length === 0 && modelFolderId) {
      const idx = folders.findIndex((f) => f.id === modelFolderId)
      if (idx >= 0) folders.splice(idx, 1)
    }
    // Place 3D models at the front so `isFirstFeatureValid` is satisfied even when Subtracts follow
    features.unshift(...reliefRes.features)
    if (reliefRes.hasBottomModels) hasBottomContent = true
  }

  const starter = newProject(projectName)
  const isRotary = stock.shape === 'round'
  const { setups, activeSetupId } = createSetupsForFaces(hasBottomContent && !isRotary, stock)

  const rawInput: ProjectFormatInput = {
    ...starter,
    version: '2.1', // Allow `normalizeProject` to canonicalize `SketchFeature` rows into `3.3` definitions + instances
    meta: {
      ...starter.meta,
      name: projectName,
      units: options.targetUnits,
      projectType: isRotary ? 'rotary' : 'milling',
    },
    grid: defaultGrid(options.targetUnits),
    stock,
    origin,
    setups,
    activeSetupId,
    featureFolders: folders,
    features,
    tabs: vecResult.tabs,
    operations: [],
  }

  const normalized = normalizeProject(rawInput)
  return { project: normalized, warnings: vecResult.warnings }
}

/**
 * Execute a full `.crv3d` project import according to user-selected options in
 * `VectricProjectImportDialog`.
 */
export async function importCrv3dProjects(
  file: Blob,
  options: Crv3dImportOptions,
): Promise<Crv3dImportResult> {
  if (!Number.isFinite(options.surfaceTolerance) || options.surfaceTolerance <= 0) {
    throw new VectricImportError({ code: 'invalid-tolerance' })
  }

  const unitScale = options.targetUnits === 'inch' ? 1 : 25.4
  const surfaceToleranceIn = options.targetUnits === 'inch'
    ? options.surfaceTolerance
    : options.surfaceTolerance / 25.4

  const tessellateSheet = options.tessellateSheet ?? tessellateCrv3dSheetReliefs

  options.onProgress?.('Reading Vectric project archive', 5)
  const cfb = await CfbArchive.open(byteSliceSourceFromBlob(file))
  const doc = await parseCrv3dArchive(cfb)

  const selectedSheets = doc.sheets.filter((s) => options.selectedSheetUuids.includes(s.sheetUuid))
  if (selectedSheets.length === 0) {
    throw new VectricImportError({
      code: 'no-geometry',
      detail: 'Select at least one sheet to import.',
    })
  }

  // Mode 1: One Project per Sheet (Recommended Default)
  if (options.multiSheetMode === 'per-sheet' || selectedSheets.length === 1) {
    if (selectedSheets.length === 1) {
      const onlySheet = selectedSheets[0]
      const projectName = doc.sheets.length > 1
        ? `${options.baseProjectName} - ${onlySheet.name}`
        : options.baseProjectName
      const { project, warnings } = await buildSingleSheetProject({
        file,
        doc,
        sheet: onlySheet,
        projectName,
        options,
        surfaceToleranceIn,
        unitScale,
        tessellateSheet,
        onProgress: options.onProgress,
      })
      options.onProgress?.('Import complete', 100)
      return { primaryProject: project, batchFiles: [], warnings }
    }

    // Multiple sheets selected in One Project per Sheet mode:
    // Build & serialize one sheet at a time so peak RAM never holds N meshes at once!
    const primaryUuid = selectedSheets.some((s) => s.sheetUuid === options.primarySheetUuid)
      ? options.primarySheetUuid!
      : selectedSheets[0].sheetUuid

    let primaryProject: Project | null = null
    const batchFiles: BatchExportedCamjFile[] = []
    const allWarnings: string[] = []

    for (let i = 0; i < selectedSheets.length; i += 1) {
      options.signal?.throwIfAborted()
      const sheet = selectedSheets[i]
      const sliceStart = Math.round((i / selectedSheets.length) * 95)
      const sliceSpan = Math.max(5, Math.round(95 / selectedSheets.length))
      const projectName = `${options.baseProjectName} - ${sheet.name}`

      const { project, warnings } = await buildSingleSheetProject({
        file,
        doc,
        sheet,
        projectName,
        options,
        surfaceToleranceIn,
        unitScale,
        tessellateSheet,
        onProgress: (stage, pct) => {
          options.onProgress?.(
            `[${i + 1}/${selectedSheets.length}] ${stage}`,
            Math.min(98, sliceStart + Math.round((pct / 100) * sliceSpan)),
          )
        },
      })
      allWarnings.push(...warnings)

      const serialized = serializeProjectAsCamj(project)
      batchFiles.push({
        sheetUuid: sheet.sheetUuid,
        sheetName: sheet.name,
        fileName: `${sanitizeFileSegment(options.baseProjectName)} - ${sanitizeFileSegment(sheet.name)}.camj`,
        content: serialized,
      })

      if (sheet.sheetUuid === primaryUuid) {
        primaryProject = project
      }
    }

    options.onProgress?.('Import complete', 100)
    return {
      primaryProject: primaryProject!,
      batchFiles,
      warnings: allWarnings,
    }
  }

  // Mode 2: Combine Selected Sheets Side-by-Side on One Stock (`+X` gutter)
  const gutterIn = Math.max(0, options.targetUnits === 'inch' ? options.sheetGutter : options.sheetGutter / 25.4)
  const refSheet = selectedSheets.find((s) => s.sheetUuid === options.referenceThicknessSheetUuid) ?? selectedSheets[0]
  const combinedThickness = Math.max(
    convertLength(0.5, 'mm', options.targetUnits),
    refSheet.thickness * unitScale,
  )

  let cursorXIn = 0
  let maxHeightIn = 0
  const offsetsInBySheet = new Map<string, number>()

  selectedSheets.forEach((sheet, idx) => {
    offsetsInBySheet.set(sheet.sheetUuid, cursorXIn)
    const wIn = Math.max(0.001, sheet.x1 - sheet.x0)
    const hIn = Math.max(0.001, sheet.y1 - sheet.y0)
    cursorXIn += wIn + (idx < selectedSheets.length - 1 ? gutterIn : 0)
    if (hIn > maxHeightIn) maxHeightIn = hIn
  })

  const totalWidth = Math.max(convertLength(1, 'mm', options.targetUnits), cursorXIn * unitScale)
  const totalHeight = Math.max(convertLength(1, 'mm', options.targetUnits), maxHeightIn * unitScale)
  const baseStock = defaultStock(totalWidth, totalHeight, combinedThickness, options.targetUnits)
  const combinedStock: Stock = {
    material: baseStock.material,
    color: baseStock.color,
    visible: true,
    thickness: combinedThickness,
    origin: { x: 0, y: 0 },
    profile: rectProfile(0, 0, totalWidth, totalHeight),
  }

  const idCounters = { folderSeq: 0, featureSeq: 0, tabSeq: 0 }
  const folders: FeatureFolder[] = []
  const reliefFeatures: SketchFeature[] = []
  const vectorFeatures: SketchFeature[] = []
  const tabs: Tab[] = []
  const warnings: string[] = []
  let hasBottomContent = false

  for (let i = 0; i < selectedSheets.length; i += 1) {
    options.signal?.throwIfAborted()
    const sheet = selectedSheets[i]
    const offsetXIn = offsetsInBySheet.get(sheet.sheetUuid) ?? 0

    const vecResult = translateSheetVectorsAndTabs({
      doc,
      sheet,
      placement: {
        sheetX0In: sheet.x0,
        sheetY1In: sheet.y1,
        sheetOffsetXIn: offsetXIn,
        unitScale,
        targetUnits: options.targetUnits,
        stockThickness: combinedThickness,
      },
      geometryMode: options.geometryMode,
      importTabs: options.importTabs,
      folderPrefix: sheet.name,
      idCounters,
    })

    folders.push(...vecResult.folders)
    vectorFeatures.push(...vecResult.features)
    tabs.push(...vecResult.tabs)
    warnings.push(...vecResult.warnings)
    if (vecResult.hasBottomContent) hasBottomContent = true

    if (options.include3dReliefs) {
      idCounters.folderSeq += 1
      const sheetModelFolderId = `fd${String(idCounters.folderSeq).padStart(4, '0')}`
      const sheetModelFolder: FeatureFolder = {
        id: sheetModelFolderId,
        name: `${sheet.name} / 3D Reliefs`,
        section: 'features',
        collapsed: false,
        grouped: false,
      }

      const reliefRes = await materializeReliefFeaturesForSheet({
        file,
        sheet,
        sheetOffsetXIn: offsetXIn,
        unitScale,
        targetUnits: options.targetUnits,
        reliefMode: options.reliefMode,
        surfaceToleranceIn,
        silhouetteZSteps: options.silhouetteZSteps,
        folderId: sheetModelFolderId,
        idCounters,
        signal: options.signal,
        onProgress: (stage, pct) => {
          const base = Math.round((i / selectedSheets.length) * 90)
          const span = Math.round(90 / selectedSheets.length)
          options.onProgress?.(`[${sheet.name}] ${stage}`, base + Math.round((pct / 100) * span))
        },
        tessellateSheet,
      })

      if (reliefRes.features.length > 0) {
        folders.unshift(sheetModelFolder)
        reliefFeatures.push(...reliefRes.features)
      }
      if (reliefRes.hasBottomModels) hasBottomContent = true
    }
  }

  const starter = newProject(options.baseProjectName)
  const { setups, activeSetupId } = createSetupsForFaces(hasBottomContent, combinedStock)

  const rawInput: ProjectFormatInput = {
    ...starter,
    version: '2.1',
    meta: {
      ...starter.meta,
      name: options.baseProjectName,
      units: options.targetUnits,
      projectType: 'milling',
    },
    grid: defaultGrid(options.targetUnits),
    stock: combinedStock,
    origin: defaultOrigin(combinedStock),
    setups,
    activeSetupId,
    featureFolders: folders,
    features: [...reliefFeatures, ...vectorFeatures],
    tabs,
    operations: [],
  }

  const primaryProject = normalizeProject(rawInput)
  options.onProgress?.('Import complete', 100)
  return {
    primaryProject,
    batchFiles: [],
    warnings,
  }
}
