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
import type { Operation, Point, Project } from '../../types/project'
import type { ToolpathWarning } from './warningCodes'
import type { PocketToolpathResult, ToolpathBounds } from './types'
import { getOperationSafeZ, normalizeToolForProject, surfaceCutCeiling } from './geometry'
import { generateStepLevels, retractToSafe, updateBounds } from './pocket'
import { resolveFinishModelSurface } from './finishModelSurface'
import { unionClipperPaths } from './modelProtection'
import { splitFeatureTargets } from './regions'
import {
  buildExpandedTabFootprints,
  offsetClipperPaths,
  relatedIntersectingAddFeatures,
  relatedSubtractFeatures,
  safeSubtractBottomZAtPoint,
  tabTopZAtPoint,
} from './modelProtection'
import {
  generateFinishSurfaceParallel,
  modelSilhouettePathsForFinishSurface,
} from './finishSurfaceParallel'
import { generateFinishSurfaceWaterline } from './finishSurfaceWaterline'
import { generateFinishSurfaceConstantScallop } from './finishSurfaceConstantScallop'
import { buildRetainedMaterial, buildRetainedMaterialCheck, containingAddFeatures } from './retainedMaterial'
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

export function generateFinishSurfaceToolpath(
  project: Project,
  operation: Operation,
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
  const target = operation.target
  if (target.source !== 'features' || target.featureIds.length === 0) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'finishNeedsModel' }],
      bounds: null,
      stepLevels: [],
    }
  }

  const splitTargets = splitFeatureTargets(project, target.featureIds)
  if (splitTargets.missingFeatureIds.length > 0) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'targetsNotFound' }],
      bounds: null,
      stepLevels: [],
    }
  }

  // Every target model, finished as one surface (issue #934).
  const modelFeatures = splitTargets.machiningFeatures.filter((f) => f.operation === 'model' && f.kind === 'stl')
  const regionFeatures = splitTargets.regionFeatures.filter((f) => f.sketch.profile.closed)

  if (modelFeatures.length === 0) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'finishNotMesh' }],
      bounds: null,
      stepLevels: [],
    }
  }

  const toolRecord = findOperationTool(project, operation)
  if (!toolRecord) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'noToolAssigned' }],
      bounds: null,
      stepLevels: [],
    }
  }
  const tool = normalizeToolForProject(toolRecord, project)
  if (tool.type === 'tapered_ball_endmill' && !tool.taperedBall) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'taperedBallInvalidGeometry' }],
      bounds: null,
      stepLevels: [],
    }
  }
  if (!(tool.diameter > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'toolDiameterPositive' }],
      bounds: null,
      stepLevels: [],
    }
  }
  if (hasConfiguredFinishScallopHeight(operation) && !finishScallopHeightIsValid(operation, tool)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'finishScallopHeightOutOfRange' }],
      bounds: null,
      stepLevels: [],
    }
  }
  const waterlineStepdown = isWaterline
    ? finishScallopWaterlineStepdown(operation, tool) ?? operation.stepdown
    : operation.stepdown
  if (!isConstantScallop && (!(waterlineStepdown > 0) || !Number.isFinite(waterlineStepdown))) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'stepdownPositive' }],
      bounds: null,
      stepLevels: [],
    }
  }

  const surface = resolveFinishModelSurface(project, modelFeatures)
  if (!surface) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'surface3dLoadFailed' }],
      bounds: null,
      stepLevels: [],
    }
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
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'surface3dModelBelowStock' }],
      bounds: null,
      stepLevels: [],
    }
  }

  // Detect horizontal model surfaces (triangles whose three vertices share Z).
  // For waterline these become "critical" levels — the contour right at the
  // floor of a bump or the top of a pocket has to be included as a stepdown,
  // otherwise a thin ring of material is left between the lowest evenly-spaced
  // stepdown and the actual floor.
  //
  // A flat region only earns one if the cutter can actually reach it
  // (issue #685). This is #682's rule, arriving at waterline through its own
  // copy of the critical-floor scan rather than through
  // `resolve3DSurfaceStepdown`: on a quantized depth map every grey step is a
  // plateau, and the reporter's 291k-triangle relief carried 431 of them a
  // median 4.5 um apart — 431 critical levels added to 7 real stepdowns, each
  // one paying a full mesh slice, shadow union and ring offset.
  const horizontalFloorZs = isWaterline
    ? criticalWaterlineFloorZs(transformedPos, index, effectiveToolTipRadius(tool))
    : new Set<number>()

  const axialLeave = Math.max(0, operation.stockToLeaveAxial)
  let effectiveBottom = Math.max(stockFloor, modelBottomZ + axialLeave)
  if (effectiveBottom >= modelTopZ) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'surface3dStockToLeaveTooLarge' }],
      bounds: null,
      stepLevels: [],
    }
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
  const intersectingAddTopMax = intersectingAdds.length === 0
    ? -Infinity
    : intersectingAdds.reduce((m, a) => Math.max(m, a.topZ), -Infinity)

  const relatedSubtracts = relatedSubtractFeatures(
    project,
    new Set(target.featureIds),
    modelSilhouettePaths,
  ).map((subtract) => ({
    ...subtract,
    clearancePaths: offsetClipperPaths(subtract.paths, -tool.radius),
  }))
  if (relatedSubtracts.length > 0) {
    const deepestRelatedBottom = relatedSubtracts.reduce((min, subtract) => Math.min(min, subtract.bottomZ), Infinity)
    effectiveBottom = Math.max(effectiveBottom, deepestRelatedBottom)
    if (effectiveBottom >= modelTopZ) {
      return {
        operationId: operation.id,
        moves: [],
        warnings: [{ code: 'finishNoDepthInPocket' }],
        bounds: null,
        stepLevels: [],
      }
    }
  }

  // Waterline must reach above modelTopZ when an intersecting add feature
  // pokes higher than the mesh — those exposed walls live above the model
  // surface and need finishing too. For other strategies, keep modelTopZ as
  // the upper bound (parallel finish samples the model surface only).
  // Keep the real mesh (including the upper band) for cutter protection. Limit
  // only the cutting range. An in-stock target keeps its original add levels.
  const cutCeiling = surfaceCutCeiling(project, modelFeatures)
  if (effectiveBottom >= cutCeiling) {
    return { operationId: operation.id, moves: [], warnings: [{ code: 'surface3dNoStepLevels' }], bounds: null, stepLevels: [] }
  }
  const stepLevelTopZ = Math.min(cutCeiling, isWaterline ? Math.max(modelTopZ, intersectingAddTopMax) : modelTopZ)
  // Constant scallop follows the surface directly and never consumes Z levels.
  let stepLevels = isConstantScallop ? [] : generateStepLevels(stepLevelTopZ, effectiveBottom, waterlineStepdown)
  if (isWaterline) {
    // Insert stepLevelTopZ, modelTopZ, and horizontal floor Zs within the
    // effective range as additional waterline rings. The floor levels are
    // critical to leave a clean foot at the base of bumps (and a clean top at
    // the rim of pockets) — without them the lowest ring sits one stepdown
    // above the floor and leaves a small unmachined band.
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
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'surface3dNoStepLevels' }],
      bounds: null,
      stepLevels: [],
    }
  }

  const safeZ = getOperationSafeZ(project)
  const warnings: ToolpathWarning[] = []
  // Tabs constrain the parallel-finish cut Z per-point: at any XY inside an
  // expanded tab footprint, the cutter tip must stay at or above tab.z_top so
  // the tab material from z_bottom..z_top is preserved. Tabs whose top sits
  // below the surface being cut still get clamped, but the natural surface Z
  // is already higher and the clamp is a no-op — i.e., the toolpath sweeps
  // over deep tabs normally rather than skipping their XY footprint.
  const tabFootprints = buildExpandedTabFootprints(project, tool.radius)
  /** The depth limit at a point, ignoring tabs — a subtract's floor, or the operation's own. */
  const subtractFloorAtPoint = (point: Point): number =>
    Math.max(stockFloor, safeSubtractBottomZAtPoint(relatedSubtracts, point) ?? effectiveBottom)
  const minCutZAtPoint = (point: Point): number => {
    const floor = subtractFloorAtPoint(point)
    const tabTop = tabTopZAtPoint(tabFootprints, point)
    return tabTop !== null ? Math.max(floor, tabTop) : floor
  }
  /**
   * Is there anything for a finish pass to cut at this XY (issue #711)?
   *
   * The height-map strategies lift each point onto the cutter-location surface
   * and then clamp it up to `minCutZAtPoint`. Where the surface sits *below* a
   * subtract's floor that clamp used to turn "I am not allowed to reach the
   * surface here" into "machine a flat pass at the limit" — a full-feed pass
   * over ground the subtract's own clearing operation already took to that
   * floor. On `Oldman-splash-final.camj` that was 27 % of the finish's cutting.
   *
   * Two things make this narrow rather than a blanket "skip below the floor":
   *
   * - **Tabs must keep clamping.** Where a tab top sits above the surface,
   *   riding at the tab top is the point: it machines down to the tab and
   *   preserves it. Skipping there would leave a hole in the finish over every
   *   tab, so a tab-raised floor always stays machinable.
   * - A related subtract or the stock base can put a portion of the target
   *   surface out of reach. Skip that portion instead of adding a flat pass.
   */
  const hasMachinableSurface = (point: Point, liftedSurfaceZ: number): boolean =>
    tabTopZAtPoint(tabFootprints, point) !== null
    || liftedSurfaceZ >= subtractFloorAtPoint(point) - UNMACHINABLE_SURFACE_EPSILON

  // The adds each strategy's own containment test drops as base geometry — a
  // plate under the model, or the plate a pocket is sunk into — were ignored
  // outright, so the finish cut through the plate and gouged the pocket walls
  // wherever the silhouette crossed them (issue #773). The expansion is the one
  // that strategy's test uses: parallel and constant scallop grow the add by the
  // centre inset before asking, waterline's `excludeContainingAddFeatures` does
  // not. Every emitted pass and every keep-down link is then held clear of what
  // is left standing, and a pass breaks where it is not — the #711 rule, applied
  // to the cutter body rather than to the tool centre.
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
  // Preserve wall contact where the cutter centre is outside the side
  // outline. Split the run only when the full cutter misses the blank.
  const contact = project.stock.shaped ? sectionContact(project.stock, tool.radius) : undefined
  const retainedCheck = retainedMaterial || contact
    ? buildRetainedMaterialCheck(retainedMaterial ?? { bands: [] }, tool, axialLeave, contact) : null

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
