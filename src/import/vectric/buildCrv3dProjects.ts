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
  primePersistedMeshCaches,
  serializeImportedMesh,
  splitMeshByConnectedComponents,
  type ImportedTriangleMesh,
  type TriangleMeshChunkBuffer,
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
  polygonProfile,
  rectProfile,
  type FeatureFolder,
  type MachiningSetup,
  type MachineOrigin,
  type PersistedImportedMesh,
  type Point,
  type Project,
  type SketchFeature,
  type Stock,
} from '../../types/project'
import { convertLength, type Units } from '../../utils/units'
import { MAX_STEP_TRIANGLES } from '../stepImportClient'
import type {
  ProjectConversionFinding,
  ProjectConversionReport,
} from '../projectImporters'
import { CfbArchive, byteSliceSourceFromBlob } from './cfb'
import { isSupportedReliefPoolClass } from './compositor'
import {
  parseCrv3dArchive,
  summarizeCrv3dDocument,
  type Crv3dDocumentData,
  type VectricCadSheet,
  type VectricSceneNode,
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
  /** Optional composited grid cell budget override (defaults to 16M). */
  maxCompositeCells?: number
  signal?: AbortSignal
  onProgress?: (event: VectricProgressEvent) => void
  /** Test seam for overriding relief tessellation. */
  tessellateSheet?: (
    file: Blob,
    opts: Parameters<typeof tessellateCrv3dSheetReliefs>[1],
  ) => Promise<VectricMeshBody[]>
}

export interface PrimedCrv3dMeshAsset {
  asset: PersistedImportedMesh
  mesh: ImportedTriangleMesh
  chunks?: TriangleMeshChunkBuffer[]
}

export interface Crv3dImportResult {
  project: Project
  report: ProjectConversionReport
  primedAssets: PrimedCrv3dMeshAsset[]
}

export function primeCrv3dImportCaches(result: Crv3dImportResult): void {
  for (const entry of result.primedAssets) {
    primePersistedMeshCaches(entry.asset, entry.mesh, entry.chunks)
  }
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

function topViewRgbaToDataUrl(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  flipHorizontal: boolean,
  flipVertical: boolean,
): string | undefined {
  if (typeof document === 'undefined' || width <= 0 || height <= 0) return undefined
  try {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    const imageData = ctx.createImageData(width, height)
    if (!flipHorizontal && !flipVertical) {
      imageData.data.set(rgba)
    } else {
      const dst = imageData.data
      for (let py = 0; py < height; py += 1) {
        const sy = flipVertical ? height - 1 - py : py
        const srcRow = sy * width
        const dstRow = py * width
        for (let px = 0; px < width; px += 1) {
          const sx = flipHorizontal ? width - 1 - px : px
          const si = (srcRow + sx) * 4
          const di = (dstRow + px) * 4
          dst[di] = rgba[si]
          dst[di + 1] = rgba[si + 1]
          dst[di + 2] = rgba[si + 2]
          dst[di + 3] = rgba[si + 3]
        }
      }
    }
    ctx.putImageData(imageData, 0, 0)
    return canvas.toDataURL('image/png')
  } catch {
    return undefined
  }
}

async function materializeReliefFeaturesForSheet(params: {
  file: Blob
  sheet: VectricCadSheet
  unitScale: number
  targetUnits: Units
  surfaceToleranceIn: number
  maxCompositeCells?: number
  idCounters: { featureSeq: number }
  signal?: AbortSignal
  onProgress?: (event: VectricProgressEvent) => void
  tessellateSheet: (
    file: Blob,
    opts: Parameters<typeof tessellateCrv3dSheetReliefs>[1],
  ) => Promise<VectricMeshBody[]>
}): Promise<{
  features: SketchFeature[]
  primedAssets: PrimedCrv3dMeshAsset[]
  hasBottomModels: boolean
  appliedToleranceIn: number
  maxResampledStepIn: number | null
}> {
  const {
    file,
    sheet,
    unitScale,
    targetUnits,
    surfaceToleranceIn,
    maxCompositeCells,
    idCounters,
    signal,
    onProgress,
    tessellateSheet,
  } = params

  const bodies = await tessellateSheet(file, {
    sheetUuid: sheet.sheetUuid,
    sheetOffsetXIn: 0,
    surfaceToleranceIn,
    ...(maxCompositeCells !== undefined ? { maxCompositeCells } : {}),
    sheet,
    targetUnits,
    signal,
    onProgress,
  })
  if (bodies.length === 0) {
    return {
      features: [],
      primedAssets: [],
      hasBottomModels: false,
      appliedToleranceIn: surfaceToleranceIn,
      maxResampledStepIn: null,
    }
  }

  const features: SketchFeature[] = []
  const primedAssets: PrimedCrv3dMeshAsset[] = []
  let hasBottomModels = false
  let maxAppliedToleranceIn = surfaceToleranceIn
  let maxResampledStepIn: number | null = null

  const stockW = Math.max(0.001, (sheet.x1 - sheet.x0) * unitScale)
  const stockH = Math.max(0.001, (sheet.y1 - sheet.y0) * unitScale)
  const stockT = Math.max(0.001, sheet.thickness * unitScale)

  const pushReliefFeature = (
    name: string,
    face: 'top' | 'bottom',
    mesh: ImportedTriangleMesh,
    artifacts: {
      profile: SketchFeature['sketch']['profile']
      silhouettePaths: Point[][]
      topViewDataUrl?: string
      zTop: number
      zBottom: number
    },
    preSerializedAsset?: PersistedImportedMesh,
    preChunkedBuffers?: TriangleMeshChunkBuffer[],
  ): void => {
    const asset = preSerializedAsset ?? serializeImportedMesh(mesh, 'crv3d')
    primedAssets.push({ asset, mesh, chunks: preChunkedBuffers })
    idCounters.featureSeq += 1
    features.push({
      id: `f${String(idCounters.featureSeq).padStart(4, '0')}`,
      name,
      kind: 'stl',
      folderId: null,
      authoringFace: face,
      stl: {
        format: 'crv3d',
        mesh: asset,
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
      z_top: artifacts.zTop,
      z_bottom: artifacts.zBottom,
      visible: true,
      locked: false,
    })
  }

  for (let i = 0; i < bodies.length; i += 1) {
    signal?.throwIfAborted()
    const body = bodies[i]
    if (body.appliedToleranceIn !== undefined && body.appliedToleranceIn > maxAppliedToleranceIn) {
      maxAppliedToleranceIn = body.appliedToleranceIn
    }
    if (body.face === 'bottom') hasBottomModels = true
    if (body.resampledStepIn !== undefined) {
      maxResampledStepIn =
        maxResampledStepIn === null ? body.resampledStepIn : Math.max(maxResampledStepIn, body.resampledStepIn)
    }

    let normalizedMesh: ImportedTriangleMesh
    if (body.meshInProjectSpace) {
      normalizedMesh = body.mesh
    } else {
      // Convert Y-up world coordinates `(xs - x0, ys - y1, z)` into Y-down project coordinates `(X, Y, Z)`
      const flipped = flipImportedMeshPlanY(body.mesh, 'none')
      normalizedMesh = normalizeImportedMeshForStorage(flipped, unitScale)

      // Bottom-side reliefs live in the flipped Bottom setup frame; apply the exact half-turn
      // (`orientationForFace('bottom', sheet.bottomFlipAxis)`) into canonical stock space.
      if (body.face === 'bottom') {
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
    }

    if (body.silhouetteLoops && body.silhouetteLoops.length > 0) {
      const silhouettePaths: Point[][] = body.silhouetteLoops.map((loop) => {
        const pts: Point[] = []
        for (let p = 0; p + 1 < loop.length; p += 2) {
          let px = loop[p] * unitScale
          let py = -loop[p + 1] * unitScale
          if (body.face === 'bottom') {
            if (sheet.bottomFlipAxis === 'y') px = stockW - px
            else py = stockH - py
          }
          pts.push({ x: px, y: py })
        }
        return pts
      }).filter((pts) => pts.length >= 3)

      if (silhouettePaths.length > 0) {
        const topViewDataUrl = body.topViewRgba && body.topViewWidth && body.topViewHeight
          ? topViewRgbaToDataUrl(
              body.topViewRgba,
              body.topViewWidth,
              body.topViewHeight,
              body.face === 'bottom' && sheet.bottomFlipAxis === 'y',
              body.face === 'bottom' && sheet.bottomFlipAxis !== 'y',
            )
          : undefined
        pushReliefFeature(
          body.name,
          body.face,
          normalizedMesh,
          {
            profile: polygonProfile(silhouettePaths[0]),
            silhouettePaths,
            topViewDataUrl,
            zTop: normalizedMesh.bounds.maxZ,
            zBottom: normalizedMesh.bounds.minZ,
          },
          body.persistedMesh,
          body.chunkBuffers,
        )
        continue
      }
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

      pushReliefFeature(partName, body.face, partMesh, {
        profile: artifacts.profile,
        silhouettePaths: artifacts.silhouettePaths,
        topViewDataUrl: artifacts.topViewDataUrl,
        zTop: artifacts.meshZTop,
        zBottom: artifacts.meshZBottom,
      })
    }
  }

  return {
    features,
    primedAssets,
    hasBottomModels,
    appliedToleranceIn: maxAppliedToleranceIn,
    maxResampledStepIn,
  }
}

function inspectSheetSceneFindings(
  doc: Crv3dDocumentData,
  sheetUuid: string,
): { unsupportedReliefModelCount: number; hasLevelCropEffect: boolean } {
  const sheetScene = doc.sheetScenes.get(sheetUuid)
  if (!sheetScene) return { unsupportedReliefModelCount: 0, hasLevelCropEffect: false }

  let unsupportedReliefModelCount = 0
  let hasLevelCropEffect = false

  const visit = (node: VectricSceneNode): void => {
    if (!node.visible) return
    if (node.levelEffects.some((e) => e.kind === 'crop')) {
      hasLevelCropEffect = true
    }
    if (node.className === 'cmInstanceNode' && node.refPoolGuidHex) {
      const entry = doc.poolEntries.get(node.refPoolGuidHex)
      if (entry && !isSupportedReliefPoolClass(entry.reliefClass)) {
        unsupportedReliefModelCount += 1
      }
      return
    }
    for (const child of node.children) {
      visit(child)
    }
  }

  for (const side of sheetScene.sides) {
    visit(side.root)
  }

  return { unsupportedReliefModelCount, hasLevelCropEffect }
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

function formatToleranceValue(value: number): string {
  return Number(value.toFixed(4)).toString()
}

function buildConversionReport(params: {
  doc: Crv3dDocumentData
  sheet: VectricCadSheet
  sourceName: string
  fileName?: string
  options: Crv3dImportOptions
  appliedToleranceIn: number
  vectorCount: number
  tabCount: number
  reliefFeatureCount: number
  maxResampledStepIn: number | null
  unsupportedReliefModelCount: number
  hasLevelCropEffect: boolean
  hasBottomContent: boolean
  isRotary: boolean
  vectorWarnings: string[]
}): ProjectConversionReport {
  const {
    doc,
    sheet,
    sourceName,
    fileName,
    options,
    appliedToleranceIn,
    vectorCount,
    tabCount,
    reliefFeatureCount,
    maxResampledStepIn,
    unsupportedReliefModelCount,
    hasLevelCropEffect,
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
    const appliedTolerance = options.targetUnits === 'inch'
      ? appliedToleranceIn
      : appliedToleranceIn * 25.4
    const requestedToleranceIn = options.targetUnits === 'inch'
      ? options.surfaceTolerance
      : options.surfaceTolerance / 25.4
    const relaxed = appliedToleranceIn > requestedToleranceIn * 1.001
    const appliedStr = relaxed ? formatToleranceValue(appliedTolerance) : String(options.surfaceTolerance)

    findings.push({
      status: 'mapped',
      category: 'reliefs',
      code: 'reliefs-tessellated',
      params: {
        count: reliefFeatureCount,
        tolerance: appliedStr,
        unit: unitSuffix,
      },
    })

    if (relaxed) {
      findings.push({
        status: 'conflicting',
        category: 'reliefs',
        code: 'relief-tolerance-relaxed',
        params: {
          requested: options.surfaceTolerance,
          applied: appliedStr,
          unit: unitSuffix,
          limit: MAX_STEP_TRIANGLES,
        },
      })
    }
  }

  if (maxResampledStepIn !== null) {
    findings.push({
      status: 'conflicting',
      category: 'reliefs',
      code: 'reliefs-resampled',
      params: {
        step: (maxResampledStepIn * unitScale).toFixed(options.targetUnits === 'inch' ? 4 : 3),
        unit: unitSuffix,
      },
    })
  }

  if (unsupportedReliefModelCount > 0) {
    findings.push({
      status: 'unsupported',
      category: 'reliefs',
      code: 'reliefs-unsupported-model',
      params: { count: unsupportedReliefModelCount },
    })
  }

  if (hasLevelCropEffect) {
    findings.push({
      status: 'conflicting',
      category: 'reliefs',
      code: 'level-crop-omitted',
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

  const productTrimmed = doc.productName.trim() || 'Vectric'
  const trimmedFileName = fileName?.trim() ?? ''
  const extLabel = /\.crv$/i.test(trimmedFileName)
    ? '.crv'
    : /\.crv3d$/i.test(trimmedFileName)
      ? '.crv3d'
      : /^aspire$/i.test(productTrimmed)
        ? '.crv3d'
        : '.crv'
  const format = `Vectric ${productTrimmed} (${extLabel})`

  return {
    format,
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
    geometryMode: 'paths',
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
    maxCompositeCells: options.maxCompositeCells,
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
  const sceneFindings = inspectSheetSceneFindings(doc, sheet.sheetUuid)
  const fileName = 'name' in file && typeof (file as { name?: unknown }).name === 'string'
    ? (file as { name: string }).name
    : undefined
  const report = buildConversionReport({
    doc,
    sheet,
    sourceName: options.baseProjectName,
    fileName,
    options,
    appliedToleranceIn: reliefRes.appliedToleranceIn,
    vectorCount: vecResult.features.length,
    tabCount: vecResult.tabs.length,
    reliefFeatureCount,
    maxResampledStepIn: reliefRes.maxResampledStepIn,
    unsupportedReliefModelCount: sceneFindings.unsupportedReliefModelCount,
    hasLevelCropEffect: sceneFindings.hasLevelCropEffect,
    hasBottomContent: hasBottomContent && !isRotary,
    isRotary,
    vectorWarnings: vecResult.warnings,
  })

  options.onProgress?.({ code: 'complete', percent: 100 })
  return { project, report, primedAssets: reliefRes.primedAssets }
}
