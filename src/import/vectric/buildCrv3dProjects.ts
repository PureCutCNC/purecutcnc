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
 * Orchestrates building one canonical PureCutCNC `Project`
 * (`LATEST_PROJECT_VERSION`) from a single sheet of a Vectric `.crv3d` file,
 * alongside a `ProjectConversionReport` listing everything mapped, omitted,
 * unsupported, or requiring review.
 */

import {
  deriveImportedModelArtifacts,
  recommendedSilhouetteZSteps,
} from '../../components/project/importedModelArtifacts'
import {
  computeMeshBounds,
  flipImportedMeshPlanY,
  normalizeImportedMeshForStorage,
  serializeImportedMesh,
  splitMeshByConnectedComponents,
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
} from '../../types/project'
import { convertLength, type Units } from '../../utils/units'
import type {
  ProjectConversionFinding,
  ProjectConversionReport,
} from '../projectImporters'
import { CfbArchive, byteSliceSourceFromBlob } from './cfb'
import {
  parseCrv3dArchive,
  summarizeCrv3dDocument,
  type Crv3dDocumentData,
  type VectricCadSheet,
} from './crv3d'
import { VectricImportError } from './errors'
import { translateSheetVectorsAndTabs } from './vectorsAndTabs'
import { tessellateCrv3dSheetReliefs, type VectricMeshBody } from './vectricImportClient'
import type { VectricProgressEvent } from './vectricProtocol'

export interface Crv3dImportOptions {
  baseProjectName: string
  targetUnits: Units
  sheetUuid: string
  /** Surface tolerance in `targetUnits` (`> 0`). */
  surfaceTolerance: number
  signal?: AbortSignal
  onProgress?: (event: VectricProgressEvent) => void
  /** Test seam for overriding relief tessellation. */
  tessellateSheet?: (
    file: Blob,
    opts: Parameters<typeof tessellateCrv3dSheetReliefs>[1],
  ) => Promise<VectricMeshBody[]>
}

export interface Crv3dImportResult {
  project: Project
  serializedCamj: string
  report: ProjectConversionReport
}

export function serializeProjectAsCamj(project: Project): string {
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
  unitScale: number
  targetUnits: Units
  surfaceToleranceIn: number
  idCounters: { featureSeq: number }
  signal?: AbortSignal
  onProgress?: (event: VectricProgressEvent) => void
  tessellateSheet: (
    file: Blob,
    opts: Parameters<typeof tessellateCrv3dSheetReliefs>[1],
  ) => Promise<VectricMeshBody[]>
}): Promise<{ features: SketchFeature[]; hasBottomModels: boolean }> {
  const {
    file,
    sheet,
    unitScale,
    targetUnits,
    surfaceToleranceIn,
    idCounters,
    signal,
    onProgress,
    tessellateSheet,
  } = params

  const bodies = await tessellateSheet(file, {
    sheetUuid: sheet.sheetUuid,
    sheetOffsetXIn: 0,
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

    // Convert Y-up world coordinates `(xs - x0, ys - y1, z)` into Y-down project coordinates `(X, Y, Z)`
    const flipped = flipImportedMeshPlanY(body.mesh, 'none')
    const normalizedMesh = normalizeImportedMeshForStorage(flipped, unitScale)

    // Bottom-side reliefs live in the flipped Bottom setup frame; apply the exact half-turn
    // (`orientationForFace('bottom', sheet.bottomFlipAxis)`) into canonical stock space.
    if (body.face === 'bottom') {
      const stockW = Math.max(0.001, (sheet.x1 - sheet.x0) * unitScale)
      const stockH = Math.max(0.001, (sheet.y1 - sheet.y0) * unitScale)
      const stockT = Math.max(0.001, sheet.thickness * unitScale)
      const pos = normalizedMesh.positions
      if (sheet.bottomFlipAxis === 'y') {
        for (let k = 0; k < pos.length; k += 3) {
          pos[k] = stockW - pos[k]
          pos[k + 2] = stockT - pos[k + 2]
        }
      } else {
        for (let k = 0; k < pos.length; k += 3) {
          pos[k + 1] = stockH - pos[k + 1]
          pos[k + 2] = stockT - pos[k + 2]
        }
      }
      normalizedMesh.bounds = computeMeshBounds(pos)
    }

    const MAX_RELIEF_ISLANDS = 64
    const rawParts = splitMeshByConnectedComponents(normalizedMesh)
    let parts = rawParts
    if (rawParts.length > 1) {
      let totalArea = 0
      for (const p of rawParts) {
        totalArea += Math.max(0, p.bounds.maxX - p.bounds.minX) * Math.max(0, p.bounds.maxY - p.bounds.minY)
      }
      const minSpeckSpan = convertLength(0.5, 'mm', targetUnits)
      const filtered = rawParts.filter((p) => {
        const dx = p.bounds.maxX - p.bounds.minX
        const dy = p.bounds.maxY - p.bounds.minY
        return !(dx < minSpeckSpan && dy < minSpeckSpan && p.index.length < 90 && dx * dy < 1e-4 * totalArea)
      })
      if (filtered.length > 0) parts = filtered
    }
    if (parts.length > MAX_RELIEF_ISLANDS) {
      parts = [normalizedMesh]
    }

    for (let partIdx = 0; partIdx < parts.length; partIdx += 1) {
      const partMesh = parts[partIdx]
      const partName = parts.length > 1 ? `${body.name} ${partIdx + 1}` : body.name
      const modelHeight = Math.max(0.01, partMesh.bounds.maxZ - partMesh.bounds.minZ)
      const zSteps = recommendedSilhouetteZSteps(modelHeight, targetUnits)

      onProgress?.({
        code: 'projecting-silhouette',
        percent: 75 + Math.round(((i + 1) / bodies.length) * 20),
        params: { name: partName },
      })
      const artifacts = await deriveImportedModelArtifacts(partMesh, {
        silhouetteZSteps: zSteps,
      })
      if (!artifacts) continue

      idCounters.featureSeq += 1
      const featureId = `f${String(idCounters.featureSeq).padStart(4, '0')}`
      const persistedMesh = serializeImportedMesh(partMesh, 'crv3d')

      features.push({
        id: featureId,
        name: partName,
        kind: 'stl',
        folderId: null,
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
  }

  return { features, hasBottomModels }
}

function createSetupsForFaces(
  hasBottomContent: boolean,
  stock: Stock,
  bottomFlipAxis: 'x' | 'y' = 'x',
): {
  setups: MachiningSetup[]
  activeSetupId: string
} {
  const topSetup = defaultTopSetup()
  if (!hasBottomContent) {
    return { setups: [topSetup], activeSetupId: topSetup.id }
  }
  const flipAxis = stock.shape === 'round' ? stock.axis : bottomFlipAxis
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

function buildConversionReport(params: {
  doc: Crv3dDocumentData
  sheet: VectricCadSheet
  sourceName: string
  options: Crv3dImportOptions
  vectorCount: number
  tabCount: number
  reliefFeatureCount: number
  hasBottomContent: boolean
  isRotary: boolean
  vectorWarnings: string[]
}): ProjectConversionReport {
  const {
    doc,
    sheet,
    sourceName,
    options,
    vectorCount,
    tabCount,
    reliefFeatureCount,
    hasBottomContent,
    isRotary,
    vectorWarnings,
  } = params
  const summary = summarizeCrv3dDocument(doc)
  const sheetSummary = summary.sheets.find((s) => s.sheetUuid === sheet.sheetUuid)
  const findings: ProjectConversionFinding[] = []

  const unitScale = options.targetUnits === 'inch' ? 1 : 25.4
  const widthVal = (sheet.x1 - sheet.x0) * unitScale
  const heightVal = (sheet.y1 - sheet.y0) * unitScale
  const thicknessVal = sheet.thickness * unitScale
  const unitSuffix = options.targetUnits === 'inch' ? 'in' : 'mm'

  findings.push({
    status: 'mapped',
    category: 'stock',
    code: 'stock-imported',
    params: {
      sheetName: sheet.name,
      width: widthVal.toFixed(options.targetUnits === 'inch' ? 2 : 1),
      height: heightVal.toFixed(options.targetUnits === 'inch' ? 2 : 1),
      thickness: thicknessVal.toFixed(options.targetUnits === 'inch' ? 3 : 1),
      unit: unitSuffix,
    },
  })

  if (vectorCount > 0) {
    findings.push({
      status: 'mapped',
      category: 'vectors',
      code: 'vectors-converted',
      params: { count: vectorCount },
    })
  }

  if (reliefFeatureCount > 0) {
    findings.push({
      status: 'mapped',
      category: 'reliefs',
      code: 'reliefs-tessellated',
      params: {
        count: reliefFeatureCount,
        tolerance: options.surfaceTolerance,
        unit: unitSuffix,
      },
    })
  }

  if (doc.skippedToolpathBytes > 0) {
    findings.push({
      status: 'unsupported',
      category: 'toolpaths',
      code: 'toolpaths-skipped',
      params: { bytes: doc.skippedToolpathBytes },
    })
  }

  if (tabCount > 0) {
    findings.push({
      status: 'conflicting',
      category: 'tabs',
      code: 'tabs-converted',
      params: { count: tabCount },
    })
  } else if (isRotary && (sheetSummary?.tabCount ?? 0) > 0) {
    findings.push({
      status: 'unsupported',
      category: 'tabs',
      code: 'tabs-rotary-unsupported',
    })
  }

  if (hasBottomContent) {
    findings.push({
      status: 'conflicting',
      category: 'doubleSided',
      code: 'bottom-setup-mapped',
    })
  }

  if (doc.sheets.length > 1) {
    findings.push({
      status: 'omitted',
      category: 'otherSheets',
      code: 'other-sheets-omitted',
      params: { sheetCount: doc.sheets.length, sheetName: sheet.name },
    })
  }

  for (const warning of vectorWarnings) {
    findings.push({
      status: 'conflicting',
      category: 'geometry',
      code: 'vector-warning',
      params: { warning },
    })
  }

  return {
    format: 'Vectric Aspire (.crv3d)',
    sourceName,
    sheetName: sheet.name,
    findings,
  }
}

/**
 * Execute a single-sheet `.crv3d` project import and return the new unsaved
 * `Project`, its serialized `.camj` JSON, and an explicit `ProjectConversionReport`.
 */
export async function importCrv3dSheetProject(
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

  options.onProgress?.({ code: 'reading-archive', percent: 5 })
  const cfb = await CfbArchive.open(byteSliceSourceFromBlob(file))
  const doc = await parseCrv3dArchive(cfb)

  const sheet = doc.sheets.find((s) => s.sheetUuid === options.sheetUuid)
  if (!sheet) {
    throw new VectricImportError({
      code: 'no-geometry',
      detail: 'Select a valid sheet to import.',
    })
  }

  const projectName = doc.sheets.length > 1
    ? `${options.baseProjectName} - ${sheet.name}`
    : options.baseProjectName

  const stock = buildStockForSingleSheet(sheet, options.targetUnits, unitScale)
  const origin = computeSheetMachineOrigin(sheet, stock, unitScale)
  const isRotary = stock.shape === 'round'

  const idCounters = { folderSeq: 0, featureSeq: 0, tabSeq: 0 }
  const vecResult = translateSheetVectorsAndTabs({
    doc,
    sheet,
    placement: {
      sheetX0In: sheet.x0,
      sheetX1In: sheet.x1,
      sheetY0In: sheet.y0,
      sheetY1In: sheet.y1,
      bottomFlipAxis: sheet.bottomFlipAxis,
      sheetOffsetXIn: 0,
      unitScale,
      targetUnits: options.targetUnits,
      stockThickness: stock.thickness,
    },
    geometryMode: 'auto',
    importTabs: !isRotary,
    folderPrefix: null,
    idCounters,
  })

  const folders: FeatureFolder[] = [...vecResult.folders]
  const features: SketchFeature[] = [...vecResult.features]
  let hasBottomContent = vecResult.hasBottomContent
  let reliefFeatureCount = 0

  const reliefRes = await materializeReliefFeaturesForSheet({
    file,
    sheet,
    unitScale,
    targetUnits: options.targetUnits,
    surfaceToleranceIn,
    idCounters,
    signal: options.signal,
    onProgress: options.onProgress,
    tessellateSheet,
  })
  reliefFeatureCount = reliefRes.features.length
  // Place 3D models at the front so `isFirstFeatureValid` is satisfied even when Subtracts follow
  features.unshift(...reliefRes.features)
  if (reliefRes.hasBottomModels) hasBottomContent = true

  const starter = newProject(projectName)
  const { setups, activeSetupId } = createSetupsForFaces(
    hasBottomContent && !isRotary,
    stock,
    sheet.bottomFlipAxis,
  )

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

  const project = normalizeProject(rawInput)
  const serializedCamj = serializeProjectAsCamj(project)
  const report = buildConversionReport({
    doc,
    sheet,
    sourceName: options.baseProjectName,
    options,
    vectorCount: vecResult.features.length,
    tabCount: vecResult.tabs.length,
    reliefFeatureCount,
    hasBottomContent: hasBottomContent && !isRotary,
    isRotary,
    vectorWarnings: vecResult.warnings,
  })

  options.onProgress?.({ code: 'complete', percent: 100 })
  return { project, serializedCamj, report }
}
