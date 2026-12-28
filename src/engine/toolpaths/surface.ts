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

import { findOperationTool } from '../../toolPolicy'
import { sectionStrips } from '../shapedStock'
import ClipperLib from 'clipper-lib'
import { createCurveClipper, offsetPathsWithCurves } from './curveChordEvidence'
import type { ToolpathWarning } from './warningCodes'
import { appendUniqueWarning } from './warningDedup'
import type { CutDirection, Operation, Point, Project, SketchFeature } from '../../types/project'
import { loadSTLTransformedGeometry } from '../csg'
import { createEntryPolicy, withEntryStartZ, withEntryHandoffFeedScale } from './entry'
import type {
  ClipperPath,
  PocketToolpathResult,
  ResolvedPocketBand,
  ResolvedPocketRegion,
  ResolvedPocketResult,
  ToolpathBounds,
  ToolpathMove,
  ToolpathPoint,
} from './types'
import {
  DEFAULT_CLIPPER_SCALE,
  applyContourDirection,
  checkMaxCutDepthWarning,
  flattenProfile,
  getOperationClearance,
  getOperationSafeZ,
  normalizeToolForProject,
  normalizeWinding,
  resolveFeatureZSpan,
  toClipperPath,
} from './geometry'
import {
  appendResidualCoreGuides,
  applyLevelFeed,
  buildContourLoops,
  buildInsetRegions,
  buildOffsetBandEngagementClassification,
  buildOffsetRegionTree,
  buildOffsetUnitFrontier,
  buildPocketParallelSegments,
  buildRingPerimeterIndex,
  contourStartPoint,
  createPocketTrochoidalBudget,
  createSharedEngagementTelemetry,
  cutSeedLeftoverExcursions,
  cutOffsetNodeRings,
  cutOffsetRegionNode,
  engagementRadialDepth,
  executeDifference,
  generateStepLevels,
  hasFatalPocketTrochoidalWarning,
  nextRoughSection,
  offsetSectionEntryPoint,
  offsetUnitEntryPoint,
  orderClosedContoursGreedy,
  orderClosedContoursGreedyPreservingRotation,
  orderNodesGreedy,
  orderOpenSegmentsGreedy,
  planRegionSeedLeftovers,
  polyTreeToRegions,
  retractToSafe,
  resolveBandBottomZ,
  resolveSlotFeedScale,
  resolveTrochoidalClearing,
  rotateContourToNearestEntry,
  SLOT_FEED_ADJACENCY_FACTOR,
  SLOT_FEED_ENGAGEMENT_FACTOR,
  SLOT_FEED_OWN_TRAIL_FACTOR,
  spliceTangentSLink,
  toClosedCutMoves,
  toOpenCutMoves,
  transitionLinksAtDepth,
  transitionToCutEntry,
  updateBounds,
} from './pocket'
import type { OffsetRegionNode } from './pocket'
import type { TrochoidalOperationBudget } from './trochoidalPath'
import { EngagementTelemetryAccumulator, nominalEngagement } from './engagement'
import { buildOffsetDomainCheck, pocketTangentLinkOptions } from './tangentLink'
import {
  beginXyLeadLevel,
  emitXyLead,
  emitXyLeadOut,
  closedContourFromMoves,
  resolveXyLeadOptions,
  rotateRingForLead,
  planWallLeadIn,
  roughingRingIsTheFinishedWall,
  warnXyLeadDeclined,
} from './xyLead'
import { buildWallCornerCleanupContour, hasWarnableSkippedWallCorner } from './wallCornerCleanup'
import { seedStartRadius, planSeedCircles, seedCircleContours } from './seedClearing'
import { areaCoverage, effectivePocketPattern, usesTangentLinks } from './pocketPatterns'
import { clearingControlApplies } from './clearingControls'
import type { SeedCirclePlan } from './seedClearing'
import { cornerSmoothingRadius, planContourSmoothing } from './offsetSmoothing'
import {
  buildRegionMask,
  splitFeatureTargets,
} from './regions'
import { resolveRegionDomainCentre } from './regionDomain'
import {
  buildCumulativeModelKeepOuts,
  type ImportedModelSection,
  modelSilhouetteClipperPaths,
  sliceDecimationTolerance,
} from './modelSection'
import {
  appendClampBlockedWarnings,
  buildExpandedTabFootprints,
  clampKeepOutPaths,
  clampsBlockingArea,
  differenceClipperPaths,
  intersectClipperPaths,
  unionClipperPaths,
} from './modelProtection'
import { expandFeatureGeometry, featureHasClosedGeometry } from '../../text'
import { barEntryStartZ, barSectionAtZ, clipPathsToBarSection } from './barSection'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { isFeatureFirst, perFeatureOperations, mergePocketToolpathResults } from './multiFeature'
import { appendAll } from './appendAll'
import type { LinkedRestDomain } from './linkedRest'

interface PolyTreeNode {
  IsHole(): boolean
  Contour(): ClipperPath
  Childs?: () => PolyTreeNode[]
  m_Childs?: PolyTreeNode[]
}

/** An open clearing face with additional boundaries from a compound operation. */
export interface SurfaceClearanceBoundary {
  paths: ClipperPath[]
  floorZ: number
  supportFeatureIds: string[]
  reservedPaths: ClipperPath[]
  restDomain?: LinkedRestDomain
}

interface SurfaceCleanBand extends ResolvedPocketBand {
  boundary?: SurfaceClearanceBoundary
  subjectPaths: ClipperPath[]
  protectedPaths: ClipperPath[]
  modelSections: ImportedModelSection[]
  regionMask: ReturnType<typeof buildRegionMask>
}

interface SurfaceCleanResult {
  operationId: string
  units: ResolvedPocketResult['units']
  bands: SurfaceCleanBand[]
  regionMask: ReturnType<typeof buildRegionMask>
  warnings: ToolpathWarning[]
}

/**
 * Merge one band's warnings into the operation's own list, uniquely.
 *
 * Each band builds a warning list of its own, so the same advisory reaches the
 * operation once per band as well as once per step level within one — the
 * shipped t-style example carried the identical sentence twelve times (issue
 * #754). Keyed exactly as `appendUniqueWarning` is, so an advisory naming a
 * different band Z still gets its own line.
 */
function appendUniqueWarnings(warnings: ToolpathWarning[], incoming: readonly ToolpathWarning[]): void {
  for (const warning of incoming) {
    appendUniqueWarning(warnings, warning)
  }
}

function executeClip(
  subjectPaths: ClipperPath[],
  clipPaths: ClipperPath[],
  clipType: number,
): PolyTreeNode {
  const clipper = createCurveClipper()
  if (subjectPaths.length > 0) {
    clipper.AddPaths(subjectPaths, ClipperLib.PolyType.ptSubject, true)
  }
  if (clipPaths.length > 0) {
    clipper.AddPaths(clipPaths, ClipperLib.PolyType.ptClip, true)
  }

  const polyTree = new ClipperLib.PolyTree()
  clipper.Execute(
    clipType,
    polyTree,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero,
  )
  return polyTree as PolyTreeNode
}

function executeClipPaths(
  subjectPaths: ClipperPath[],
  clipPaths: ClipperPath[],
  clipType: number,
): ClipperPath[] {
  const clipper = createCurveClipper()
  if (subjectPaths.length > 0) {
    clipper.AddPaths(subjectPaths, ClipperLib.PolyType.ptSubject, true)
  }
  if (clipPaths.length > 0) {
    clipper.AddPaths(clipPaths, ClipperLib.PolyType.ptClip, true)
  }

  const solution = new ClipperLib.Paths()
  clipper.Execute(
    clipType,
    solution,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero,
  )
  return solution as ClipperPath[]
}

function offsetPaths(paths: ClipperPath[], delta: number): ClipperPath[] {
  if (paths.length === 0) {
    return []
  }

  return offsetPathsWithCurves(paths, delta, ClipperLib.JoinType.jtMiter)
}

/** Every closed loop of a tool-centre region set, for the bar section's own tests. */
function surfaceRegionLoops(regions: readonly ResolvedPocketRegion[]): Point[][] {
  return regions.flatMap((region) => [region.outer, ...region.islands])
}

function flattenProfileToClipperPath(profile: SketchFeature['sketch']['profile'], scale = DEFAULT_CLIPPER_SCALE): ClipperPath {
  const flattened = flattenProfile(profile)
  return toClipperPath(normalizeWinding(flattened.points, false), scale)
}

function buildSurfaceCoverageRegions(
  subjectPaths: ClipperPath[],
  protectedPaths: ClipperPath[],
  regions: ResolvedPocketBand['regions'],
  toolRadius: number,
): ResolvedPocketRegion[] {
  const scale = DEFAULT_CLIPPER_SCALE

  if (subjectPaths.length === 0) {
    return []
  }

  // Expand the original subject and protected paths before subtraction so the
  // tool centre path respects the true protected-feature boundary rather than
  // the already-clipped edge.  AllowedArea = Offset(Subject, +r) - Offset(Protected, +r)
  const expandedSubjectPaths = offsetPaths(subjectPaths, toolRadius * scale)
  if (expandedSubjectPaths.length === 0) {
    return []
  }

  const expandedProtectedPaths = offsetPaths(protectedPaths, toolRadius * scale)
  const polyTree = executeClip(expandedSubjectPaths, expandedProtectedPaths, ClipperLib.ClipType.ctDifference)

  const targetFeatureIds = [...new Set(regions.flatMap((r) => r.targetFeatureIds))]
  const islandFeatureIds = [...new Set(regions.flatMap((r) => r.islandFeatureIds))]

  return polyTreeToRegions(polyTree, targetFeatureIds, islandFeatureIds, scale)
    .filter((region) => region.outer.length >= 3)
}

function surfaceRegionArea(regions: ResolvedPocketRegion[], keepIslands: boolean): ClipperPath[] {
  return regions.flatMap(({ outer, islands }) => outer.length >= 3 ? [
    toClipperPath(normalizeWinding(outer, false)),
    ...(keepIslands ? islands.map((island) => toClipperPath(normalizeWinding(island, true))) : []),
  ] : [])
}

function buildSurfaceCoverageRegionsAtLevel(
  project: Project,
  band: SurfaceCleanBand,
  z: number,
  modelKeepOutPaths: readonly ClipperPath[],
  toolRadius: number,
  radialLeave: number,
  clipToBar = true,
  ceiling = band.topZ,
): ResolvedPocketRegion[] {
  // The band's material is the target feature's footprint less what stands
  // above it. On a round bar that material only exists where the bar's section
  // at this Z does, so the clip goes on the **material** before the tool radius
  // expansion (#1054 slice 3) — the cutter's edge still reaches the bar's
  // surface, and the target's walls do not move.
  //
  // `clipToBar` is off for one caller only: the trochoidal plan asks whether a
  // channel *fits* the band, which is a property of the pocket rather than of
  // the crown it happens to resolve against.
  let subjectPaths = band.subjectPaths
  if (clipToBar && project.stock.shaped) {
    const strips = sectionStrips(project.stock, z, ceiling).map(points => toClipperPath(points))
    if (!strips.length) return []
    const plan = flattenProfileToClipperPath(project.stock.profile)
    subjectPaths = intersectClipperPaths(intersectClipperPaths(subjectPaths, [plan]), strips)
    if (subjectPaths.length === 0) return []
  }
  const section = clipToBar ? barSectionAtZ(project, z) : null
  if (section) {
    if (section.halfWidth <= 0) return []
    subjectPaths = clipPathsToBarSection(section, subjectPaths)
    if (subjectPaths.length === 0) return []
  }
  const protectedPaths = [...band.protectedPaths, ...modelKeepOutPaths]
  let coverageRegions = buildSurfaceCoverageRegions(subjectPaths, protectedPaths, band.regions, toolRadius)

  // Mask the tool-centre domain after expansion, retaining the compound
  // operation's protected islands even when a manual Region crosses them.
  if (band.regionMask) {
    const domain = unionClipperPaths(surfaceRegionArea(coverageRegions, !!band.boundary))
      .filter((path) => path.length >= 2)
    const masked = resolveRegionDomainCentre(domain, band.regionMask, toolRadius + radialLeave)
      .filter((path) => path.length >= 2)
    coverageRegions = polyTreeToRegions(executeDifference(masked, []), band.targetFeatureIds, band.islandFeatureIds)
      .filter((region) => region.outer.length >= 3)
  }

  const rest = clipToBar ? band.boundary?.restDomain : undefined
  if (!rest || coverageRegions.length === 0) return coverageRegions
  const eligible = differenceClipperPaths(subjectPaths, protectedPaths)
  const remaining = rest.area(z, eligible, surfaceRegionArea(coverageRegions, true))
  return polyTreeToRegions(executeDifference(remaining, []), band.targetFeatureIds, band.islandFeatureIds)
}

/** An add or subtract with its Z span and its place in project feature order. */
export interface SurfaceSolidFeature {
  feature: SketchFeature
  top: number
  span: { min: number; max: number }
  /** Index in project order — the order `buildBooleanModel` (`csg.ts`) folds features in. */
  order: number
}

export interface SolidFootprint {
  solid: SurfaceSolidFeature
  path: ClipperPath
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
}

export function solidFootprint(solid: SurfaceSolidFeature): SolidFootprint {
  const path = flattenProfileToClipperPath(solid.feature.sketch.profile)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const point of path) {
    minX = Math.min(minX, point.X)
    minY = Math.min(minY, point.Y)
    maxX = Math.max(maxX, point.X)
    maxY = Math.max(maxY, point.Y)
  }
  return { solid, path, bounds: { minX, minY, maxX, maxY } }
}

/**
 * Whether a subtract removes any protected material above `floorZ`: it must
 * share Z above the floor and area with at least one of the adds. The box test
 * only spares Clipper the pairs that cannot overlap.
 */
function subtractCarvesProtectedMaterial(
  subtract: SolidFootprint,
  adds: readonly SolidFootprint[],
  floorZ: number,
): boolean {
  const candidates = adds.filter((add) => (
    Math.min(subtract.solid.span.max, add.solid.span.max)
      > Math.max(subtract.solid.span.min, add.solid.span.min, floorZ)
    && subtract.bounds.minX < add.bounds.maxX && add.bounds.minX < subtract.bounds.maxX
    && subtract.bounds.minY < add.bounds.maxY && add.bounds.minY < subtract.bounds.maxY
  ))
  return candidates.length > 0
    && intersectClipperPaths(candidates.map(({ path }) => path), [subtract.path]).length > 0
}

/**
 * One slab's section: the features active across `topZ..bottomZ` folded in
 * project order, one run of a role at a time. A subtract reached before any add
 * has nothing to carve, exactly as in `buildBooleanModel`.
 */
function foldSlabSection(ordered: readonly SolidFootprint[], topZ: number, bottomZ: number): ClipperPath[] {
  let section: ClipperPath[] = []
  let run: ClipperPath[] = []
  let runIsAdd = true
  const flushRun = () => {
    if (run.length === 0) return
    section = runIsAdd ? unionClipperPaths([...section, ...run]) : differenceClipperPaths(section, run)
    run = []
  }

  for (const { solid, path } of ordered) {
    if (solid.span.max < topZ || solid.span.min > bottomZ) continue
    const isAdd = solid.feature.operation === 'add'
    if (isAdd !== runIsAdd) {
      flushRun()
      runIsAdd = isAdd
    }
    run.push(path)
  }
  flushRun()
  return section
}

/**
 * The sections of the material the model still has above a band floor, one per
 * slab (issue #759). `protectedMaterialPaths` is their union.
 *
 * Every add standing above the floor used to be protected by its whole
 * footprint with subtracts never consulted, so a full-thickness body blanked the
 * band of an island lowered inside a pocket cut into that body. Features are
 * prisms, so between consecutive span ends the model's section is constant:
 * each slab above the floor is folded in project order, and what stands above
 * the floor is the union of the slabs. Order is load-bearing — an add after a
 * subtract fills back in what it carved (`planning/BAND_RESOLVER_SEMANTICS.md`).
 *
 * A subtract joins only where it overlaps a protected add in XY and in Z above
 * the floor. With none the fold could only reproduce the add footprints, so
 * they are returned exactly as before and such projects stay byte-identical.
 */
export function protectedMaterialSections(
  protectedAdds: readonly SurfaceSolidFeature[],
  subtracts: readonly SolidFootprint[],
  floorZ: number,
): { carved: boolean; sections: ClipperPath[][] } {
  const standingSubtracts = subtracts.filter(({ solid }) => solid.span.max > floorZ)
  if (protectedAdds.length === 0 || standingSubtracts.length === 0) {
    return { carved: false, sections: [protectedAdds.map(({ feature }) => flattenProfileToClipperPath(feature.sketch.profile))] }
  }

  const adds = protectedAdds.map((solid) => solidFootprint(solid))
  const carvingSubtracts = standingSubtracts
    .filter((subtract) => subtractCarvesProtectedMaterial(subtract, adds, floorZ))
  if (carvingSubtracts.length === 0) {
    return { carved: false, sections: [adds.map(({ path }) => path)] }
  }

  const ordered = [...adds, ...carvingSubtracts].sort((left, right) => left.solid.order - right.solid.order)
  const breakpoints = [...new Set([floorZ, ...ordered.flatMap(({ solid }) => [solid.span.min, solid.span.max])])]
    .filter((z) => z >= floorZ)
    .sort((a, b) => b - a)
  return {
    carved: true,
    sections: breakpoints.slice(1).map((bottomZ, index) => foldSlabSection(ordered, breakpoints[index], bottomZ)),
  }
}

/**
 * The footprint of everything standing above a band floor. Uncarved add
 * footprints are returned as they are, not merged.
 */
export function protectedMaterialPaths(
  protectedAdds: readonly SurfaceSolidFeature[],
  subtracts: readonly SolidFootprint[],
  floorZ: number,
): ClipperPath[] {
  const { carved, sections } = protectedMaterialSections(protectedAdds, subtracts, floorZ)
  return carved ? unionClipperPaths(sections.flat()) : sections.flat()
}

function resolveSurfaceCleanRegions(
  project: Project,
  operation: Operation,
  boundary?: SurfaceClearanceBoundary,
): SurfaceCleanResult {
  const warnings: ToolpathWarning[] = []

  if (operation.kind !== 'surface_clean') {
    return {
      operationId: operation.id,
      units: project.meta.units,
      bands: [],
      regionMask: null,
      warnings: [{ code: 'surfaceCleanWrongKind' }],
    }
  }

  if (operation.target.source !== 'features' || operation.target.featureIds.length === 0) {
    return {
      operationId: operation.id,
      units: project.meta.units,
      bands: [],
      regionMask: null,
      warnings: [{ code: 'surfaceCleanNoTargets' }],
    }
  }

  const splitTargets = splitFeatureTargets(project, operation.target.featureIds)
  const regionMask = buildRegionMask(splitTargets.regionFeatures)
  const selectedTargetFeatures = splitTargets.machiningFeatures
  const validTargetSourceFeatures = selectedTargetFeatures
    .filter((feature) => feature.operation === 'add' || feature.operation === 'model')

  const targetFeatures = validTargetSourceFeatures
    .flatMap((feature) => expandFeatureGeometry(feature))
    .filter((feature) => feature.operation === 'add')
    .map((feature) => {
      const span = resolveFeatureZSpan(project, feature)
      return { feature, top: span.max }
    })

  if (!boundary && (validTargetSourceFeatures.length !== selectedTargetFeatures.length || splitTargets.missingFeatureIds.length > 0)) {
    warnings.push({ code: 'surfaceTargetsWrongRole' })
  }

  const closedTargetFeatures = targetFeatures.filter(({ feature }) => featureHasClosedGeometry(feature))
  if (!boundary && closedTargetFeatures.length !== targetFeatures.length) {
    warnings.push({ code: 'surfaceClosedProfilesOnly' })
  }

  if (!boundary && closedTargetFeatures.length === 0) {
    return {
      operationId: operation.id,
      units: project.meta.units,
      bands: [],
      regionMask,
      warnings: [...warnings, { code: 'surfaceCleanNoValidTargets' }],
    }
  }

  // Adds and subtracts in project feature order, so band protection can tell
  // material a later subtract removed from material still standing (#759).
  const resolvedFeatures = resolvedProjectFeatures(project)
  const modelFeatures = resolvedFeatures.filter(
    (feature) => feature.operation === 'model' && feature.kind === 'stl',
  )
  const modelSectionTool = findOperationTool(project, operation)
  const modelSectionTolerance = modelSectionTool
    ? sliceDecimationTolerance(normalizeToolForProject(modelSectionTool, project).radius, project.meta.units)
    : 0
  const modelSections: ImportedModelSection[] = modelFeatures.map((feature) => ({
    featureId: feature.id,
    geometry: loadSTLTransformedGeometry(feature, project),
    silhouettePaths: modelSilhouetteClipperPaths(feature),
    decimationTolerance: modelSectionTolerance,
    units: project.meta.units,
  }))
  const solidFeatures: SurfaceSolidFeature[] = resolvedFeatures
    .filter((feature) => feature.operation === 'add' || feature.operation === 'subtract')
    .flatMap((feature) => expandFeatureGeometry(feature))
    .filter((feature) => featureHasClosedGeometry(feature))
    .map((feature, order) => {
      const span = resolveFeatureZSpan(project, feature)
      return { feature, top: span.max, span, order }
    })
  const allAddFeatures = solidFeatures.filter(({ feature }) => feature.operation === 'add')
  // An STL subtract is cut from its mesh, not its silhouette prism
  // (`buildFeatureSolid`), so its footprint never proves the material under it
  // is gone: it must not uncover protected material.
  const subtractFootprints = solidFeatures
    .filter(({ feature }) => feature.operation === 'subtract' && feature.kind !== 'stl')
    .map((solid) => solidFootprint(solid))

  const depthLevels = boundary
    ? [project.stock.thickness, boundary.floorZ]
    : [...new Set([project.stock.thickness, ...closedTargetFeatures.map(({ top }) => top)])].sort((a, b) => b - a)
  const bands: SurfaceCleanBand[] = []

  for (let index = 0; index < depthLevels.length - 1; index += 1) {
    const topZ = depthLevels[index]
    const bottomZ = depthLevels[index + 1]
    if (Math.abs(topZ - bottomZ) <= Number.EPSILON) {
      continue
    }

    const activeTargets = closedTargetFeatures.filter(({ top }) => top <= bottomZ)
    if (!boundary && activeTargets.length === 0) {
      continue
    }

    let subjectPaths = boundary?.paths ?? activeTargets.map(({ feature }) => flattenProfileToClipperPath(feature.sketch.profile))
    const targetFeatureIds = boundary?.supportFeatureIds ?? activeTargets.map(({ feature }) => feature.id)
    // Protect any add feature whose top is above this band's floor — including
    // target features at higher levels that haven't been reached yet. Otherwise
    // the expanded subject of a lower target can sweep through a taller target.
    // Only what the model still has above the floor is protected (#759).
    const activeTargetIdSet = new Set(targetFeatureIds)
    const protectedFeatures = allAddFeatures.filter(({ top, feature }) => top > bottomZ && !activeTargetIdSet.has(feature.id))
    // A clamp standing over this band is protected exactly like a taller add
    // feature: `buildSurfaceCoverageRegions` grows every protected path by the
    // tool radius before subtracting it, which is why the keep-out is requested
    // with `expansion: 0` — asking for the radius here would apply it twice.
    appendClampBlockedWarnings(
      warnings,
      clampsBlockingArea(project, subjectPaths, { z: bottomZ, expansion: 0 }),
    )
    const protectedPaths = [
      ...protectedMaterialPaths(protectedFeatures, subtractFootprints, bottomZ),
      ...clampKeepOutPaths(project, { z: bottomZ, expansion: 0 }),
      ...(boundary?.reservedPaths ?? []),
      ...(boundary || project.stock.shaped ? buildExpandedTabFootprints(project, 0)
        .filter(({ topZ }) => topZ > bottomZ).flatMap(({ paths }) => paths) : []),
    ]
    subjectPaths = executeClipPaths(subjectPaths, protectedPaths, ClipperLib.ClipType.ctDifference)
    const polyTree = executeClip(subjectPaths, [], ClipperLib.ClipType.ctUnion)
    const regions = polyTreeToRegions(
      polyTree,
      targetFeatureIds,
      [...protectedFeatures.map(({ feature }) => feature.id), ...modelSections.map(({ featureId }) => featureId)],
    )

    if (regions.length === 0) {
      warnings.push({ code: 'bandNoRegions', params: { topZ, bottomZ } })
      continue
    }

    bands.push({
      topZ,
      bottomZ,
      ...(boundary ? { boundary } : {}),
      targetFeatureIds,
      islandFeatureIds: [...protectedFeatures.map(({ feature }) => feature.id), ...modelSections.map(({ featureId }) => featureId)],
      regions,
      subjectPaths,
      protectedPaths,
      modelSections,
      regionMask,
    })
  }

  if (bands.length === 0) {
    warnings.push({ code: 'surfaceNoBands' })
  }

  return {
    operationId: operation.id,
    units: project.meta.units,
    bands,
    regionMask,
    warnings,
  }
}

function generateRoughBandMoves(
  project: Project,
  band: SurfaceCleanBand,
  operation: Operation,
  safeZ: number,
  entryClearance: number,
  stepdown: number,
  toolRadius: number,
  stepoverDistance: number,
  maxLinkDistance: number,
  direction: CutDirection = 'conventional',
  telemetry: EngagementTelemetryAccumulator | null = null,
  trochoidalBudget: TrochoidalOperationBudget | null = null,
): { moves: ToolpathMove[]; stepLevels: number[]; warnings: ToolpathWarning[] } {
  const moves: ToolpathMove[] = []
  const warnings: ToolpathWarning[] = []
  const effectiveBottom = resolveBandBottomZ(band, operation)
  if (effectiveBottom === null) {
    return {
      moves,
      stepLevels: [],
      warnings: [{ code: 'surfaceBandNoRoughDepth', params: { topZ: band.topZ, bottomZ: band.bottomZ } }],
    }
  }

  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  // What the stored pattern actually clears with (issue #609): the declared
  // table decides, so the raster branch below and the seed gate further down
  // can no longer disagree about which patterns exist.
  const roughCoverage = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern))
  const stepLevels = generateStepLevels(band.topZ, effectiveBottom, stepdown)
  const modelKeepOutsByLevel = buildCumulativeModelKeepOuts(band.modelSections, stepLevels, warnings)
  const minStepover = 1 / DEFAULT_CLIPPER_SCALE
  // Trochoidal clearing (issue #789). `surface_clean` offered this pattern from
  // the day it shipped (#676) and never implemented it, so the rings were
  // traced as plain contours at `toolDiameter x stepover` — a heavier cut than
  // the panel's own pitch readout described, with nothing said. The resolver in
  // pocket.ts owns every number; the only thing special here is the basis:
  // `buildSurfaceCoverageRegionsAtLevel` returns a tool-centre domain, already
  // eroded by the tool radius, so both insets are measured from there.
  //
  // Resolved once per band, against the top level's coverage. Levels below
  // differ only by their model keep-outs, and the tight-spot scan is a pair of
  // Clipper offsets per region — per-level would pay that on every step to
  // re-raise warnings `appendUniqueWarning` then discards.
  const trochoidalPlan = roughCoverage.trochoidal
    ? resolveTrochoidalClearing({
      operation,
      units: project.meta.units,
      toolRadius,
      radialLeave,
      regions: stepLevels.length > 0
        ? buildSurfaceCoverageRegionsAtLevel(
          project,
          band,
          stepLevels[0],
          modelKeepOutsByLevel.get(stepLevels[0]) ?? [],
          toolRadius,
          radialLeave,
          false,
        )
        : [],
      regionsInsetBy: toolRadius,
      budget: trochoidalBudget,
      warnings,
    })
    : null
  if (roughCoverage.trochoidal && !trochoidalPlan) return { moves, stepLevels: [], warnings }
  const initialInset = trochoidalPlan?.inset ?? radialLeave
  const effectiveStepover = trochoidalPlan?.stepover ?? Math.max(stepoverDistance, minStepover)
  let currentPosition: ToolpathPoint | null = null
  const slotScale = resolveSlotFeedScale(operation)
  const slotDistance = Math.max(
    toolRadius * 2 * SLOT_FEED_ENGAGEMENT_FACTOR,
    effectiveStepover * SLOT_FEED_ADJACENCY_FACTOR,
  )

  if (roughCoverage.rasterSegments) {
    // Raster clearing has no ring for a lead to join, so a request here is
    // answered rather than dropped (issue #695).
    warnXyLeadDeclined(operation, false, band.regionMask !== null, (warning) => appendUniqueWarning(warnings, warning))

    for (let levelIndex = 0; levelIndex < stepLevels.length; levelIndex += 1) {
      const z = stepLevels[levelIndex]
      const coverageRegions = buildSurfaceCoverageRegionsAtLevel(
        project,
        band,
        z,
        modelKeepOutsByLevel.get(z) ?? [],
        toolRadius,
        radialLeave,
        true,
        stepLevels[levelIndex - 1] ?? band.topZ,
      )
      if (project.stock.shaped && !coverageRegions.length) {
        currentPosition = retractToSafe(moves, currentPosition, safeZ)
        continue
      }
      const roughRegions = coverageRegions.flatMap((region) => buildInsetRegions(region, initialInset, project.meta.units))
      if (roughRegions.length === 0) {
        appendUniqueWarning(warnings, { code: 'surfaceNoCleanupRegion', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
        currentPosition = retractToSafe(moves, currentPosition, safeZ)
        continue
      }

      const boundaryContours = applyContourDirection(buildContourLoops(roughRegions), direction)
      const segments = buildPocketParallelSegments(roughRegions, effectiveStepover, operation.pocketAngle)
      if (segments.length === 0) {
        appendUniqueWarning(warnings, { code: 'surfaceNoCleanupSegments', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
        currentPosition = retractToSafe(moves, currentPosition, safeZ)
        continue
      }

      const entryPolicy = withEntryHandoffFeedScale(
        createEntryPolicy(
          operation,
          toolRadius * 2,
          roughRegions,
          (warning) => appendUniqueWarning(warnings, warning),
        ),
        slotScale,
      )
      const levelEntryPolicy = withEntryStartZ(
        entryPolicy,
        project.stock.shaped || band.boundary?.restDomain ? safeZ
          : levelIndex === 0
            ? barEntryStartZ(project, z, surfaceRegionLoops(roughRegions), entryClearance, safeZ, toolRadius)
          : Math.min(safeZ, stepLevels[levelIndex - 1] + entryClearance),
      )
      const levelStartIndex = moves.length
      const orderedBoundaryContours = orderClosedContoursGreedy(
        boundaryContours,
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )

      for (const contour of orderedBoundaryContours) {
        const entryPoint = contourStartPoint(contour, z)
        currentPosition = transitionToCutEntry(
          moves,
          currentPosition,
          entryPoint,
          safeZ,
          maxLinkDistance,
          undefined,
          levelEntryPolicy,
        )
        const cutMoves = toClosedCutMoves(contour, z)
        appendAll(moves, cutMoves)
        currentPosition = cutMoves.at(-1)?.to ?? currentPosition
      }

      const orderedSegments = orderOpenSegmentsGreedy(
        segments,
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )

      for (const segment of orderedSegments) {
        const entryPoint = contourStartPoint(segment, z)
        currentPosition = transitionToCutEntry(
          moves,
          currentPosition,
          entryPoint,
          safeZ,
          maxLinkDistance,
          undefined,
          levelEntryPolicy,
        )
        const cutMoves = toOpenCutMoves(segment, z)
        appendAll(moves, cutMoves)
        currentPosition = cutMoves.at(-1)?.to ?? currentPosition
      }

      applyLevelFeed(
        moves,
        levelStartIndex,
        operation,
        slotScale,
        slotDistance,
        effectiveStepover * SLOT_FEED_OWN_TRAIL_FACTOR,
        toolRadius * 2,
        effectiveStepover,
        telemetry,
      )

      currentPosition = retractToSafe(moves, currentPosition, safeZ)
    }

    return { moves, stepLevels, warnings }
  }

  // Round joins on islands (bumps we clear around) when the option is on, so
  // the tool wraps convex corners smoothly without gouging; outer/wall rings
  // stay mitered and are filleted at emit time. Matches the pocket rough pass.
  const islandJoinType = operation.roundOutsideCorners
    ? ClipperLib.JoinType.jtRound
    : ClipperLib.JoinType.jtMiter
  const smoothRadius = cornerSmoothingRadius(operation.roundOutsideCorners, toolRadius, effectiveStepover)
  // Seeded circle clearing (issue #554). Full circles grow from each region's
  // clearance seed; the last is recorded as an island so each offset ring
  // stays one stepover outside the cleared disc. Both are independent inner
  // sections in the travel scheduler below. The pattern is the only gate: any
  // other value plans nothing and takes the previous path.
  const seedStart = roughCoverage.seedCircles
    ? seedStartRadius(operation, toolRadius)
    : 0
  const engagementCacheEnabled = telemetry !== null && operation.pocketFeedReduction === 'engagement'
  const wallCleanup = clearingControlApplies(operation.kind, 'cleanWallCorners') && operation.roundOutsideCorners
    && operation.cleanWallCorners === true
    ? {
      enabled: true,
      onFallback: (): void => appendUniqueWarning(warnings, { code: 'pocketWallCornerCleanupFallback' }),
    }
    : undefined

  const buildOffsetPlan = (z: number, ceiling: number) => {
    const coverageRegions = buildSurfaceCoverageRegionsAtLevel(
      project,
      band,
      z,
      modelKeepOutsByLevel.get(z) ?? [],
      toolRadius,
      radialLeave,
      true,
      ceiling,
    )
    const centreRegions = coverageRegions.flatMap((region) =>
      buildInsetRegions(region, initialInset, project.meta.units, ClipperLib.JoinType.jtMiter, islandJoinType))
    const seedPlans = new Map<OffsetRegionNode, SeedCirclePlan[]>()
    const regionTrees = centreRegions.map((region) => {
      const plans = seedStart > 0
        ? planSeedCircles(region, seedStart, effectiveStepover, toolRadius * 2, radialLeave)
        : []
      if (plans.length === 0) {
        const tree = buildOffsetRegionTree(region, effectiveStepover, project.meta.units, islandJoinType)
        // A trochoidal tree stops one PITCH short while each guide only sweeps
        // half a CHANNEL, so the innermost ring can leave a bar on the medial
        // axis. Same correction the pocket tree takes.
        if (trochoidalPlan) {
          appendResidualCoreGuides(tree, trochoidalPlan.channelWidth, toolRadius * 2, project.meta.units, islandJoinType)
        }
        return tree
      }

      const seeded = buildOffsetRegionTree(
        { ...region, islands: [...region.islands, ...plans.map((plan) => plan.island)] },
        effectiveStepover,
        project.meta.units,
        islandJoinType,
      )
      // The tree must OFFSET around the seed islands but must not CUT them:
      // seed stacks emit those exact laps separately, and `cutOffsetRegionNode`
      // emits every island of the node it is cutting. Restoring the root's
      // original island list drops the duplicates while the children retain the
      // seed islands that keep every outward ring clear.
      const tree: OffsetRegionNode = { region, children: seeded.children }
      seedPlans.set(tree, plans)
      return tree
    })
    const seedLeftovers = regionTrees.flatMap((tree) => planRegionSeedLeftovers(
      tree,
      seedPlans.get(tree) ?? [],
      effectiveStepover,
      project.meta.units,
      toolRadius,
      islandJoinType,
      direction,
      smoothRadius,
    ))
    const tangentLink = usesTangentLinks(operation.kind, operation.pocketPattern) && operation.roundLinkCorners
      ? pocketTangentLinkOptions(
        operation.roundLinkCorners,
        toolRadius * 2,
        regionTrees.map((tree) => tree.region),
      )
      : undefined
    const ringPerimeters = engagementCacheEnabled
      ? buildRingPerimeterIndex(regionTrees, direction, smoothRadius ?? null, wallCleanup !== undefined, toolRadius)
      : null
    const entryPolicy = withEntryHandoffFeedScale(
      createEntryPolicy(
        operation,
        toolRadius * 2,
        regionTrees.map((tree) => tree.region),
        (warning) => appendUniqueWarning(warnings, warning),
      ),
      slotScale,
    )
    // The protected model section can differ at every level, so all path
    // planning that depends on its tool-centre domain lives in this plan.
    const xyLeadPassOptions = !roughingRingIsTheFinishedWall(operation)
      ? undefined
      : resolveXyLeadOptions(
        operation,
        toolRadius * 2,
        regionTrees.map((tree) => tree.region),
        band.regionMask !== null,
        (warning) => appendUniqueWarning(warnings, warning),
      )
    return { entryPolicy, regionTrees, ringPerimeters, seedLeftovers, seedPlans, tangentLink, xyLeadPassOptions,
      emptySection: project.stock.shaped && coverageRegions.length === 0 }
  }

  for (let levelIndex = 0; levelIndex < stepLevels.length; levelIndex += 1) {
    const z = stepLevels[levelIndex]
    const plan = buildOffsetPlan(z, stepLevels[levelIndex - 1] ?? band.topZ)
    const levelEntryStartZ = project.stock.shaped || band.boundary?.restDomain ? safeZ : levelIndex === 0
      ? barEntryStartZ(
        project,
        z,
        surfaceRegionLoops(plan.regionTrees.map((tree) => tree.region)),
        entryClearance,
        safeZ,
        toolRadius,
      )
      : Math.min(safeZ, stepLevels[levelIndex - 1] + entryClearance)
    const levelEntryPolicy = withEntryStartZ(plan.entryPolicy, levelEntryStartZ)
    // The orbit entry starts from the same height as the contour entry, so a
    // deep band does not re-bore already-cleared air once per ring per level.
    const levelTrochoidal = trochoidalPlan?.ringOptions
      ? { ...trochoidalPlan.ringOptions, entryStartZ: levelEntryStartZ }
      : undefined
    const levelXyLead = beginXyLeadLevel(
      plan.xyLeadPassOptions,
      (warning) => appendUniqueWarning(warnings, warning),
    )

    if (plan.regionTrees.length === 0) {
      if (!plan.emptySection) warnings.push({ code: 'surfaceNoOffsetContours', params: { topZ: band.topZ, bottomZ: band.bottomZ } })
      currentPosition = retractToSafe(moves, currentPosition, safeZ)
      continue
    }

    const levelStartIndex = moves.length
    const remainingSeedPlans = plan.regionTrees.flatMap((tree) => plan.seedPlans.get(tree) ?? [])
    // A seed stack is an independent section. Its links are safe only inside
    // the stack, so every cross-section transition retracts before the
    // nearest-entry choice moves in XY.
    const cutSeedStack = (seedPlan: SeedCirclePlan): void => {
      currentPosition = retractToSafe(moves, currentPosition, safeZ)
      const circles = applyContourDirection(seedCircleContours(seedPlan, effectiveStepover), direction)
      let previousCircleEnd: ToolpathPoint | null = null
      for (const baseCircle of circles) {
        // A seed circle clears open floor; nothing it cuts survives into the
        // part, so it takes no lead (issue #695).
        const circle = rotateContourToNearestEntry(baseCircle, previousCircleEnd ?? currentPosition)
        const linkStartIndex = moves.length
        currentPosition = transitionToCutEntry(
          moves,
          currentPosition,
          contourStartPoint(circle, z),
          safeZ,
          maxLinkDistance,
          undefined,
          levelEntryPolicy,
        )
        let circleMoves = toClosedCutMoves(circle, z)
        const tangentSplice = spliceTangentSLink(
          moves,
          linkStartIndex,
          circle,
          circleMoves,
          plan.tangentLink,
        )
        if (tangentSplice) {
          circleMoves = tangentSplice.cutMoves
          currentPosition = tangentSplice.nextPosition
        }
        appendAll(moves, circleMoves)
        currentPosition = circleMoves.at(-1)?.to ?? currentPosition
        previousCircleEnd = currentPosition
      }
    }

    if (remainingSeedPlans.length === 0) {
      // Legacy schedule: each whole offset tree is one section competing on
      // its innermost entry. This is the plain `offset` path, and the
      // byte-identical fallback seeded_offset must keep when no seed fits.
      const remainingOffsetSections = plan.regionTrees.map((node) => ({ node, parent: null, depth: 0 }))
      while (remainingOffsetSections.length > 0) {
        const choice = nextRoughSection(
          remainingSeedPlans,
          remainingOffsetSections,
          (section, current, levelZ) => offsetSectionEntryPoint(
            section, current, levelZ, direction, smoothRadius, wallCleanup, toolRadius,
          ),
          currentPosition,
          z,
          effectiveStepover,
          direction,
        )
        const [section] = remainingOffsetSections.splice(choice.index, 1)
        // A separately scheduled offset section never inherits a short
        // direct-cut link from the previous section. Its XY travel is
        // explicitly at safe Z before the configured entry resumes cutting.
        currentPosition = retractToSafe(moves, currentPosition, safeZ)
        currentPosition = cutOffsetRegionNode(
          moves,
          section.node,
          z,
          safeZ,
          maxLinkDistance,
          currentPosition,
          'inner-first',
          {
            direction,
            loops: 'all',
            smoothRadius,
            depth: section.depth,
            entryPolicy: levelEntryPolicy,
            tangentLink: plan.tangentLink,
            wallCleanup,
            toolRadius,
            xyLead: levelXyLead,
            trochoidal: levelTrochoidal,
          },
          // The orbit emitter reports budget and guide failures through this
          // array; without it a ring that could not be emitted leaves its
          // channel full and says nothing.
          warnings,
        )
      }
    } else {
      // Seeded schedule (issue #575): offset work is a frontier of ring
      // units. A unit becomes eligible once its children are cut, which
      // preserves inner-first; after every seed stack or offset unit the next
      // entry is re-chosen globally from the actual endpoint, so seed stacks
      // and offset branches interleave instead of one whole tree draining
      // after its first selection. Links inside one tree stay direct (and
      // eligible for tangent S-curves); transitions from a seed stack or from
      // another tree travel at safe Z first — the same rule the legacy
      // section-to-section transitions used.
      const { frontier, pendingChildren, unitByNode } = buildOffsetUnitFrontier(
        plan.regionTrees,
        direction,
        smoothRadius,
        wallCleanup,
        toolRadius,
      )
      let previousUnitRoot: OffsetRegionNode | null = null
      while (remainingSeedPlans.length > 0 || frontier.length > 0) {
        const choice = nextRoughSection(
          remainingSeedPlans,
          frontier,
          offsetUnitEntryPoint,
          currentPosition,
          z,
          effectiveStepover,
          direction,
        )
        if (choice.kind === 'seed') {
          const [seedPlan] = remainingSeedPlans.splice(choice.index, 1)
          cutSeedStack(seedPlan)
          previousUnitRoot = null
          continue
        }

        const [unit] = frontier.splice(choice.index, 1)
        if (previousUnitRoot !== unit.root) {
          currentPosition = retractToSafe(moves, currentPosition, safeZ)
        }
        currentPosition = cutOffsetNodeRings(
          moves,
          unit.node,
          z,
          safeZ,
          maxLinkDistance,
          currentPosition,
          [],
          {
            direction,
            loops: 'all',
            smoothRadius,
            depth: unit.depth,
            entryPolicy: levelEntryPolicy,
            tangentLink: plan.tangentLink,
            wallCleanup,
            toolRadius,
            parent: unit.parent ?? undefined,
            xyLead: levelXyLead,
            trochoidal: levelTrochoidal,
          },
          warnings,
        )
        previousUnitRoot = unit.root
        const parentNode = unit.parent
        if (parentNode !== null) {
          const remaining = (pendingChildren.get(parentNode) ?? 0) - 1
          pendingChildren.set(parentNode, remaining)
          if (remaining <= 0) {
            const promoted = unitByNode.get(parentNode)
            if (promoted !== undefined) {
              frontier.push(promoted)
            }
          }
        }
      }
    }

    if (plan.seedLeftovers.length > 0) {
      currentPosition = cutSeedLeftoverExcursions(
        moves,
        plan.seedLeftovers,
        z,
        safeZ,
        currentPosition,
        levelEntryPolicy,
      )
    }

    const levelEndIndex = moves.length
    const engagementCache = plan.ringPerimeters !== null
      ? buildOffsetBandEngagementClassification(moves, levelStartIndex, levelEndIndex, { toolRadius, ringPerimeters: plan.ringPerimeters })
      : null

    applyLevelFeed(
      moves,
      levelStartIndex,
      operation,
      slotScale,
      slotDistance,
      effectiveStepover * SLOT_FEED_OWN_TRAIL_FACTOR,
      toolRadius * 2,
      effectiveStepover,
      telemetry,
      engagementCache,
    )

    currentPosition = retractToSafe(moves, currentPosition, safeZ)
  }

  return { moves, stepLevels, warnings }
}

function generateFinishBandMoves(
  project: Project,
  band: SurfaceCleanBand,
  ceiling: number,
  operation: Operation,
  safeZ: number,
  stepdown: number,
  toolRadius: number,
  stepoverDistance: number,
  maxLinkDistance: number,
  direction: CutDirection = 'conventional',
  telemetry: EngagementTelemetryAccumulator | null = null,
  trochoidalBudget: TrochoidalOperationBudget | null = null,
): { moves: ToolpathMove[]; stepLevels: number[]; warnings: ToolpathWarning[] } {
  const moves: ToolpathMove[] = []
  const warnings: ToolpathWarning[] = []
  const effectiveBottom = resolveBandBottomZ(band, operation)
  if (effectiveBottom === null) {
    return {
      moves,
      stepLevels: [],
      warnings: [{ code: 'surfaceBandNoFinishDepth', params: { topZ: band.topZ, bottomZ: band.bottomZ } }],
    }
  }

  if (!operation.finishWalls && !operation.finishFloor) {
    return {
      moves,
      stepLevels: [],
      warnings: [{ code: 'surfaceFinishBothDisabled' }],
    }
  }

  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  const modelKeepOutsByLevel = buildCumulativeModelKeepOuts(
    band.modelSections,
    generateStepLevels(band.topZ, effectiveBottom, stepdown),
    warnings,
  )
  const coverageRegions = buildSurfaceCoverageRegionsAtLevel(
    project,
    band,
    effectiveBottom,
    modelKeepOutsByLevel.get(effectiveBottom) ?? [],
    toolRadius,
    radialLeave,
    true,
    ceiling,
  )
  if (coverageRegions.length === 0) {
    if (project.stock.shaped) return { moves, stepLevels: [], warnings }
    return { moves, stepLevels: [], warnings: [{ code: 'surfaceNoFinishContours', params: { topZ: band.topZ, bottomZ: band.bottomZ } }] }
  }
  const finishDelta = radialLeave
  const finishRegions = coverageRegions.flatMap((region) => buildInsetRegions(region, finishDelta, project.meta.units))
  const slotScale = resolveSlotFeedScale(operation)
  const entryPolicy = withEntryHandoffFeedScale(
    createEntryPolicy(
      operation,
      toolRadius * 2,
      finishRegions,
      (warning) => appendUniqueWarning(warnings, warning),
    ),
    slotScale,
  )
  // The floor's first entry starts from the bar's surface over it instead of the
  // box top (#1054 slice 3), exactly as the rough band does.
  const levelEntryPolicy = withEntryStartZ(
    entryPolicy,
    barEntryStartZ(project, effectiveBottom, surfaceRegionLoops(finishRegions), getOperationClearance(project), safeZ, toolRadius),
  )
  // XY leads on the wall contours (issue #695): this is the pass the feature
  // exists for. The wall contour IS the finished wall, and without a lead the
  // cutter reaches it by dropping onto it, rubbing a witness line down the
  // surface. Mirrors pocket.ts's wall block exactly — the two are siblings and
  // every gap in one has historically been a gap in the other.
  const wallLeadOptions = operation.finishWalls
    ? resolveXyLeadOptions(
      operation,
      toolRadius * 2,
      finishRegions,
      band.regionMask !== null,
      (warning) => appendUniqueWarning(warnings, warning),
    )
    : undefined
  let wallContours = operation.finishWalls ? applyContourDirection(buildContourLoops(finishRegions), direction) : []
  // "Round wall corners" acts on the ring that defines the wall (issue #622).
  // In a finish pass that ring is the WALL CONTOUR, cut in its own block below
  // -- not the outermost floor ring, which is where this used to land. This is
  // the same defect D5 fixed in pocket.ts's `generateFinishBandMoves`; this
  // function is its sibling copy and carried it unchanged, exactly as D1's gap
  // was mirrored here as D2. The outermost floor ring sits one stepover inside
  // the wall path, so rounding it rounded nothing the wall is made of while the
  // wall contour stayed a sharp mitered corner in every variant.
  const wallCornerCleanupEnabled = clearingControlApplies(operation.kind, 'cleanWallCorners')
    && operation.roundOutsideCorners && operation.cleanWallCorners === true
  const onWallCleanupFallback = (): void => appendUniqueWarning(warnings, {
    code: 'pocketWallCornerCleanupFallback',
  })
  // Round the wall contour and clean each corner immediately afterwards, the
  // same construction the rough wall ring uses: the arc gives up coverage in
  // the corner and the cleanup loop traverses the exact sharp source span to
  // put it back. A corner whose arc or return leaves the tool-centre domain
  // keeps its exact sharp geometry, so one reflex corner costs only itself.
  let wallRotationPreserved = false
  if (wallCornerCleanupEnabled && wallContours.length > 0) {
    const wallSmoothRadius = cornerSmoothingRadius(true, toolRadius, stepoverDistance)
    if (wallSmoothRadius) {
      const isInsideDomain = buildOffsetDomainCheck(finishRegions)
      // wallContours is already direction-applied above.
      wallContours = wallContours.map((directed) => {
        const plan = planContourSmoothing(directed, wallSmoothRadius)
        const cleaned = buildWallCornerCleanupContour(plan, { isInsideDomain })
        if (!cleaned) {
          onWallCleanupFallback()
          return directed
        }
        if (hasWarnableSkippedWallCorner(plan.sourcePoints, cleaned.skippedCorners, isInsideDomain)) {
          onWallCleanupFallback()
        }
        if (cleaned.cleanupCount > 0) wallRotationPreserved = true
        return cleaned.points
      })
    }
  }
  const minFloorStepover = 1 / DEFAULT_CLIPPER_SCALE
  const finishCoverage = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern))
  const isParallelPocket = finishCoverage.rasterSegments
  // A trochoidal finish FLOOR orbits its rings; the walls stay a contour, which
  // is `isTrochoidalPocket`'s `finishFloor` term (issue #789). A floor-only
  // finish never reaches the rough band above, so this is the only place the
  // channel geometry and its warnings get raised for it.
  const floorTrochoidalPlan = finishCoverage.trochoidal && operation.finishFloor
    ? resolveTrochoidalClearing({
      operation,
      units: project.meta.units,
      toolRadius,
      radialLeave,
      regions: coverageRegions,
      regionsInsetBy: toolRadius,
      budget: trochoidalBudget,
      warnings,
    })
    : null
  if (finishCoverage.trochoidal && operation.finishFloor && !floorTrochoidalPlan) {
    return { moves, stepLevels: [], warnings }
  }
  // The floor spaces its rings by the CHANNEL, not the cutter — the same
  // correction pocket's floor takes, and the reason the panel's pitch readout
  // and the emitted program agree.
  const floorStepover = floorTrochoidalPlan?.stepover ?? Math.max(stepoverDistance, minFloorStepover)
  const floorSmoothRadius = cornerSmoothingRadius(operation.roundOutsideCorners, toolRadius, floorStepover)
  const floorIslandJoin = operation.roundOutsideCorners
    ? ClipperLib.JoinType.jtRound
    : ClipperLib.JoinType.jtMiter
  // Seeded circle clearing on the finish floor (issue #579): the same phase 1
  // the rough pass runs (issue #554), planned against each region the floor
  // tree is actually built from so every circle fits whole. Each plan's last
  // circle is injected as an island so the rings offset around — but never
  // cut — the seed discs; the root keeps its original islands because the
  // seed stacks emit those exact laps separately.
  const floorSeedStart = finishCoverage.seedCircles
    ? seedStartRadius(operation, toolRadius)
    : 0
  const floorSeedPlans = new Map<OffsetRegionNode, SeedCirclePlan[]>()
  const floorTrees = operation.finishFloor && !isParallelPocket
    ? finishRegions
      .flatMap((region) => buildInsetRegions(region, 0, project.meta.units))
      .flatMap((region) => buildInsetRegions(region, floorStepover, project.meta.units, ClipperLib.JoinType.jtMiter, floorIslandJoin))
      .flatMap((region) => {
        const plans = floorSeedStart > 0
          ? planSeedCircles(region, floorSeedStart, floorStepover, toolRadius * 2, radialLeave)
          : []
        if (plans.length === 0) {
          const tree = buildOffsetRegionTree(region, floorStepover, project.meta.units, floorIslandJoin)
          if (floorTrochoidalPlan) {
            appendResidualCoreGuides(tree, floorTrochoidalPlan.channelWidth, toolRadius * 2, project.meta.units, floorIslandJoin)
          }
          return [tree]
        }
        const seeded = buildOffsetRegionTree(
          { ...region, islands: [...region.islands, ...plans.map((plan) => plan.island)] },
          floorStepover,
          project.meta.units,
          floorIslandJoin,
        )
        // The tree must OFFSET around the seed islands but must not CUT them:
        // seed stacks emit those exact laps separately, and `cutOffsetRegionNode`
        // emits every island of the node it is cutting. Restoring the root's
        // original island list drops the duplicates while the children retain the
        // seed islands that keep every outward ring clear.
        const tree: OffsetRegionNode = { region, children: seeded.children }
        floorSeedPlans.set(tree, plans)
        return [tree]
      })
    : []
  // Leftover excursions on the floor tree (issue #576), same construction as
  // the rough band's.
  const floorSeedLeftovers = floorTrees.flatMap((tree) => planRegionSeedLeftovers(
    tree,
    floorSeedPlans.get(tree) ?? [],
    floorStepover,
    project.meta.units,
    toolRadius,
    floorIslandJoin,
    direction,
    floorSmoothRadius,
  ))
  // Tangential link junctions for the offset floor rings; the domain is the
  // wall-finish tool-centre path (finishRegions), which is the hard boundary a
  // floor-ring link may sweep up to. Which kinds link on which patterns is
  // usesTangentLinks's call (#616), same as the rough band above.
  const floorTangentLink = usesTangentLinks(operation.kind, operation.pocketPattern) && operation.finishFloor
    ? pocketTangentLinkOptions(
      operation.roundLinkCorners,
      toolRadius * 2,
      finishRegions,
    )
    : undefined
  const floorSegments = operation.finishFloor && isParallelPocket
    ? buildPocketParallelSegments(finishRegions, stepoverDistance, operation.pocketAngle)
    : []
  if (
    wallContours.length === 0
    && floorTrees.length === 0
    && floorSegments.length === 0
  ) {
    return {
      moves,
      stepLevels: [],
      warnings: [{ code: 'surfaceNoFinishContours', params: { topZ: band.topZ, bottomZ: band.bottomZ } }],
    }
  }

  const wallStepLevels = operation.finishWalls ? [effectiveBottom] : []
  const floorStepLevels = operation.finishFloor ? [effectiveBottom] : []
  let currentPosition: ToolpathPoint | null = null

  // Floor before walls: when roughing left axial stock, a wall pass at final
  // depth would slot through the uncleared floor skin at full feed. Cutting
  // the floor first removes that skin (with its first pass at the reduced
  // slot feed), so the wall pass only shaves the radial stock — and cutting
  // walls last leaves the cleanest final wall surface.
  // One feed classification for the whole band level, floor and walls together
  // (issue #622) -- the same fix as the pocket finish band, which this function
  // mirrors. Classifying only the floor block left every wall cut at full feed
  // regardless of engagement, in both reduction modes.
  const levelStartIndex = moves.length
  for (const z of floorStepLevels) {
    const remainingSeedPlans = floorTrees.flatMap((tree) => floorSeedPlans.get(tree) ?? [])
    if (remainingSeedPlans.length === 0) {
      const orderedTrees = orderNodesGreedy(
        floorTrees,
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )
      for (const tree of orderedTrees) {
        currentPosition = cutOffsetRegionNode(
          moves,
          tree,
          z,
          safeZ,
          maxLinkDistance,
          currentPosition,
          'inner-first',
          {
            direction,
            loops: 'all',
            smoothRadius: floorSmoothRadius,
            depth: 0,
            entryPolicy: levelEntryPolicy,
            tangentLink: floorTangentLink,
            toolRadius,
            trochoidal: floorTrochoidalPlan?.ringOptions,
          },
          warnings,
        )
      }
    } else {
      // Seeded schedule (issue #575 machinery, shared with the rough pass):
      // offset work is a frontier of ring units, and after every seed stack or
      // offset unit the next entry is re-chosen globally from the actual
      // endpoint. A seed stack is an independent section — its links are only
      // safe inside the stack — so every cross-section transition retracts
      // before the nearest-entry choice moves in XY.
      const { frontier, pendingChildren, unitByNode } = buildOffsetUnitFrontier(
        floorTrees,
        direction,
        floorSmoothRadius,
        undefined,
        toolRadius,
      )
      let previousUnitRoot: OffsetRegionNode | null = null
      const cutSeedStack = (seedPlan: SeedCirclePlan): void => {
        currentPosition = retractToSafe(moves, currentPosition, safeZ)
        const circles = applyContourDirection(
          seedCircleContours(seedPlan, floorStepover),
          direction,
        )
        let previousCircleEnd: ToolpathPoint | null = null
        for (const baseCircle of circles) {
          const circle = rotateContourToNearestEntry(baseCircle, previousCircleEnd ?? currentPosition)
          const linkStartIndex = moves.length
          currentPosition = transitionToCutEntry(
            moves,
            currentPosition,
            contourStartPoint(circle, z),
            safeZ,
            maxLinkDistance,
            undefined,
            levelEntryPolicy,
          )
          let circleMoves = toClosedCutMoves(circle, z)
          const tangentSplice = spliceTangentSLink(
            moves,
            linkStartIndex,
            circle,
            circleMoves,
            floorTangentLink,
          )
          if (tangentSplice) {
            circleMoves = tangentSplice.cutMoves
            currentPosition = tangentSplice.nextPosition
          }
          appendAll(moves, circleMoves)
          currentPosition = circleMoves.at(-1)?.to ?? currentPosition
          previousCircleEnd = currentPosition
        }
      }
      while (remainingSeedPlans.length > 0 || frontier.length > 0) {
        const choice = nextRoughSection(
          remainingSeedPlans,
          frontier,
          offsetUnitEntryPoint,
          currentPosition,
          z,
          floorStepover,
          direction,
        )
        if (choice.kind === 'seed') {
          const [seedPlan] = remainingSeedPlans.splice(choice.index, 1)
          cutSeedStack(seedPlan)
          previousUnitRoot = null
          continue
        }

        const [unit] = frontier.splice(choice.index, 1)
        if (previousUnitRoot !== unit.root) {
          currentPosition = retractToSafe(moves, currentPosition, safeZ)
        }
        currentPosition = cutOffsetNodeRings(
          moves,
          unit.node,
          z,
          safeZ,
          maxLinkDistance,
          currentPosition,
          [],
          {
            direction,
            loops: 'all',
            smoothRadius: floorSmoothRadius,
            depth: unit.depth,
            entryPolicy: levelEntryPolicy,
            tangentLink: floorTangentLink,
            toolRadius,
            parent: unit.parent ?? undefined,
            trochoidal: floorTrochoidalPlan?.ringOptions,
          },
          warnings,
        )
        previousUnitRoot = unit.root
        const parentNode = unit.parent
        if (parentNode !== null) {
          const remaining = (pendingChildren.get(parentNode) ?? 0) - 1
          pendingChildren.set(parentNode, remaining)
          if (remaining <= 0) {
            const promoted = unitByNode.get(parentNode)
            if (promoted !== undefined) {
              frontier.push(promoted)
            }
          }
        }
      }
    }

    if (floorSeedLeftovers.length > 0) {
      currentPosition = cutSeedLeftoverExcursions(
        moves,
        floorSeedLeftovers,
        z,
        safeZ,
        currentPosition,
        levelEntryPolicy,
      )
    }

    const orderedFloorSegments = orderOpenSegmentsGreedy(
      floorSegments,
      currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
    )
    for (const segment of orderedFloorSegments) {
      const entryPoint = contourStartPoint(segment, z)
      currentPosition = transitionToCutEntry(
        moves,
        currentPosition,
        entryPoint,
        safeZ,
        maxLinkDistance,
        undefined,
        levelEntryPolicy,
      )
      const cutMoves = toOpenCutMoves(segment, z)
      appendAll(moves, cutMoves)
      currentPosition = cutMoves.at(-1)?.to ?? currentPosition
    }

    currentPosition = retractToSafe(moves, currentPosition, safeZ)
  }

  for (const z of wallStepLevels) {
    const levelWallLead = beginXyLeadLevel(
      wallLeadOptions,
      (warning) => appendUniqueWarning(warnings, warning),
    )
    // A cleaned wall contour carries its cleanup excursions at fixed points in
    // the sequence; re-seaming it to the nearest entry would cut into the
    // middle of one. Preserve the rotation whenever cleanup actually ran, the
    // same call pocket.ts's wall block makes through `cutClosedContours`.
    const start = currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null
    const orderedWallContours = wallRotationPreserved
      ? orderClosedContoursGreedyPreservingRotation(wallContours, start)
      : orderClosedContoursGreedy(wallContours, start)

    for (const baseContour of orderedWallContours) {
      const isFullEntry = !transitionLinksAtDepth(
        currentPosition,
        contourStartPoint(baseContour, z),
        safeZ,
        maxLinkDistance,
      )
      const leadPlan = planWallLeadIn(levelWallLead, baseContour, isFullEntry, currentPosition)
      const contour = rotateRingForLead(baseContour, leadPlan)
      currentPosition = transitionToCutEntry(
        moves,
        currentPosition,
        leadPlan ? { x: leadPlan.staging.x, y: leadPlan.staging.y, z } : contourStartPoint(contour, z),
        safeZ,
        maxLinkDistance,
        undefined,
        levelEntryPolicy,
      )
      if (leadPlan && levelWallLead) {
        currentPosition = emitXyLead(moves, currentPosition, leadPlan, z, levelWallLead.options, 'lead_in')
      }
      const cutMoves = toClosedCutMoves(contour, z)
      appendAll(moves, cutMoves)
      currentPosition = cutMoves.at(-1)?.to ?? currentPosition
      // Per contour, not per level: an exit emitted once at the end leaves
      // every wall but the last being departed by stopping and travelling away.
      const cutContour = closedContourFromMoves(cutMoves)
      if (cutContour !== null) {
        currentPosition = emitXyLeadOut(moves, currentPosition, cutContour, z, levelWallLead)
      }
    }

    currentPosition = retractToSafe(moves, currentPosition, safeZ)
  }

  const slotDistance = Math.max(
    toolRadius * 2 * SLOT_FEED_ENGAGEMENT_FACTOR,
    floorStepover * SLOT_FEED_ADJACENCY_FACTOR,
  )
  applyLevelFeed(
    moves,
    levelStartIndex,
    operation,
    slotScale,
    slotDistance,
    floorStepover * SLOT_FEED_OWN_TRAIL_FACTOR,
    toolRadius * 2,
    floorStepover,
    telemetry,
  )

  return {
    moves,
    stepLevels: [...new Set([...wallStepLevels, ...floorStepLevels])].sort((a, b) => b - a),
    warnings,
  }
}

export function generateSurfaceCleanToolpath(
  project: Project,
  operation: Operation,
  boundary?: SurfaceClearanceBoundary,
): PocketToolpathResult {
  const isTrochoidal = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern)).trochoidal
  if (!boundary && isFeatureFirst(operation, project)) {
    const parts = perFeatureOperations(operation, project)
    const sharedTelemetry = createSharedEngagementTelemetry(project, operation)
    // The ceiling is what ONE operation may emit, so every per-feature target
    // draws on the same budget — created here rather than per target, for the
    // reason planning/TROCHOIDAL_EDGE_DESIGN.md § Machining order gives.
    const sharedTrochoidalBudget = isTrochoidal ? createPocketTrochoidalBudget() : null
    const results = parts.map((subOp) =>
      generateSurfaceCleanToolpathSingle(project, subOp, sharedTelemetry, sharedTrochoidalBudget))
    // `mergePocketToolpathResults` concatenates with no failure check, so a
    // target that failed closed would be silently skipped while its neighbours
    // were cut. Multi-target trochoidal stays atomic.
    if (isTrochoidal && results.some((part) => hasFatalPocketTrochoidalWarning(part.warnings))) {
      return {
        operationId: operation.id,
        moves: [],
        warnings: results.flatMap((part) => part.warnings),
        bounds: null,
        stepLevels: [],
        ...(sharedTelemetry ? { engagementTelemetry: sharedTelemetry.toTelemetry() } : {}),
      }
    }
    const merged = mergePocketToolpathResults(operation.id, results, { orderBlocks: 'nearest' })
    return sharedTelemetry
      ? { ...merged, engagementTelemetry: sharedTelemetry.toTelemetry() }
      : merged
  }
  return generateSurfaceCleanToolpathSingle(
    project,
    operation,
    undefined,
    isTrochoidal ? createPocketTrochoidalBudget() : null,
    boundary,
  )
}

function generateSurfaceCleanToolpathSingle(
  project: Project,
  operation: Operation,
  sharedTelemetry?: EngagementTelemetryAccumulator | null,
  trochoidalBudget: TrochoidalOperationBudget | null = null,
  boundary?: SurfaceClearanceBoundary,
): PocketToolpathResult {
  const resolved = resolveSurfaceCleanRegions(project, operation, boundary)
  const toolRecord = findOperationTool(project, operation)

  if (!toolRecord) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...resolved.warnings, { code: 'noToolAssigned' }],
      bounds: null,
      stepLevels: [],
    }
  }

  const tool = normalizeToolForProject(toolRecord, project)
  if (!(tool.diameter > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...resolved.warnings, { code: 'toolDiameterPositive' }],
      bounds: null,
      stepLevels: [],
    }
  }

  if (!(operation.stepdown > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...resolved.warnings, { code: 'stepdownPositive' }],
      bounds: null,
      stepLevels: [],
    }
  }

  const safeZ = getOperationSafeZ(project)
  const entryClearance = getOperationClearance(project)
  const stepoverDistance = tool.diameter * operation.stepover
  const maxLinkDistance = tool.diameter
  const direction = operation.cutDirection ?? 'conventional'
  // Reported against the bar the feed decision uses (`applyLevelFeed` passes
  // `engagementRadialDepth`), and the one the feature-first path already uses
  // via `createSharedEngagementTelemetry`. For a contour pattern that is the
  // same number as `effectiveStepover`; for a trochoidal one it is the orbit's
  // advance, and measuring an orbit against the contour bar understates how
  // much of it runs heavy (issue #789).
  const telemetry = sharedTelemetry !== undefined
    ? sharedTelemetry
    : operation.pocketFeedReduction === 'engagement'
      ? new EngagementTelemetryAccumulator(nominalEngagement(
        Math.max(engagementRadialDepth(operation, tool.diameter), 1 / DEFAULT_CLIPPER_SCALE),
        tool.radius,
      ))
      : null
  const allMoves: ToolpathMove[] = []
  const warnings = [...resolved.warnings]
  const allStepLevels = new Set<number>()
  const maxBandDepth = resolved.bands.reduce((max, band) => Math.max(max, Math.abs(band.topZ - band.bottomZ)), 0)
  const depthWarning = checkMaxCutDepthWarning(tool, maxBandDepth)
  if (depthWarning) {
    warnings.push(depthWarning)
  }

  // An independent shaped finish cannot assume the floor has been
  // roughed. Keep the original band top for cumulative model protection.
  const passes = resolved.bands.flatMap(band => {
    const bottom = resolveBandBottomZ(band, operation)
    if (!project.stock.shaped || operation.pass !== 'finish' || bottom === null) {
      return [{ band, pass: operation, ceiling: band.topZ }]
    }
    return generateStepLevels(band.topZ, bottom, operation.stepdown).map((z, i, levels) => ({
      band: { ...band, bottomZ: z }, pass: { ...operation, stockToLeaveAxial: 0 },
      ceiling: levels[i - 1] ?? band.topZ,
    }))
  })
  for (const { band, pass, ceiling } of passes) {
    const result = operation.pass === 'finish'
      ? generateFinishBandMoves(
        project,
        band,
        ceiling,
        pass,
        safeZ,
        operation.stepdown,
        tool.radius,
        stepoverDistance,
        maxLinkDistance,
        direction,
        telemetry,
        trochoidalBudget,
      )
      : generateRoughBandMoves(
        project,
        band,
        operation,
        safeZ,
        entryClearance,
        operation.stepdown,
        tool.radius,
        stepoverDistance,
        maxLinkDistance,
        direction,
        telemetry,
        trochoidalBudget,
      )

    const { moves, stepLevels, warnings: bandWarnings } = result
    moves.forEach((move) => allMoves.push(move))
    stepLevels.forEach((level) => allStepLevels.add(level))
    appendUniqueWarnings(warnings, bandWarnings)
    // A trochoidal ring that could not be emitted leaves its channel uncleared,
    // and the next band would descend into stock no orbit has opened. Stop at
    // the first band that failed rather than cutting the rest around it.
    if (trochoidalBudget && hasFatalPocketTrochoidalWarning(bandWarnings)) break
  }

  // Fail closed. A trochoidal operation that could not emit every ring has left
  // channels full; emitting the rings that did fit would be a program that
  // ploughs the cutter into them at full stepdown.
  if (trochoidalBudget && hasFatalPocketTrochoidalWarning(warnings)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings,
      bounds: null,
      stepLevels: [],
      ...(!sharedTelemetry && telemetry ? { engagementTelemetry: telemetry.toTelemetry() } : {}),
    }
  }

  let bounds: ToolpathBounds | null = null
  for (const move of allMoves) {
    bounds = updateBounds(bounds, move.from)
    bounds = updateBounds(bounds, move.to)
  }

  return {
    operationId: operation.id,
    moves: allMoves,
    warnings,
    bounds,
    stepLevels: [...allStepLevels].sort((a, b) => b - a),
    ...(!sharedTelemetry && telemetry ? { engagementTelemetry: telemetry.toTelemetry() } : {}),
  }
}
