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
 * One Verify run (issue #1269): build the replay items a comparison needs,
 * compare, and report per operation.
 *
 * - **Model ↔ Internal** replays the generated toolpaths and classifies the
 *   cumulative stock against the combined model (`verifyAgainstModel`).
 * - **Model ↔ Exported** posts each operation with the project's machine,
 *   reads the program back (`verifyExportedOperation(...).motion.moves`, in
 *   stock space) and replays those moves instead.
 * - **Internal ↔ Exported** reports motion parity per operation. A flat
 *   setup with a bowl/tray or point-cutting roundover cut also compares the cumulative stock after
 *   internal and exported replay at the same grid resolution.
 *
 * Posting yields between operations, and the paired stock replay also yields
 * while it cuts and classifies the grids. Nothing here reads React, the store
 * or the DOM.
 *
 * Every operation the run covers is reported, and one the comparison could not
 * be made for reads `unverified` with its reasons — it is never left out.
 */

import { layerSupportWarnings } from '../../engine/simulation/layerSupport'
import type { ToolpathWarning } from '../../engine/toolpaths/warningCodes'
import { findOperationTool } from '../../toolPolicy'
import { taperedBallGeometry } from '../../taperedBallGeometry'
import { convertLength } from '../../utils/units'
import { verifyExportedOperation } from '../../engine/gcode/exportParity'
import type { ExportDeviationKind, ExportParityUnverifiedReason } from '../../engine/gcode/exportParity'
import type { ExportedMotionReason, ExportedMotionReasonCode, ExportedOperationMotion } from '../../engine/gcode/exportedMotion'
import type { MachineDefinition } from '../../engine/gcode/types'
import { canonicalToSetupPoint } from '../../engine/setupOrientation'
import { precedingOperations, withStartingStock } from '../../engine/simulation/combinedStock'
import {
  analyzeVerifyCutterContactChunked,
  isVerifyCutterContactTool,
  type VerifyCutterContactTelemetry,
} from '../../engine/simulation/cutterContactVerify'
import { createSimulationGrid } from '../../engine/simulation/grid'
import {
  MODEL_DEVIATION_CLASSES,
  defaultModelVerticalTolerance,
  modelVerificationGridOptions,
  verifyAgainstModelChunked,
  type ModelDeviationClass,
  type ModelDeviationRegion,
  type ModelVerificationReason,
} from '../../engine/simulation/modelDeviation'
import { modelSetupView, yieldToHostMacrotask } from '../../engine/simulation/modelTarget'
import { finalizeEdgeCrossings, replayItemsIntoGrid } from '../../engine/simulation/replay'
import type { SimulationGrid, SimulationReplayItem } from '../../engine/simulation/types'
import { translatePathZ } from '../../engine/toolpaths/bandFrame'
import { toolpathInSetupFrame } from '../../engine/setupFrameProject'
import { normalizeToolForProject } from '../../engine/toolpaths/geometry'
import type { ToolpathResult } from '../../engine/toolpaths/types'
import type { MachiningSetup, Operation, Project } from '../../types/project'
import { addHeavyCutAdvice } from './verifyHeavyCut'
import { comparisonUsesExport, usesProfileStockComparison, type VerifyRequest } from './verifyRequest'
import { compareStock, type StockFindingKind } from './verifyStock'

// ── Result types ────────────────────────────────────────────────────────────

/** Every reason a run or an operation can be unverified. The UI words them. */
export type VerifyReasonCode =
  | ModelVerificationReason
  | ExportParityUnverifiedReason
  | ExportedMotionReasonCode
  /** The operation's toolpath could not be produced. */
  | 'noToolpath'
  /** An exported comparison, and the project has no machine selected. */
  | 'noMachine'
  /** Nothing in the setup up to the selection can be verified. */
  | 'noOperations'

export interface VerifyReason {
  code: VerifyReasonCode
  line?: number
  command?: string
  axis?: string
}

export type VerifyFindingKind = Exclude<ModelDeviationClass, 'ok'> | ExportDeviationKind | StockFindingKind | 'tipRubbing' | 'heavyCut'

/** Shared finding severity tier: `'advice'` findings never flip a run or operation to `deviation` (#1479, #1481). */
export type VerifyFindingTier = 'deviation' | 'advice'

export function isAdviceFindingKind(kind: VerifyFindingKind): boolean {
  return kind === 'tipRubbing' || kind === 'heavyCut'
}

export function isDeviationFindingKind(kind: VerifyFindingKind): boolean {
  return kind !== 'intendedLeftover' && !isAdviceFindingKind(kind)
}

/** One listed deviation or advice item: a stock region or a motion deviation. Setup-local coordinates. */
export interface VerifyFinding {
  id: string
  kind: VerifyFindingKind
  tier?: VerifyFindingTier
  /** Share of cutting distance rubbing on the dead tip (0..1) for `tipRubbing`. */
  deadTipRatio?: number
  /** The most one pass should take, for `heavyCut`; `size` is what it takes. */
  depthLimit?: number
  operationId: string | null
  /** Max deviation of a region, distance of a geometric deviation, feed difference of a feed one. */
  size: number
  /** Plan area of a region; null for a parity deviation. */
  area: number | null
  /** Where it is worst. */
  at: { x: number; y: number; z: number }
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  /** Lowest and highest compared heights in a region; absent for a motion deviation. */
  zRange?: { min: number; max: number }
  expectedFeed?: number
  actualFeed?: number
  inverseTime?: boolean
}

/**
 * `included`: in a model comparison, an operation before the selected one —
 * its cuts are part of the stock the selection's verdict describes, but the
 * operation gets no verdict of its own (issue #1269).
 */
export type VerifyVerdict = 'verified' | 'deviation' | 'unverified' | 'included'

export interface VerifyOperationReport {
  operationId: string
  name: string
  verdict: VerifyVerdict
  reasons: VerifyReason[]
  findings: VerifyFinding[]
  /** Deviations found in all; more than `findings` when the motion list was capped. */
  deviationCount: number
  /** Ephemeral cutter-contact distribution computed on demand during Verify (#1481). */
  cutterContact?: VerifyCutterContactTelemetry
  /** It cuts deeper than its limit, but the grid is too coarse to tell how wide (#1479). */
  heavyCutUnjudged?: boolean
}

/** Cell codes of the overlay: model classes, unverified, verifyStock codes, then advice highlights. */
export const VERIFY_CELL_UNVERIFIED = MODEL_DEVIATION_CLASSES.length
export const VERIFY_CELL_TIP_RUBBING = MODEL_DEVIATION_CLASSES.length + 3

/** Optional cell mask painted over the stock only while the matching finding is selected. */
export interface VerifyFindingCellOverlay {
  code: number
  cells: Uint32Array
}

export interface VerifyDisplay {
  /** The cumulative stock, in the setup-local frame. */
  grid: SimulationGrid
  /** One code per cell: `MODEL_DEVIATION_CLASSES` index, or `VERIFY_CELL_UNVERIFIED`. */
  cellCodes: Uint8Array
  /** Per-finding cell overlays shown only while that finding is selected (never by default). */
  findingCells?: ReadonlyMap<string, VerifyFindingCellOverlay>
}

/** Overlay cell codes to render for the current finding selection. */
export function activeVerifyCellCodes(display: VerifyDisplay, selectedFindingId: string | null): Uint8Array {
  const overlay = selectedFindingId ? display.findingCells?.get(selectedFindingId) : undefined
  if (!overlay || overlay.cells.length === 0) return display.cellCodes
  const next = display.cellCodes.slice()
  for (let i = 0; i < overlay.cells.length; i += 1) {
    next[overlay.cells[i]] = overlay.code
  }
  return next
}

export interface VerifyRunResult {
  request: VerifyRequest
  /** `unverified`: the comparison could not be made at all (`reason`). */
  status: 'verified' | 'unverified'
  reason: VerifyReason | null
  operations: VerifyOperationReport[]
  /** Model regions no operation cut (material no cut reached). */
  unattributed: VerifyFinding[]
  /** Present when the covered cuts qualify for a paired stock comparison. */
  stockComparison?: 'compared' | 'unavailable'
  /** Workholding observations are separate from geometry and motion parity. */
  supportWarnings?: ToolpathWarning[]
  /** Null for an Around setup or when nothing was compared. */
  display: VerifyDisplay | null
}

export interface VerifyRunInput {
  request: VerifyRequest
  setup: MachiningSetup
  /** The operations covered, in cut order (`verifyOperations`). */
  operations: readonly Operation[]
  /** Their generated toolpaths in stock space; a missing one is unverified. */
  toolpaths: ReadonlyMap<string, ToolpathResult>
  /** The project's machine (`getActiveMachineDefinition`), for the exported comparisons. */
  definition: MachineDefinition | null
}

export interface VerifyRunOptions {
  signal?: AbortSignal
  /** Yield to the host between operations; a macrotask by default. */
  yieldNow?: () => Promise<void>
  onProgress?: (done: number, total: number) => void
}

// ── Replay items ────────────────────────────────────────────────────────────

/** The internal toolpath as a replay item, or null when the operation has no tool. */
export function internalReplayItem(project: Project, operation: Operation, toolpath: ToolpathResult): SimulationReplayItem | null {
  const tool = findOperationTool(project, operation)
  if (!tool) return null
  const normalized = normalizeToolForProject(tool, project)
  const scale = tool.units === normalized.units ? 1 : convertLength(1, tool.units, normalized.units)
  const taperedBall = tool.type === 'tapered_ball_endmill'
    ? taperedBallGeometry({
        diameter: normalized.diameter,
        tipRadius: tool.tipRadius !== undefined ? tool.tipRadius * scale : undefined,
        taperAngle: tool.taperAngle,
        cuttingLength: tool.cuttingLength !== undefined ? tool.cuttingLength * scale : undefined,
      }) ?? undefined
    : undefined
  return {
    operationId: operation.id,
    operationName: operation.name,
    toolRef: tool.id,
    toolType: tool.type,
    toolRadius: normalized.radius,
    vBitAngle: normalized.vBitAngle,
    ...(normalized.bowlTray ? { bowlTray: normalized.bowlTray } : {}),
    ...(taperedBall ? { taperedBall } : {}),
    toolpath,
  }
}

/** The same item cutting the exported program's moves (stock space) instead. */
export function exportedReplayItem(internal: SimulationReplayItem, motion: Pick<ExportedOperationMotion, 'moves'>): SimulationReplayItem {
  return {
    ...internal,
    toolpath: { operationId: internal.operationId, moves: motion.moves, warnings: [], bounds: null },
  }
}

/** The reasons of a read-back worth listing: what made it unsupported or failed. */
export function motionReasons(reasons: readonly ExportedMotionReason[]): VerifyReason[] {
  return reasons
    .filter((reason) => reason.severity !== 'info')
    .map((reason) => ({
      code: reason.code,
      ...(reason.line !== undefined ? { line: reason.line } : {}),
      ...(reason.command !== undefined ? { command: reason.command } : {}),
      ...(reason.axis !== undefined ? { axis: reason.axis } : {}),
    }))
}

// ── The run ─────────────────────────────────────────────────────────────────

function pointBounds(x: number, y: number): VerifyFinding['bounds'] {
  return { minX: x, minY: y, maxX: x, maxY: y }
}

interface Stage {
  reports: Map<string, VerifyOperationReport>
  /** Items in cut order, with the operation each replays. */
  items: SimulationReplayItem[]
  exportedItems: SimulationReplayItem[]
  unverifiedOperations: Set<string>
}

function report(operation: Operation): VerifyOperationReport {
  return { operationId: operation.id, name: operation.name, verdict: 'verified', reasons: [], findings: [], deviationCount: 0 }
}

function markUnverified(entry: VerifyOperationReport, reasons: VerifyReason[]): void {
  entry.verdict = 'unverified'
  for (const reason of reasons) {
    if (!entry.reasons.some((known) => known.code === reason.code && known.line === reason.line)) entry.reasons.push(reason)
  }
}

function unverifiedRun(input: VerifyRunInput, reason: VerifyReason, reports?: Map<string, VerifyOperationReport>): VerifyRunResult {
  const operations = input.operations.map((operation) => {
    const entry = reports?.get(operation.id) ?? report(operation)
    markUnverified(entry, [reason])
    return entry
  })
  return { request: input.request, status: 'unverified', reason, operations, unattributed: [], display: null }
}

/** The setup frame a flat setup's local grid uses, or null for Around / an unmachinable orientation. */
function flatView(project: Project, setup: MachiningSetup): ReturnType<typeof modelSetupView> | null {
  try {
    return modelSetupView(project, setup)
  } catch {
    return null
  }
}

/**
 * Run one verification. Resolves null when cancelled through `signal`.
 */
export async function runVerification(input: VerifyRunInput, options: VerifyRunOptions = {}): Promise<VerifyRunResult | null> {
  const { request, setup, definition } = input
  const { project, comparison } = request
  const yieldNow = options.yieldNow ?? yieldToHostMacrotask
  const cancelled = () => options.signal?.aborted === true

  if (input.operations.length === 0) return unverifiedRun(input, { code: 'noOperations' })
  const prior = precedingOperations(project, setup)
  if (prior.some(op => !input.toolpaths.has(op.id))
    || ((project.bands || project.stock.shaped) && [...prior, ...input.operations].some(op =>
      input.toolpaths.get(op.id)?.warnings.some(w => w.code === 'bandBlocked')))) {
    return unverifiedRun(input, { code: 'noToolpath' })
  }
  if (comparisonUsesExport(comparison) && !definition) return unverifiedRun(input, { code: 'noMachine' })

  const stockComparison = comparison === 'internalExported' && usesProfileStockComparison(project, setup, input.operations)
  // A model/export or paired stock comparison must inherit the previous
  // programs as posted, including the earlier face's own Z reference.
  const previousPosts = new Map<string, ToolpathResult>()
  for (const operation of prior) {
    if (!findOperationTool(project, operation)) return unverifiedRun(input, { code: 'noTool' })
    if (comparison !== 'modelExported' && !stockComparison) continue
    await yieldNow()
    if (cancelled()) return null
    const toolpath = input.toolpaths.get(operation.id)!
    try {
      const { motion } = verifyExportedOperation({ project, operation, toolpath, definition: definition! })
      if (motion.status !== 'verified') return unverifiedRun(input, motionReasons(motion.reasons)[0] ?? { code: 'postFailed' })
      previousPosts.set(operation.id, { ...toolpath, moves: motion.moves })
    } catch {
      return unverifiedRun(input, { code: 'postFailed' })
    }
  }
  const stage: Stage = { reports: new Map(), items: [], exportedItems: [], unverifiedOperations: new Set() }
  const total = input.operations.length + 1
  options.onProgress?.(0, total)
  const view = setup.kind === 'around' ? null : flatView(withStartingStock(project, setup, input.toolpaths), setup)

  for (const [index, operation] of input.operations.entries()) {
    await yieldNow()
    if (cancelled()) return null
    const entry = report(operation)
    stage.reports.set(operation.id, entry)
    const toolpath = input.toolpaths.get(operation.id)
    const internal = toolpath ? internalReplayItem(project, operation, toolpath) : null
    if (!toolpath || !internal) {
      markUnverified(entry, [{ code: toolpath ? 'noTool' : 'noToolpath' }])
      stage.unverifiedOperations.add(operation.id)
      options.onProgress?.(index + 1, total)
      continue
    }
    if (comparison === 'modelInternal') {
      stage.items.push(internal)
    } else {
      let checked: ReturnType<typeof verifyExportedOperation> | null = null
      try {
        checked = verifyExportedOperation({ project, operation, toolpath, definition: definition! })
      } catch {
        checked = null
      }
      if (!checked) {
        markUnverified(entry, [{ code: 'postFailed' }])
        stage.unverifiedOperations.add(operation.id)
      } else if (comparison === 'modelExported') {
        stage.items.push(exportedReplayItem(internal, checked.motion))
        if (checked.motion.status !== 'verified') {
          markUnverified(entry, motionReasons(checked.motion.reasons))
          stage.unverifiedOperations.add(operation.id)
        }
      } else {
        stage.items.push(internal)
        const { parity, motion } = checked
        entry.verdict = parity.verdict
        entry.deviationCount = parity.deviationCount
        if (parity.verdict === 'unverified') {
          markUnverified(entry, [...(parity.reason ? [{ code: parity.reason }] : []), ...motionReasons(motion.reasons)])
          stage.unverifiedOperations.add(operation.id)
        } else if (stockComparison) {
          stage.exportedItems.push(exportedReplayItem(internal, motion))
        }
        entry.findings = parity.deviations.map((deviation, n) => {
          const point = view?.frame ? canonicalToSetupPoint(deviation.location, view.frame) : deviation.location
          const local = view?.base ? { ...point, z: point.z - view.base } : point
          return {
            id: `${operation.id}:${n}`,
            kind: deviation.kind,
            operationId: operation.id,
            size: deviation.distance,
            area: null,
            at: { x: local.x, y: local.y, z: local.z },
            bounds: pointBounds(local.x, local.y),
            ...(deviation.expectedFeed !== undefined ? { expectedFeed: deviation.expectedFeed } : {}),
            ...(deviation.actualFeed !== undefined ? { actualFeed: deviation.actualFeed } : {}),
            ...(deviation.inverseTime !== undefined ? { inverseTime: deviation.inverseTime } : {}),
          }
        })
      }
    }
    options.onProgress?.(index + 1, total)
  }

  await yieldNow()
  if (cancelled()) return null
  let result: VerifyRunResult | null
  if (stockComparison && view && stage.unverifiedOperations.size === 0) {
    const postedView = previousPosts.size ? flatView(withStartingStock(project, setup, previousPosts), setup) : view
    if (!postedView) return unverifiedRun(input, { code: 'postFailed' })
    result = await pairedStock(input, stage, view, postedView.localProject, yieldNow, options.signal)
  } else if (comparison === 'internalExported') {
    result = await internalStock(input, stage, view, yieldNow, cancelled)
    if (result && stockComparison) result.stockComparison = 'unavailable'
  } else {
    result = await modelComparison(input, stage, comparison === 'modelExported' ? previousPosts : input.toolpaths, yieldNow, options.signal)
  }
  if (cancelled()) return null
  if (result?.status === 'verified' && (project.bands || project.stock.shaped) && !stage.unverifiedOperations.size) {
    // Use the paths actually shown in the result, including prior programs.
    const earlier = comparison === 'modelExported' ? previousPosts : input.toolpaths
    const cuts = prior.map(operation => ({ operation, toolpath: earlier.get(operation.id)! }))
    for (const [i, operation] of input.operations.entries()) {
      cuts.push({ operation, toolpath: stage.items[i].toolpath })
    }
    result.supportWarnings = layerSupportWarnings(project, setup.band ?? 0, cuts).map(entry => entry.warning)
  }
  if (result) options.onProgress?.(total, total)
  return result
}

/** Regions smaller than this many cells are not listed: at the grid's resolution they are noise. */
export const VERIFY_MIN_REGION_CELLS = 3

/**
 * The listed findings of a model comparison (issue #1269): every gouge and
 * unintended leftover of at least {@link VERIFY_MIN_REGION_CELLS} cells, and
 * the intended leftover collapsed to one finding per responsible operation —
 * a finish's scallops are hundreds of strips, one allowance.
 */
export function modelFindings(regions: readonly ModelDeviationRegion[]): VerifyFinding[] {
  const findings: VerifyFinding[] = []
  const intended = new Map<string | null, VerifyFinding>()
  regions.forEach((region, index) => {
    if (region.cellCount < VERIFY_MIN_REGION_CELLS) return
    const finding: VerifyFinding = {
      id: `region:${index}`,
      kind: region.class,
      operationId: region.operationId,
      size: region.maxDeviation,
      area: region.area,
      at: { x: region.maxDeviationAt.x, y: region.maxDeviationAt.y, z: region.maxDeviationAt.simulatedZ },
      bounds: { ...region.bounds },
      zRange: { ...region.zRange },
    }
    if (region.class !== 'intendedLeftover') {
      findings.push(finding)
      return
    }
    const merged = intended.get(region.operationId)
    if (!merged) {
      intended.set(region.operationId, finding)
      return
    }
    merged.area = (merged.area ?? 0) + region.area
    if (finding.size > merged.size) {
      merged.size = finding.size
      merged.at = finding.at
    }
    merged.bounds = {
      minX: Math.min(merged.bounds.minX, finding.bounds.minX),
      minY: Math.min(merged.bounds.minY, finding.bounds.minY),
      maxX: Math.max(merged.bounds.maxX, finding.bounds.maxX),
      maxY: Math.max(merged.bounds.maxY, finding.bounds.maxY),
    }
    if (merged.zRange && finding.zRange) {
      merged.zRange = { min: Math.min(merged.zRange.min, finding.zRange.min), max: Math.max(merged.zRange.max, finding.zRange.max) }
    }
  })
  return [...findings, ...intended.values()]
}

async function modelComparison(
  input: VerifyRunInput,
  stage: Stage,
  previous: ReadonlyMap<string, ToolpathResult>,
  yieldNow: () => Promise<void>,
  signal?: AbortSignal,
): Promise<VerifyRunResult | null> {
  const { request, setup } = input
  if (stage.items.length === 0) return unverifiedRun(input, { code: 'noOperations' }, stage.reports)
  const model = await verifyAgainstModelChunked({
    project: withStartingStock(request.project, setup, previous),
    items: stage.items,
    setup,
    detailCells: request.detailCells,
    ...(request.tolerance != null ? { tolerance: request.tolerance } : {}),
  }, { signal, yieldNow })
  if (!model || signal?.aborted) return null
  if (model.status === 'unverified') return unverifiedRun(input, { code: model.reason }, stage.reports)

  // Report the resulting part after the last included pass. For a linked
  // flat-bottom cut, show untouched stock outside the part on its own.
  const selected = stage.reports.get(input.operations[input.operations.length - 1].id)!
  const flatBottomIds = new Set(request.project.operations.filter(({ flatBottomVCarve }) => flatBottomVCarve).map(({ id }) => id))
  const includesFlatBottom = input.operations.some(({ id, chainLink }) => flatBottomIds.has(chainLink?.rootId ?? id))
  const { originX, originY, cols, rows, cellSize, stockBottomZ } = model.grid
  const stockRight = originX + cols * cellSize
  const stockTop = originY + rows * cellSize
  const unattributed: VerifyFinding[] = []
  for (const finding of modelFindings(model.regions)) {
    const { minX, minY, maxX, maxY } = finding.bounds
    const reachesOutside = minX <= originX + cellSize / 2 || maxX >= stockRight - cellSize / 2
      || minY <= originY + cellSize / 2 || maxY >= stockTop - cellSize / 2
    if (includesFlatBottom && reachesOutside && finding.kind === 'unintendedLeftover' && finding.operationId === null
      && finding.zRange && finding.zRange.min <= stockBottomZ + model.tolerance.vertical) {
      unattributed.push(finding)
    } else {
      selected.findings.push(finding)
    }
  }
  if (selected.verdict !== 'unverified' && selected.findings.some(({ kind }) => isDeviationFindingKind(kind))) {
    selected.verdict = 'deviation'
  }
  // Earlier operations are represented in the resulting stock.
  for (const report of stage.reports.values()) {
    if (report !== selected && report.verdict === 'verified') report.verdict = 'included'
  }

  const findingCells = new Map<string, VerifyFindingCellOverlay>()
  addHeavyCutAdvice(model, stage.reports, stage.unverifiedOperations, findingCells)

  // On-demand cutter-contact & tip-rubbing advice for ball/tapered-ball finish ops (#1481).
  const view = flatView(request.project, setup)
  const opsById = new Map(input.operations.map((operation) => [operation.id, operation]))
  for (const item of stage.items) {
    const operation = opsById.get(item.operationId)
    if (!operation || operation.kind !== 'finish_surface' || !isVerifyCutterContactTool({ type: item.toolType })) continue
    if (stage.unverifiedOperations.has(operation.id)) continue
    const localToolpath = view ? translatePathZ(toolpathInSetupFrame(item.toolpath, view.frame), -view.base) : item.toolpath
    const analysis = await analyzeVerifyCutterContactChunked({
      moves: localToolpath.moves,
      tool: { type: item.toolType, diameter: item.toolRadius * 2, radius: item.toolRadius, taperedBall: item.taperedBall ?? null },
      grid: model.grid,
      target: model.target,
      stockToLeaveAxial: operation.stockToLeaveAxial,
    }, { signal, yieldNow })
    if (!analysis) return null
    const entry = stage.reports.get(operation.id)
    if (!entry || !(analysis.telemetry.totalCutDistance > 0)) continue
    entry.cutterContact = analysis.telemetry
    if (analysis.tipRubbing) {
      const findingId = `advice:tipRubbing:${operation.id}`
      entry.findings.push({
        id: findingId,
        kind: 'tipRubbing',
        tier: 'advice',
        deadTipRatio: analysis.telemetry.deadTipDistanceRatio,
        operationId: operation.id,
        size: analysis.telemetry.deadTipDistanceRatio,
        area: analysis.tipRubbing.area,
        at: analysis.tipRubbing.at,
        bounds: analysis.tipRubbing.bounds,
        zRange: analysis.tipRubbing.zRange,
      })
      findingCells.set(findingId, { code: VERIFY_CELL_TIP_RUBBING, cells: analysis.tipRubbing.cells })
    }
  }

  const cellCodes = new Uint8Array(model.cellClasses)
  if (stage.unverifiedOperations.size > 0) {
    for (let cell = 0; cell < cellCodes.length; cell += 1) {
      const item = model.cellOperation[cell]
      if (item >= 0 && stage.unverifiedOperations.has(model.operationIds[item])) cellCodes[cell] = VERIFY_CELL_UNVERIFIED
    }
  }
  return {
    request,
    status: 'verified',
    reason: null,
    operations: input.operations.map((operation) => stage.reports.get(operation.id)!),
    unattributed,
    display: {
      grid: model.grid,
      cellCodes,
      ...(findingCells.size > 0 ? { findingCells } : {}),
    },
  }
}

async function pairedStock(
  { request, operations }: VerifyRunInput,
  stage: Stage,
  view: NonNullable<ReturnType<typeof flatView>>,
  exportedProject: Project,
  yieldNow: () => Promise<void>,
  signal?: AbortSignal,
): Promise<VerifyRunResult | null> {
  const inSetup = (item: SimulationReplayItem) => ({ ...item, toolpath: translatePathZ(toolpathInSetupFrame(item.toolpath, view.frame), -view.base) })
  const comparison = await compareStock(
    view.localProject, modelVerificationGridOptions(view.localProject, request.detailCells),
    stage.items.map(inSetup), stage.exportedItems.map(inSetup), {
      exportedProject,
      tolerance: request.tolerance ?? defaultModelVerticalTolerance(request.project.meta.units),
      minRegionCells: VERIFY_MIN_REGION_CELLS,
      yieldNow,
      signal,
    },
  )
  if (!comparison || signal?.aborted) return null
  const unattributed: VerifyFinding[] = []
  for (const finding of comparison.findings) {
    const entry = finding.operationId === null ? undefined : stage.reports.get(finding.operationId)
    if (entry) {
      entry.findings.push(finding)
      entry.deviationCount += 1
      entry.verdict = 'deviation'
    } else {
      unattributed.push(finding)
    }
  }
  return {
    request, status: 'verified', reason: null, stockComparison: 'compared',
    operations: operations.map((operation) => stage.reports.get(operation.id)!),
    unattributed,
    display: comparison.display,
  }
}

/** Internal ↔ Exported: the internal stock the deviations sit on, with unverified operations' cells marked. */
async function internalStock(
  input: VerifyRunInput,
  stage: Stage,
  view: ReturnType<typeof modelSetupView> | null,
  yieldNow: () => Promise<void>,
  cancelled: () => boolean,
): Promise<VerifyRunResult | null> {
  const operations = input.operations.map((operation) => stage.reports.get(operation.id)!)
  const base: VerifyRunResult = { request: input.request, status: 'verified', reason: null, operations, unattributed: [], display: null }
  if (!view || stage.items.length === 0) return base
  const grid = createSimulationGrid(view.localProject, modelVerificationGridOptions(view.localProject, input.request.detailCells))
  const cellCodes = new Uint8Array(grid.cols * grid.rows)
  const before = new Float32Array(grid.topZ.length)
  const localItems = stage.items.map((item) => ({ ...item, toolpath: translatePathZ(toolpathInSetupFrame(item.toolpath, view.frame), -view.base) }))
  for (const item of localItems) {
    await yieldNow()
    if (cancelled()) return null
    before.set(grid.topZ)
    replayItemsIntoGrid(grid, [item])
    const code = stage.unverifiedOperations.has(item.operationId) ? VERIFY_CELL_UNVERIFIED : 0
    for (let cell = 0; cell < cellCodes.length; cell += 1) {
      if (grid.topZ[cell] < before[cell]) cellCodes[cell] = code
    }
  }
  // Each call finalized only its own item's wall crossings; redo them for the whole run.
  if (localItems.length > 1) finalizeEdgeCrossings(grid, localItems)
  return { ...base, display: { grid, cellCodes } }
}
