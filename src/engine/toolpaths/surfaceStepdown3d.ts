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

import { sectionStrips } from '../shapedStock'
import { sampleProfilePoints } from '../../types/project'

import { findOperationTool } from '../../toolPolicy'
import { isBarStock } from '../../types/barStock'
import type { CutDirection, Operation, Project, SketchFeature } from '../../types/project'
import type { ClipperPath, NormalizedTool, PocketToolpathResult, ResolvedPocketRegion } from './types'
import type { ToolpathWarning } from './warningCodes'
import {
  DEFAULT_CLIPPER_SCALE, toClipperPath,
  checkMaxCutDepthWarning,
  getOperationSafeZ,
  normalizeToolForProject,
  resolveFeatureZSpan,
  surfaceCutCeiling,
} from './geometry'
import {
  buildInsetRegions,
  executeDifference,
  generateStepLevels,
  polyTreeToRegions,
} from './pocket'
import { loadSTLTransformedGeometry, type STLTransformedData } from '../csg'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { buildRegionMask, splitFeatureTargets } from './regions'
import { resolveRegionDomainArea } from './regionDomain'
import {
  buildCumulativeModelKeepOutPlan,
  modelMayHaveUndercut,
  modelSilhouetteClipperPaths,
  resolveClosedModelSection,
  sliceDecimationTolerance,
  type CumulativeModelKeepOutPlan,
  type ModelSection,
} from './modelSection'
import {
  appendClampBlockedWarnings,
  buildProtectedFootprintPaths,
  calculateClipperArea,
  clampsBlockingArea,
  differenceClipperPaths,
  intersectClipperPaths,
  offsetClipperPaths,
  relatedSubtractFeatures,
  unionClipperPaths,
} from './modelProtection'
import { addFeatureTopZs, buildRetainedMaterial, containingAddFeatures, type RetainedMaterial } from './retainedMaterial'
import { appendAll } from './appendAll'
import { barSectionAtZ, clipPathsToBarSection } from './barSection'
import { appendUniqueWarning } from './warningDedup'

export interface Resolved3DSurfaceLevel {
  z: number
  clearablePaths: ClipperPath[]
  baseRegions: ResolvedPocketRegion[]
  insetRegions: ResolvedPocketRegion[]
  isCriticalFloorLevel: boolean
  /** Present only when `includeEnvelopeRegions` is set: roughing envelope
   *  inset by `tool.radius + radialLeave`, keeping non-overhang target-model
   *  area open so surface-following roughing can continue over the model. */
  envelopeInsetPaths?: ClipperPath[]
  /** One per `earlierInsets` entry: the area to clear at this level as a pass
   *  with that inset sees it. The model side is this operation's own. */
  earlierClearablePaths?: ClipperPath[][]
}

export interface Resolved3DSurfaceStepdown {
  operationId: string
  safeZ: number
  tool: NormalizedTool
  direction: CutDirection
  effectiveStepover: number
  maxLinkDistance: number
  /**
   * How far the level contours were pulled back from the true cross-section to
   * pay for decimation (issue #674). Consumers that measure a distance from a
   * level contour *to the model* have to add it: the contours in `levels` sit
   * that much further from the mesh than it actually is. Consumers that only
   * need containment can ignore it — the pull-back is always away from the
   * model, so anything derived by shrinking these paths is already
   * conservative.
   */
  decimationTolerance: number
  /** True when a region mask narrowed the clearable domain. Consumers that
   *  emit motion the mask's own clipping seam would discard — XY leads
   *  (issue #695) — must stand down while it is set. */
  regionMasked: boolean
  levels: Resolved3DSurfaceLevel[]
  warnings: ToolpathWarning[]
}

export type Resolve3DSurfaceStepdownResult =
  | { ok: true; resolved: Resolved3DSurfaceStepdown }
  | { ok: false; result: PocketToolpathResult }

interface Resolve3DSurfaceStepdownOptions {
  operationLabel?: string
  includeEnvelopeRegions?: boolean
  /** Cutter radius plus radial leave of each earlier pass of a Rest chain. */
  earlierInsets?: readonly number[]
  resolveStepdown?: (context: {
    project: Project
    operation: Operation
    tool: NormalizedTool
    stockTop: number
    modelTopZ: number
    modelBottomZ: number
    effectiveBottom: number
  }) => number
}

const Z_TOLERANCE = 1e-6
const OUTER_WALL_MARGIN = 1e-3

/**
 * Mesh-slice decimation tolerance, as a fraction of tool radius, clamped into
 * an absolute band converted into the project's units (issues #674, #1378).
 *
 * `sliceMeshAtZDetailed` emits one contour vertex per triangle-edge crossing
 * and nothing downstream thinned it: `cleanClipperPath(path, 1.0)` in
 * `pocket.ts` drops vertices closer than 0.1 um at `DEFAULT_CLIPPER_SCALE`,
 * which is nothing for a real mesh. Every one of those vertices then entered a
 * single `ClipperOffset.Execute` per Z level, whose cost is superlinear in the
 * total — measured at roughly 4.7x per 2x vertices on #674's harness.
 *
 * Both finish strategies sample the mesh on a height-map cell of
 * `min(tool.radius / 3, stepover / 2)` (`finishSurfaceParallel.ts`,
 * `finishSurfaceWaterline.ts`), so 1% of tool radius sits about two orders of
 * magnitude below what the finish pass can resolve and cannot be the binding
 * fidelity limit. It is deliberately not scaled off `stockToLeaveRadial`, whose
 * default is 0: the model-section resolver re-expands the keep-out by what
 * thinning actually cost, so roughing leaves *extra* stock against the model and
 * never less — safe at zero stock-to-leave by construction.
 *
 * This is a ceiling on the error, not the error itself. What any given contour
 * is charged is measured, and is usually far below it.
 */
/**
 * Contour vertices one Z level may hand to Clipper, counting this level's
 * decimated slice, the protection accumulated from the levels above, and the
 * surrounding 2D protection.
 *
 * Decimation buys a large constant factor but does not change the complexity
 * class, so this is the backstop for a mesh dense enough to blow through it —
 * at half a million contour vertices the operation runs for minutes.
 *
 * **Sized against whole-operation cost on real relief meshes, deliberately not
 * against #674's island-offset harness.** That harness measured one
 * `ClipperOffset.Execute` over 1 600 synthetic islands (20 000 vertices in
 * 2 081 ms, 40 000 in 8 970 ms), and islands arranged that way self-intersect
 * far more per vertex than an actual relief contour does, so its numbers do not
 * transfer. Taking them at face value gave a 20 000 budget that refused meshes
 * which resolve fine today. Measured instead on generated 101.6 x 76.2 mm
 * relief plaques through this whole resolver, with decimation and this budget
 * both disabled, node v26.0.0 on an i7-8850H:
 *
 *      26 092 counted vertices ->  3.0 s CPU / 2.0 s wall   (usable)
 *     108 922 counted vertices -> 45.5 s CPU / 40.8 s wall  (not usable)
 *
 * 50 000 is about the geometric mid-point of those two and interpolates to
 * roughly ten seconds, which is also about where a browser's slow-script
 * watchdog starts complaining. It refuses what is genuinely unusable and allows
 * what merely takes a moment.
 *
 * The freeze itself is #675's to remove; this only bounds it.
 */
export const DEFAULT_SURFACE_3D_SLICE_VERTEX_BUDGET = 50_000

export { sliceDecimationTolerance } from './modelSection'

function countPathVertices(paths: ClipperPath[]): number {
  let total = 0
  for (const path of paths) total += path.length
  return total
}

function emptyResult(operation: Operation, warning: ToolpathWarning): PocketToolpathResult {
  return {
    operationId: operation.id,
    moves: [],
    warnings: [warning],
    bounds: null,
    stepLevels: [],
  }
}

function sameZ(left: number, right: number): boolean {
  return Math.abs(left - right) <= Z_TOLERANCE
}

function dedupeZLevelsDescending(levels: number[]): number[] {
  const sorted = [...levels].sort((a, b) => b - a)
  const deduped: number[] = []
  for (const z of sorted) {
    const previous = deduped[deduped.length - 1]
    if (previous !== undefined && sameZ(previous, z)) {
      deduped[deduped.length - 1] = Math.min(previous, z)
      continue
    }
    deduped.push(z)
  }
  return deduped
}

/**
 * Smallest flat area at one Z that could hold the cutter, given the inset the
 * level is about to be charged (issue #682).
 *
 * A connected region containing a disc of radius `R` has area at least
 * `PI * R^2`, so a plateau under this bound provably cannot survive
 * `buildInsetRegions(baseRegion, initialInset)` — the level would be built,
 * sliced, offset and unioned only to produce nothing. It is a *necessary*
 * condition, never a sufficient one: a long thin sliver can clear the bound and
 * still admit no disc, and that case is left to the inset itself to reject.
 */
function minMachinableFloorArea(initialInset: number): number {
  return Math.PI * initialInset * initialInset
}

/**
 * Flat area per Z, merged on exactly the tolerance `dedupeZLevelsDescending`
 * merges levels on.
 *
 * The merge matters because the filter is a threshold on the summed area: a
 * plateau whose vertices differ in the last bits would otherwise land in two
 * buckets, and both halves could fall under the bound that the whole clears.
 * The Z that survives a merge is the same one `dedupeZLevelsDescending` would
 * keep, so this changes which levels *exist* not at all — only which of them
 * are worth machining.
 */
function dedupeFloorAreasDescending(areaByZ: Map<number, number>): Array<{ z: number; area: number }> {
  const sorted = [...areaByZ.entries()].sort((a, b) => b[0] - a[0])
  const merged: Array<{ z: number; area: number }> = []
  for (const [z, area] of sorted) {
    const previous = merged[merged.length - 1]
    if (previous !== undefined && sameZ(previous.z, z)) {
      previous.z = Math.min(previous.z, z)
      previous.area += area
      continue
    }
    merged.push({ z, area })
  }
  return merged
}

interface ClipperFrame { minX: number; minY: number; maxX: number; maxY: number }

/** The box round `paths`, grown by `reach` project units; null when empty. */
function clipperFrame(paths: ClipperPath[], reach: number): ClipperFrame | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const path of paths) {
    for (const point of path) {
      if (point.X < minX) minX = point.X
      if (point.X > maxX) maxX = point.X
      if (point.Y < minY) minY = point.Y
      if (point.Y > maxY) maxY = point.Y
    }
  }
  if (!(minX <= maxX)) return null
  const grow = reach * DEFAULT_CLIPPER_SCALE
  return { minX: minX - grow, minY: minY - grow, maxX: maxX + grow, maxY: maxY + grow }
}

function framesOverlap(a: ClipperFrame, b: ClipperFrame): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY
}

/**
 * What the imported models an operation does not target occupy, cumulative
 * from the top down, at each protection level (issue #933).
 *
 * Only a model whose outline reaches the machining envelope is sliced: the
 * envelope is where the cutter can go, so a model outside it can change no
 * level, and a project of many models pays only for its neighbours. `reach`
 * covers the envelope growing to pay for decimation as the levels go down.
 */
function neighbourModelKeepOutPlan(
  project: Project,
  targetFeatureIds: Set<string>,
  envelopePaths: ClipperPath[],
  reach: number,
  decimationTolerance: number,
  protectionLevels: number[],
  warnings: ToolpathWarning[],
): CumulativeModelKeepOutPlan | null {
  const envelope = clipperFrame(envelopePaths, reach)
  if (envelope === null) return null
  const sections = resolvedProjectFeatures(project)
    .filter((feature) => feature.operation === 'model' && feature.kind === 'stl' && !targetFeatureIds.has(feature.id))
    .map((feature) => ({ feature, silhouettePaths: modelSilhouetteClipperPaths(feature) }))
    .filter(({ silhouettePaths }) => {
      const frame = clipperFrame(silhouettePaths, 0)
      return frame !== null && framesOverlap(frame, envelope)
    })
    .map(({ feature, silhouettePaths }) => ({
      featureId: feature.id,
      geometry: loadSTLTransformedGeometry(feature, project),
      silhouettePaths,
      decimationTolerance,
      units: project.meta.units,
    }))
  return sections.length > 0 ? buildCumulativeModelKeepOutPlan(sections, protectionLevels, warnings) : null
}

export function resolve3DSurfaceStepdown(
  project: Project,
  operation: Operation,
  options?: Resolve3DSurfaceStepdownOptions,
): Resolve3DSurfaceStepdownResult {
  const operationLabel = options?.operationLabel ?? '3D surface operation'
  const target = operation.target
  if (target.source !== 'features' || target.featureIds.length === 0) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'surface3dNeedsModel', params: { operation: operationLabel } }),
    }
  }

  const splitTargets = splitFeatureTargets(project, target.featureIds)
  if (splitTargets.missingFeatureIds.length > 0) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'targetsNotFound' }),
    }
  }

  // Every target model, roughed as one surface (issue #933). Taking only the
  // first left the others neither roughed nor protected, since protection
  // skips targets: they were cut straight through.
  const modelFeatures = splitTargets.machiningFeatures.filter(
    (feature) => feature.operation === 'model' && feature.kind === 'stl',
  )
  const regionFeatures = splitTargets.regionFeatures.filter((feature) => feature.sketch.profile.closed)
  const regionMask = buildRegionMask(regionFeatures)
  if (modelFeatures.length === 0 || modelFeatures.some((feature) => (
    !feature.stl?.meshAssetId || !project.modelAssets?.[feature.stl.meshAssetId]
  ))) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'surface3dNotMesh' }),
    }
  }

  const toolRecord = findOperationTool(project, operation)
  if (!toolRecord) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'noToolAssigned' }),
    }
  }

  const tool = normalizeToolForProject(toolRecord, project)
  if (!(tool.diameter > 0)) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'toolDiameterPositive' }),
    }
  }

  const stepoverRatio = operation.stepover
  if (!(stepoverRatio > 0 && stepoverRatio <= 1)) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'stepoverRatioRange' }),
    }
  }

  const targetModels: Array<{ feature: SketchFeature; geometry: STLTransformedData }> = []
  for (const feature of modelFeatures) {
    const geometry = loadSTLTransformedGeometry(feature, project)
    if (!geometry) {
      return {
        ok: false,
        result: emptyResult(operation, { code: 'surface3dLoadFailed' }),
      }
    }
    targetModels.push({ feature, geometry })
  }

  let modelTopZ = -Infinity
  let modelBottomZ = Infinity
  // Flat-triangle area per Z, accumulated here because this is the one loop
  // that already visits every triangle (issue #682). It is what decides which
  // flat regions earn their own rough level further down; anywhere else it
  // would be a second pass over the whole mesh. Positions are transformed, so
  // the area is in final project mm^2 and comparable to the tool's own disc.
  const floorAreaByZ = new Map<number, number>()
  let triangleCount = 0

  for (const { geometry: { positions: transformedPos, index } } of targetModels) {
    triangleCount += index.length / 3
    for (let i = 0; i < index.length; i += 3) {
      const i1 = index[i] * 3
      const i2 = index[i + 1] * 3
      const i3 = index[i + 2] * 3

      const z1 = transformedPos[i1 + 2]
      const z2 = transformedPos[i2 + 2]
      const z3 = transformedPos[i3 + 2]

      if (z1 > modelTopZ) modelTopZ = z1
      if (z2 > modelTopZ) modelTopZ = z2
      if (z3 > modelTopZ) modelTopZ = z3

      if (z1 < modelBottomZ) modelBottomZ = z1
      if (z2 < modelBottomZ) modelBottomZ = z2
      if (z3 < modelBottomZ) modelBottomZ = z3

      if (Math.abs(z1 - z2) < 1e-6 && Math.abs(z2 - z3) < 1e-6) {
        const area = Math.abs(
          (transformedPos[i2] - transformedPos[i1]) * (transformedPos[i3 + 1] - transformedPos[i1 + 1])
          - (transformedPos[i3] - transformedPos[i1]) * (transformedPos[i2 + 1] - transformedPos[i1 + 1]),
        ) / 2
        floorAreaByZ.set(z1, (floorAreaByZ.get(z1) ?? 0) + area)
      }
    }
  }

  // Roughing and cleanup share setup coordinates and the same stock base.
  const stockFloor = modelBottomZ < 0 && !isBarStock(project.stock) ? 0 : -Infinity
  if (modelTopZ <= stockFloor) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'surface3dModelBelowStock' }),
    }
  }

  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  const axialLeave = Math.max(0, operation.stockToLeaveAxial)
  let effectiveBottom = Math.max(stockFloor, modelBottomZ + axialLeave)
  if (effectiveBottom > modelTopZ + 1e-6) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'surface3dStockToLeaveTooLarge' }),
    }
  }

  const safeZ = getOperationSafeZ(project)
  const stepoverDistance = tool.diameter * stepoverRatio
  const maxLinkDistance = stepoverDistance * 1.5
  const direction: CutDirection = operation.cutDirection ?? 'conventional'
  const initialInset = tool.radius + radialLeave
  const decimationTolerance = sliceDecimationTolerance(tool.radius, project.meta.units)
  const minStepover = 1 / DEFAULT_CLIPPER_SCALE
  const effectiveStepover = Math.max(stepoverDistance, minStepover)

  const modelSilhouettePaths = targetModels.flatMap(({ feature }) => modelSilhouetteClipperPaths(feature))
  const silhouetteArea = calculateClipperArea(modelSilhouettePaths)
  // Keep the tool-center envelope tight to the model outer wall. Rough/cleanup
  // only need enough radial band to retain a machinable outer-wall pass; they
  // should not create an extra floor-width pocket around the model.
  //
  // The envelope has to move out to pay for the decimation margin, because a
  // flat-bottomed model has a slice equal to its own silhouette: the margin then
  // eats straight into the outer-wall band, and `OUTER_WALL_MARGIN` is a single
  // micron. Without this the level collapses and reports
  // `surface3dFloorCollapsed`.
  //
  // The shift is **twice** the margin because the margin is applied by eroding
  // `clearablePaths`, and an erosion takes the band in from both sides at once —
  // the outer boundary moves in by `m` and the model island grows out by `m`, so
  // a band that started `2m` wider comes out exactly its original width. Net
  // effect on the cut: the outer wall keeps `stockToLeaveRadial + m` instead of
  // `stockToLeaveRadial`, the conservative direction and well inside what the
  // finish pass removes.
  //
  // Cached by shift so a mesh that never thins (shift 0, the overwhelmingly
  // common case) builds exactly one envelope, identical to the pre-#674 one.
  // The shift only ever grows as levels are processed, so a level is never
  // measured against an envelope narrower than the protection reaching it.
  const silhouetteUnion = unionClipperPaths(modelSilhouettePaths)
  const baseSilhouetteOffset = 2 * initialInset + Math.max(minStepover, OUTER_WALL_MARGIN)
  const outlineForFootprint = (footprintPaths: ClipperPath[], shift: number, centreInset = initialInset): ClipperPath[] => {
    let paths = offsetClipperPaths(footprintPaths, baseSilhouetteOffset + shift)
    if (regionMask) {
      paths = resolveRegionDomainArea(paths, regionMask, centreInset)
    }
    return paths
  }
  const outlineCache = new Map<number, ClipperPath[]>()
  const outlineForShift = (shift: number): ClipperPath[] => {
    // Quantized to the Clipper unit the offset would round to anyway, so near
    // identical shifts share one envelope.
    const key = Math.round(shift * DEFAULT_CLIPPER_SCALE)
    const cached = outlineCache.get(key)
    if (cached) return cached
    const paths = outlineForFootprint(silhouetteUnion, key / DEFAULT_CLIPPER_SCALE)
    outlineCache.set(key, paths)
    return paths
  }

  if (outlineForShift(0).length === 0) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'surface3dDegenerateBoundary' }),
    }
  }

  const modelFootprintPaths = unionClipperPaths(modelSilhouettePaths)
  const targetFeatureIds = new Set(target.featureIds)
  const relatedSubtracts = relatedSubtractFeatures(
    project,
    targetFeatureIds,
    modelFootprintPaths,
  )
  // A model can be embedded directly in a containing Add instead of a 2D
  // subtract pocket. That Add's exposed top is the same lower machining bound
  // as a pocket floor: mesh below it is buried material, not a roughing target.
  // Only use an Add that spans the model's own bottom and stops below its top;
  // a full-height base remains the established free-standing-model path.
  const containingAddFloorZ = relatedSubtracts.length === 0
    ? containingAddFeatures(project, targetFeatureIds, modelFootprintPaths, 0).reduce((floorZ, feature) => {
      const span = resolveFeatureZSpan(project, feature)
      return span.min <= modelBottomZ + Z_TOLERANCE
        && span.max > modelBottomZ + Z_TOLERANCE
        && span.max < modelTopZ - Z_TOLERANCE
        ? Math.max(floorZ, span.max)
        : floorZ
    }, -Infinity)
    : -Infinity
  const modelFloorZ = relatedSubtracts.length > 0
    ? relatedSubtracts.reduce((min, subtract) => Math.min(min, subtract.bottomZ), Infinity)
    : containingAddFloorZ
  if (Number.isFinite(modelFloorZ)) {
    effectiveBottom = Math.max(effectiveBottom, modelFloorZ + axialLeave)
    if (effectiveBottom > modelTopZ + 1e-6) {
      return {
        ok: false,
        result: emptyResult(operation, { code: 'surface3dNoDepthInPocket' }),
      }
    }
  }

  // The upper band may be finished material or absent. Neither is cut here.
  const cutCeiling = surfaceCutCeiling(project, modelFeatures)
  const stockTop = Math.min(cutCeiling, Math.max(modelTopZ, project.stock.thickness))
  if (effectiveBottom >= cutCeiling) {
    return { ok: false, result: emptyResult(operation, { code: 'surface3dNoStepLevels' }) }
  }
  const resolvedStepdown = options?.resolveStepdown?.({
    project,
    operation,
    tool,
    stockTop,
    modelTopZ,
    modelBottomZ,
    effectiveBottom,
  }) ?? operation.stepdown
  if (!(resolvedStepdown > 0)) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'stepdownPositive' }),
    }
  }

  const stepLevels = generateStepLevels(stockTop, effectiveBottom, resolvedStepdown)
  const subtractFloorLevels = relatedSubtracts.map((subtract) => subtract.bottomZ + axialLeave)
  // A flat region earns its own level only when the cutter could sit on it
  // (issue #682). Without this every distinct horizontal Z became a level, and
  // a quantized depth map has one per grey step: the reporter's 291k-triangle
  // relief carried 431 of them, spaced 18 um apart under a 3.175 mm cutter,
  // and the whole per-level pipeline ran 431 extra times to emit 431 skim
  // passes no machine needs. Dropping a level can only leave more material for
  // the finish pass, never less, so nothing here can move a contour toward the
  // model.
  //
  // `subtractFloorLevels` are exempt: those are the bottoms of 2D subtract
  // features, real machining floors that exist whether or not the mesh has a
  // plateau there.
  const floorAreaThreshold = minMachinableFloorArea(initialInset)
  const mergedFloorAreas = dedupeFloorAreasDescending(floorAreaByZ)
  const machinableFloorLevels = mergedFloorAreas.filter((entry) => entry.area >= floorAreaThreshold)
  // A plate top is a machining floor just as a subtract's bottom is (issue #773):
  // a stepdown that does not land on it leaves up to a whole stepdown standing on
  // the plate. Exempt from the area bound for the same reason as those floors. A
  // top at the stock top would be a level that cuts nothing.
  const addTopLevels = addFeatureTopZs(project, new Set(target.featureIds), outlineForShift(0))
    .map((top) => top + axialLeave)
    .filter((z) => z < stockTop - Z_TOLERANCE)
  const criticalLevels = dedupeZLevelsDescending([
    ...machinableFloorLevels.map((entry) => entry.z + axialLeave),
    ...subtractFloorLevels,
    ...addTopLevels,
  ])
  const roughLevels = dedupeZLevelsDescending([...stepLevels, ...criticalLevels].filter((z) => z >= stockFloor))
    .filter((z) => z <= stockTop + 1e-9 && z >= effectiveBottom - 1e-9)

  if (roughLevels.length === 0) {
    return {
      ok: false,
      result: emptyResult(operation, { code: 'surface3dNoStepLevels' }),
    }
  }

  const warnings: ToolpathWarning[] = []
  // The model's cutting envelope is its own outline, read off the mesh from the
  // related pocket's floor upward, and then bounded by that pocket. Two things
  // follow from that pair, and both are the point:
  //
  //  * The stored silhouette is an import-time outline and is only an
  //    approximation, so it cannot be the boundary the cutter approaches. The
  //    cumulative section is what Pocket and Surface Clean protect with
  //    (`buildCumulativeModelKeepOuts`), and it is taken from the floor up so
  //    mesh buried *below* the floor — which is stock, not model — cannot widen
  //    the envelope into a flat pass over ground the model never occupies.
  //  * The envelope is one footprint for the whole operation, not one per level.
  //    A per-level footprint collapses the envelope onto the model's own section
  //    at that Z, which rings a model that narrows with height and leaves the
  //    stock standing over its lower parts with no pass at all (issue #821).
  //
  // A model with no related subtract keeps its established outer-wall band: that
  // band is the whole domain, and it carries the pass along the outside wall.
  const useModelFloorEnvelope = operation.kind === 'rough_surface' && Number.isFinite(modelFloorZ)
  // A free-standing model takes the cumulative keep-out too when it can have an
  // undercut. The level loop below protects with the sections sampled at the
  // rough levels alone, and a lip those samples miss, lying wholly between two
  // of them or above the first one, is in none: a free-standing model was
  // roughed straight under its own undercuts, at every level below them. The
  // plan adds each slab's shadow, the first slab reaching up to the model's
  // top. A model that cannot have one skips the plan and its slab raster, and
  // resolves exactly as before.
  const lowestProtectionZ = roughLevels[roughLevels.length - 1] - axialLeave
  const hasTargetUndercut = operation.kind === 'rough_surface'
    && targetModels.some(({ geometry }) => modelMayHaveUndercut(geometry, lowestProtectionZ))
  const protectsTargetUndercuts = operation.kind === 'rough_surface' && (
    useModelFloorEnvelope || hasTargetUndercut
  )
  const envelopeProtectionLevels = protectsTargetUndercuts ? roughLevels.map((z) => z - axialLeave) : []
  const modelSectionPlan = protectsTargetUndercuts
    ? buildCumulativeModelKeepOutPlan(targetModels.map(({ feature, geometry }) => ({
      featureId: feature.id,
      geometry,
      silhouettePaths: modelSilhouetteClipperPaths(feature),
      decimationTolerance,
      units: project.meta.units,
    })), envelopeProtectionLevels, warnings)
    : null
  const modelKeepOutsByLevel = modelSectionPlan?.keepOutsByLevel
  // The deepest level is the pocket floor (or the model's own bottom when that
  // is lower), so this is the model standing above the floor.
  //
  // A free-standing model keeps its stored outline, joined with its undercuts
  // when it has any: those are grown past the true shadow, and where a lip is
  // the outline itself that growth would otherwise come out of the outer-wall
  // band, which is `OUTER_WALL_MARGIN` wide, and the pass along the lip would
  // collapse. Without an undercut there is no footprint here and the stored
  // outline's own envelope is used as before.
  const undercutPaths = modelSectionPlan?.undercutPaths ?? []
  const floorFootprintPaths = useModelFloorEnvelope
    ? modelKeepOutsByLevel?.get(envelopeProtectionLevels[envelopeProtectionLevels.length - 1]) ?? []
    : undercutPaths.length > 0
      ? unionClipperPaths([...silhouetteUnion, ...undercutPaths])
      : []
  const pocketEnvelopeCache = new Map<number, ClipperPath[]>()
  const pocketEnvelopeForShift = (shift: number): ClipperPath[] => {
    const key = Math.round(shift * DEFAULT_CLIPPER_SCALE)
    const cached = pocketEnvelopeCache.get(key)
    if (cached) return cached
    const paths = outlineForFootprint(floorFootprintPaths, key / DEFAULT_CLIPPER_SCALE)
    pocketEnvelopeCache.set(key, paths)
    return paths
  }

  const depthWarning = checkMaxCutDepthWarning(tool, Math.abs(stockTop - effectiveBottom))
  if (depthWarning) {
    warnings.push(depthWarning)
  }

  if (operation.debugToolpath) {
    warnings.push({ code: 'debug', params: { text: `Debug: Z range ${stockTop.toFixed(4)} -> ${modelBottomZ.toFixed(4)}, bottom ${effectiveBottom.toFixed(4)}` } })
    warnings.push({ code: 'debug', params: { text: `Debug: silhouette area = ${silhouetteArea.toFixed(4)}` } })
    warnings.push({ code: 'debug', params: { text: `Debug: flat Zs = ${mergedFloorAreas.length}, machinable at >= ${floorAreaThreshold.toFixed(4)} mm^2 = ${machinableFloorLevels.length}` } })
    warnings.push({ code: 'debug', params: { text: `Debug: floor candidate Zs = ${machinableFloorLevels.map((entry) => entry.z.toFixed(4)).join(', ')}` } })
    warnings.push({ code: 'debug', params: { text: `Debug: rough levels = ${roughLevels.map((z) => z.toFixed(4)).join(', ')}` } })
    warnings.push({ code: 'debug', params: { text: `Debug: mesh triangles = ${triangleCount}` } })
    warnings.push({ code: 'debug', params: { text: `Debug: initialInset=${initialInset.toFixed(4)} stepover=${effectiveStepover.toFixed(4)} stepdown=${resolvedStepdown.toFixed(4)}` } })
  }

  const levels: Resolved3DSurfaceLevel[] = []
  // `buildProtectedFootprintPaths` drops an add that contains the level outline
  // as base geometry, and dropping it used to mean ignoring it: a plate larger
  // than the grown outline was roughed straight through, which only went
  // unnoticed because a typical cutter grows the outline past a typical plate
  // (issue #773). What of those adds stands above the level, after the subtracts
  // cut into them, is protected instead. Only when it reaches the outline, so a
  // level that never touches it runs exactly the Clipper work it did before.
  // Cached by the dropped set, which changes only when the outline does.
  const retainedTargetIds = new Set(target.featureIds)
  const retainedByAddSet = new Map<string, RetainedMaterial | null>()
  const retainedPathsAtLevel = (protectionZ: number, envelopePaths: ClipperPath[]): ClipperPath[] => {
    const adds = containingAddFeatures(project, retainedTargetIds, envelopePaths, 0)
    if (adds.length === 0) return []
    const key = adds.map((feature) => feature.id).join('|')
    let material = retainedByAddSet.get(key)
    if (material === undefined) {
      material = buildRetainedMaterial(project, retainedTargetIds, adds)
      retainedByAddSet.set(key, material)
    }
    const footprint = material?.footprintAbove(protectionZ) ?? []
    return footprint.length > 0 && intersectClipperPaths(footprint, envelopePaths).length > 0 ? footprint : []
  }
  // Each target model's own section at a level, joined into one (issue #933).
  // A lone model is returned exactly as it always was. A model with no closed
  // section but open chains stands in by its silhouette, the same fallback a
  // lone model takes below, so one unclosed mesh cannot leave a hole in the
  // others' protection.
  const targetSectionAt = (protectionZ: number): ModelSection => {
    const sections = targetModels.map(({ feature, geometry }) => ({
      feature,
      section: modelSectionPlan?.sectionsByLevel.get(protectionZ)?.get(feature.id)
        ?? resolveClosedModelSection(geometry, protectionZ, decimationTolerance),
    }))
    if (sections.length === 1) return sections[0].section
    const paths: ClipperPath[] = []
    let deviation = 0
    for (const { feature, section } of sections) {
      if (section.deviation > deviation) deviation = section.deviation
      if (section.paths.length > 0) {
        appendAll(paths, section.paths)
      } else if (section.openChainCount > 0) {
        appendAll(paths, modelSilhouetteClipperPaths(feature).map((path) => [...path].reverse()))
        appendUniqueWarning(warnings, { code: 'surface3dOpenMesh' })
      }
    }
    return { paths: unionClipperPaths(paths), deviation, openChainCount: 0 }
  }

  // Models that are not targets are protected by what their mesh occupies, from
  // their top down (issue #933): a flat endmill removes the column above its
  // tip, so a level below a neighbour's bottom still may not clear under it.
  // Their stored silhouette, inside their own span only, was what protected
  // them before, and roughing cut up into them from below. Finish cleanup
  // shares this resolver and takes the same protection (issue #934).
  const protectsNeighbourMeshes = operation.kind === 'rough_surface' || operation.kind === 'finish_surface_cleanup'
  // An earlier, wider cutter works in a wider band round the model. Only a Rest
  // chain asks for it, to see where that cutter fits.
  const earlierInsets = options?.earlierInsets ?? []
  const earlierOutlineCache = new Map<string, ClipperPath[]>()
  const earlierOutline = (inset: number, shift: number): ClipperPath[] => {
    const key = `${inset}:${Math.round(shift * DEFAULT_CLIPPER_SCALE)}`
    let paths = earlierOutlineCache.get(key)
    if (!paths) {
      const footprint = !project.bands && floorFootprintPaths.length > 0 ? floorFootprintPaths : silhouetteUnion
      // That pass's own band is one micron wide for the cutter centre at the
      // model's foot. One cutter more keeps rounding from closing it.
      paths = outlineForFootprint(footprint, shift + 4 * inset - 2 * initialInset, inset)
      earlierOutlineCache.set(key, paths)
    }
    return paths
  }
  const neighbourPlan = protectsNeighbourMeshes
    ? neighbourModelKeepOutPlan(project, targetFeatureIds,
      earlierInsets.length > 0 ? earlierOutline(Math.max(...earlierInsets), 0) : outlineForShift(0), tool.diameter, decimationTolerance,
      roughLevels.map((z) => z - axialLeave), warnings)
    : null

  let protectedAbovePaths: ClipperPath[] = []
  let previousModelKeepOutPaths: ClipperPath[] = []
  let usedOpenSliceFallback = false
  // Running maximum of what decimation has actually cost so far. It is a
  // running maximum rather than this level's own figure because
  // `protectedAbovePaths` carries the levels above, already expanded by theirs.
  let appliedDecimation = 0

  for (const z of roughLevels) {
    const protectionZ = z - axialLeave
    const modelSection = targetSectionAt(protectionZ)
    const slicePaths = modelSection.paths
    if (modelSection.deviation > appliedDecimation) {
      appliedDecimation = modelSection.deviation
    }
    // A neighbour's sections are decimated too, and the same erosion below has
    // to pay for them.
    for (const section of neighbourPlan?.sectionsByLevel.get(protectionZ)?.values() ?? []) {
      if (section.deviation > appliedDecimation) appliedDecimation = section.deviation
    }
    const neighbourKeepOutPaths = neighbourPlan?.keepOutsByLevel.get(protectionZ) ?? []
    const activeSubtractPaths = relatedSubtracts.length > 0
      ? unionClipperPaths(
        relatedSubtracts
          // A related pocket's floor restricts how low its part of the model
          // can be roughed. Its top is the rim of an opening, not an upper
          // machining bound: a model can rise or widen through that rim.
          .filter((subtract) => z >= subtract.bottomZ - 1e-9)
          .flatMap((subtract) => subtract.paths),
      )
      : []
    // The model's envelope, bounded by the pocket it sits in. Inside the pocket
    // the boundary is that intersection, so no level reaches pocket area that
    // lies outside the model's own outline. A missing envelope — a slice sampler
    // top boundary, or no usable section at all — keeps the conservative stored
    // silhouette.
    const outlinePaths = !project.bands && floorFootprintPaths.length > 0
      ? pocketEnvelopeForShift(2 * appliedDecimation)
      : outlineForShift(2 * appliedDecimation)
    const levelOutlinePaths = relatedSubtracts.length > 0
      ? intersectClipperPaths(outlinePaths, activeSubtractPaths)
      : outlinePaths

    if (levelOutlinePaths.length === 0) {
      if (operation.debugToolpath) {
        warnings.push({ code: 'debug', params: { text: `Debug: Z=${z.toFixed(4)} outside active subtract pocket depth` } })
      }
      continue
    }

    // What the mesh actually occupies at this level: the cumulative keep-out
    // Pocket and Surface Clean protect with. This is the boundary the cutter
    // approaches, and it stands in for the stored silhouette wherever a level
    // would otherwise fall back to it.
    const modelKeepOutPaths = modelKeepOutsByLevel?.get(protectionZ) ?? []

    // Name the clamps that actually ate into this level, the same way the 2D
    // generators do. Avoiding a clamp without saying so leaves an unexplained
    // bare patch on the finished surface (issue #458).
    appendClampBlockedWarnings(
      warnings,
      clampsBlockingArea(project, levelOutlinePaths, { z, expansion: initialInset }),
    )
    const surroundingProtectedPaths = buildProtectedFootprintPaths(project, {
      targetFeatureIds: new Set(target.featureIds),
      z,
      // A tip on a plate top is touching it, not cutting it, and stock to leave
      // holds the tip that far above (issue #773).
      featureClearanceZ: protectionZ,
      featureExpansion: 0,
      tabExpansion: 0,
      clampExpansion: 0,
      machiningEnvelopePaths: levelOutlinePaths,
      excludeModels: protectsNeighbourMeshes,
      protectBelowBottom: protectsNeighbourMeshes,
    })
    // Stock to leave keeps the tip that far above a retained top, the same way
    // the mesh slice is taken at `protectionZ` rather than at `z`.
    const retainedPaths = retainedPathsAtLevel(protectionZ, levelOutlinePaths)

    // Last point before any mesh-driven Clipper work at this level, and the
    // first at which the driver is known. Everything above is either cached
    // slicing or 2D-feature work whose cost does not move with mesh density.
    const levelVertexCount = countPathVertices(slicePaths)
      + countPathVertices(protectedAbovePaths)
      + countPathVertices(surroundingProtectedPaths)
      + countPathVertices(retainedPaths)
      + countPathVertices(neighbourKeepOutPaths)
    if (levelVertexCount > DEFAULT_SURFACE_3D_SLICE_VERTEX_BUDGET) {
      return {
        ok: false,
        result: emptyResult(operation, {
          code: 'surface3dMeshTooDense',
          params: {
            z: z.toFixed(4),
            vertices: levelVertexCount,
            budget: DEFAULT_SURFACE_3D_SLICE_VERTEX_BUDGET,
          },
        }),
      }
    }

    let protectedAtLevel = unionClipperPaths([
      ...protectedAbovePaths,
      ...slicePaths,
      ...modelKeepOutPaths,
      ...surroundingProtectedPaths,
      ...retainedPaths,
      ...neighbourKeepOutPaths,
    ])

    if (modelSection.openChainCount > 0 && slicePaths.length === 0) {
      protectedAtLevel = unionClipperPaths([
        ...protectedAtLevel,
        ...modelFootprintPaths,
      ])
      if (!usedOpenSliceFallback) {
        warnings.push({ code: 'surface3dOpenMesh' })
        usedOpenSliceFallback = true
      }
    }

    const clearableWithin = (outline: ClipperPath[]): ClipperPath[] => {
      let clearablePaths = differenceClipperPaths(outline, protectedAtLevel)
      if (clearablePaths.length === 0) return clearablePaths
      // The erode/dilate pair is the pre-existing sliver cleanup; the extra
      // `appliedDecimation` on the erode is the decimation safety margin, and
      // it rides along for free (issue #674). Eroding by `a + m` and dilating by
      // `a` is an opening of `C (-) m`, and opening is anti-extensive, so the
      // result stays inside `C (-) m` — the keep-out therefore still contains
      // the true cross-section, and every consumer inherits it: `insetRegions`
      // for the cut, and `clearablePaths` itself, which `roughSurface.ts` insets
      // by the tool radius for its safe-link domain. A keep-out that shrank
      // there would let the link planner rule a travel move safe across
      // standing stock, which is why the margin cannot live at the
      // `buildInsetRegions` call site the plan first proposed — that reaches
      // `insetRegions` only.
      const cleanupEpsilon = 1e-3
      clearablePaths = offsetClipperPaths(
        offsetClipperPaths(clearablePaths, -(cleanupEpsilon + appliedDecimation)),
        cleanupEpsilon,
      )
      // A round bar only has material where its section at this Z does, so a
      // level never cuts beside the bar (#1054 slice 3). The clip is on the
      // material region, before the inset that carries the cutter radius, and
      // on the same shape `roughSurface.ts` insets for its safe-link domain, so
      // a link cannot be ruled safe across air the bar does not occupy.
      if (project.stock.shaped) {
        const strips = sectionStrips(project.stock, z).map(points => toClipperPath(points))
        const plan = toClipperPath(sampleProfilePoints(project.stock.profile))
        clearablePaths = strips.length ? intersectClipperPaths(intersectClipperPaths(clearablePaths, [plan]), strips) : []
      }
      const section = barSectionAtZ(project, z)
      if (section) {
        clearablePaths = section.halfWidth <= 0 ? [] : clipPathsToBarSection(section, clearablePaths)
      }
      return clearablePaths
    }
    const clearablePaths = clearableWithin(levelOutlinePaths)
    const earlier = earlierInsets.length === 0 ? {} : {
      earlierClearablePaths: earlierInsets.map((inset) => {
        const outline = earlierOutline(inset, 2 * appliedDecimation)
        return clearableWithin(relatedSubtracts.length > 0 ? intersectClipperPaths(outline, activeSubtractPaths) : outline)
      }),
    }

    if (operation.debugToolpath) {
      const sliceArea = calculateClipperArea(slicePaths)
      warnings.push({ code: 'debug', params: { text: `Debug: Z=${z.toFixed(4)} protectionZ=${protectionZ.toFixed(4)} sliceArea=${sliceArea.toFixed(4)} protectedAbovePaths=${protectedAbovePaths.length} clearable=${clearablePaths.length}` } })
    }

    const isCriticalFloorLevel = criticalLevels.some((criticalLevel) => sameZ(criticalLevel, z))
    let envelopeInsetPaths: ClipperPath[] | undefined
    if (options?.includeEnvelopeRegions) {
      let blockingUndercutPaths: ClipperPath[] = []
      if (hasTargetUndercut) {
        const sourceKeepOut = modelSection.openChainCount > 0 && slicePaths.length === 0
          ? modelKeepOutPaths
          : previousModelKeepOutPaths
        if (sourceKeepOut.length > 0) {
          const sliceMargin = Math.max(2 * decimationTolerance, 2 * appliedDecimation, 8 / DEFAULT_CLIPPER_SCALE)
          const grownSlice = slicePaths.length > 0 ? offsetClipperPaths(slicePaths, sliceMargin) : []
          const rawOverhang = grownSlice.length > 0 ? differenceClipperPaths(sourceKeepOut, grownSlice) : sourceKeepOut
          blockingUndercutPaths = rawOverhang.length > 0
            ? offsetClipperPaths(offsetClipperPaths(rawOverhang, -decimationTolerance), decimationTolerance)
            : []
        }
      }
      const envelopeProtected = unionClipperPaths([
        ...blockingUndercutPaths,
        ...surroundingProtectedPaths,
        ...retainedPaths,
        ...neighbourKeepOutPaths,
      ])
      let envelopeClearable = differenceClipperPaths(levelOutlinePaths, envelopeProtected)
      if (envelopeClearable.length > 0) {
        const cleanupEpsilon = 1e-3
        envelopeClearable = offsetClipperPaths(
          offsetClipperPaths(envelopeClearable, -(cleanupEpsilon + appliedDecimation)),
          cleanupEpsilon,
        )
        if (project.stock.shaped) {
          const strips = sectionStrips(project.stock, z).map(points => toClipperPath(points))
          const plan = toClipperPath(sampleProfilePoints(project.stock.profile))
          envelopeClearable = strips.length ? intersectClipperPaths(intersectClipperPaths(envelopeClearable, [plan]), strips) : []
        }
        const section = barSectionAtZ(project, z)
        if (section) {
          envelopeClearable = section.halfWidth <= 0 ? [] : clipPathsToBarSection(section, envelopeClearable)
        }
      }
      envelopeInsetPaths = envelopeClearable.length > 0
        ? offsetClipperPaths(envelopeClearable, -initialInset)
        : []
    }

    if (clearablePaths.length > 0) {
      const baseRegions = polyTreeToRegions(executeDifference(clearablePaths, []), [], [])
      const insetRegions = baseRegions.flatMap((baseRegion) => buildInsetRegions(baseRegion, initialInset, project.meta.units))
      if (insetRegions.length === 0) {
        if (isCriticalFloorLevel && !(envelopeInsetPaths && envelopeInsetPaths.length > 0)) {
          warnings.push({ code: 'surface3dFloorCollapsed', params: { z: z.toFixed(4) } })
        }
        if (operation.debugToolpath) {
          warnings.push({ code: 'debug', params: { text: `Debug: Z=${z.toFixed(4)} no machinable region after initial inset` } })
        }
        if (envelopeInsetPaths && envelopeInsetPaths.length > 0) {
          levels.push({
            z,
            clearablePaths,
            baseRegions,
            insetRegions: [],
            isCriticalFloorLevel,
            envelopeInsetPaths,
            ...earlier,
          })
        }
      } else {
        levels.push({
          z,
          clearablePaths,
          baseRegions,
          insetRegions,
          isCriticalFloorLevel,
          ...(envelopeInsetPaths !== undefined ? { envelopeInsetPaths } : {}),
          ...earlier,
        })
      }
    } else if (envelopeInsetPaths && envelopeInsetPaths.length > 0) {
      levels.push({
        z,
        clearablePaths: [],
        baseRegions: [],
        insetRegions: [],
        isCriticalFloorLevel,
        envelopeInsetPaths,
        ...earlier,
      })
    } else if (operation.debugToolpath) {
      warnings.push({ code: 'debug', params: { text: `Debug: Z=${z.toFixed(4)} fully protected — no clearance area` } })
    }

    // An open slice means the mesh has gaps here, so its closed part may not be
    // all of the model. Once that part fills nearly the whole outline, or there
    // is none, the whole outline is protected from here down. A slice without
    // gaps is trusted as it is: holes still open in it stay open below, however
    // much of the outline the model fills.
    const isSolidFloor = calculateClipperArea(slicePaths) > 0.95 * silhouetteArea
    if (modelSection.openChainCount > 0 && (isSolidFloor || slicePaths.length === 0)) {
      // The stored silhouette is an import-time outline and can diverge from
      // what the mesh occupies, so the mesh's own cumulative keep-out stands in
      // for it whenever there is one. With nothing closed there is no mesh
      // section to read a boundary from, which keeps the conservative fallback.
      const solidFloorPaths = useModelFloorEnvelope && slicePaths.length > 0 && modelKeepOutPaths.length > 0
        ? modelKeepOutPaths
        : modelFootprintPaths
      protectedAbovePaths = unionClipperPaths([
        ...protectedAbovePaths,
        ...solidFloorPaths,
      ])
    } else if (slicePaths.length > 0) {
      protectedAbovePaths = unionClipperPaths([
        ...protectedAbovePaths,
        ...slicePaths,
      ])
    }
    previousModelKeepOutPaths = modelKeepOutPaths
  }

  if (levels.length === 0) {
    warnings.push({ code: 'surface3dNoLevels' })
  }

  return {
    ok: true,
    resolved: {
      operationId: operation.id,
      safeZ,
      tool,
      direction,
      effectiveStepover,
      maxLinkDistance,
      decimationTolerance: appliedDecimation,
      regionMasked: regionMask !== null,
      levels,
      warnings,
    },
  }
}
