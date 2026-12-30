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
 *
 * Finish Surface Operation orchestrator.
 *
 * Strategy implementations live in:
 * - finishSurfaceParallel.ts
 * - finishSurfaceWaterline.ts
 * - finishSurfaceConstantScallop.ts
 */

import { sectionContact } from '../shapedStock'

import { findOperationTool } from '../../toolPolicy'
import { effectiveToolTipRadius } from '../../taperedBallGeometry'
import { isBarStock } from '../../types/barStock'
import { surfaceSlopeRange } from './finishSurfaceSlope'
import type { Operation, Point, Project, SketchFeature } from '../../types/project'
import type { ToolpathWarning, ToolpathWarningCode } from './warningCodes'
import type { ClipperPath, FinishRestArea, NormalizedTool, PocketToolpathResult, ToolpathBounds } from './types'
import { getOperationSafeZ, normalizeToolForProject, surfaceCutCeiling } from './geometry'
import { generateStepLevels, retractToSafe, updateBounds } from './pocket'
import { resolveFinishModelSurface, type FinishModelSurface } from './finishModelSurface'
import {
  appendClampBlockedWarnings,
  buildExpandedTabFootprints,
  buildProtectedFootprintPaths,
  clampsBlockingArea,
  differenceClipperPaths,
  offsetClipperPaths,
  relatedIntersectingAddFeatures,
  relatedSubtractFeatures,
  safeSubtractBottomZAtPoint,
  tabTopZAtPoint,
  unionClipperPaths,
} from './modelProtection'
import { buildRegionMask, splitFeatureTargets } from './regions'
import { resolveRegionDomainCentre } from './regionDomain'
import {
  buildHeightMap,
  chooseHeightMapCellSize,
  computeXYBounds,
  generateFinishSurfaceParallel,
  getCachedHeightMap,
  modelSilhouettePathsForFinishSurface,
  type FinishSurfaceParallelCacheHost,
  type HeightMap,
} from './finishSurfaceParallel'
import { buildExactCutterSupport, type ExactCutterSupport } from './exactCutterSupport'
import { generateFinishSurfaceWaterline } from './finishSurfaceWaterline'
import { generateFinishSurfaceConstantScallop } from './finishSurfaceConstantScallop'
import {
  buildRetainedMaterial,
  buildRetainedMaterialCheck,
  containingAddFeatures,
  type RetainedMaterialCheck,
} from './retainedMaterial'
import { effectivePocketPattern } from './pocketPatterns'
import {
  finishScallopHeightIsValid,
  finishScallopWaterlineStepdown,
  hasConfiguredFinishScallopHeight,
} from './scallopHeight'

export { maxContourGap } from './finishSurfaceWaterline'

const FLOOR_Z_TOLERANCE = 1e-6

/**
 * Zs a waterline pass takes as critical floor levels: those carrying horizontal
 * model surface the cutter can actually reach (issue #685).
 *
 * Every distinct Z with a horizontal triangle used to qualify. That is right for
 * a genuine floor and catastrophic for a quantized depth map, where every grey
 * step is a plateau: the 291k-triangle relief behind #673 carried 431 of them a
 * median 4.5 um apart, so 431 critical levels joined 7 real stepdowns and the
 * whole per-level pipeline — mesh slice, even-odd union, shadow union, ring
 * offset — ran 438 times.
 *
 * This is #682's rule reaching waterline, which does not go through
 * `resolve3DSurfaceStepdown` and so never inherited it.
 */
export function criticalWaterlineFloorZs(
  transformedPositions: Float32Array,
  index: Uint32Array,
  toolRadius: number,
): Set<number> {
  const flatAreaByZ = new Map<number, number>()
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i] * 3
    const b = index[i + 1] * 3
    const c = index[i + 2] * 3
    const z0 = transformedPositions[a + 2]
    const z1 = transformedPositions[b + 2]
    const z2 = transformedPositions[c + 2]
    if (Math.abs(z0 - z1) >= FLOOR_Z_TOLERANCE || Math.abs(z1 - z2) >= FLOOR_Z_TOLERANCE) continue
    // Projected area, which for a horizontal triangle is its true area, in
    // project units — the positions are already transformed.
    const area = Math.abs(
      (transformedPositions[b] - transformedPositions[a]) * (transformedPositions[c + 1] - transformedPositions[a + 1])
      - (transformedPositions[c] - transformedPositions[a]) * (transformedPositions[b + 1] - transformedPositions[a + 1]),
    ) / 2
    flatAreaByZ.set(z0, (flatAreaByZ.get(z0) ?? 0) + area)
  }

  const floorZs = new Set<number>()
  const minimum = minReachableFloorArea(toolRadius)
  for (const { z, area } of mergeFlatAreasDescending(flatAreaByZ)) {
    if (area >= minimum) floorZs.add(z)
  }
  return floorZs
}

/**
 * Smallest flat area at one Z that the cutter can reach, and so the smallest
 * one worth a critical waterline level (issue #685).
 *
 * The tool tip can only sit at Z where a disc of the tool's own radius is clear
 * of material standing above Z, and a connected region containing a disc of
 * radius `R` has area at least `PI * R^2`. A plateau under that bound is
 * therefore surrounded, within a tool radius, by material higher than itself:
 * the cutter rides on the neighbours and never touches the plateau, so a ring
 * at its Z machines nothing that the ring above it did not already machine.
 *
 * Deliberately *necessary* and not *sufficient*, exactly as in #682. The sum is
 * over disconnected regions, so it keeps at least as many levels as a
 * connected-component test would; a long thin sliver that clears the bound is
 * left to the rest of the pipeline to produce nothing from. It is also measured
 * against the tool's own radius rather than `tool.radius + stockToLeaveRadial`,
 * which is the choice that keeps the *most* levels of the two.
 *
 * Dropping a level can only remove cutting motion, never add it, so this can
 * only ever leave more material — it cannot move a contour toward the model. A
 * Z that loses its critical level is left exactly as covered as any Z the mesh
 * happens to carry no horizontal triangle at: by the evenly spaced stepdown
 * ladder and by adaptive refinement.
 */
function minReachableFloorArea(toolRadius: number): number {
  return Math.PI * toolRadius * toolRadius
}

/**
 * Flat area per Z, merged on the same tolerance the horizontal-triangle test
 * uses, so a plateau whose vertices differ in the last bits is not split across
 * two buckets and dropped twice for being small.
 */
function mergeFlatAreasDescending(areaByZ: Map<number, number>): Array<{ z: number; area: number }> {
  const sorted = [...areaByZ.entries()].sort((a, b) => b[0] - a[0])
  const merged: Array<{ z: number; area: number }> = []
  for (const [z, area] of sorted) {
    const previous = merged[merged.length - 1]
    if (previous !== undefined && Math.abs(previous.z - z) <= FLOOR_Z_TOLERANCE) {
      previous.z = Math.min(previous.z, z)
      previous.area += area
      continue
    }
    merged.push({ z, area })
  }
  return merged
}

/**
 * How far under the depth limit the cutter-location surface has to sit before a
 * point counts as unmachinable rather than as the cutter bottoming out on the
 * floor (issue #711). One micron in mm, 25 nm in inch — physically negligible
 * either way, and tight enough that it only absorbs float noise at the boundary
 * of a subtract's footprint.
 */
const UNMACHINABLE_SURFACE_EPSILON = 1e-6

export interface PrepareSurfaceDomainOptions {
  missingTargetCode?: ToolpathWarningCode
  noMeshCode?: ToolpathWarningCode
  noDepthCode?: ToolpathWarningCode
  isWaterline?: boolean
  radialLeave?: number
  transformSupportTool?: (tool: NormalizedTool, radialLeave: number) => NormalizedTool
  validateTool?: (tool: NormalizedTool) => ToolpathWarning | null
  buildDomainAndSupport?: boolean
  requestedCellSize?: (tool: NormalizedTool, operation: Operation) => number
  /** Extra XY margin added around model bounds when building the height map
   *  (e.g. for surface-following roughing outer-wall bands). Uses an uncached
   *  height-map build so `finish_surface`'s cached map stays untouched. */
  boundsPadding?: number
}

export interface PreparedSurfaceDomain {
  modelFeatures: SketchFeature[]
  regionFeatures: SketchFeature[]
  tool: NormalizedTool
  supportTool: NormalizedTool
  surface: FinishModelSurface
  transformedPos: Float32Array
  index: Uint32Array
  modelTopZ: number
  modelBottomZ: number
  stockFloor: number
  axialLeave: number
  radialLeave: number
  effectiveBottom: number
  cutCeiling: number
  safeZ: number
  warnings: ToolpathWarning[]
  modelSilhouettePaths: ClipperPath[]
  intersectingAdds: ReturnType<typeof relatedIntersectingAddFeatures>
  relatedSubtracts: Array<ReturnType<typeof relatedSubtractFeatures>[number] & { clearancePaths: ClipperPath[] }>
  minCutZAtPoint: (point: Point) => number
  hasMachinableSurface: (point: Point, liftedSurfaceZ: number) => boolean
  retainedCheck: RetainedMaterialCheck | null
  machinableDomain: ClipperPath[]
  heightMap: HeightMap | null
  support: ExactCutterSupport | null
}

function emptySurfaceResult(operation: Operation, code: ToolpathWarningCode): PocketToolpathResult {
  return { operationId: operation.id, moves: [], warnings: [{ code }], bounds: null, stepLevels: [] }
}

/** Where the cutter centre may stand: over the models, inside the regions, clear of clamps and other features. */
export function machinableCentreDomain(
  project: Project,
  operation: Operation,
  modelSilhouettePaths: ClipperPath[],
  regionFeatures: SketchFeature[],
  tool: NormalizedTool,
  radialLeave: number,
): ClipperPath[] {
  const centreInset = tool.radius + radialLeave
  return differenceClipperPaths(
    resolveRegionDomainCentre(modelSilhouettePaths, buildRegionMask(regionFeatures), centreInset),
    buildProtectedFootprintPaths(project, {
      targetFeatureIds: new Set(operation.target.source === 'features' ? operation.target.featureIds : []),
      featureExpansion: centreInset,
      clampExpansion: tool.radius,
      includeTabs: false,
      machiningEnvelopePaths: modelSilhouettePaths,
    }),
  )
}

/**
 * Shared 3D surface preparation for finishing and linked 3D rough-rest passes:
 * validates targets/tool/mesh, computes stock floor/ceiling/related subtracts/
 * tabs/retained-material checks, and optionally builds the machinable domain,
 * height map, and exact cutter support.
 */
export function prepareSurfaceDomainAndSupport(
  project: Project,
  operation: Operation,
  options: PrepareSurfaceDomainOptions = {},
): { ok: true; data: PreparedSurfaceDomain } | { ok: false; result: PocketToolpathResult } {
  const isWaterline = options.isWaterline === true
  const missingTargetCode = options.missingTargetCode ?? 'finishNeedsModel'
  const noMeshCode = options.noMeshCode ?? 'finishNotMesh'
  const noDepthCode = options.noDepthCode ?? 'finishNoDepthInPocket'
  const target = operation.target
  if (target.source !== 'features' || target.featureIds.length === 0) {
    return { ok: false, result: emptySurfaceResult(operation, missingTargetCode) }
  }
  const splitTargets = splitFeatureTargets(project, target.featureIds)
  if (splitTargets.missingFeatureIds.length > 0) {
    return { ok: false, result: emptySurfaceResult(operation, 'targetsNotFound') }
  }
  const modelFeatures = splitTargets.machiningFeatures.filter((f) => f.operation === 'model' && f.kind === 'stl')
  const regionFeatures = splitTargets.regionFeatures.filter((f) => f.sketch.profile.closed)
  if (modelFeatures.length === 0) {
    return { ok: false, result: emptySurfaceResult(operation, noMeshCode) }
  }
  const toolRecord = findOperationTool(project, operation)
  if (!toolRecord) {
    return { ok: false, result: emptySurfaceResult(operation, 'noToolAssigned') }
  }
  const tool = normalizeToolForProject(toolRecord, project)
  if (tool.type === 'tapered_ball_endmill' && !tool.taperedBall) {
    return { ok: false, result: emptySurfaceResult(operation, 'taperedBallInvalidGeometry') }
  }
  if (!(tool.diameter > 0)) {
    return { ok: false, result: emptySurfaceResult(operation, 'toolDiameterPositive') }
  }
  const toolWarning = options.validateTool?.(tool) ?? null
  if (toolWarning) {
    return { ok: false, result: { operationId: operation.id, moves: [], warnings: [toolWarning], bounds: null, stepLevels: [] } }
  }
  const surface = resolveFinishModelSurface(project, modelFeatures)
  if (!surface) {
    return { ok: false, result: emptySurfaceResult(operation, 'surface3dLoadFailed') }
  }
  const { positions: transformedPos, index } = surface.mesh
  let modelTopZ = -Infinity
  let modelBottomZ = Infinity
  for (let i = 0; i < transformedPos.length; i += 3) {
    const z = transformedPos[i + 2]
    if (z > modelTopZ) modelTopZ = z
    if (z < modelBottomZ) modelBottomZ = z
  }
  // Surface generators run in setup coordinates, with the flat stock base at Z zero.
  const stockFloor = modelBottomZ < 0 && !isBarStock(project.stock) ? 0 : -Infinity
  if (modelTopZ <= stockFloor) {
    return { ok: false, result: emptySurfaceResult(operation, 'surface3dModelBelowStock') }
  }
  const axialLeave = Math.max(0, operation.stockToLeaveAxial)
  const radialLeave = Math.max(0, options.radialLeave ?? 0)
  const supportTool = options.transformSupportTool ? options.transformSupportTool(tool, radialLeave) : tool
  let effectiveBottom = Math.max(stockFloor, modelBottomZ + axialLeave)
  if (effectiveBottom >= modelTopZ) {
    return { ok: false, result: emptySurfaceResult(operation, 'surface3dStockToLeaveTooLarge') }
  }
  const modelSilhouettePaths = modelFeatures.length === 1
    ? modelSilhouettePathsForFinishSurface(modelFeatures[0])
    : unionClipperPaths(modelFeatures.flatMap((feature) => modelSilhouettePathsForFinishSurface(feature)))
  const intersectingAdds = relatedIntersectingAddFeatures(
    project,
    new Set(target.featureIds),
    modelSilhouettePaths,
    { excludeContainingAddFeatures: isWaterline },
  )
  const centreInset = tool.radius + radialLeave
  const relatedSubtracts = relatedSubtractFeatures(
    project,
    new Set(target.featureIds),
    modelSilhouettePaths,
  ).map((subtract) => ({
    ...subtract,
    clearancePaths: offsetClipperPaths(subtract.paths, -centreInset),
  }))
  if (relatedSubtracts.length > 0) {
    const deepestRelatedBottom = relatedSubtracts.reduce((min, subtract) => Math.min(min, subtract.bottomZ), Infinity)
    effectiveBottom = Math.max(effectiveBottom, deepestRelatedBottom)
    if (effectiveBottom >= modelTopZ) {
      return { ok: false, result: emptySurfaceResult(operation, noDepthCode) }
    }
  }
  const cutCeiling = surfaceCutCeiling(project, modelFeatures)
  if (effectiveBottom >= cutCeiling) {
    return { ok: false, result: emptySurfaceResult(operation, 'surface3dNoStepLevels') }
  }
  const safeZ = getOperationSafeZ(project)
  const warnings: ToolpathWarning[] = []
  const tabFootprints = buildExpandedTabFootprints(project, centreInset)
  const subtractFloorAtPoint = (point: Point): number =>
    Math.max(stockFloor, safeSubtractBottomZAtPoint(relatedSubtracts, point) ?? effectiveBottom)
  const minCutZAtPoint = (point: Point): number => {
    const floor = subtractFloorAtPoint(point)
    const tabTop = tabTopZAtPoint(tabFootprints, point)
    return tabTop !== null ? Math.max(floor, tabTop) : floor
  }
  const hasMachinableSurface = (point: Point, liftedSurfaceZ: number): boolean =>
    tabTopZAtPoint(tabFootprints, point) !== null
    || liftedSurfaceZ >= subtractFloorAtPoint(point) - UNMACHINABLE_SURFACE_EPSILON

  const retainedTargetIds = new Set(target.featureIds)
  const retainedMaterial = buildRetainedMaterial(
    project,
    retainedTargetIds,
    containingAddFeatures(
      project,
      retainedTargetIds,
      modelSilhouettePaths,
      isWaterline ? 0 : tool.radius + Math.max(0, operation.stockToLeaveRadial),
    ),
  )
  const contact = project.stock.shaped ? sectionContact(project.stock, tool.radius) : undefined
  const retainedCheck = retainedMaterial || contact
    ? buildRetainedMaterialCheck(retainedMaterial ?? { bands: [] }, supportTool, axialLeave, contact)
    : null

  let machinableDomain: ClipperPath[] = []
  let heightMap: HeightMap | null = null
  let support: ExactCutterSupport | null = null
  if (options.buildDomainAndSupport) {
    appendClampBlockedWarnings(
      warnings,
      clampsBlockingArea(project, modelSilhouettePaths, { expansion: tool.radius }),
    )
    machinableDomain = machinableCentreDomain(project, operation, modelSilhouettePaths, regionFeatures, tool, radialLeave)
    const rawModelBbox = computeXYBounds(transformedPos)
    const pad = options.boundsPadding !== undefined && options.boundsPadding > 0 ? options.boundsPadding : 0
    const modelBbox = pad > 0
      ? {
          minX: rawModelBbox.minX - pad,
          maxX: rawModelBbox.maxX + pad,
          minY: rawModelBbox.minY - pad,
          maxY: rawModelBbox.maxY + pad,
        }
      : rawModelBbox
    const tipRadius = effectiveToolTipRadius(tool)
    const spacing = Math.max(operation.stepover * (2 * tipRadius), 1e-3)
    const requested = options.requestedCellSize?.(tool, operation)
      ?? Math.max(1e-6, Math.min(tipRadius / 3, spacing * 0.5))
    const cellSize = chooseHeightMapCellSize(modelBbox, requested, warnings)
    heightMap = pad > 0
      ? buildHeightMap(transformedPos, index, modelBbox, cellSize)
      : getCachedHeightMap(
          surface.mesh as FinishSurfaceParallelCacheHost,
          transformedPos,
          index,
          modelBbox,
          cellSize,
        )
    support = buildExactCutterSupport(surface.mesh, heightMap, supportTool, true)
  }

  return {
    ok: true,
    data: {
      modelFeatures,
      regionFeatures,
      tool,
      supportTool,
      surface,
      transformedPos,
      index,
      modelTopZ,
      modelBottomZ,
      stockFloor,
      axialLeave,
      radialLeave,
      effectiveBottom,
      cutCeiling,
      safeZ,
      warnings,
      modelSilhouettePaths,
      intersectingAdds,
      relatedSubtracts,
      minCutZAtPoint,
      hasMachinableSurface,
      retainedCheck,
      machinableDomain,
      heightMap,
      support,
    },
  }
}

export function generateFinishSurfaceToolpath(
  project: Project,
  operation: Operation,
  /** The spots a Rest pass is limited to (#1588). */
  rest: FinishRestArea | null = null,
): PocketToolpathResult {
  if (surfaceSlopeRange(operation) === 'invalid') {
    return { operationId: operation.id, moves: [], warnings: [{ code: 'finishSlopeInvalid' }], bounds: null, stepLevels: [] }
  }
  // The strategy this kind runs for the stored pattern (issues #609/#705).
  // Legacy stored values remain mapped to parallel in the central support
  // table; constant scallop is reachable only when explicitly selected.
  const effectivePattern = effectivePocketPattern(operation.kind, operation.pocketPattern)
  const isWaterline = effectivePattern === 'waterline'
  const isConstantScallop = effectivePattern === 'constant_scallop'
  const prepared = prepareSurfaceDomainAndSupport(project, operation, {
    missingTargetCode: 'finishNeedsModel',
    noMeshCode: 'finishNotMesh',
    noDepthCode: 'finishNoDepthInPocket',
    isWaterline,
    validateTool: (tool) => {
      if (hasConfiguredFinishScallopHeight(operation) && !finishScallopHeightIsValid(operation, tool)) {
        return { code: 'finishScallopHeightOutOfRange' }
      }
      const waterlineStepdown = isWaterline
        ? finishScallopWaterlineStepdown(operation, tool) ?? operation.stepdown
        : operation.stepdown
      if (!isConstantScallop && (!(waterlineStepdown > 0) || !Number.isFinite(waterlineStepdown))) {
        return { code: 'stepdownPositive' }
      }
      return null
    },
  })
  if (!prepared.ok) return prepared.result

  const {
    modelFeatures,
    regionFeatures,
    tool,
    surface,
    transformedPos,
    index,
    modelTopZ,
    stockFloor,
    effectiveBottom,
    cutCeiling,
    safeZ,
    warnings,
    modelSilhouettePaths,
    intersectingAdds,
    relatedSubtracts,
    minCutZAtPoint,
    hasMachinableSurface,
    retainedCheck,
  } = prepared.data
  const waterlineStepdown = isWaterline
    ? finishScallopWaterlineStepdown(operation, tool) ?? operation.stepdown
    : operation.stepdown

  // Detect horizontal model surfaces (triangles whose three vertices share Z).
  // For waterline these become "critical" levels — the contour right at the
  // floor of a bump or the top of a pocket has to be included as a stepdown,
  // otherwise a thin ring of material is left between the lowest evenly-spaced
  // stepdown and the actual floor.
  //
  // A flat region only earns one if the cutter can actually reach it
  // (issue #685).
  const horizontalFloorZs = isWaterline
    ? criticalWaterlineFloorZs(transformedPos, index, effectiveToolTipRadius(tool))
    : new Set<number>()
  const intersectingAddTopMax = intersectingAdds.length === 0
    ? -Infinity
    : intersectingAdds.reduce((m, a) => Math.max(m, a.topZ), -Infinity)

  const stepLevelTopZ = Math.min(cutCeiling, isWaterline ? Math.max(modelTopZ, intersectingAddTopMax) : modelTopZ)
  // Constant scallop follows the surface directly and never consumes Z levels.
  let stepLevels = isConstantScallop ? [] : generateStepLevels(stepLevelTopZ, effectiveBottom, waterlineStepdown)
  if (isWaterline) {
    const merged = new Set<number>(stepLevels)
    if (stepLevelTopZ > effectiveBottom + 1e-9) merged.add(stepLevelTopZ)
    if (modelTopZ > effectiveBottom + 1e-9 && modelTopZ <= stepLevelTopZ + 1e-9) {
      merged.add(modelTopZ)
    }
    for (const z of horizontalFloorZs) {
      if (z > effectiveBottom + 1e-9 && z <= stepLevelTopZ + 1e-9) {
        merged.add(z)
      }
    }
    stepLevels = [...merged].filter((z) => z <= cutCeiling).sort((a, b) => b - a)
  }

  if (!isConstantScallop && stepLevels.length === 0) {
    return emptySurfaceResult(operation, 'surface3dNoStepLevels')
  }

  const strategyResult = isWaterline
    ? generateFinishSurfaceWaterline(
      project,
      operation,
      regionFeatures,
      tool,
      stepLevels,
      surface,
      safeZ,
      effectiveBottom,
      modelTopZ,
      warnings,
      intersectingAdds,
      modelSilhouettePaths,
      relatedSubtracts,
      horizontalFloorZs,
      retainedCheck,
      stockFloor,
      cutCeiling,
      rest,
    )
    : isConstantScallop
      ? generateFinishSurfaceConstantScallop(
        project,
        operation,
        modelFeatures,
        regionFeatures,
        tool,
        surface,
        safeZ,
        minCutZAtPoint,
        hasMachinableSurface,
        warnings,
        retainedCheck,
        cutCeiling,
        rest,
      )
      : generateFinishSurfaceParallel(
        project,
        operation,
        modelFeatures,
        regionFeatures,
        tool,
        surface,
        safeZ,
        minCutZAtPoint,
        hasMachinableSurface,
        warnings,
        retainedCheck,
        cutCeiling,
        rest,
      )

  const finalMoves = strategyResult.moves
  const lastMove = finalMoves[finalMoves.length - 1]
  if (lastMove && lastMove.to.z !== safeZ) {
    retractToSafe(finalMoves, lastMove.to, safeZ)
  }

  let bounds: ToolpathBounds | null = null
  for (const move of finalMoves) {
    bounds = updateBounds(bounds, move.from)
    bounds = updateBounds(bounds, move.to)
  }

  return {
    operationId: operation.id,
    moves: finalMoves,
    warnings,
    bounds,
    stepLevels: [...strategyResult.stepLevels].sort((a, b) => b - a),
  }
}
