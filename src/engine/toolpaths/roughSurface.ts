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

import ClipperLib from 'clipper-lib'
import type { Point, Project } from '../../types/project'
import type { Operation } from '../../types/project'
import type { PocketToolpathResult, ResolvedPocketRegion, ToolpathBounds, ToolpathMove, ToolpathPoint } from './types'
import { createEntryPolicy, withEntryStartZ, withEntryHandoffFeedScale } from './entry'
import {
  appendResidualCoreGuides,
  applyLevelFeed,
  createPocketTrochoidalBudget,
  buildContourLoops,
  buildInsetRegions,
  buildOffsetRegionTree,
  buildPocketParallelSegments,
  contourStartPoint,
  cutOffsetRegionNode,
  cutOffsetRegionRecursive,
  engagementRadialDepth,
  executeDifference,
  hasFatalPocketTrochoidalWarning,
  orderClosedContoursGreedy,
  orderOpenSegmentsGreedy,
  orderRegionsGreedy,
  polyTreeToRegions,
  resolveSlotFeedScale,
  resolveTrochoidalClearing,
  retractToSafe,
  rotateContourToNearestEntry,
  toClosedCutMoves,
  toOpenCutMoves,
  transitionToCutEntry,
  updateBounds,
  SLOT_FEED_ADJACENCY_FACTOR,
  SLOT_FEED_ENGAGEMENT_FACTOR,
  SLOT_FEED_OWN_TRAIL_FACTOR,
} from './pocket'
import { cornerSmoothingRadius } from './offsetSmoothing'
import { offsetClipperPaths, intersectClipperPaths, segmentInsideClipperPaths } from './modelProtection'
import { resolve3DSurfaceStepdown } from './surfaceStepdown3d'
import type { TrochoidalOperationBudget } from './trochoidalPath'
import { areaCoverage, effectivePocketPattern, usesTangentLinks } from './pocketPatterns'
import { pocketTangentLinkOptions } from './tangentLink'
import {
  beginXyLeadLevel,
  resolveXyLeadOptions,
  roughingRingIsTheFinishedWall,
  warnXyLeadDeclined,
} from './xyLead'
import { planSeedCircles, seedCircleContours, seedStartRadius } from './seedClearing'
import { applyContourDirection, DEFAULT_CLIPPER_SCALE, getOperationClearance } from './geometry'
import { EngagementTelemetryAccumulator, nominalEngagement } from './engagement'
import { appendUniqueWarning } from './warningDedup'
import { isFeatureFirst, perFeatureOperations, mergePocketToolpathResults } from './multiFeature'
import { createSharedEngagementTelemetry } from './pocket'
import { resolvedFeatureMap } from '../../store/helpers/resolveFeatures'
import { clearingControlApplies } from './clearingControls'
import { appendAll } from './appendAll'
import { barEntryStartZ } from './barSection'
import { generateRoughSurfaceFollowToolpath, isFollowSurfaceRough } from './roughSurfaceFollow'
import { computeRoughSurfaceRestRegions, type SurfaceRestInput } from './roughSurfaceRest3d'
import { buildSurfaceInProcessStockMap, type SurfaceInProcessStockMap } from './surfaceStockMap'
import { prepareSurfaceDomainAndSupport } from './finishSurface'
import { isBarStock } from '../../types/barStock'
import type { GeneratedRestRegion } from './types'

/** Every closed loop of a region set, for the bar section's own tests. */
function roughRegionLoops(regions: readonly ResolvedPocketRegion[]): Point[][] {
  return regions.flatMap((region) => [region.outer, ...region.islands])
}

/**
 * Whether every part of a per-feature split would still carry a mesh to rough.
 *
 * This kind's target validity is `.some(model)` among its machining features
 * (`operationDefaults.ts:189`), so a target of one STL model plus an `add`
 * feature is legal and has always roughed as a single operation. Splitting it
 * hands one part the model and the other nothing to slice, and that part
 * resolves to `surface3dNotMesh` — a warning on an operation that plainly has
 * a mesh, raised on saved projects because `machiningOrder` is stored
 * `feature_first` by default (`operationDefaults.ts:350`).
 *
 * Region features never reach this question: `perFeatureOperations` carries
 * them into every part rather than splitting on them.
 */
function everyPartKeepsAMesh(project: Project, parts: Operation[]): boolean {
  const featuresById = resolvedFeatureMap(project)
  return parts.every((part) => part.target.source === 'features'
    && part.target.featureIds.some((featureId) => {
      const feature = featuresById.get(featureId)
      return feature?.operation === 'model' && feature.kind === 'stl'
    }))
}

export function generateRoughSurfaceToolpath(
  project: Project,
  operation: Operation,
  surfaceRest?: SurfaceRestInput,
): PocketToolpathResult {
  const featureFirstParts = isFeatureFirst(operation, project)
    ? perFeatureOperations(operation, project)
    : []
  const isTrochoidal = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern)).trochoidal
  if (featureFirstParts.length > 1 && everyPartKeepsAMesh(project, featureFirstParts)) {
    const parts = featureFirstParts
    const sharedTelemetry = createSharedEngagementTelemetry(project, operation)
    // One ceiling per operation, drawn on by every target — the reason
    // planning/TROCHOIDAL_EDGE_DESIGN.md § Machining order gives.
    const sharedTrochoidalBudget = isTrochoidal ? createPocketTrochoidalBudget() : null
    const results = parts.map((subOp) =>
      generateRoughSurfaceToolpathSingle(project, subOp, sharedTelemetry, sharedTrochoidalBudget, surfaceRest))
    // A target that failed closed must not be silently skipped while its
    // neighbours are cut; multi-target trochoidal stays atomic.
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
    const generatedRestRegions = results.flatMap((part) => part.generatedRestRegions ?? [])
    return {
      ...merged,
      ...(surfaceRest?.previousPass !== undefined ? { generatedRestRegions } : {}),
      ...(sharedTelemetry ? { engagementTelemetry: sharedTelemetry.toTelemetry() } : {}),
    }
  }
  return generateRoughSurfaceToolpathSingle(
    project,
    operation,
    undefined,
    isTrochoidal ? createPocketTrochoidalBudget() : null,
    surfaceRest,
  )
}

function regionHasStockAbove(
  stockMap: SurfaceInProcessStockMap,
  region: ResolvedPocketRegion,
  toolRadius: number,
  levelZ: number,
): boolean {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const p of region.outer) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  if (!Number.isFinite(minX)) return false
  const pad = Math.max(0, toolRadius)
  const c0 = Math.max(0, Math.floor((minX - pad - stockMap.minX) / stockMap.cellSize))
  const c1 = Math.min(stockMap.width - 1, Math.floor((maxX + pad - stockMap.minX) / stockMap.cellSize))
  const r0 = Math.max(0, Math.floor((minY - pad - stockMap.minY) / stockMap.cellSize))
  const r1 = Math.min(stockMap.height - 1, Math.floor((maxY + pad - stockMap.minY) / stockMap.cellSize))
  const threshold = levelZ + 1e-3
  for (let r = r0; r <= r1; r += 1) {
    const base = r * stockMap.width
    for (let c = c0; c <= c1; c += 1) {
      if (stockMap.stockZ[base + c] > threshold) return true
    }
  }
  return false
}

function generateRoughSurfaceToolpathSingle(
  project: Project,
  operation: Operation,
  sharedTelemetry?: EngagementTelemetryAccumulator | null,
  trochoidalBudget: TrochoidalOperationBudget | null = null,
  surfaceRest?: SurfaceRestInput,
): PocketToolpathResult {
  let generatedRestRegions: GeneratedRestRegion[] | undefined
  let restClipperPaths: ReturnType<typeof computeRoughSurfaceRestRegions>['restClipperPaths'] | undefined
  if (surfaceRest?.previousPass !== undefined) {
    const rest = computeRoughSurfaceRestRegions(project, operation, surfaceRest)
    generatedRestRegions = rest.generatedRestRegions
    restClipperPaths = rest.restClipperPaths
    if (restClipperPaths.length === 0) {
      return {
        operationId: operation.id,
        moves: [],
        warnings: [],
        bounds: null,
        stepLevels: [],
        generatedRestRegions: [],
      }
    }
  }
  if (isFollowSurfaceRough(operation)) {
    const followResult = generateRoughSurfaceFollowToolpath(project, operation, {
      sharedTelemetry,
      ...(restClipperPaths !== undefined ? { restClipperPaths } : {}),
      ...(surfaceRest?.priorPasses ? { priorPasses: surfaceRest.priorPasses } : {}),
    })
    return generatedRestRegions !== undefined
      ? { ...followResult, generatedRestRegions }
      : followResult
  }
  const resolvedResult = resolve3DSurfaceStepdown(project, operation, {
    operationLabel: 'Rough surface',
  })
  if (!resolvedResult.ok) {
    return resolvedResult.result
  }

  const { resolved } = resolvedResult
  const allMoves: ToolpathMove[] = []
  const allStepLevels = new Set<number>()
  const warnings = [...resolved.warnings]
  const smoothRadius = cornerSmoothingRadius(
    operation.roundOutsideCorners,
    resolved.tool.radius,
    resolved.effectiveStepover,
  )
  const islandJoinType = operation.roundOutsideCorners
    ? ClipperLib.JoinType.jtRound
    : ClipperLib.JoinType.jtMiter
  // What the stored pattern clears with (issue #618). The declared table is the
  // only gate; before it this generator hard-coded concentric rings no matter
  // what was stored — the exact panel-offers/generator-ignores split #609
  // shipped three times elsewhere.
  const coverage = areaCoverage(effectivePocketPattern(operation.kind, operation.pocketPattern))
  const radialLeave = Math.max(0, operation.stockToLeaveRadial)
  const seedStart = coverage.seedCircles ? seedStartRadius(operation, resolved.tool.radius) : 0
  // Feed reduction (issue #619). The declaration decides whether this kind
  // offers the control at all; `resolveSlotFeedScale` reads it, so there is no
  // kind test here. Both the slot classifier and the engagement quantizer live
  // in `applyLevelFeed`, applied once per cleared level over that level's own
  // moves — the same shape `surface.ts` uses.
  const slotScale = resolveSlotFeedScale(operation)
  const slotDistance = Math.max(
    resolved.tool.diameter * SLOT_FEED_ENGAGEMENT_FACTOR,
    resolved.effectiveStepover * SLOT_FEED_ADJACENCY_FACTOR,
  )
  const ownTrailTolerance = resolved.effectiveStepover * SLOT_FEED_OWN_TRAIL_FACTOR
  // Same bar as the feed decision and the feature-first path (issue #789):
  // identical to `resolved.effectiveStepover` for a contour pattern, the
  // orbit's advance for a trochoidal one.
  const telemetry = sharedTelemetry !== undefined
    ? sharedTelemetry
    : operation.pocketFeedReduction === 'engagement'
      ? new EngagementTelemetryAccumulator(nominalEngagement(
        Math.max(engagementRadialDepth(operation, resolved.tool.diameter), 1 / DEFAULT_CLIPPER_SCALE),
        resolved.tool.radius,
      ))
    : null
  const applyFeedForLevel = (startIndex: number): void => {
    applyLevelFeed(
      allMoves,
      startIndex,
      operation,
      slotScale,
      slotDistance,
      ownTrailTolerance,
      resolved.tool.diameter,
      resolved.effectiveStepover,
      telemetry,
    )
  }
  let currentPosition: ToolpathPoint | null = null

  // Wall-corner cleanup (issue #633). The declaration decides whether this kind
  // offers the control; the gate mirrors surface.ts's exactly.
  const wallCleanup = clearingControlApplies(operation.kind, 'cleanWallCorners') && operation.roundOutsideCorners
    && operation.cleanWallCorners === true
    ? {
        enabled: true as const,
        onFallback: (): void => appendUniqueWarning(warnings, { code: 'pocketWallCornerCleanupFallback' }),
      }
    : undefined
  // Passed only alongside the cleanup context, deliberately. `toolRadius` also
  // gates a redundant-loop prune inside the ring walker (`pocket.ts:2044`) that
  // has nothing to do with wall cleanup: `pocket` and `surface_clean` pass it
  // unconditionally and have always had that prune, while this kind never has.
  // Passing it unconditionally here shortens saved programs by 20-27% on the
  // committed 3D fixtures — a real improvement, but an undeclared output change
  // for every saved project, which this issue explicitly does not make. That
  // prune is its own question with its own evidence.
  const wallCleanupToolRadius = wallCleanup ? resolved.tool.radius : undefined
  const restMaterialPaths = restClipperPaths !== undefined
    ? offsetClipperPaths(restClipperPaths, resolved.tool.radius + radialLeave + 1e-3)
    : undefined
  let flatRestStockMap: SurfaceInProcessStockMap | null = null
  if (surfaceRest?.previousPass !== undefined && surfaceRest.priorPasses.length > 0) {
    const prep = prepareSurfaceDomainAndSupport(project, operation, {
      missingTargetCode: 'surface3dNotMesh',
      noMeshCode: 'surface3dNotMesh',
      noDepthCode: 'surface3dNoDepthInPocket',
      radialLeave,
      buildDomainAndSupport: true,
      boundsPadding: 2 * resolved.tool.radius + radialLeave,
    })
    if (prep.ok && prep.data.heightMap) {
      const stockTop = !isBarStock(project.stock) && project.stock.thickness > 0
        ? Math.max(prep.data.modelTopZ, project.stock.thickness)
        : prep.data.modelTopZ
      flatRestStockMap = buildSurfaceInProcessStockMap({
        heightMap: prep.data.heightMap,
        initialStockZ: Math.min(prep.data.cutCeiling, stockTop),
        passes: surfaceRest.priorPasses,
        stockFloorZ: Number.isFinite(prep.data.stockFloor) ? prep.data.stockFloor : Number.NEGATIVE_INFINITY,
      })
    }
  }

  for (const level of resolved.levels) {
    let levelClearablePaths = level.clearablePaths
    let levelInsetRegions = level.insetRegions
    if (restMaterialPaths !== undefined) {
      levelClearablePaths = intersectClipperPaths(level.clearablePaths, restMaterialPaths)
      if (levelClearablePaths.length === 0) continue
      const restBaseRegions = polyTreeToRegions(executeDifference(levelClearablePaths, []), [], [])
      levelInsetRegions = restBaseRegions.flatMap((baseRegion) =>
        buildInsetRegions(baseRegion, resolved.tool.radius + radialLeave, project.meta.units))
      if (flatRestStockMap) {
        levelInsetRegions = levelInsetRegions.filter((region) =>
          regionHasStockAbove(flatRestStockMap!, region, resolved.tool.radius, level.z))
      }
      if (levelInsetRegions.length === 0) continue
    }
    const levelStartIndex = allMoves.length
    allStepLevels.add(level.z)

    const safeLinkPaths = offsetClipperPaths(levelClearablePaths, -resolved.tool.radius)
    const safeLinkSampleSpacing = Math.max(resolved.tool.radius * 0.5, resolved.effectiveStepover * 0.25)
    const safeLinkCheck = safeLinkPaths.length > 0
      ? (from: ToolpathPoint, to: ToolpathPoint): boolean =>
          segmentInsideClipperPaths(safeLinkPaths, from, to, safeLinkSampleSpacing)
      : undefined

    const orderedRegions = orderRegionsGreedy(
      levelInsetRegions,
      currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
    )

    // Tangential S-links for rough_surface rings (issue #621). The domain is
    // the level's own inset regions — the same clearable boundary the per-level
    // safeLinkCheck enforces for straight links. A link that leaves it drives
    // the cutter through standing stock.
    const levelTangentLink = usesTangentLinks(operation.kind, operation.pocketPattern) && operation.roundLinkCorners
      ? pocketTangentLinkOptions(
        operation.roundLinkCorners,
        resolved.tool.diameter,
        levelInsetRegions,
      )
      : undefined

    // Per level, not per band: 3D roughing recomputes its clearable region at
    // every level, so the lead's domain is this level's own inset regions --
    // the same boundary the level's safeLinkCheck enforces. Only when the pass
    // leaves no radial stock, because only then is the ring it cuts the wall
    // that survives (issue #695). This kind traverses OUTER-FIRST, so unlike
    // pocket clearing its wall-adjacent ring really is the one the descent
    // lands on.
    const levelXyLead = !roughingRingIsTheFinishedWall(operation)
      ? undefined
      : beginXyLeadLevel(
        resolveXyLeadOptions(
          operation,
          resolved.tool.diameter,
          levelInsetRegions,
          resolved.regionMasked,
          (warning) => appendUniqueWarning(warnings, warning),
        ),
        (warning) => appendUniqueWarning(warnings, warning),
      )

    // No previous-level start here, unlike pocket and surface clearing. Those
    // reuse one XY footprint for every level, so the previous level's floor is
    // guaranteed cleared and the entry can start just above it. 3D roughing
    // recomputes the clearable region per level, so a level can expose area the
    // level above never cut — descending to the previous cut Z there would
    // drive the tool through standing stock. Each branch below instead starts
    // its entry at the bar's surface over that level's region plus clearance
    // (#1054 slice 3), which is the same global safe Z for anything that is not
    // a round bar.
    //
    // That protection is pattern-independent and guards every branch below:
    // entries synthesize against this level's own regions, and every link that
    // stays at depth must pass this level's safeLinkCheck or the transition
    // retracts to safe Z first. A raster shortcut across standing stock is
    // rejected exactly like a ring-to-ring one.

    if (coverage.rasterSegments) {
      // The level boundary is cut first, exactly as the pocket and surface_clean
      // raster branches do: scanlines alone leave a scalloped ridge of standing
      // stock at the silhouette on every level, while the offset pattern's
      // outermost ring is that same contour. Contours are rebuilt per level
      // because 3D roughing has no level-independent footprint to reuse.
      const boundaryContours = orderedRegions.length > 0
        ? applyContourDirection(buildContourLoops(orderedRegions), resolved.direction)
        : []
      const segments = orderedRegions.length > 0
        ? buildPocketParallelSegments(orderedRegions, resolved.effectiveStepover, operation.pocketAngle)
        : []
      if (boundaryContours.length === 0 && segments.length === 0) {
        continue
      }
      // The entry hands off at the reduced feed when one applies, so the first
      // cut after a plunge is not run at full feed into a slot.
      const entryPolicy = withEntryStartZ(
        withEntryHandoffFeedScale(
          createEntryPolicy(
            operation,
            resolved.tool.diameter,
            orderedRegions,
            (warning) => appendUniqueWarning(warnings, warning),
          ),
          slotScale,
        ),
        // A round bar's surface over this level's region is the highest material
        // the entry has to reach (#1054 slice 3); `safeZ` for anything else.
        barEntryStartZ(project, level.z, roughRegionLoops(orderedRegions), getOperationClearance(project), resolved.safeZ, resolved.tool.diameter / 2),
      )
      // Raster clearing has no ring for a lead to join, so a request here is
      // answered rather than dropped (issue #695).
      warnXyLeadDeclined(operation, false, resolved.regionMasked, (warning) => appendUniqueWarning(warnings, warning))

      const orderedBoundaryContours = orderClosedContoursGreedy(
        boundaryContours,
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )
      for (const contour of orderedBoundaryContours) {
        currentPosition = transitionToCutEntry(
          allMoves,
          currentPosition,
          contourStartPoint(contour, level.z),
          resolved.safeZ,
          resolved.maxLinkDistance,
          safeLinkCheck,
          entryPolicy,
        )
        const cutMoves = toClosedCutMoves(contour, level.z)
        appendAll(allMoves, cutMoves)
        currentPosition = cutMoves.at(-1)?.to ?? currentPosition
      }

      const orderedSegments = orderOpenSegmentsGreedy(
        segments,
        currentPosition ? { x: currentPosition.x, y: currentPosition.y } : null,
      )
      for (const segment of orderedSegments) {
        currentPosition = transitionToCutEntry(
          allMoves,
          currentPosition,
          contourStartPoint(segment, level.z),
          resolved.safeZ,
          resolved.maxLinkDistance,
          safeLinkCheck,
          entryPolicy,
        )
        const cutMoves = toOpenCutMoves(segment, level.z)
        appendAll(allMoves, cutMoves)
        currentPosition = cutMoves.at(-1)?.to ?? currentPosition
      }

      applyFeedForLevel(levelStartIndex)
      continue
    }

    // Trochoidal clearing (issue #789). This kind offered the pattern from the
    // day it shipped (#676) and traced plain contours at `toolDiameter x
    // stepover` instead, so a user who asked for light orbits got a heavier
    // contour cut with nothing said.
    //
    // Resolved per LEVEL, not per operation, because 3D roughing recomputes its
    // clearable region at every level — a passage the channel cannot enter
    // exists at some depths and not others, and only a per-level scan can name
    // it. The width and pitch warnings carry no coordinates, so they dedup to
    // one each; tight spots are named per location, as they are for pocket.
    //
    // `level.insetRegions` is already eroded by `tool.radius + radialLeave`
    // upstream in `resolve3DSurfaceStepdown`, which is what `regionsInsetBy`
    // corrects for. That inset also drives level SELECTION (the floor-area
    // threshold), the silhouette envelope and clamp expansion, so the guide
    // offset is applied here on top of it rather than by widening it there —
    // widening it there would change which levels exist.
    const levelTrochoidalPlan = coverage.trochoidal
      ? resolveTrochoidalClearing({
        operation,
        units: project.meta.units,
        toolRadius: resolved.tool.radius,
        radialLeave,
        regions: levelInsetRegions,
        regionsInsetBy: resolved.tool.radius + radialLeave,
        budget: trochoidalBudget,
        warnings,
      })
      : null
    if (coverage.trochoidal && !levelTrochoidalPlan) break

    for (const region of orderedRegions) {
      const entryPolicy = withEntryStartZ(
        withEntryHandoffFeedScale(
          createEntryPolicy(
            operation,
            resolved.tool.diameter,
            [region],
            (warning) => appendUniqueWarning(warnings, warning),
          ),
          slotScale,
        ),
        // Each region starts from the bar's surface over it, never the box top
        // (#1054 slice 3). 3D roughing recomputes its regions per level, so this
        // is per region rather than the pocket's per level.
        barEntryStartZ(project, level.z, roughRegionLoops([region]), getOperationClearance(project), resolved.safeZ, resolved.tool.diameter / 2),
      )
      const cutRingsForRegion = (
        target: ResolvedPocketRegion,
        from: ToolpathPoint | null,
      ): ToolpathPoint | null =>
        cutOffsetRegionRecursive(
          allMoves,
          target,
          level.z,
          resolved.safeZ,
          resolved.effectiveStepover,
          project.meta.units,
          resolved.maxLinkDistance,
          from,
          resolved.direction,
          safeLinkCheck,
          'outer-first',
          smoothRadius,
          islandJoinType,
          entryPolicy,
          levelTangentLink,
          wallCleanup,
          wallCleanupToolRadius,
          levelXyLead,
        )

      if (levelTrochoidalPlan) {
        // Guides, not contours: each ring is inset by half a channel plus the
        // safety allowance so the orbit cannot nick a wall, spaced by the
        // channel rather than the cutter, and grown an extra guide wherever the
        // tree stops short of the middle.
        for (const guideRegion of buildInsetRegions(
          region,
          levelTrochoidalPlan.inset,
          project.meta.units,
          ClipperLib.JoinType.jtMiter,
          islandJoinType,
        )) {
          const tree = buildOffsetRegionTree(guideRegion, levelTrochoidalPlan.stepover, project.meta.units, islandJoinType)
          appendResidualCoreGuides(
            tree,
            levelTrochoidalPlan.channelWidth,
            resolved.tool.diameter,
            project.meta.units,
            islandJoinType,
          )
          currentPosition = cutOffsetRegionNode(
            allMoves,
            tree,
            level.z,
            resolved.safeZ,
            resolved.maxLinkDistance,
            currentPosition,
            'outer-first',
            {
              direction: resolved.direction,
              safeLinkCheck,
              loops: 'all',
              depth: 0,
              entryPolicy,
              toolRadius: wallCleanupToolRadius,
              trochoidal: levelTrochoidalPlan.ringOptions,
            },
            // The orbit emitter reports budget and guide failures here; without
            // it a ring that could not be emitted leaves its channel full and
            // says nothing.
            warnings,
          )
        }
        continue
      }

      const plans = coverage.seedCircles && seedStart > 0
        ? planSeedCircles(region, seedStart, resolved.effectiveStepover, resolved.tool.radius * 2, radialLeave)
        : []
      if (plans.length === 0) {
        // Plain offset, or seeded_offset where no open area schedules three
        // circles: the shipped rings, unchanged.
        currentPosition = cutRingsForRegion(region, currentPosition)
        continue
      }

      // Phase 1 (issue #554): full circles innermost first, one independent
      // stack per open area. Every cross-stack transition retracts — a stack's
      // internal links are safe only over the disc the stack itself cleared.
      for (const plan of plans) {
        currentPosition = retractToSafe(allMoves, currentPosition, resolved.safeZ)
        const circles = applyContourDirection(
          seedCircleContours(plan, resolved.effectiveStepover),
          resolved.direction,
        )
        let previousCircleEnd: ToolpathPoint | null = null
        for (const baseCircle of circles) {
          // A seed circle clears open floor; nothing it cuts survives into the
          // part, so it takes no lead (issue #695).
          const circle = rotateContourToNearestEntry(baseCircle, previousCircleEnd ?? currentPosition)
          currentPosition = transitionToCutEntry(
            allMoves,
            currentPosition,
            contourStartPoint(circle, level.z),
            resolved.safeZ,
            resolved.maxLinkDistance,
            undefined,
            entryPolicy,
          )
          const circleMoves = toClosedCutMoves(circle, level.z)
          appendAll(allMoves, circleMoves)
          currentPosition = circleMoves.at(-1)?.to ?? currentPosition
          previousCircleEnd = currentPosition
        }
      }

      // Phase 2: the ring tree offsets around each extended seed island, but
      // the root keeps its own island list so the laps phase 1 already ran are
      // not cut a second time (the same construction pocket uses).
      const seededTree = buildOffsetRegionTree(
        { ...region, islands: [...region.islands, ...plans.map((plan) => plan.island)] },
        resolved.effectiveStepover,
        project.meta.units,
        islandJoinType,
      )
      currentPosition = cutOffsetRegionNode(
        allMoves,
        { region, children: seededTree.children },
        level.z,
        resolved.safeZ,
        resolved.maxLinkDistance,
        currentPosition,
        'outer-first',
        {
          direction: resolved.direction,
          safeLinkCheck,
          loops: 'all',
          smoothRadius,
          depth: 0,
          entryPolicy,
          tangentLink: levelTangentLink,
          wallCleanup,
          toolRadius: wallCleanupToolRadius,
          xyLead: levelXyLead,
        },
      )
    }

    // After every region on this level, never per region: the classifier reads
    // the level's whole move range to decide what was already cleared.
    applyFeedForLevel(levelStartIndex)
  }

  // Fail closed. A trochoidal level that could not emit every ring has left
  // channels full, and the level below would descend into stock no orbit has
  // opened.
  if (trochoidalBudget && hasFatalPocketTrochoidalWarning(warnings)) {
    return {
      operationId: resolved.operationId,
      moves: [],
      warnings,
      bounds: null,
      stepLevels: [],
      ...(!sharedTelemetry && telemetry ? { engagementTelemetry: telemetry.toTelemetry() } : {}),
    }
  }

  if (currentPosition && currentPosition.z !== resolved.safeZ) {
    retractToSafe(allMoves, currentPosition, resolved.safeZ)
  }

  let bounds: ToolpathBounds | null = null
  for (const move of allMoves) {
    bounds = updateBounds(bounds, move.from)
    bounds = updateBounds(bounds, move.to)
  }

  return {
    operationId: resolved.operationId,
    moves: allMoves,
    warnings,
    bounds,
    stepLevels: [...allStepLevels].sort((a, b) => b - a),
    ...(generatedRestRegions !== undefined ? { generatedRestRegions } : {}),
    ...(!sharedTelemetry && telemetry ? { engagementTelemetry: telemetry.toTelemetry() } : {}),
  }
}
