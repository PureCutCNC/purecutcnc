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

import { sampledCutMove } from './curveChordEvidence'
import { findOperationTool } from '../../toolPolicy'
import type { Operation, Point, Project } from '../../types/project'
import { isTrochoidalCarve } from '../../types/project'
import type { ToolpathWarning } from './warningCodes'
import { expandFeatureGeometry } from '../../text'
import type { ToolpathBounds, ToolpathMove, ToolpathPoint, ToolpathResult } from './types'
import {
  cutterProfileToolError,
  checkMaxCutDepthWarning,
  flattenProfile,
  getOperationSafeZ,
  greedyNearestNeighbor,
  normalizeToolForProject,
  resolveDimensionRef,
  resolveFeatureZSpan,
} from './geometry'
import { pushRapidAndPlunge, retractToSafe } from './pocket'
import { guideFragmentsBlockedBy, resolveRegionDomainCurve, splitGuideFragmentsOutside } from './regionDomain'
import type { ClosedGuideFragment } from './guideFragments'
import { buildRegionMask, splitFeatureTargets } from './regions'
import { appendClampBlockedWarnings, clampKeepOutPaths, clampKeepOuts } from './modelProtection'
import { helixAngularDirection } from './entry'
import { buildTrochoidalContour, DEFAULT_TROCHOIDAL_POINT_BUDGET, type TrochoidalContourError } from './trochoidalEdge'
import { createTrochoidalPathStore } from './trochoidalLevelPaths'
import type { TrochoidalPathParams } from './trochoidalLevelPaths'
import {
  appendOrbitCuts,
  appendTrochoidalEntry,
  MAX_TROCHOIDAL_ENTRY_MOVES,
  trochoidalEntryMoveCount,
  type TrochoidalOperationBudget,
} from './trochoidalPath'
import { appendAll } from './appendAll'
import { trimGuideForNeighbourMaterial } from './neighbourKeepOut'
import type { AroundMaterialBands } from '../aroundFrame'

function updateBounds(bounds: ToolpathBounds | null, point: ToolpathPoint): ToolpathBounds {
  if (!bounds) {
    return {
      minX: point.x,
      minY: point.y,
      minZ: point.z,
      maxX: point.x,
      maxY: point.y,
      maxZ: point.z,
    }
  }

  return {
    minX: Math.min(bounds.minX, point.x),
    minY: Math.min(bounds.minY, point.y),
    minZ: Math.min(bounds.minZ, point.z),
    maxX: Math.max(bounds.maxX, point.x),
    maxY: Math.max(bounds.maxY, point.y),
    maxZ: Math.max(bounds.maxZ, point.z),
  }
}

function computeBounds(moves: ToolpathMove[]): ToolpathBounds | null {
  let bounds: ToolpathBounds | null = null
  for (const move of moves) {
    bounds = updateBounds(bounds, move.from)
    bounds = updateBounds(bounds, move.to)
  }
  return bounds
}

function profileStartPoint(points: Point[], z: number): ToolpathPoint {
  const first = points[0] ?? { x: 0, y: 0 }
  return { x: first.x, y: first.y, z }
}

function toProfileCutMoves(points: Point[], z: number, closed: boolean): ToolpathMove[] {
  if (points.length < 2) {
    return []
  }

  const moves: ToolpathMove[] = []
  for (let index = 0; index < points.length - 1; index += 1) {
    moves.push(sampledCutMove(points[index], points[index + 1], z))
  }

  if (closed) {
    const first = points[0]
    const last = points[points.length - 1]
    if (first.x !== last.x || first.y !== last.y) {
      moves.push(sampledCutMove(last, first, z))
    }
  }

  return moves
}

function buildCarveLevels(topZ: number, finalZ: number, stepdown: number, singlePass: boolean): number[] {
  if (singlePass || !(stepdown > 0) || finalZ >= topZ) {
    return [finalZ]
  }

  const levels: number[] = []
  let currentZ = topZ
  while (currentZ > finalZ) {
    currentZ = Math.max(finalZ, currentZ - stepdown)
    levels.push(currentZ)
    if (currentZ <= finalZ) {
      break
    }
  }
  return levels.length > 0 ? levels : [finalZ]
}

/**
 * Returns true when any of the fatal carve-trochoidal warning codes is present.
 * When true the operation must refuse to emit moves — an all-or-nothing result
 * matching the edge-route contract.
 */
function hasFatalCarveTrochoidalWarning(warnings: ToolpathWarning[]): boolean {
  return warnings.some((warning) => (
    warning.code === 'carveTrochoidalNeedsConstantDiameterTool'
    || warning.code === 'carveTrochoidalWidthTooSmall'
    || warning.code === 'carveTrochoidalAdvanceRange'
    || warning.code === 'carveTrochoidalEntryStrategyUnsupported'
    || warning.code === 'carveTrochoidalInvalidGuide'
    || warning.code === 'carveTrochoidalAdvanceDegenerate'
    || warning.code === 'carveTrochoidalMoveBudget'
    || warning.code === 'carveTrochoidalEntryBudget'
  ))
}

/**
 * A degenerate advance and an exhausted ceiling are different failures and get
 * different warnings — that separation is the point of issue #662. `overBudget`
 * covers a reused path, which never entered the generator's own check.
 */
function carveGuideWarningCode(
  error: TrochoidalContourError | undefined,
  overBudget: boolean,
): 'carveTrochoidalAdvanceDegenerate' | 'carveTrochoidalMoveBudget' | 'carveTrochoidalInvalidGuide' {
  if (error === 'degenerate-advance') return 'carveTrochoidalAdvanceDegenerate'
  if (error === 'move-budget' || overBudget) return 'carveTrochoidalMoveBudget'
  return 'carveTrochoidalInvalidGuide'
}

interface PreparedCarvePath {
  built: ReturnType<typeof buildTrochoidalContour>
  z: number
  entryStartZ: number
  closed: boolean
}

/** One target's direct-mode work: the fragment/level passes to emit. */
interface PreparedDirectCarve {
  mode: 'direct'
  fragments: ClosedGuideFragment[]
  cutLevels: number[]
}

/** One target's trochoidal work: every fragment at every level, already prepared. */
interface PreparedTrochoidalCarve {
  mode: 'trochoidal'
  paths: PreparedCarvePath[]
}

/**
 * A guide warned about the same neighbouring section twice — the four lines of
 * one Flutes pattern share a name and can all stop at the same shoulder — is
 * one line in the panel, not four.
 */
function neighbourWarningKey(warning: ToolpathWarning): string {
  const params = warning.params ?? {}
  return [warning.code, params.name, params.neighbour, params.neighbourId, params.sideId].join('\u0000')
}

function appendNeighbourWarnings(
  warnings: ToolpathWarning[],
  seen: Set<string>,
  incoming: readonly ToolpathWarning[],
): void {
  for (const warning of incoming) {
    const key = neighbourWarningKey(warning)
    if (seen.has(key)) continue
    seen.add(key)
    warnings.push(warning)
  }
}

/**
 * One carve target, prepared but not yet emitted. Targets are ordered by travel
 * before emission, so `start` and `end` are the block's XY endpoints for that
 * ordering.
 */
interface PreparedCarveTarget {
  /** Index in the operation's target order — the nearest-neighbour tie-break. */
  targetIndex: number
  /** XY where the tool first comes down for this target. */
  start: Point
  /** XY where this target's last cut move ends. */
  end: Point
  work: PreparedDirectCarve | PreparedTrochoidalCarve
}

export function bowlTrayFollowLineAdvisories(operation: Operation): ToolpathWarning[] {
  return isTrochoidalCarve(operation)
    ? [{ code: 'bowlTrayEngravingProfile' }, { code: 'bowlTrayTrochoidalGrooveFloor' }]
    : [{ code: 'bowlTrayEngravingProfile' }]
}

export function generateFollowLineToolpath(
  project: Project,
  operation: Operation,
  /**
   * The material standing on the Around sheet, when this operation cuts it
   * (issue #1112 slice rt6-e). Omitted on a flat face and for every other
   * operation kind, where a neighbouring section cannot be above the sheet.
   */
  materials?: AroundMaterialBands,
): ToolpathResult {
  if (operation.kind !== 'follow_line') {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'carveWrongKind' }],
      bounds: null,
    }
  }

  if (operation.target.source !== 'features' || operation.target.featureIds.length === 0) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'carveNoTargets' }],
      bounds: null,
    }
  }

  const profileError = cutterProfileToolError(project, operation)
  if (profileError) return { operationId: operation.id, moves: [], warnings: [profileError], bounds: null }

  const toolRecord = findOperationTool(project, operation)

  if (!toolRecord) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'noToolAssigned' }],
      bounds: null,
    }
  }

  const tool = normalizeToolForProject(toolRecord, project)
  if (!(tool.diameter > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'toolDiameterPositive' }],
      bounds: null,
    }
  }

  if (!(operation.carveDepth > 0)) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [{ code: 'carveDepthPositive' }],
      bounds: null,
    }
  }

  const isTrochoidal = isTrochoidalCarve(operation)

  // -- Trochoidal guards (fail closed) ---------------------------------------
  if (isTrochoidal) {
    // A V-bit has no constant cutting diameter, so R = (W − D) / 2 computed
    // from its nominal diameter produces a groove that is wrong at every Z.
    // Check the raw toolRecord.type before normalizeToolForProject unit
    // handling changes nothing about type.
    if (toolRecord.type === 'v_bit') {
      return {
        operationId: operation.id,
        moves: [],
        warnings: [{ code: 'carveTrochoidalNeedsConstantDiameterTool' }],
        bounds: null,
      }
    }

    const cutWidth = operation.trochoidalCutWidth ?? tool.diameter * 1.5
    if (!(cutWidth >= tool.diameter * 1.15)) {
      return {
        operationId: operation.id,
        moves: [],
        warnings: [{ code: 'carveTrochoidalWidthTooSmall' }],
        bounds: null,
      }
    }

    const advanceFraction = operation.trochoidalAdvance ?? 0.1
    if (!(advanceFraction > 0 && advanceFraction <= 1)) {
      return {
        operationId: operation.id,
        moves: [],
        warnings: [{ code: 'carveTrochoidalAdvanceRange' }],
        bounds: null,
      }
    }

    if (operation.entryStrategy !== undefined && operation.entryStrategy !== 'helix' && operation.entryStrategy !== 'plunge') {
      return {
        operationId: operation.id,
        moves: [],
        warnings: [{ code: 'carveTrochoidalEntryStrategyUnsupported' }],
        bounds: null,
      }
    }
  }

  const splitTargets = splitFeatureTargets(project, operation.target.featureIds)
  const regionMask = buildRegionMask(splitTargets.regionFeatures)
  // Resolve each target the way the cut does, one feature at a time. A canned
  // shape (Flutes, Thread) or a text feature expands into one geometry per
  // child, so comparing the expanded geometry count against the target count
  // reported every multi-shape target as missing (issue #1112, slice rt4-d).
  const targetGeometries = splitTargets.machiningFeatures
    .map((feature) => expandFeatureGeometry(feature))
  const targetFeatures = targetGeometries.flat()

  const warnings = tool.bowlTray ? bowlTrayFollowLineAdvisories(operation) : []
  const depthWarning = checkMaxCutDepthWarning(tool, operation.carveDepth)
  if (depthWarning) {
    warnings.push(depthWarning)
  }

  if (splitTargets.missingFeatureIds.length > 0) {
    warnings.push({ code: 'targetsMissing' })
  }

  // A target that resolved but expanded into no geometry is still there, so
  // saying it is missing sends the user looking for a feature they can see.
  if (targetGeometries.some((geometries) => geometries.length === 0)) {
    warnings.push({ code: 'targetsNoGeometry' })
  }

  if (targetFeatures.length === 0) {
    return {
      operationId: operation.id,
      moves: [],
      warnings: [...warnings, { code: 'carveNoValidTargets' }],
      bounds: null,
    }
  }

  // -- Non-fatal trochoidal width warnings -----------------------------------
  if (isTrochoidal) {
    const cutWidth = operation.trochoidalCutWidth ?? tool.diameter * 1.5
    if (cutWidth < tool.diameter * 1.25) {
      warnings.push({ code: 'carveTrochoidalWidthNarrow' })
    }
    if (cutWidth > tool.diameter * 2) {
      warnings.push({ code: 'carveTrochoidalWidthLeavesCore' })
    }
  }

  const safeZ = getOperationSafeZ(project, targetFeatures.map((feature) => resolveFeatureZSpan(project, feature)))
  const moves: ToolpathMove[] = []
  let currentPosition: ToolpathPoint | null = null

  // A region bounds the GUIDE — which for follow-line IS the tool-centre path —
  // in both polarities, so both clearances are zero. This matches the trochoidal
  // edge route exactly (see `trochoidalRegionIncludeClearance` in `edge.ts`): a
  // span runs until the tool centre reaches the region boundary, and the cutter
  // then sweeps its radius past that line — half the cut width under trochoidal —
  // the same way a pocket's tool sweeps past the region line it was clipped to.
  //
  // Deliberately NOT dilated by the swept half-width. Dilating lengthens include
  // spans and shortens exclude ones by the same amount, so the cut ran a full cut
  // width past an include boundary under trochoidal (and a full tool diameter
  // under direct), and a region used as an include on one pass and an exclude on
  // another double-cut the seam instead of tiling exactly.
  const regionGuideClearance = 0
  const cutWidth = isTrochoidal ? (operation.trochoidalCutWidth ?? tool.diameter * 1.5) : 0

  // Derived once and shared by both the orbit and the entry helix.  The entry
  // helix bores the cavity the first orbit continues out of, so deriving the
  // direction at two independent sites would risk a reversal at the handoff.
  // 'internal' is the correct cut side: a slot is a channel with material on
  // both sides.
  const orbitRadius = isTrochoidal ? (cutWidth - tool.diameter) / 2 : 0
  const advanceFraction = isTrochoidal ? (operation.trochoidalAdvance ?? 0.1) : 0
  const advance = isTrochoidal ? advanceFraction * tool.diameter : 0
  const angularDirection = isTrochoidal
    ? helixAngularDirection(operation.cutDirection ?? 'conventional', 'internal')
    : (1 as 1 | -1)

  // One budget per operation, threaded through every target and every fragment.
  const budget: TrochoidalOperationBudget | undefined = isTrochoidal
    ? {
        remainingPoints: DEFAULT_TROCHOIDAL_POINT_BUDGET,
        remainingMoves: DEFAULT_TROCHOIDAL_POINT_BUDGET,
        paths: createTrochoidalPathStore(),
      }
    : undefined
  const pathParams: TrochoidalPathParams = {
    orbitRadius,
    advance,
    toolDiameter: tool.diameter,
    angularDirection,
  }

  // Each target is prepared into a block first, ordered by travel, then
  // emitted. Preparing changes nothing about how a target is cut; only the
  // sequence of targets — and therefore the rapid that reaches each one —
  // differs from the operation's target order.
  const preparedTargets: PreparedCarveTarget[] = []
  // One warning per guide feature and neighbouring section, no matter how many
  // expanded geometries (a Flutes pattern's four lines, a text run's glyphs)
  // reached the same shoulder.
  const warnedNeighbours = new Set<string>()

  for (const feature of targetFeatures) {
    const flattened = flattenProfile(feature.sketch.profile)
    if (flattened.points.length < 2) {
      warnings.push({ code: 'carveNotEnoughGeometry', params: { name: feature.name } })
      continue
    }

    // Fragment the guide polyline by the region mask before generation.
    let fragments = resolveRegionDomainCurve(flattened.points, flattened.closed, regionMask, regionGuideClearance)
    if (fragments.length === 0) continue

    const topZ = resolveDimensionRef(project, feature.z_top)
    let carveZ = topZ - operation.carveDepth
    if (carveZ < 0) {
      warnings.push({ code: 'carveDepthClamped', params: { name: feature.name } })
      carveZ = 0
    }

    // A clamp is not a region: it is judged against the deepest level this
    // feature reaches, and it is subtracted after the mask so no ordering of
    // regions can put the guide back under it. The clearance is the distance
    // from the guide to the far edge of the cutter — a tool radius direct, half
    // a cut width trochoidal, which is the very asymmetry that makes a
    // hand-drawn exclude region an unsafe keep-out (issue #458).
    const clampExpansion = Math.max(tool.radius, cutWidth / 2)
    appendClampBlockedWarnings(
      warnings,
      clampKeepOuts(project, { z: carveZ, expansion: clampExpansion })
        .filter((keepOut) => guideFragmentsBlockedBy(fragments, keepOut.paths)),
    )
    fragments = splitGuideFragmentsOutside(fragments, clampKeepOutPaths(project, {
      z: carveZ,
      expansion: clampExpansion,
    }))
    if (fragments.length === 0) continue

    // A section of the part standing above the surface this guide is cut on is
    // as much a keep-out as a clamp: the cutter body may not enter it, and the
    // guide is trimmed rather than left cutting into it (issue #1112 rt6-e).
    // Same splitter, so ordering, link moves and lead-ins are unchanged.
    if (materials && materials.bands.length > 0) {
      const trimmed = trimGuideForNeighbourMaterial({
        fragments,
        axis: materials.axis,
        bands: materials.bands,
        guideSurfaceZ: topZ,
        tipZ: carveZ,
        tool,
        trochoidalHalfWidth: cutWidth / 2,
        guideName: feature.name,
        units: project.meta.units,
      })
      fragments = trimmed.fragments
      appendNeighbourWarnings(warnings, warnedNeighbours, trimmed.warnings)
      if (fragments.length === 0) continue
    }

    const cutLevels = buildCarveLevels(topZ, carveZ, operation.stepdown, operation.pass === 'finish')

    if (isTrochoidal) {
      // ---- Trochoidal branch ------------------------------------------------
      // Prepare every fragment at every level first, then append moves.
      // A bad guide or a budget overflow must not leave a partially cut slot.
      const prepared: PreparedCarvePath[] = []
      let remainingPoints = budget!.remainingPoints
      let remainingMoves = budget!.remainingMoves
      let preparationFailed = false

      for (const fragment of fragments) {
        if (preparationFailed) break
        let previousZ = topZ
        for (const levelZ of cutLevels) {
          const entryStartZ = previousZ
          const entryMoves = trochoidalEntryMoveCount(entryStartZ, levelZ, orbitRadius, operation)
          const fragX = fragment.points[0]?.x ?? 0
          const fragY = fragment.points[0]?.y ?? 0

          if (entryMoves > MAX_TROCHOIDAL_ENTRY_MOVES || entryMoves + 3 >= remainingMoves) {
            warnings.push({ code: 'carveTrochoidalEntryBudget', params: { x: fragX, y: fragY } })
            preparationFailed = true
            break
          }

          // The guide here is fragmented by the region mask alone, outside the
          // level loop, so every level asks for the identical path and only Z
          // differs. Same store, same contract as the Edge Route branch
          // (issue #661): generated once, emitted and entered per level.
          const maxPoints = Math.min(remainingPoints, remainingMoves) - entryMoves - 3
          const { built, generated } = budget!.paths.resolve(
            fragment.points,
            fragment.closed,
            pathParams,
            () => buildTrochoidalContour(fragment.points, {
              orbitRadius,
              advance,
              toolDiameter: tool.diameter,
              angularDirection,
              closed: fragment.closed,
              maxPoints,
            }),
          )

          // A reused path never entered the generator, so it never met the
          // generator's own budget check. Apply it here, or a hit and a miss
          // refuse in different places.
          const overBudget = built.points.length > maxPoints
          if (built.error || overBudget || built.points.length < 2 || !built.entryCenter) {
            warnings.push({
              code: carveGuideWarningCode(built.error, overBudget),
              params: { x: fragX, y: fragY },
            })
            preparationFailed = true
            break
          }

          // Generation once per distinct path, emission per level — see
          // `TrochoidalOperationBudget`. The emission account is what refuses,
          // and it refuses exactly where it did before #661.
          const generatedPoints = entryMoves + 3 + (generated ? built.points.length : 0)
          const emittedPoints = entryMoves + 3 + built.points.length
          if (emittedPoints > remainingMoves || generatedPoints > remainingPoints) {
            warnings.push({ code: 'carveTrochoidalMoveBudget', params: { x: fragX, y: fragY } })
            preparationFailed = true
            break
          }

          remainingPoints -= generatedPoints
          remainingMoves -= emittedPoints
          prepared.push({ built, z: levelZ, entryStartZ, closed: fragment.closed })
          previousZ = levelZ
        }
      }

      budget!.remainingPoints = remainingPoints
      budget!.remainingMoves = remainingMoves

      if (hasFatalCarveTrochoidalWarning(warnings)) {
        return { operationId: operation.id, moves: [], warnings, bounds: null }
      }

      const start = prepared[0].built.points[0]
      const lastPath = prepared[prepared.length - 1]
      const lastCutMoves = toProfileCutMoves(lastPath.built.points, lastPath.z, lastPath.closed)
      const end = lastCutMoves.at(-1)?.to ?? start
      preparedTargets.push({
        targetIndex: preparedTargets.length,
        start: { x: start.x, y: start.y },
        end: { x: end.x, y: end.y },
        work: { mode: 'trochoidal', paths: prepared },
      })
    } else {
      // ---- Direct mode (unchanged from pre-trochoidal) ----------------------
      const start = profileStartPoint(fragments[0].points, cutLevels[0])
      const lastFragment = fragments[fragments.length - 1]
      const lastCutMoves = toProfileCutMoves(
        lastFragment.points,
        cutLevels[cutLevels.length - 1],
        lastFragment.closed,
      )
      const end = lastCutMoves.at(-1)?.to ?? start
      preparedTargets.push({
        targetIndex: preparedTargets.length,
        start: { x: start.x, y: start.y },
        end: { x: end.x, y: end.y },
        work: { mode: 'direct', fragments, cutLevels },
      })
    }
  }

  // Omit `start`, so the first target stays first — the same nearest-block
  // ordering the other multi-target kinds use.
  const orderedTargets = greedyNearestNeighbor(preparedTargets, {
    positionOf: (target) => target.start,
    exitOf: (target) => target.end,
    tieBreakOf: (target) => target.targetIndex,
  })

  // Append phase — one ordered target at a time, threading the shared position
  // so every transition is the one today's code produces.
  for (const target of orderedTargets) {
    if (target.work.mode === 'trochoidal') {
      for (const path of target.work.paths) {
        const { built, z, entryStartZ, closed } = path
        const entry = built.points[0]

        // Skip retract when the tool is already at the entry XY (successive
        // levels of the same fragment).  For the first level of a fragment the
        // tool must retract, rapid across, and plunge.
        const sameEntry = currentPosition
          && Math.abs(currentPosition.x - entry.x) <= 1e-9
          && Math.abs(currentPosition.y - entry.y) <= 1e-9

        if (!sameEntry) {
          currentPosition = retractToSafe(moves, currentPosition, safeZ)
          const rapidFrom = currentPosition ?? { x: entry.x, y: entry.y, z: safeZ }
          const rapidTo = { x: entry.x, y: entry.y, z: safeZ }
          if (!currentPosition || rapidFrom.x !== rapidTo.x || rapidFrom.y !== rapidTo.y) {
            moves.push({ kind: 'rapid', from: rapidFrom, to: rapidTo, source: 'trochoidal-transition' })
          }
          currentPosition = rapidTo
          if (entryStartZ < safeZ) {
            const surfacePoint = { x: entry.x, y: entry.y, z: entryStartZ }
            moves.push({ kind: 'plunge', from: currentPosition, to: surfacePoint, source: 'trochoidal-transition' })
            currentPosition = surfacePoint
          }
        }

        if (Math.abs((currentPosition as ToolpathPoint).z - z) > 1e-9) {
          currentPosition = appendTrochoidalEntry(
            moves,
            currentPosition as ToolpathPoint,
            entry,
            built.entryCenter as Point,
            z,
            orbitRadius,
            operation,
            angularDirection,
          )
        }

        appendOrbitCuts(moves, built.points, z, tool.diameter, closed)
        currentPosition = moves.at(-1)?.to ?? currentPosition
      }
    } else {
      for (const fragment of target.work.fragments) {
        for (const levelZ of target.work.cutLevels) {
          const entryPoint = profileStartPoint(fragment.points, levelZ)
          currentPosition = pushRapidAndPlunge(moves, currentPosition, entryPoint, safeZ)
          const cutMoves = toProfileCutMoves(fragment.points, levelZ, fragment.closed)
          appendAll(moves, cutMoves)
          currentPosition = cutMoves.at(-1)?.to ?? currentPosition
          currentPosition = retractToSafe(moves, currentPosition, safeZ)
        }
      }
    }
  }

  if (isTrochoidal && hasFatalCarveTrochoidalWarning(warnings)) {
    return { operationId: operation.id, moves: [], warnings, bounds: null }
  }

  return {
    operationId: operation.id,
    moves,
    warnings,
    bounds: computeBounds(moves),
  }
}
