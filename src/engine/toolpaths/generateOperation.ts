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

import { preparationWarning } from './surfacePreparation'
import { unsupportedRanges } from '../shapedStock'

/**
 * The one synchronous entry point into toolpath generation (issue #675).
 *
 * Every backend calls exactly this function: the inline executor on the main
 * thread today, and the worker executor in its own thread. Anything that lives
 * here therefore runs identically in both, and anything that does not — the
 * cache, scheduling, React state — stays on the main thread by construction.
 *
 * Two constraints hold for the whole module and must survive any edit:
 *
 * - **DOM-free and framework-free.** No `window`, no `document`, no React, no
 *   project-store singleton. The worker has none of them.
 * - **Synchronous and pure.** Generators are pure computation over
 *   `(project, operation)`. No Promises, no cooperative yields, no timing
 *   dependence — a generator that behaved differently under a worker would
 *   make the parity corpus meaningless.
 *
 * The per-kind chains below were moved here verbatim from
 * `useToolpathGeneration`. Their differences are deliberate and load-bearing;
 * each one carries the comment that explains it. Do not "tidy" them into a
 * shared sequence — focused engine suites own the behaviour of each one.
 *
 * Machining setups (issue #946) are handled here and nowhere below: an
 * operation in a setup that turns the stock is generated against the project
 * turned into that setup's frame (`projectInSetupFrame`), by the same chains,
 * and its result is carried back into stock space. The chains and the
 * generators under them only ever see a top-down project, so none of them
 * branches on a face.
 */

import { layerGapWarning } from './layerProjection'
import { isRotaryOperationKind } from '../../types/project'
import { flatBottomVCarveChain, operationChainPrefix } from '../operations/operationChains'
import { generateFlatBottomVCarve, type FlatBottomClearance } from './flatBottomVCarve'
import { flatBottomAroundSheet, type FlatBottomAround } from './flatBottomVCarveAround'
import { generateLinkedRest, type LinkedRestDomain } from './linkedRest'
import { generateRotaryOperation, generateRotaryOperationAsync } from './rotaryOperation'
import type { RotaryBatchFactory } from './rotaryModel'
import { generatePlasmaProfileToolpath, plasmaSetupIsTop } from './plasma'

import { bandFrame, bandProblem } from '../zBands'
import { resolveVerticalOvercut } from './verticalOvercut'
import { edgeRouteOvercutApplies } from './verticalOvercutTargets'
import { cutsOutsideBand, localBandProject, translatePathZ } from './bandFrame'
import { applyClampWarnings } from './clamps'
import { applyEdgeRouteTabs, applyTabsToEdgeRoute, applyTabWarnings } from './tabs'
import { optimizeLinearMoves } from './linearMoveOptimization'
import { generateDrillingToolpath } from './drilling'
import { edgeRouteTargetWalls, generateEdgeRouteToolpath } from './edge'
import { generateFinishSurfaceCleanupToolpath } from './finishSurfaceCleanup'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { generateFinishRest } from './finishRest'
import { generateFollowLineToolpath } from './carving'
import { generatePocketToolpath } from './pocket'
import { getOperationClearance, modelClearanceTopZ, cutterProfileToolError } from './geometry'
import { generateRoughSurfaceToolpath } from './roughSurface'
import { isFollowSurfaceRough } from './roughSurfaceFollow'
import { stayDownInGrooves } from './grooveLinks'
import { stayDownBetweenCuts } from './stayDown'
import { generateSurfaceCleanToolpath } from './surface'
import { generateVCarveMedialToolpath } from './vcarveMedial'
import { generateVCarveToolpath } from './vcarve'
import type { FinishRestArea, ToolpathResult } from './types'
import type { ToolpathWarning } from './warningCodes'
import type { Operation, Project } from '../../types/project'
import { formatLength } from '../../utils/units'
import type { Units } from '../../utils/units'
import { projectInSetupFrame, toolpathInStockFrame } from '../setupFrameProject'
import {
  acrossScaledAroundProject,
  aroundFrameForOperation,
  surfaceAroundFrame,
  aroundMaterialBands,
  flatFaceProject,
  forwardWrappedToolpath,
  unrolledProject,
  wrapToolpath,
} from '../aroundFrame'
import type { AroundMaterialBands } from '../aroundFrame'
import { setupFrameForOperation } from '../setupOrientation'
import { operationFace, setupGenerationBlock, withoutUnreachableSubtracts } from '../setupTargets'
import type { SetupGenerationBlock } from '../setupTargets'
import type { RoughReuse } from './roughReuse'
import { liftSquareSheetTravel, squareSheetPathBlock, squareSheetTravelZ } from './squareSheetPath'
import { operationTurnSurfaceRadius } from '../../store/helpers/turnedSheet'

export interface ComputeOperationOptions {
  /**
   * Capture the pre-optimization toolpath alongside the final one (issue
   * #356's "Generated" debug layer).
   *
   * Opt-in rather than always-on: the raw path is a second full copy of the
   * moves, and ordinary preview generation has no use for it. Under the worker
   * backend it would also have to cross the thread boundary, doubling transport
   * for every request, to be thrown away.
   */
  trace?: boolean
  /** Successful flat clearance checks, owned by one immutable project snapshot. */
  validatedFlatBottomClearance?: Set<string>
  /** 3D roughs already calculated, for the Rest passes after them. */
  roughReuse?: RoughReuse
}

/** The asynchronous entry's options: the synchronous ones plus the batch seam. */
export interface ComputeOperationAsyncOptions extends ComputeOperationOptions {
  /**
   * The per-angle batch runner rotary sampling dispatches through. Omitted, the
   * driver's in-process serial runner is used, which is the same computation
   * with an `await` in the middle; a worker pool supplies its own (p-d2).
   */
  rotaryRunBatch?: RotaryBatchFactory
}

export interface OperationToolpathEnvelope {
  /**
   * The complete runtime result, exactly as the application consumes it —
   * including whichever `ToolpathResult` subtype the generator returned, with
   * its strategy-specific fields (`stepLevels`, engagement telemetry, drill
   * cycles, collision indices) intact. Never narrowed to a moves/warnings/
   * bounds triple: the subtype fields are what the viewport and postprocessor
   * read.
   */
  result: ToolpathResult
  /** The pre-optimization result; `null` unless `trace` was requested. */
  raw: ToolpathResult | null
}

/**
 * The warning for a square blank's unsupported setup (#1016 C2-S4). Its own
 * refusals are errors, so they block a save; the round/flat mismatch above
 * keeps its historical warning severity.
 *
 * When the physical workholding guard is what refused, the verdict's reason is
 * carried into the block (`SetupGenerationBlock.refusal`) and the message names
 * the actual problem rather than saying the setup "cannot cut it". Lengths are
 * formatted in the project's units. Anything else — a wrapped 2D path, a
 * non-model target, an unreadable blank or a stale cutter — keeps the generic
 * code as the fallback (#1016 C2 F3).
 */
function squareRotaryBlockWarning(
  block: SetupGenerationBlock,
  operation: Operation,
  units: Units,
): ToolpathWarning {
  const refusal = block.refusal
  const diameter = refusal?.diameter
  const required = refusal?.required
  if (refusal?.reason === 'workholdingDiameter'
    && typeof diameter === 'number' && Number.isFinite(diameter)
    && typeof required === 'number' && Number.isFinite(required)) {
    return {
      code: 'workholdingDiameter',
      params: {
        operation: operation.name,
        clamp: refusal.clampName,
        diameter: formatLength(diameter, units),
        required: formatLength(required, units),
      },
    }
  }
  if (refusal?.reason === 'workholdingPlacement') {
    return { code: 'workholdingPlacement', params: { operation: operation.name, clamp: refusal.clampName } }
  }
  if (refusal?.reason === 'ordinaryClampOverlap') {
    return { code: 'ordinaryClampOverlap', params: { operation: operation.name, clamp: refusal.clampName } }
  }
  return { code: 'postSetupOperationRefused', params: { operation: operation.name } }
}

function setupBlockWarning(block: SetupGenerationBlock, operation: Operation, units: Units): ToolpathWarning {
  if (block.reason === 'aroundStockMismatch') return { code: 'aroundStockMismatch', params: { operation: operation.name } }
  if (block.reason === 'squareRotaryUnsupported') return squareRotaryBlockWarning(block, operation, units)
  if (block.reason === 'squareSectionNotRound') {
    return {
      code: block.section === 'flats' ? 'squareSheetOnFlats' : 'squareSheetNotTurned',
      params: { operation: operation.name },
    }
  }
  if (block.reason === 'aroundCentreline') return { code: 'aroundCentreline', params: { operation: operation.name, feature: block.features.map((feature) => feature.featureName).join(', ') } }
  return { code: 'setupTargetNotThrough', params: { features: block.features.map((feature) => feature.featureName).join(', ') } }
}

/**
 * True when a **cutting** move of a flat Around toolpath reaches the bar's
 * centreline (issue #395). Around flat heights are lowered by the radius, so
 * the centreline is flat zero; a cut at or below it would pass through the
 * middle of the bar. Rapids are exempt — they travel above the work.
 */
function reachesCentreline(result: ToolpathResult): boolean {
  return result.moves.some((move) => move.kind !== 'rapid' && Math.min(move.from.z, move.to.z) <= 0)
}

/**
 * Generate one operation's toolpath, post-processing included.
 *
 * Returns `null` for an operation kind this dispatch does not handle, which is
 * how the caller distinguishes "nothing to generate" from a generated empty
 * path. An empty path with warnings is a *successful* result and comes back as
 * a normal envelope — infrastructure failures must never be encoded that way.
 *
 * The result is always in stock space, whichever setup the operation is cut
 * in. A Top operation in a project with no Around feature takes the path it
 * always did: the project and the result are passed through untouched, not
 * copied. A flat face and Around exchange nothing (issue #395): an operation
 * that is not in an Around setup is generated without the project's Around
 * features, which belong to the bar's unrolled sheet.
 */
export function computeOperationToolpath(
  project: Project,
  operation: Operation,
  options: ComputeOperationOptions = {},
): OperationToolpathEnvelope | null {
  const problem = bandProblem(project, operation)
  if (problem) return {
    result: { operationId: operation.id, moves: [], warnings: [{ code: 'bandBlocked', params: { reason: problem } }], bounds: null },
    raw: null,
  }
  const profileWarning = cutterProfileToolError(project, operation)
  if (profileWarning) {
    return { result: { operationId: operation.id, moves: [], warnings: [profileWarning], bounds: null }, raw: null }
  }
  const prefix = operationChainPrefix(project.operations, operation)
  if (prefix === null) {
    return {
      result: { operationId: operation.id, moves: [], warnings: [{ code: 'restChainInvalidLink' }], bounds: null },
      raw: null,
    }
  }
  const root = prefix[0]
  const flatBottomRoot = operation.flatBottomVCarve ? operation : root?.flatBottomVCarve ? root : undefined
  const flatBottomChain = flatBottomRoot && flatBottomVCarveChain(project.operations, flatBottomRoot)
  if (flatBottomRoot && !flatBottomChain) {
    return { result: { operationId: operation.id, moves: [], warnings: [{ code: 'restChainInvalidLink' }], bounds: null }, raw: null }
  }
  if (flatBottomChain && project.meta.projectType === 'plasma') {
    return { result: { operationId: operation.id, moves: [], warnings: [{ code: 'flatBottomTargetUnavailable' }], bounds: null }, raw: null }
  }
  if (root && setupGenerationBlock(project, root)) {
    return {
      result: { operationId: operation.id, moves: [], warnings: [{ code: 'restChainInvalidPass', params: { operation: root.name } }], bounds: null },
      raw: null,
    }
  }
  // A move at depth across the unrolled sheet turns the bar, which neither the
  // rapid speeds nor the time comparison covers, so Around work keeps its lifts.
  const inFrame = (pass: Operation): Operation => around ? { ...pass, movesBetweenCuts: 'full_retract' } : pass
  const generateInFrame = (
    local: Project,
    materials?: AroundMaterialBands,
    canUsePrefixCut?: (path: ToolpathResult, pass: Operation) => boolean,
    flatBottomAround?: FlatBottomAround,
  ): OperationToolpathEnvelope | null => {
    if (flatBottomChain) {
      let raw: ToolpathResult | null = null
      // Wrapped prerequisites also need centreline and square-stock travel checks.
      const validatedClearance = options.trace || canUsePrefixCut ? undefined : options.validatedFlatBottomClearance
      // Use the canonical list row; callers can pass a detached copy.
      const requested = flatBottomChain.find((pass) => pass.id === operation.id) ?? operation
      let result = generateFlatBottomVCarve(local, requested, flatBottomChain, (pass, resolved, restDomain) => {
        const isRequested = pass.id === operation.id
        const envelope = computeTopDownToolpath(local, inFrame(pass), isRequested ? options : {}, materials, restDomain, resolved)
        if (isRequested) raw = envelope?.raw ?? null
        if (!isRequested && envelope && canUsePrefixCut && !canUsePrefixCut(envelope.result, pass)) return null
        return envelope?.result ?? null
      }, flatBottomAround, validatedClearance)
      if (operation.chainLink?.role === 'required') {
        result = stayDownInGrooves(local, inFrame(operation), result)
        if (options.trace) raw = result
        result = applyClampWarnings(local, optimizeLinearMoves(result), operation)
      }
      return { result, raw }
    }
    if (operation.chainLink && root?.kind === 'finish_surface') {
      let raw: ToolpathResult | null = null
      const result = generateFinishRest(local, operation, prefix, (pass, area) => {
        const envelope = computeTopDownToolpath(local, inFrame(pass), options, materials, undefined, undefined, area)
        raw = envelope?.raw ?? null
        return envelope?.result ?? null
      })
      return { result, raw }
    }
    const { roughReuse } = options
    if (!operation.chainLink) {
      if (!roughReuse || options.trace) return computeTopDownToolpath(local, inFrame(operation), options, materials)
      const path = roughReuse.pathFor(project, operation, () => computeTopDownToolpath(local, inFrame(operation), options, materials)?.result ?? null)
      return path && { result: path, raw: null }
    }
    let raw: ToolpathResult | null = null
    const result = generateLinkedRest(local, operation, prefix, (pass, restDomain) => {
      const requested = pass.id === operation.id
      if (requested) {
        const envelope = computeTopDownToolpath(local, inFrame(pass), options, materials, restDomain)
        raw = envelope?.raw ?? null
        return envelope?.result ?? null
      }
      const compute = (): ToolpathResult | null => computeTopDownToolpath(local, inFrame(pass), {}, materials, restDomain)?.result ?? null
      const path = roughReuse ? roughReuse.pathFor(project, pass, compute) : compute()
      return path && canUsePrefixCut && !canUsePrefixCut(path, pass) ? null : path
    })
    return { result, raw }
  }
  // Plasma is Top-only: diagnose its original setup before target checks or
  // the Bottom transform, which makes every setup top-down for milling.
  if (operation.kind === 'plasma_profile' && !plasmaSetupIsTop(project, operation)) {
    return computeTopDownToolpath(flatFaceProject(project), operation, options)
  }

  // An operation its setup may not cut produces no motion, and says why.
  const block = setupGenerationBlock(project, operation)
  if (block) return blockedToolpath(project, operation, block)

  if (isRotaryOperationKind(operation.kind) && !operation.chainLink) {
    return { result: generateRotaryOperation(project, operation), raw: null }
  }

  // The face this operation is cut from, read in stock space before anything
  // is turned, and the one gate that keeps every resolver below from reading
  // work authored on the other face as if this setup could reach it (#1079).
  const face = operationFace(project, operation)

  const reference = aroundFrameForOperation(project, operation)
  // Work wholly on one Turn is planned across the bar at the Turn's radius
  // (#1131, Frank 2026-11-06): angles and heights are unchanged, only sheet
  // distances across shrink to the surface they are cut on.
  const surfaceRadius = reference && operation.kind !== 'drilling' ? operationTurnSurfaceRadius(project, root ?? operation) : null
  const around = reference && surfaceRadius !== null ? surfaceAroundFrame(reference, surfaceRadius) : reference
  const sheetProject = reference && surfaceRadius !== null
    ? acrossScaledAroundProject(project, reference, surfaceRadius / reference.radius)
    : project
  if (around) {
    // What stands on the sheet, for the Follow line's keep-out (issue #1112
    // rt6-e). Computed from the real project, before the unroll drops the
    // models it is made of, and in the unrolled frame the generator reads.
    const materials = operation.kind === 'follow_line' ? aroundMaterialBands(sheetProject, around) : undefined
    const travelZ = squareSheetTravelZ(project)
    const compound = flatBottomRoot ? flatBottomAroundSheet(sheetProject, around, flatBottomRoot.target) : undefined
    const envelope = generateInFrame(
      withoutUnreachableSubtracts(compound?.project ?? unrolledProject(sheetProject, around), face),
      materials,
      (path, pass) => !reachesCentreline(path) && (travelZ === null
        || !squareSheetPathBlock(project, pass, liftSquareSheetTravel(wrapToolpath(path, around), around.axis, travelZ))),
      compound?.around,
    )
    if (!envelope) return null
    // A depth the operation works out itself — an Engrave's carve depth, a
    // countersink's derived plunge — can reach the centreline although the
    // target is stored short of it. Refuse rather than cut the bar through.
    if (reachesCentreline(envelope.result)) {
      return {
        result: {
          operationId: operation.id,
          moves: [],
          warnings: [{ code: 'aroundCutReachesCentreline', params: { operation: operation.name } }],
          bounds: null,
        },
        raw: null,
      }
    }
    // #1103 slice ca-h: a wrapped Follow line's lifted returns go forward. A
    // Thread/Flutes canned shape is cut by a Follow line whose every depth pass
    // starts at its own line's angle; without this, each pass's return unwinds
    // the whole thread's turns. Only whole turns are added, so the thread's
    // phase and every cut are unchanged. No other wrapped kind is retargeted:
    // a pocket/profile arc is a closed loop rather than a pass of a longer
    // pattern, and its output stays byte-identical.
    const forward = <T extends typeof envelope.result>(path: T): T =>
      operation.kind === 'follow_line' ? forwardWrappedToolpath(path) : path
    // A square blank's sheet work (#1131) travels above the standing corners
    // and must keep the cutter over the turned section. `travelZ` is null on a
    // round bar, whose path is returned exactly as before.
    const finish = <T extends typeof envelope.result>(path: T): T => {
      const wrapped = forward(wrapToolpath(path, around))
      if (flatBottomChain && path.generatedRestRegions) {
        wrapped.generatedRestRegions = path.generatedRestRegions.map((region) => ({ ...region, z: region.z + around.radius }))
      }
      return travelZ === null ? wrapped : liftSquareSheetTravel(wrapped, around.axis, travelZ)
    }
    const result = finish(envelope.result)
    if (travelZ !== null) {
      const section = squareSheetPathBlock(project, operation, result)
      if (section) {
        return blockedToolpath(project, operation, {
          reason: 'squareSectionNotRound',
          face,
          features: [],
          section,
        })
      }
    }
    return {
      result,
      raw: envelope.raw ? finish(envelope.raw) : null,
    }
  }

  const frame = setupFrameForOperation(project, operation)
  const band = project.bands ? project.setups.find(s => s.id === operation.setupId) : undefined
  const slab = band && bandFrame(project, band)
  const flat = flatFaceProject(slab ? { ...project, tabs: slab.tabs } : project)
  const turned = withoutUnreachableSubtracts(projectInSetupFrame(flat, frame), face)
  const local = band ? localBandProject(project, band, turned, operation.kind.startsWith('edge_route')) : turned
  const envelope = generateInFrame(local)
  if (!envelope) return null

  const preparation = preparationWarning(local, operation, envelope.result)
  if (preparation) envelope.result.warnings.push(preparation)
  if (unsupportedRanges(local.stock).length) envelope.result.warnings.push({ code: 'shapedSupport' })
  // Check in the same frame as generation, independently of any clamps.
  const modelTop = modelClearanceTopZ(local)
  const requiredZ = modelTop + getOperationClearance(local)
  const maxZ = local.meta.maxTravelZ
  if (envelope.result.moves.length && modelTop > local.stock.thickness && requiredZ > maxZ) {
    envelope.result = {
      ...envelope.result,
      warnings: [...envelope.result.warnings, {
        code: 'modelTravelLimitExceeded',
        params: { requiredZ: requiredZ.toFixed(3), maxZ: maxZ.toFixed(3) },
      }],
    }
  }
  if (slab) {
    if (layerGapWarning(local, operation)) envelope.result.warnings.push({ code: 'layerGap' })
    const overcut = resolveVerticalOvercut(local, operation)
    const allowance = overcut.kind === 'ok' && edgeRouteOvercutApplies(local, operation) ? overcut.amount : 0
    if (cutsOutsideBand(envelope.result, slab.height, allowance)) return {
      result: { operationId: operation.id, moves: [], bounds: null,
        warnings: [{ code: 'bandBlocked', params: { reason: 'Cut or link crosses the Z split. Check entry, tabs and overcut.' } }] },
      raw: null,
    }
    envelope.result = translatePathZ(envelope.result, slab.base)
    if (envelope.raw) envelope.raw = translatePathZ(envelope.raw, slab.base)
  }
  if (!frame) return envelope
  return {
    result: toolpathInStockFrame(envelope.result, frame),
    raw: envelope.raw ? toolpathInStockFrame(envelope.raw, frame) : null,
  }
}

/**
 * The asynchronous counterpart of {@link computeOperationToolpath} (#1115 slice
 * p-d1).
 *
 * Only the rotary kinds differ, and only in *where an angle's row comes from*:
 * their sampling is dispatched through `options.rotaryRunBatch` and awaited,
 * while every other kind -- and every rotary refusal -- runs exactly the
 * synchronous code. The synchronous entry above stays the default; p-d3's
 * worker is what will call this one.
 */
export async function computeOperationToolpathAsync(
  project: Project,
  operation: Operation,
  options: ComputeOperationAsyncOptions = {},
): Promise<OperationToolpathEnvelope | null> {
  // Every non-rotary kind -- plasma's setup diagnosis, the Around unwrap, the
  // face and setup frames -- stays on the synchronous path untouched.
  if (project.stock.shaped || !isRotaryOperationKind(operation.kind) || operation.chainLink) return computeOperationToolpath(project, operation, options)
  const block = setupGenerationBlock(project, operation)
  if (block) return blockedToolpath(project, operation, block)
  return {
    result: await generateRotaryOperationAsync(project, operation, options.rotaryRunBatch),
    raw: null,
  }
}

/**
 * The per-kind dispatch, for a project in the conventional top-down frame:
 * the cutter comes down onto the face that is up. A turned setup's project
 * has already been turned into that frame by the time it gets here.
 */
/**
 * The result for an operation its setup may not cut: no motion, and the warning
 * that says which guard refused it. Shared by the synchronous entry and its
 * asynchronous rotary twin (#1115 slice p-d1), so the two can never disagree
 * about a blocked operation.
 */
function blockedToolpath(
  project: Project,
  operation: Operation,
  block: SetupGenerationBlock,
): OperationToolpathEnvelope {
  return {
    result: { operationId: operation.id, moves: [], warnings: [setupBlockWarning(block, operation, project.meta.units)], bounds: null },
    raw: null,
  }
}

function computeTopDownToolpath(
  project: Project,
  operation: Operation,
  options: ComputeOperationOptions,
  /** Around only: the material standing on the unrolled sheet, see the call site. */
  materials?: AroundMaterialBands,
  restDomain?: LinkedRestDomain,
  clearance?: FlatBottomClearance,
  finishRest?: FinishRestArea,
): OperationToolpathEnvelope | null {
  let raw: ToolpathResult | null = null

  // The optimization seam (issue #356): the always-on linear-move merge, with
  // the pre-merge path captured on the way through when a trace was asked for.
  const optimizeAndCapture = (generated: ToolpathResult): ToolpathResult => {
    if (options.trace) raw = generated
    return optimizeLinearMoves(generated)
  }

  let result: ToolpathResult | null = null

  if (operation.kind === 'plasma_profile') {
    result = applyClampWarnings(project, optimizeAndCapture(generatePlasmaProfileToolpath(project, operation)), operation)
  } else if (operation.kind === 'pocket') {
    result = applyClampWarnings(project, optimizeAndCapture(stayDownBetweenCuts(project, operation, applyTabWarnings(project, operation, generatePocketToolpath(project, operation, restDomain, clearance?.kind === 'pocket' ? clearance.resolved : undefined)), restDomain?.earlier)), operation)
  } else if (operation.kind === 'v_carve') {
    result = applyClampWarnings(project, optimizeAndCapture(generateVCarveToolpath(project, operation)), operation)
  } else if (operation.kind === 'v_carve_medial') {
    result = applyClampWarnings(project, optimizeAndCapture(stayDownInGrooves(project, operation, generateVCarveMedialToolpath(project, operation))), operation)
  } else if (operation.kind === 'edge_route_inside' || operation.kind === 'edge_route_outside') {
    // Warnings first: applyTabWarnings judges each tab against the cut Z range, and
    // applyTabsToEdgeRoute raises that range to the tab tops. Run it on the adjusted
    // moves and every applied tab reports as lying outside the range it just created.
    // Judged against the route's own walls, not its whole cut box (issue #916).
    const warned = applyTabWarnings(
      project,
      operation,
      generateEdgeRouteToolpath(project, operation, restDomain),
      () => edgeRouteTargetWalls(project, operation),
    )
    // applyEdgeRouteTabs, not applyTabsToEdgeRoute: trochoidal roughing owns
    // its own tab motion and must not be tabbed twice. See its docstring.
    result = applyClampWarnings(project, optimizeAndCapture(stayDownBetweenCuts(project, operation, applyEdgeRouteTabs(project, operation, warned), restDomain?.earlier)), operation)
  } else if (operation.kind === 'surface_clean') {
    const boundary = clearance?.kind === 'surface' ? { ...clearance.boundary, restDomain } : undefined
    const toolpath = generateSurfaceCleanToolpath(project, operation, boundary)
    result = applyClampWarnings(project, optimizeAndCapture(applyTabWarnings(project, operation, toolpath)), operation)
  } else if (operation.kind === 'rough_surface') {
    const warned = applyTabWarnings(project, operation, generateRoughSurfaceToolpath(project, operation, restDomain))
    const tabbed = isFollowSurfaceRough(operation) ? applyTabsToEdgeRoute(project, operation, warned) : warned
    result = applyClampWarnings(project, optimizeAndCapture(stayDownBetweenCuts(project, operation, tabbed, restDomain?.earlier)), operation)
  } else if (operation.kind === 'finish_surface') {
    const warned = applyTabWarnings(project, operation, generateFinishSurfaceToolpath(project, operation, finishRest))
    result = applyClampWarnings(project, optimizeAndCapture(applyTabsToEdgeRoute(project, operation, warned)), operation)
  } else if (operation.kind === 'finish_surface_cleanup') {
    const warned = applyTabWarnings(project, operation, generateFinishSurfaceCleanupToolpath(project, operation))
    result = applyClampWarnings(project, optimizeAndCapture(stayDownBetweenCuts(project, operation, applyTabsToEdgeRoute(project, operation, warned))), operation)
  } else if (operation.kind === 'follow_line') {
    result = applyClampWarnings(project, optimizeAndCapture(generateFollowLineToolpath(project, operation, materials)), operation)
  } else if (operation.kind === 'drilling') {
    result = applyClampWarnings(project, optimizeAndCapture(generateDrillingToolpath(project, operation)), operation)
  }

  if (!result) return null
  return { result, raw }
}
