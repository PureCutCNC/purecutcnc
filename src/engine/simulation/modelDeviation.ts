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
 * Deviation of simulated stock from the combined model (issue #1268, slice
 * 2/3 of #1267).
 *
 * The moves come from either source — the internal toolpath or the exported
 * program mapped back to stock space — as plain `SimulationReplayItem`s, so
 * both are verified the same way. They are replayed cumulatively, in cut
 * order, into a fresh grid of one flat setup (Top or Bottom), recording per
 * cell the last item that lowered it; that item's operation supplies the cell's
 * stock-to-leave. The result is compared with the model's top surface
 * (`modelTarget.ts`) and every cell is classified:
 *
 * - **gouge** — the simulated surface is inside the model by more than the
 *   tolerance;
 * - **intendedLeftover** — material above the model, but within the cell's
 *   allowance (plus tolerance);
 * - **unintendedLeftover** — material above the model beyond it;
 * - **ok** — within the tolerance.
 *
 * Uncut stock the cuts have separated from the part — outside a cut-out, or the
 * slug of a through hole — is scrap, not a leftover, and reads as ok
 * (`releaseScrap`).
 *
 * "Within" is measured as an offset of the model surface, not only straight
 * down: the allowance is the operation's radial stock-to-leave sideways and
 * its axial stock-to-leave vertically (an axis-aligned ellipsoid swept over
 * the model surface), and the tolerance is a ball of its own radius. A wall's
 * radial skin, which is a full-height step in a heightfield, therefore reads as
 * intended leftover, and a wall a fraction of a cell off its true position
 * never reads as a gouge or a leftover.
 *
 * The normal simulation entry points are not touched: attribution replays one
 * item at a time through the same `replayItemsIntoGrid`, so the heights are
 * exactly the batch replay's.
 */

import { layerVerificationArea } from './layerSupport'
import { getManifoldModule } from '../csg'
import { translatePathZ } from '../toolpaths/bandFrame'
import { toolpathInSetupFrame } from '../setupFrameProject'
import { isRotaryOperationKind, isRoundStock, type MachiningSetup, type Operation, type Project, type RoundStock, type Tab } from '../../types/project'
import { barCentre, barInscribedRadius, barLength, barPivotZ } from '../../types/barStock'
import { applyFlatBottomModelTarget } from './flatBottomModelTarget'
import { applyVCarveModelTargetChunked } from './vcarveModelTarget'
import { createSimulationGrid } from './grid'
import { HeavyCutRecorder, heavyCutLimit, type HeavyCutResult, type RemovalObserver } from './heavyCut'
import { modelSetupView, modelTessellationTolerances, rasterModelTargetHeightsChunked, yieldToHostMacrotask, type ModelTargetYieldOptions } from './modelTarget'
import { spacingToScallopHeight } from '../toolpaths/scallopHeight'
import { finalizeEdgeCrossings, moveIsMaterialRemoving, replayItemsIntoGrid, replayItemsIntoGridChunked } from './replay'
import type { FlatRoundBarDescriptor, SimulationBuildOptions, SimulationGrid, SimulationReplayItem } from './types'

// ── Public types (consumed by the Verify view, #1269) ───────────────────────

/** One cell's verdict. */
export type ModelDeviationClass = 'ok' | 'gouge' | 'intendedLeftover' | 'unintendedLeftover'

/**
 * The classes in code order: `cellClasses[i]` holds an index into this list.
 * Stable — the codes are part of the public contract.
 */
export const MODEL_DEVIATION_CLASSES: readonly ModelDeviationClass[] = ['ok', 'gouge', 'intendedLeftover', 'unintendedLeftover']

export const MODEL_DEVIATION_OK = 0
export const MODEL_DEVIATION_GOUGE = 1
export const MODEL_DEVIATION_INTENDED_LEFTOVER = 2
export const MODEL_DEVIATION_UNINTENDED_LEFTOVER = 3

/**
 * Per-cell stock-to-leave, in project units: the radial and axial allowance of
 * the operation that last removed material in the cell, or 0 for a cell no
 * operation touched.
 */
export interface ModelCellAllowances {
  radial: Float32Array
  axial: Float32Array
}

/**
 * How far the simulated surface may stand from the model and still be ok, in
 * project units (issue #1269): `lateral` sideways — at least one cell, since a
 * wall sits anywhere inside its cell — and `vertical` up and down, which at a
 * cell centre is exact and so can resolve a scallop. The two form an
 * axis-aligned ellipsoid swept over the model surface.
 */
export interface ModelDeviationTolerance {
  lateral: number
  vertical: number
}

/** The per-cell verdict and its signed size. */
export interface ModelDeviationClassification {
  /** One code per cell (`MODEL_DEVIATION_CLASSES` index), row-major like `grid.topZ`. */
  cellClasses: Uint8Array
  /** Simulated minus target height per cell: negative inside the model, positive above it. */
  deviation: Float32Array
}

/**
 * One connected (4-neighbour) group of cells of the same non-ok class.
 * Coordinates are in the grid's frame: the setup-local project frame the
 * simulation runs in (for Top, the stock frame itself).
 */
export interface ModelDeviationRegion {
  class: Exclude<ModelDeviationClass, 'ok'>
  cellCount: number
  /** Plan area, `cellCount · cellSize²`. */
  area: number
  /** The cells' outer extent. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  /** Mean of the cell centres. */
  centroid: { x: number; y: number }
  /**
   * Largest deviation in the region, always positive: for a leftover its
   * height above the model; for a gouge how far the cut is into the model —
   * the shorter of straight down to the cut and sideways to where the model
   * comes down to it ({@link gougeDepth}), so a nick in a steep wall reads as
   * the nick, not as the wall's height.
   */
  maxDeviation: number
  /** Where `maxDeviation` occurs. */
  maxDeviationAt: { x: number; y: number; simulatedZ: number; targetZ: number }
  /** The lowest and highest of the cut and the model over the region's cells: its height range. */
  zRange: { min: number; max: number }
  /**
   * The operation responsible: for a gouge, the last operation that cut the
   * deepest cell; for a leftover, the operation that last cut most of the
   * region's cells (whose allowance applies), or — for material no operation
   * touched, such as a corner a round tool cannot reach — the one that last cut
   * most of the cells bordering it. `null` when neither was cut.
   */
  operationId: string | null
}

/** Why a comparison could not be made. Structured codes; the UI words them. */
export type ModelVerificationReason =
  /** The setup is an Around (rotary) setup: the wrapped simulation is not compared yet. */
  | 'aroundSetup'
  /** A replayed operation is a rotary rough/finish. */
  | 'rotaryOperation'
  /** A replayed move turns the rotary axis while cutting. */
  | 'rotaryMotion'
  /** The setup's orientation cannot be machined by this build. */
  | 'unsupportedSetup'
  /** `uptoOperationId` names no replayed item. */
  | 'uptoOperationNotFound'
  /** The project has no model to compare against (no add, no imported model). */
  | 'noModel'

/** A non-fatal observation about the comparison. */
export type ModelVerificationWarning =
  /** A replayed item names an operation the project does not hold; its cells get no allowance. */
  { code: 'unknownOperation'; operationId: string }

export interface ModelDeviationSummary {
  gougeCells: number
  intendedLeftoverCells: number
  unintendedLeftoverCells: number
  /** Uncut stock the cuts separate from the part (`releaseScrap`); classified ok, not counted above. */
  scrapCells: number
}

/**
 * The outcome of {@link verifyAgainstModel}. `verified` means the comparison
 * was made — it may still report gouges and leftovers; `unverified` means it
 * could not be, and `reason` says why. Every array is row-major over `grid`.
 */
export type ModelVerificationResult =
  | {
    status: 'verified'
    reason?: undefined
    warnings: ModelVerificationWarning[]
    /** The cumulative simulated stock after the selected operation. */
    grid: SimulationGrid
    /** The model's top surface at each cell centre. */
    target: Float32Array
    cellClasses: Uint8Array
    deviation: Float32Array
    /** Per cell: index into `operationIds` of the last operation that cut it, or -1. */
    cellOperation: Int32Array
    /** The replayed items' operation ids, in cut order (one entry per replayed item). */
    operationIds: string[]
    allowances: ModelCellAllowances
    /** The tolerance actually used (never below the resolution floor). */
    tolerance: ModelDeviationTolerance
    regions: ModelDeviationRegion[]
    summary: ModelDeviationSummary
    /** Cuts too deep and too wide for one pass (issue #1479); advice, never part of the verdict. */
    heavyCut: HeavyCutResult
  }
  | {
    status: 'unverified'
    reason: ModelVerificationReason
    warnings: ModelVerificationWarning[]
    grid: null
    target: null
    cellClasses: null
    deviation: null
    cellOperation: null
    operationIds: string[]
    allowances: null
    tolerance: null
    regions: []
    summary: null
    heavyCut: null
  }

export interface VerifyAgainstModelInput {
  /** The canonical (stock-space) project. */
  project: Project
  /**
   * The moves to verify, in cut order, in canonical stock space — the frame the
   * generated toolpath map and `exportOperationMotion` both use. They are
   * turned into the setup's frame here.
   */
  items: readonly SimulationReplayItem[]
  /** Replay up to and including this operation's last item; all items when absent. */
  uptoOperationId?: string
  /** The flat setup to verify; Top when absent. */
  setup?: Pick<MachiningSetup, 'orientation' | 'kind'>
  /**
   * Requested vertical tolerance; {@link defaultModelVerticalTolerance} when
   * absent. Raised to the resolution floor when smaller; the lateral tolerance
   * is the larger of it and its own floor (at least one cell).
   */
  tolerance?: number
  /** Grid cells along the stock's long axis (the simulation's detail). */
  detailCells?: number
}

export type ModelVerificationYieldOptions = ModelTargetYieldOptions

const VERIFY_CELLS_PER_YIELD = 524_288
const VERIFY_LOOP_SLICE = 4_096
const VERIFY_CLOCK_CHECK_STRIDE = 8_192
const VERIFY_MOVES_PER_YIELD = 16_384
const VERIFY_SWEPT_MOVES_PER_YIELD = 16_384
const VERIFY_SWEPT_WORK_PER_YIELD = 524_288
const VERIFY_SLICE_MS = 16

interface YieldBudget {
  aborted: () => boolean
  /** Synchronous hot-path counter; returns `true` only when a slice yield or abort check is due. */
  tick: (delta?: number) => boolean
  yieldNow: () => Promise<boolean>
}

function createYieldBudget(options: ModelVerificationYieldOptions = {}, workBudget = VERIFY_CELLS_PER_YIELD): YieldBudget {
  const yieldFn = options.yieldNow ?? yieldToHostMacrotask
  const signal = options.signal
  let work = 0
  let sinceClock = 0
  let sliceStart = Date.now()
  const aborted = () => signal?.aborted === true
  const tick = (delta = 1): boolean => {
    work += delta
    sinceClock += delta
    if (work < workBudget && sinceClock < VERIFY_CLOCK_CHECK_STRIDE) return false
    sinceClock = 0
    return aborted() || work >= workBudget || Date.now() - sliceStart >= VERIFY_SLICE_MS
  }
  const yieldNow = async (): Promise<boolean> => {
    if (aborted()) return false
    await yieldFn()
    work = 0
    sinceClock = 0
    sliceStart = Date.now()
    return !aborted()
  }
  return { aborted, tick, yieldNow }
}

// ── Attribution replay ──────────────────────────────────────────────────────

export interface RemovalAttribution {
  /** Per cell: index into the replayed `items` of the last one that lowered it, or -1. */
  lastItem: Int32Array
  processedMoveCount: number
}

/**
 * Replay `items` into `grid` in order, recording per cell the last item that
 * lowered it. Each item goes through the ordinary `replayItemsIntoGrid`, so the
 * final heights equal a batch replay of the same items; only this wrapper pays
 * for the per-item snapshot. The edge crossings are then worked out once over
 * all items, so they too equal the batch replay's.
 */
export function replayItemsWithRemovalAttribution(
  grid: SimulationGrid,
  items: readonly SimulationReplayItem[],
): RemovalAttribution {
  const lastItem = new Int32Array(grid.cols * grid.rows).fill(-1)
  const before = new Float32Array(grid.topZ.length)
  let processedMoveCount = 0
  items.forEach((item, itemIndex) => {
    before.set(grid.topZ)
    processedMoveCount += replayItemsIntoGrid(grid, [item]).processedMoveCount
    const topZ = grid.topZ
    for (let cell = 0; cell < topZ.length; cell += 1) {
      if (topZ[cell] < before[cell]) lastItem[cell] = itemIndex
    }
  })
  // Each call above finalized the crossings of its own item only.
  if (items.length > 1) finalizeEdgeCrossings(grid, items)
  return { lastItem, processedMoveCount }
}

/**
 * Yielding, cancellable counterpart to {@link replayItemsWithRemovalAttribution}
 * (issue #1355): yields between moves via `replayItemsIntoGridChunked` without
 * altering `applyMoveKernel`, and produces the same heights, crossings and attribution.
 */
export async function replayItemsWithRemovalAttributionChunked(
  grid: SimulationGrid,
  items: readonly SimulationReplayItem[],
  options: ModelVerificationYieldOptions = {},
  removal?: RemovalObserver,
): Promise<RemovalAttribution | null> {
  const lastItem = new Int32Array(grid.cols * grid.rows).fill(-1)
  if (options.signal?.aborted) return null
  if (items.length === 0) return { lastItem, processedMoveCount: 0 }
  const previous = grid.topZ.slice()
  const budget = createYieldBudget(options)
  const replay = await replayItemsIntoGridChunked(
    grid,
    items,
    {
      signal: options.signal,
      yieldToPaint: options.yieldNow ?? yieldToHostMacrotask,
      sliceMs: VERIFY_SLICE_MS,
      movesPerSlice: VERIFY_MOVES_PER_YIELD,
      ...(removal ? { removal } : {}),
    },
    async (itemIndex) => {
      const topZ = grid.topZ
      for (let cell = 0; cell < topZ.length; cell += VERIFY_LOOP_SLICE) {
        const end = Math.min(topZ.length, cell + VERIFY_LOOP_SLICE)
        for (let i = cell; i < end; i += 1) {
          if (topZ[i] < previous[i]) {
            lastItem[i] = itemIndex
            previous[i] = topZ[i]
          }
        }
        if (budget.tick(end - cell) && !(await budget.yieldNow())) return
      }
    },
  )
  if (!replay || options.signal?.aborted) return null
  return { lastItem, processedMoveCount: replay.processedMoveCount }
}

// ── Classification ──────────────────────────────────────────────────────────

/** Neighbourhood half-width cap, in cells, so a huge allowance cannot stall a check. */
const MAX_NEIGHBOURHOOD_CELLS = 64

/**
 * The model surface offset outward by an ellipsoid of `radial` × `axial` at
 * one cell: the highest point of the offset surface over the cell centre.
 */
function offsetAbove(
  target: Float32Array, cols: number, rows: number, cellSize: number,
  col: number, row: number, radial: number, axial: number,
): number {
  const reach = Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.floor(radial / cellSize))
  const radialSq = radial * radial
  let best = target[row * cols + col] + axial
  for (let dr = -reach; dr <= reach; dr += 1) {
    const r = row + dr
    if (r < 0 || r >= rows) continue
    for (let dc = -reach; dc <= reach; dc += 1) {
      const c = col + dc
      if (c < 0 || c >= cols || (dr === 0 && dc === 0)) continue
      const distSq = (dc * dc + dr * dr) * cellSize * cellSize
      if (distSq > radialSq) continue
      const height = target[r * cols + c] + axial * Math.sqrt(1 - distSq / radialSq)
      if (height > best) best = height
    }
  }
  return best
}

/**
 * Tabs as intended-leftover ceilings (issue #1269): inside a tab's footprint,
 * material up to the tab's top is meant to stay — the model has none there,
 * since a tab is not part of the part. A route keeps its whole tool off a
 * tab, so the material it leaves runs `margin` — the route's tool radius —
 * past the tab at each end; the footprint is grown by it. `null` when there
 * are no tabs. `tabs` are in the grid's frame
 * (`modelSetupView(...).localProject.tabs`).
 */
export function tabIntendedCeilings(
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'cellSize' | 'originX' | 'originY'>,
  tabs: readonly Pick<Tab, 'x' | 'y' | 'w' | 'h' | 'z_top'>[],
  margin = 0,
): Float32Array | null {
  if (tabs.length === 0) return null
  const { cols, rows, cellSize, originX, originY } = grid
  const ceilings = new Float32Array(cols * rows).fill(Number.NEGATIVE_INFINITY)
  for (const tab of tabs) {
    const minX = Math.min(tab.x, tab.x + tab.w) - margin
    const maxX = Math.max(tab.x, tab.x + tab.w) + margin
    const minY = Math.min(tab.y, tab.y + tab.h) - margin
    const maxY = Math.max(tab.y, tab.y + tab.h) + margin
    const colMin = Math.max(0, Math.ceil((minX - originX) / cellSize - 0.5))
    const colMax = Math.min(cols - 1, Math.floor((maxX - originX) / cellSize - 0.5))
    const rowMin = Math.max(0, Math.ceil((minY - originY) / cellSize - 0.5))
    const rowMax = Math.min(rows - 1, Math.floor((maxY - originY) / cellSize - 0.5))
    for (let row = rowMin; row <= rowMax; row += 1) {
      for (let col = colMin; col <= colMax; col += 1) {
        const cell = row * cols + col
        if (tab.z_top > ceilings[cell]) ceilings[cell] = tab.z_top
      }
    }
  }
  return ceilings
}

/** A model step steeper than this between neighbouring cell centres is a wall. */
const WALL_SLOPE = Math.tan((60 * Math.PI) / 180)

function markWallRow(heights: Float32Array, wall: Uint8Array, row: number, cols: number, rows: number, step: number): void {
  const base = row * cols
  for (let col = 0; col < cols; col += 1) {
    const cell = base + col
    if (col + 1 < cols && Math.abs(heights[cell + 1] - heights[cell]) > step) { wall[cell] = 1; wall[cell + 1] = 1 }
    if (row + 1 < rows && Math.abs(heights[cell + cols] - heights[cell]) > step) { wall[cell] = 1; wall[cell + cols] = 1 }
  }
}

/**
 * Per cell, 1 when a wall — a step between 4-neighbours steeper than 60° in
 * any of `surfaces` (the model, and the simulated stock whose cut walls also
 * fall anywhere inside a cell) — lies within `reach` (square neighbourhood, in
 * cells rounded up).
 */
export function modelWallReach(surfaces: Float32Array | readonly Float32Array[], cols: number, rows: number, cellSize: number, reach: number): Uint8Array {
  const count = cols * rows
  const wall = new Uint8Array(count)
  const step = cellSize * WALL_SLOPE
  for (const heights of surfaces instanceof Float32Array ? [surfaces] : surfaces) {
    for (let row = 0; row < rows; row += 1) markWallRow(heights, wall, row, cols, rows, step)
  }
  return dilateCells(wall, cols, rows, Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.ceil(reach / cellSize)))
}

async function modelWallReachChunked(
  surfaces: Float32Array | readonly Float32Array[],
  cols: number,
  rows: number,
  cellSize: number,
  reach: number,
  budget: YieldBudget,
): Promise<Uint8Array | null> {
  const wall = new Uint8Array(cols * rows)
  const step = cellSize * WALL_SLOPE
  for (const heights of surfaces instanceof Float32Array ? [surfaces] : surfaces) {
    for (let row = 0; row < rows; row += 1) {
      markWallRow(heights, wall, row, cols, rows, step)
      if (budget.tick(cols) && !(await budget.yieldNow())) return null
    }
  }
  return dilateCellsChunked(wall, cols, rows, Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.ceil(reach / cellSize)), budget)
}

function dilateHorizontalRow(mask: Uint8Array, across: Uint8Array, row: number, cols: number, radius: number): void {
  let inWindow = 0
  const base = row * cols
  for (let col = 0; col < Math.min(cols, radius); col += 1) inWindow += mask[base + col]
  for (let col = 0; col < cols; col += 1) {
    if (col + radius < cols) inWindow += mask[base + col + radius]
    if (col - radius - 1 >= 0) inWindow -= mask[base + col - radius - 1]
    across[base + col] = inWindow > 0 ? 1 : 0
  }
}

function dilateVerticalCol(across: Uint8Array, near: Uint8Array, cols: number, rows: number, col: number, radius: number): void {
  let inWindow = 0
  for (let row = 0; row < Math.min(rows, radius); row += 1) inWindow += across[row * cols + col]
  for (let row = 0; row < rows; row += 1) {
    if (row + radius < rows) inWindow += across[(row + radius) * cols + col]
    if (row - radius - 1 >= 0) inWindow -= across[(row - radius - 1) * cols + col]
    near[row * cols + col] = inWindow > 0 ? 1 : 0
  }
}

/** `mask` grown by `radius` cells in a square neighbourhood (separable running counts). */
function dilateCells(mask: Uint8Array, cols: number, rows: number, radius: number): Uint8Array {
  if (radius <= 0) return mask
  const count = cols * rows
  const across = new Uint8Array(count)
  for (let row = 0; row < rows; row += 1) dilateHorizontalRow(mask, across, row, cols, radius)
  const near = new Uint8Array(count)
  for (let col = 0; col < cols; col += 1) dilateVerticalCol(across, near, cols, rows, col, radius)
  return near
}

async function dilateCellsChunked(
  mask: Uint8Array,
  cols: number,
  rows: number,
  radius: number,
  budget: YieldBudget,
): Promise<Uint8Array | null> {
  if (radius <= 0) return mask
  const count = cols * rows
  const across = new Uint8Array(count)
  for (let row = 0; row < rows; row += 1) {
    dilateHorizontalRow(mask, across, row, cols, radius)
    if (budget.tick(cols) && !(await budget.yieldNow())) return null
  }
  const near = new Uint8Array(count)
  for (let col = 0; col < cols; col += 1) {
    dilateVerticalCol(across, near, cols, rows, col, radius)
    if (budget.tick(rows) && !(await budget.yieldNow())) return null
  }
  return near
}

interface AllowanceGroup {
  radial: number
  axial: number
  toolRadius: number
  items: Set<number>
}

function collectAllowanceGroups(
  itemRadial: readonly number[],
  itemAxial: readonly number[],
  itemToolRadius: readonly number[],
): AllowanceGroup[] {
  const groups = new Map<string, AllowanceGroup>()
  itemRadial.forEach((radial, item) => {
    if (!(radial > 0)) return
    const key = `${radial}:${itemAxial[item]}`
    const group = groups.get(key) ?? { radial, axial: itemAxial[item], toolRadius: 0, items: new Set<number>() }
    group.items.add(item)
    group.toolRadius = Math.max(group.toolRadius, itemToolRadius[item] ?? 0)
    groups.set(key, group)
  })
  return [...groups.values()]
}

/**
 * Give never-cut cells beside an operation's cut that operation's allowance
 * (issue #1269), in place. A pocket's radial stock-to-leave is a skin the tool
 * never touches, so its cells have no last cutter of their own; within the
 * operation's tool radius plus its radial allowance plus the lateral tolerance
 * of the cells it cut, they take its allowance. The tool radius is in the
 * reach because a round tool stays that far from a sharp inside corner: the
 * skin along both walls runs into the corner, past where the tool cut. Whether the material there is within it is still
 * decided by the classification's geometry, so a corner the tool cannot reach
 * stays unintended beyond the allowance.
 */
export function spreadAllowancesToUncutCells(
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'cellSize'>,
  allowances: ModelCellAllowances,
  lastItem: Int32Array,
  itemRadial: readonly number[],
  itemAxial: readonly number[],
  lateral: number,
  itemToolRadius: readonly number[] = [],
): void {
  const { cols, rows, cellSize } = grid
  for (const group of collectAllowanceGroups(itemRadial, itemAxial, itemToolRadius)) {
    const cut = new Uint8Array(cols * rows)
    let any = false
    for (let cell = 0; cell < cut.length; cell += 1) {
      if (group.items.has(lastItem[cell])) { cut[cell] = 1; any = true }
    }
    if (!any) continue
    const near = dilateCells(cut, cols, rows, Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.ceil((group.toolRadius + group.radial + lateral) / cellSize)))
    for (let cell = 0; cell < near.length; cell += 1) {
      if (!near[cell] || lastItem[cell] >= 0) continue
      if (group.radial > allowances.radial[cell]) allowances.radial[cell] = group.radial
      if (group.axial > allowances.axial[cell]) allowances.axial[cell] = group.axial
    }
  }
}

async function spreadAllowancesToUncutCellsChunked(
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'cellSize'>,
  allowances: ModelCellAllowances,
  lastItem: Int32Array,
  itemRadial: readonly number[],
  itemAxial: readonly number[],
  lateral: number,
  itemToolRadius: readonly number[],
  budget: YieldBudget,
): Promise<boolean> {
  const { cols, rows, cellSize } = grid
  for (const group of collectAllowanceGroups(itemRadial, itemAxial, itemToolRadius)) {
    const cut = new Uint8Array(cols * rows)
    let any = false
    for (let cell = 0; cell < cut.length; cell += VERIFY_LOOP_SLICE) {
      const end = Math.min(cut.length, cell + VERIFY_LOOP_SLICE)
      for (let i = cell; i < end; i += 1) {
        if (group.items.has(lastItem[i])) { cut[i] = 1; any = true }
      }
      if (budget.tick(end - cell) && !(await budget.yieldNow())) return false
    }
    if (!any) continue
    const near = await dilateCellsChunked(
      cut, cols, rows, Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.ceil((group.toolRadius + group.radial + lateral) / cellSize)), budget,
    )
    if (!near) return false
    for (let cell = 0; cell < near.length; cell += VERIFY_LOOP_SLICE) {
      const end = Math.min(near.length, cell + VERIFY_LOOP_SLICE)
      for (let i = cell; i < end; i += 1) {
        if (near[i] && lastItem[i] < 0) {
          if (group.radial > allowances.radial[i]) allowances.radial[i] = group.radial
          if (group.axial > allowances.axial[i]) allowances.axial[i] = group.axial
        }
      }
      if (budget.tick(end - cell) && !(await budget.yieldNow())) return false
    }
  }
  return !budget.aborted()
}

function classifyDeviationRow(
  row: number,
  topZ: Float32Array,
  target: Float32Array,
  allowances: ModelCellAllowances,
  nearWall: Uint8Array,
  nearModelWall: Uint8Array,
  intendedCeilings: Float32Array | undefined,
  cellClasses: Uint8Array,
  deviation: Float32Array,
  shifted: Uint8Array,
  cols: number,
  rows: number,
  cellSize: number,
  lat: number,
  vert: number,
): void {
  for (let col = 0; col < cols; col += 1) {
    const cell = row * cols + col
    const s = topZ[cell]
    const t = target[cell]
    deviation[cell] = s - t
    const sideways = nearWall[cell] ? lat : 0
    if (s >= t - vert && s <= t + vert) continue
    const radial = allowances.radial[cell]
    const axial = allowances.axial[cell]
    if (s < t - vert) {
      // Below the model: near a wall of the model, a gouge only if below the
      // model everywhere within the sideways tolerance — the model coming
      // down to the cut a cell or so away is that wall, a little off.
      if (nearModelWall[cell] && modelReachesDownTo(target, cols, rows, cellSize, col, row, lat, s, vert)) shifted[cell] = 1
      else cellClasses[cell] = MODEL_DEVIATION_GOUGE
      continue
    }
    // Above the model: an allowance it is within decides first, so a floor
    // left high beside a wall reads as the allowance it is.
    if (intendedCeilings && s <= intendedCeilings[cell] + vert) {
      cellClasses[cell] = MODEL_DEVIATION_INTENDED_LEFTOVER
    } else if ((radial > 0 || axial > 0)
      && s <= offsetAbove(target, cols, rows, cellSize, col, row, radial + sideways, axial + vert)) {
      cellClasses[cell] = MODEL_DEVIATION_INTENDED_LEFTOVER
    } else if (sideways > 0 && matchesNearbyModelLevel(target, cols, rows, cellSize, col, row, sideways, s, t, vert, 0)) {
      shifted[cell] = 1
    } else {
      cellClasses[cell] = MODEL_DEVIATION_UNINTENDED_LEFTOVER
    }
  }
}

/**
 * Classify each cell of `simulated` against `target` (issue #1268).
 *
 * At a cell centre, with simulated height `s`, model height `t`, tolerance
 * `(lat, vert)` — a plain number means both — and the cell's allowance
 * `(radial, axial)`: gouge when `s < t − vert`; intended leftover when the
 * excess is at most the allowance plus the tolerance; unintended leftover
 * beyond. Both comparisons are made against the offset model surface, so a
 * neighbour within reach counts too: the tolerance is an ellipsoid of `lat`
 * sideways and `vert` up and down, the allowance one of `radial + lat`
 * sideways and `axial + vert` up. Only cells outside the straight-down band
 * pay for the neighbourhood.
 *
 * The sideways tolerance applies only within `lat` of a wall
 * ({@link modelWallReach}): where a surface steps, the two may step at
 * different places inside a cell. On a smooth surface the comparison at the
 * cell centre is exact, and a sideways reach would let a scallop on a slope
 * match the higher model beside it (issue #1269). Below the model only a wall
 * **of the model** counts: both rasters are exact at a cell centre, so a cut
 * below a gentle model there removed real material, whatever wall the cut has
 * beside it. Excusing it beside the cut's own terraces hid Surface clean's
 * real 0.001 in nicks after a rough and showed them after the finish smoothed
 * the terraces away (issue #1307). Above the model, the cut's walls count too:
 * stock left standing a cell off a wall is the wall, a little off.
 */
export function classifyModelDeviation(
  simulated: Pick<SimulationGrid, 'topZ' | 'cols' | 'rows' | 'cellSize'>,
  target: Float32Array,
  allowances: ModelCellAllowances,
  tolerance: number | ModelDeviationTolerance,
  /**
   * Per cell, a height material may stand up to and still be intended though
   * the model has none there — a tab's top inside its footprint (issue #1269);
   * `-Infinity` where none applies. Absent: none anywhere.
   */
  intendedCeilings?: Float32Array,
): ModelDeviationClassification {
  const { topZ, cols, rows, cellSize } = simulated
  const count = cols * rows
  if (target.length !== count || allowances.radial.length !== count || allowances.axial.length !== count) {
    throw new RangeError('classifyModelDeviation: every raster must have one value per grid cell')
  }
  const lat = Math.max(0, typeof tolerance === 'number' ? tolerance : tolerance.lateral)
  const vert = Math.max(0, typeof tolerance === 'number' ? tolerance : tolerance.vertical)
  const nearWall = modelWallReach([target, topZ], cols, rows, cellSize, lat)
  const nearModelWall = modelWallReach(target, cols, rows, cellSize, lat)
  /** Cells ok only because a model level within the sideways tolerance matches them. */
  const shifted = new Uint8Array(count)
  const cellClasses = new Uint8Array(count)
  const deviation = new Float32Array(count)
  for (let row = 0; row < rows; row += 1) {
    classifyDeviationRow(
      row, topZ, target, allowances, nearWall, nearModelWall, intendedCeilings,
      cellClasses, deviation, shifted, cols, rows, cellSize, lat, vert,
    )
  }
  extendRegionsOverShiftedCells(cellClasses, shifted, topZ, cols, rows, cellSize, Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.ceil(lat / cellSize)))
  return { cellClasses, deviation }
}

async function classifyModelDeviationChunked(
  simulated: Pick<SimulationGrid, 'topZ' | 'cols' | 'rows' | 'cellSize'>,
  target: Float32Array,
  allowances: ModelCellAllowances,
  tolerance: number | ModelDeviationTolerance,
  intendedCeilings: Float32Array | undefined,
  budget: YieldBudget,
): Promise<ModelDeviationClassification | null> {
  const { topZ, cols, rows, cellSize } = simulated
  const count = cols * rows
  if (target.length !== count || allowances.radial.length !== count || allowances.axial.length !== count) {
    throw new RangeError('classifyModelDeviation: every raster must have one value per grid cell')
  }
  const lat = Math.max(0, typeof tolerance === 'number' ? tolerance : tolerance.lateral)
  const vert = Math.max(0, typeof tolerance === 'number' ? tolerance : tolerance.vertical)
  const nearWall = await modelWallReachChunked([target, topZ], cols, rows, cellSize, lat, budget)
  if (!nearWall) return null
  const nearModelWall = await modelWallReachChunked(target, cols, rows, cellSize, lat, budget)
  if (!nearModelWall) return null
  const shifted = new Uint8Array(count)
  const cellClasses = new Uint8Array(count)
  const deviation = new Float32Array(count)
  for (let row = 0; row < rows; row += 1) {
    classifyDeviationRow(
      row, topZ, target, allowances, nearWall, nearModelWall, intendedCeilings,
      cellClasses, deviation, shifted, cols, rows, cellSize, lat, vert,
    )
    if (budget.tick(cols) && !(await budget.yieldNow())) return null
  }
  if (!(await extendRegionsOverShiftedCellsChunked(
    cellClasses, shifted, topZ, cols, rows, cellSize, Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.ceil(lat / cellSize)), budget,
  ))) {
    return null
  }
  return { cellClasses, deviation }
}

/**
 * Whether the model, within `sideways` of the cell (in plan), comes down to
 * the simulated height `s` (within `vert`): the model shrunk inward by the
 * sideways tolerance does not reach above `s`, so the cut is not into it. The
 * model is continuous between cell centres, so a neighbour at or below `s`
 * means the surface passes through `s` within reach, on a wall or a slope.
 */
function modelReachesDownTo(
  target: Float32Array, cols: number, rows: number, cellSize: number,
  col: number, row: number, sideways: number, s: number, vert: number,
): boolean {
  const reach = Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.floor(sideways / cellSize))
  const reachSq = sideways * sideways
  for (let dr = -reach; dr <= reach; dr += 1) {
    const r = row + dr
    if (r < 0 || r >= rows) continue
    for (let dc = -reach; dc <= reach; dc += 1) {
      const c = col + dc
      if (c < 0 || c >= cols) continue
      if ((dc * dc + dr * dr) * cellSize * cellSize > reachSq) continue
      if (target[r * cols + c] <= s + vert) return true
    }
  }
  return false
}

/**
 * Whether a model height within `sideways` of the cell (in plan), on another
 * level than the cell's own model height `t`, matches the simulated height `s`: within `vert`, or above it by no more than the cell's
 * axial allowance — the cut stands at a level the model has (or a level the
 * operation means to leave over it) a cell or so away, so it is that wall, a
 * little off. Only that may be excused sideways: a floor left high beside a
 * wall matches no model level and is judged by its allowance.
 */
function matchesNearbyModelLevel(
  target: Float32Array, cols: number, rows: number, cellSize: number,
  col: number, row: number, sideways: number, s: number, t: number, vert: number, axial: number,
): boolean {
  const reach = Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.floor(sideways / cellSize))
  const reachSq = sideways * sideways
  for (let dr = -reach; dr <= reach; dr += 1) {
    const r = row + dr
    if (r < 0 || r >= rows) continue
    for (let dc = -reach; dc <= reach; dc += 1) {
      const c = col + dc
      if (c < 0 || c >= cols) continue
      if ((dc * dc + dr * dr) * cellSize * cellSize > reachSq) continue
      const level = target[r * cols + c]
      if (Math.abs(level - t) <= vert) continue // the cell's own surface, not another level
      const above = s - level
      if (above >= -vert && above <= axial + vert) return true
    }
  }
  return false
}

function adoptedShiftedClass(
  cellClasses: Uint8Array,
  shifted: Uint8Array,
  topZ: Float32Array,
  cols: number,
  rows: number,
  wallStep: number,
  cell: number,
): number {
  if (!shifted[cell] || cellClasses[cell] !== MODEL_DEVIATION_OK) return MODEL_DEVIATION_OK
  const col = cell % cols
  const row = (cell - col) / cols
  if (col > 0 && cellClasses[cell - 1] !== MODEL_DEVIATION_OK && Math.abs(topZ[cell - 1] - topZ[cell]) <= wallStep) return cellClasses[cell - 1]
  if (col < cols - 1 && cellClasses[cell + 1] !== MODEL_DEVIATION_OK && Math.abs(topZ[cell + 1] - topZ[cell]) <= wallStep) return cellClasses[cell + 1]
  if (row > 0 && cellClasses[cell - cols] !== MODEL_DEVIATION_OK && Math.abs(topZ[cell - cols] - topZ[cell]) <= wallStep) return cellClasses[cell - cols]
  if (row < rows - 1 && cellClasses[cell + cols] !== MODEL_DEVIATION_OK && Math.abs(topZ[cell + cols] - topZ[cell]) <= wallStep) return cellClasses[cell + cols]
  return MODEL_DEVIATION_OK
}

/**
 * A cell excused as a shifted wall that borders a gouge or a leftover on the
 * same surface — no wall step between them in the cut — is part of that
 * region, not of a wall a cell off: the region then runs to the wall instead
 * of stopping a cell short. Grown `steps` cells, 4-neighbour.
 */
function extendRegionsOverShiftedCells(
  cellClasses: Uint8Array, shifted: Uint8Array, topZ: Float32Array,
  cols: number, rows: number, cellSize: number, steps: number,
): void {
  const wallStep = cellSize * WALL_SLOPE
  for (let step = 0; step < steps; step += 1) {
    const adopted: Array<[number, number]> = []
    for (let cell = 0; cell < cellClasses.length; cell += 1) {
      const next = adoptedShiftedClass(cellClasses, shifted, topZ, cols, rows, wallStep, cell)
      if (next !== MODEL_DEVIATION_OK) adopted.push([cell, next])
    }
    if (adopted.length === 0) return
    for (const [cell, code] of adopted) cellClasses[cell] = code
  }
}

async function extendRegionsOverShiftedCellsChunked(
  cellClasses: Uint8Array,
  shifted: Uint8Array,
  topZ: Float32Array,
  cols: number,
  rows: number,
  cellSize: number,
  steps: number,
  budget: YieldBudget,
): Promise<boolean> {
  const wallStep = cellSize * WALL_SLOPE
  for (let step = 0; step < steps; step += 1) {
    const adopted: Array<[number, number]> = []
    for (let cell = 0; cell < cellClasses.length; cell += VERIFY_LOOP_SLICE) {
      const end = Math.min(cellClasses.length, cell + VERIFY_LOOP_SLICE)
      for (let i = cell; i < end; i += 1) {
        const next = adoptedShiftedClass(cellClasses, shifted, topZ, cols, rows, wallStep, i)
        if (next !== MODEL_DEVIATION_OK) adopted.push([i, next])
      }
      if (budget.tick(end - cell) && !(await budget.yieldNow())) return false
    }
    if (adopted.length === 0) return true
    for (const [cell, code] of adopted) cellClasses[cell] = code
  }
  return !budget.aborted()
}

// ── Scrap ───────────────────────────────────────────────────────────────────

interface MoveSweptBounds {
  ax: number
  ay: number
  dx: number
  dy: number
  lengthSq: number
  colMin: number
  colMax: number
  rowMin: number
  rowMax: number
}

function moveSweptBounds(
  move: SimulationReplayItem['toolpath']['moves'][number],
  reach: number,
  cols: number,
  rows: number,
  cellSize: number,
  originX: number,
  originY: number,
  stockTopZ: number,
): MoveSweptBounds | null {
  if (!moveIsMaterialRemoving(move) || Math.min(move.from.z, move.to.z) >= stockTopZ) return null
  const ax = move.from.x, ay = move.from.y
  const dx = move.to.x - ax, dy = move.to.y - ay
  const lengthSq = dx * dx + dy * dy
  const colMin = Math.max(0, Math.floor((Math.min(ax, move.to.x) - reach - originX) / cellSize))
  const colMax = Math.min(cols - 1, Math.floor((Math.max(ax, move.to.x) + reach - originX) / cellSize))
  const rowMin = Math.max(0, Math.floor((Math.min(ay, move.to.y) - reach - originY) / cellSize))
  const rowMax = Math.min(rows - 1, Math.floor((Math.max(ay, move.to.y) + reach - originY) / cellSize))
  if (colMin > colMax || rowMin > rowMax) return null
  return { ax, ay, dx, dy, lengthSq, colMin, colMax, rowMin, rowMax }
}

function markMoveSweptRow(
  swept: Uint8Array,
  row: number,
  bounds: MoveSweptBounds,
  cols: number,
  cellSize: number,
  originX: number,
  originY: number,
  reachSq: number,
): void {
  const { ax, ay, dx, dy, lengthSq, colMin, colMax } = bounds
  const py = originY + (row + 0.5) * cellSize
  for (let col = colMin; col <= colMax; col += 1) {
    const cell = row * cols + col
    if (swept[cell]) continue
    const px = originX + (col + 0.5) * cellSize
    const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSq)) : 0
    const ex = px - (ax + t * dx), ey = py - (ay + t * dy)
    if (ex * ex + ey * ey <= reachSq) swept[cell] = 1
  }
}

/**
 * Per cell, 1 where a material-removing move's cutter swept over any part of
 * the cell below the stock top, else 0. A cut narrower than a cell lowers few
 * or no cell centres, so a route's kerf is a broken ring of lowered cells at
 * the grid's resolution; the swept footprint is not.
 */
export function cellsSweptByCutter(
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'cellSize' | 'originX' | 'originY' | 'stockTopZ'>,
  items: readonly SimulationReplayItem[],
): Uint8Array {
  const { cols, rows, cellSize, originX, originY, stockTopZ } = grid
  const swept = new Uint8Array(cols * rows)
  const halfDiagonal = cellSize * Math.SQRT1_2
  for (const item of items) {
    const reach = Math.max(0, item.toolRadius) + halfDiagonal
    const reachSq = reach * reach
    for (const move of item.toolpath.moves) {
      const bounds = moveSweptBounds(move, reach, cols, rows, cellSize, originX, originY, stockTopZ)
      if (!bounds) continue
      for (let row = bounds.rowMin; row <= bounds.rowMax; row += 1) {
        markMoveSweptRow(swept, row, bounds, cols, cellSize, originX, originY, reachSq)
      }
    }
  }
  return swept
}

/**
 * Yielding, cancellable counterpart to {@link cellsSweptByCutter} (issue #1355):
 * steps per row so even a single wide move yields cleanly and returns `null` when aborted.
 */
export async function cellsSweptByCutterChunked(
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'cellSize' | 'originX' | 'originY' | 'stockTopZ'>,
  items: readonly SimulationReplayItem[],
  options: ModelVerificationYieldOptions,
): Promise<Uint8Array | null> {
  const { cols, rows, cellSize, originX, originY, stockTopZ } = grid
  const swept = new Uint8Array(cols * rows)
  const halfDiagonal = cellSize * Math.SQRT1_2
  const budget = createYieldBudget(options, VERIFY_SWEPT_WORK_PER_YIELD)
  const perMoveBase = Math.ceil(VERIFY_SWEPT_WORK_PER_YIELD / VERIFY_SWEPT_MOVES_PER_YIELD)
  for (const item of items) {
    const reach = Math.max(0, item.toolRadius) + halfDiagonal
    const reachSq = reach * reach
    for (const move of item.toolpath.moves) {
      const bounds = moveSweptBounds(move, reach, cols, rows, cellSize, originX, originY, stockTopZ)
      if (!bounds) {
        if (budget.tick(perMoveBase) && !(await budget.yieldNow())) return null
        continue
      }
      const rowWidth = bounds.colMax - bounds.colMin + 1
      let moveOverhead = perMoveBase
      for (let row = bounds.rowMin; row <= bounds.rowMax; row += 1) {
        markMoveSweptRow(swept, row, bounds, cols, cellSize, originX, originY, reachSq)
        if (budget.tick(moveOverhead + rowWidth) && !(await budget.yieldNow())) return null
        moveOverhead = 0
      }
    }
  }
  return swept
}

function stepScrapCell(
  cell: number,
  cols: number,
  rows: number,
  target: Float32Array,
  floor: number,
  cellClasses: Uint8Array,
  cellOperation: Int32Array,
  visited: Uint8Array,
  swept: Uint8Array,
  stack: number[],
  group: number[],
): boolean {
  group.push(cell)
  let scrap = target[cell] <= floor
  const col = cell % cols
  const row = (cell - col) / cols
  const neighbours = [
    col > 0 ? cell - 1 : -1,
    col < cols - 1 ? cell + 1 : -1,
    row > 0 ? cell - cols : -1,
    row < rows - 1 ? cell + cols : -1,
  ]
  for (const next of neighbours) {
    if (next < 0) continue
    const isCandidate = cellOperation[next] < 0
      && (cellClasses[next] === MODEL_DEVIATION_UNINTENDED_LEFTOVER || cellClasses[next] === MODEL_DEVIATION_INTENDED_LEFTOVER)
    if (isCandidate) {
      if (!visited[next]) {
        visited[next] = 1
        stack.push(next)
      }
    } else if (!swept[next]) {
      scrap = false
    }
  }
  return scrap
}

/**
 * Clear the leftover that is scrap, not part: material no operation was meant
 * to remove. Outside a cut-out the stock is never machined, and the slug of a
 * through hole drops out; neither is a leftover on the part.
 *
 * A connected (4-neighbour) group of leftover cells is scrap when no operation
 * lowered any of them, the model has no material under any of them (its
 * surface is at the stock bottom), and the cutter swept over every neighbour
 * outside the group (`swept`, from {@link cellsSweptByCutter}) — the cuts
 * separate it from the part. Material still joined to the part therefore stays
 * a leftover: a forgotten cut-out, a corner a round tool cannot reach, an
 * uncleared island on a pocket floor. A kerf that stops short of the bottom
 * stays a leftover too: its cells were lowered, so they are never scrap.
 *
 * Scrap cells are set to ok in `classification.cellClasses`, in place; returns
 * how many there were.
 */
export function releaseScrap(
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'stockBottomZ'>,
  target: Float32Array,
  classification: ModelDeviationClassification,
  cellOperation: Int32Array,
  swept: Uint8Array,
  tolerance: number,
): number {
  const { cols, rows, stockBottomZ } = grid
  const { cellClasses } = classification
  const floor = stockBottomZ + Math.max(0, tolerance)
  const visited = new Uint8Array(cols * rows)
  const stack: number[] = []
  const group: number[] = []
  let released = 0
  for (let start = 0; start < cellClasses.length; start += 1) {
    if (visited[start] || cellOperation[start] >= 0
      || (cellClasses[start] !== MODEL_DEVIATION_UNINTENDED_LEFTOVER && cellClasses[start] !== MODEL_DEVIATION_INTENDED_LEFTOVER)) continue
    visited[start] = 1
    stack.push(start)
    group.length = 0
    let scrap = true
    while (stack.length > 0) {
      if (!stepScrapCell(stack.pop()!, cols, rows, target, floor, cellClasses, cellOperation, visited, swept, stack, group)) {
        scrap = false
      }
    }
    if (!scrap) continue
    for (const cell of group) cellClasses[cell] = MODEL_DEVIATION_OK
    released += group.length
  }
  return released
}

async function releaseScrapChunked(
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'stockBottomZ'>,
  target: Float32Array,
  classification: ModelDeviationClassification,
  cellOperation: Int32Array,
  swept: Uint8Array,
  tolerance: number,
  budget: YieldBudget,
): Promise<number | null> {
  const { cols, rows, stockBottomZ } = grid
  const { cellClasses } = classification
  const floor = stockBottomZ + Math.max(0, tolerance)
  const visited = new Uint8Array(cols * rows)
  const stack: number[] = []
  const group: number[] = []
  let released = 0
  for (let start = 0; start < cellClasses.length; start += 1) {
    if ((start & (VERIFY_LOOP_SLICE - 1)) === 0 && budget.tick(VERIFY_LOOP_SLICE) && !(await budget.yieldNow())) return null
    if (visited[start] || cellOperation[start] >= 0
      || (cellClasses[start] !== MODEL_DEVIATION_UNINTENDED_LEFTOVER && cellClasses[start] !== MODEL_DEVIATION_INTENDED_LEFTOVER)) continue
    visited[start] = 1
    stack.push(start)
    group.length = 0
    let scrap = true
    let dfsOps = 0
    while (stack.length > 0) {
      if (++dfsOps >= VERIFY_LOOP_SLICE) {
        const ops = dfsOps
        dfsOps = 0
        if (budget.tick(ops) && !(await budget.yieldNow())) return null
      }
      if (!stepScrapCell(stack.pop()!, cols, rows, target, floor, cellClasses, cellOperation, visited, swept, stack, group)) {
        scrap = false
      }
    }
    if (dfsOps > 0 && budget.tick(dfsOps) && !(await budget.yieldNow())) return null
    if (!scrap) continue
    for (const cell of group) cellClasses[cell] = MODEL_DEVIATION_OK
    released += group.length
  }
  return released
}

// ── Regions ─────────────────────────────────────────────────────────────────

/**
 * Connected components (4-neighbour) of each non-ok class. `cellOperation`
 * holds, per cell, an index into `operationIds` (or -1). Ordered by class
 * code, then by area, largest first.
 */
/**
 * How far a gouged cell's cut is into the model: the shorter of its depth
 * below the model straight down and the plan distance to the nearest cell
 * centre where the model is at or below the cut (issue #1269). On a floor the
 * two agree on the vertical; in a steep wall the vertical is the wall's
 * height, while the cut is only that sideways distance into it. Searched out
 * to the vertical depth (at most the neighbourhood cap).
 */
export function gougeDepth(
  target: Float32Array, topZ: Float32Array, cols: number, rows: number, cellSize: number,
  col: number, row: number,
): number {
  const cell = row * cols + col
  const cut = topZ[cell]
  let best = Math.max(0, target[cell] - cut)
  const rings = Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.ceil(best / cellSize))
  for (let ring = 1; ring <= rings && ring * cellSize < best; ring += 1) {
    for (let dr = -ring; dr <= ring; dr += 1) {
      const r = row + dr
      if (r < 0 || r >= rows) continue
      const edge = dr === -ring || dr === ring
      for (let dc = -ring; dc <= ring; dc += edge ? 1 : 2 * ring) {
        const c = col + dc
        if (c < 0 || c >= cols) continue
        if (target[r * cols + c] > cut) continue
        const distance = Math.hypot(dc, dr) * cellSize
        if (distance < best) best = distance
      }
    }
  }
  return best
}

interface RegionAccumulator {
  code: number
  regionIndex: number
  cellCount: number
  minCol: number
  maxCol: number
  minRow: number
  maxRow: number
  sumCol: number
  sumRow: number
  maxDeviation: number
  maxCell: number
  minZ: number
  maxZ: number
  votes: Map<number, number>
  borderVotes: Map<number, number>
}

function createRegionAccumulator(start: number, code: number, regionIndex: number, cols: number, rows: number): RegionAccumulator {
  return {
    code,
    regionIndex,
    cellCount: 0,
    minCol: cols,
    maxCol: -1,
    minRow: rows,
    maxRow: -1,
    sumCol: 0,
    sumRow: 0,
    maxDeviation: -1,
    maxCell: start,
    minZ: Infinity,
    maxZ: -Infinity,
    votes: new Map<number, number>(),
    borderVotes: new Map<number, number>(),
  }
}

function stepRegionCell(
  acc: RegionAccumulator,
  cell: number,
  cols: number,
  rows: number,
  cellSize: number,
  topZ: Float32Array,
  target: Float32Array,
  cellClasses: Uint8Array,
  deviation: Float32Array,
  cellOperation: Int32Array,
  visited: Uint8Array,
  label: Int32Array | null,
  stack: number[],
): void {
  const col = cell % cols
  const row = (cell - col) / cols
  if (label) label[cell] = acc.regionIndex
  acc.cellCount += 1
  const tz = topZ[cell]
  if (Number.isFinite(tz)) {
    if (tz < acc.minZ) acc.minZ = tz
    if (tz > acc.maxZ) acc.maxZ = tz
  }
  const tg = target[cell]
  if (Number.isFinite(tg)) {
    if (tg < acc.minZ) acc.minZ = tg
    if (tg > acc.maxZ) acc.maxZ = tg
  }
  acc.sumCol += col
  acc.sumRow += row
  if (col < acc.minCol) acc.minCol = col
  if (col > acc.maxCol) acc.maxCol = col
  if (row < acc.minRow) acc.minRow = row
  if (row > acc.maxRow) acc.maxRow = row
  const size = acc.code === MODEL_DEVIATION_GOUGE
    ? gougeDepth(target, topZ, cols, rows, cellSize, col, row)
    : Math.abs(deviation[cell])
  if (size > acc.maxDeviation) {
    acc.maxDeviation = size
    acc.maxCell = cell
  }
  const op = cellOperation[cell]
  if (op >= 0) acc.votes.set(op, (acc.votes.get(op) ?? 0) + 1)
  const neighbours = [
    col > 0 ? cell - 1 : -1,
    col < cols - 1 ? cell + 1 : -1,
    row > 0 ? cell - cols : -1,
    row < rows - 1 ? cell + cols : -1,
  ]
  for (const next of neighbours) {
    if (next < 0) continue
    if (cellClasses[next] !== acc.code) {
      const border = cellOperation[next]
      if (border >= 0) acc.borderVotes.set(border, (acc.borderVotes.get(border) ?? 0) + 1)
      continue
    }
    if (visited[next]) continue
    visited[next] = 1
    stack.push(next)
  }
}

function finalizeRegionAccumulator(
  acc: RegionAccumulator,
  cols: number,
  cellSize: number,
  originX: number,
  originY: number,
  topZ: Float32Array,
  target: Float32Array,
  cellOperation: Int32Array,
  operationIds: readonly string[],
): ModelDeviationRegion {
  let operation = -1
  if (acc.code === MODEL_DEVIATION_GOUGE) {
    operation = cellOperation[acc.maxCell]
  } else {
    let bestVotes = 0
    for (const [op, n] of acc.votes.size > 0 ? acc.votes : acc.borderVotes) {
      if (n > bestVotes || (n === bestVotes && op > operation)) {
        bestVotes = n
        operation = op
      }
    }
  }
  const maxCol0 = acc.maxCell % cols
  const maxRow0 = (acc.maxCell - maxCol0) / cols
  return {
    class: MODEL_DEVIATION_CLASSES[acc.code] as ModelDeviationRegion['class'],
    cellCount: acc.cellCount,
    area: acc.cellCount * cellSize * cellSize,
    bounds: {
      minX: originX + acc.minCol * cellSize,
      minY: originY + acc.minRow * cellSize,
      maxX: originX + (acc.maxCol + 1) * cellSize,
      maxY: originY + (acc.maxRow + 1) * cellSize,
    },
    centroid: {
      x: originX + (acc.sumCol / acc.cellCount + 0.5) * cellSize,
      y: originY + (acc.sumRow / acc.cellCount + 0.5) * cellSize,
    },
    maxDeviation: acc.maxDeviation,
    maxDeviationAt: {
      x: originX + (maxCol0 + 0.5) * cellSize,
      y: originY + (maxRow0 + 0.5) * cellSize,
      simulatedZ: topZ[acc.maxCell],
      targetZ: target[acc.maxCell],
    },
    zRange: { min: acc.minZ, max: acc.maxZ },
    operationId: operation >= 0 ? operationIds[operation] ?? null : null,
  }
}

function sortDeviationRegions(regions: ModelDeviationRegion[]): ModelDeviationRegion[] {
  const order = (region: ModelDeviationRegion) => MODEL_DEVIATION_CLASSES.indexOf(region.class)
  regions.sort((a, b) => order(a) - order(b) || b.cellCount - a.cellCount)
  return regions
}

export function modelDeviationRegions(
  grid: Pick<SimulationGrid, 'topZ' | 'cols' | 'rows' | 'cellSize' | 'originX' | 'originY'>,
  target: Float32Array,
  classification: ModelDeviationClassification,
  cellOperation: Int32Array,
  operationIds: readonly string[],
  /**
   * How far apart two regions of the same class and operation may lie and
   * still be one finding: the operation's tool radius (issue #1269). Absent:
   * every connected region stands alone.
   */
  groupReach?: (operationId: string | null) => number,
): ModelDeviationRegion[] {
  const { cols, rows, cellSize, originX, originY, topZ } = grid
  const { cellClasses, deviation } = classification
  const visited = new Uint8Array(cols * rows)
  // Each classified cell's region, for grouping.
  const label = groupReach ? new Int32Array(cols * rows).fill(-1) : null
  const stack: number[] = []
  const regions: ModelDeviationRegion[] = []
  for (let start = 0; start < cellClasses.length; start += 1) {
    const code = cellClasses[start]
    if (code === MODEL_DEVIATION_OK || visited[start]) continue
    visited[start] = 1
    stack.push(start)
    const acc = createRegionAccumulator(start, code, regions.length, cols, rows)
    while (stack.length > 0) {
      stepRegionCell(acc, stack.pop()!, cols, rows, cellSize, topZ, target, cellClasses, deviation, cellOperation, visited, label, stack)
    }
    regions.push(finalizeRegionAccumulator(acc, cols, cellSize, originX, originY, topZ, target, cellOperation, operationIds))
  }
  const grouped = label && groupReach ? groupNearbyRegions(regions, label, grid, groupReach) : regions
  return sortDeviationRegions(grouped)
}

async function modelDeviationRegionsChunked(
  grid: Pick<SimulationGrid, 'topZ' | 'cols' | 'rows' | 'cellSize' | 'originX' | 'originY'>,
  target: Float32Array,
  classification: ModelDeviationClassification,
  cellOperation: Int32Array,
  operationIds: readonly string[],
  groupReach: (operationId: string | null) => number,
  budget: YieldBudget,
): Promise<ModelDeviationRegion[] | null> {
  const { cols, rows, cellSize, originX, originY, topZ } = grid
  const { cellClasses, deviation } = classification
  const visited = new Uint8Array(cols * rows)
  const label = new Int32Array(cols * rows).fill(-1)
  const stack: number[] = []
  const regions: ModelDeviationRegion[] = []
  for (let start = 0; start < cellClasses.length; start += 1) {
    if ((start & (VERIFY_LOOP_SLICE - 1)) === 0 && budget.tick(VERIFY_LOOP_SLICE) && !(await budget.yieldNow())) return null
    const code = cellClasses[start]
    if (code === MODEL_DEVIATION_OK || visited[start]) continue
    visited[start] = 1
    stack.push(start)
    const acc = createRegionAccumulator(start, code, regions.length, cols, rows)
    const cellCost = code === MODEL_DEVIATION_GOUGE ? 16 : 1
    let dfsOps = 0
    while (stack.length > 0) {
      dfsOps += cellCost
      if (dfsOps >= VERIFY_LOOP_SLICE) {
        const ops = dfsOps
        dfsOps = 0
        if (budget.tick(ops) && !(await budget.yieldNow())) return null
      }
      stepRegionCell(acc, stack.pop()!, cols, rows, cellSize, topZ, target, cellClasses, deviation, cellOperation, visited, label, stack)
    }
    if (dfsOps > 0 && budget.tick(dfsOps) && !(await budget.yieldNow())) return null
    regions.push(finalizeRegionAccumulator(acc, cols, cellSize, originX, originY, topZ, target, cellOperation, operationIds))
  }
  const grouped = await groupNearbyRegionsChunked(regions, label, grid, groupReach, budget)
  if (!grouped) return null
  return sortDeviationRegions(grouped)
}

function stepGroupFrontierCell(
  cell: number,
  cols: number,
  rows: number,
  steps: readonly number[],
  regions: readonly ModelDeviationRegion[],
  owner: Int32Array,
  distance: Uint16Array,
  parent: Int32Array,
  find: (i: number) => number,
  nextFrontier: number[],
): void {
  const mine = owner[cell]
  if (distance[cell] >= steps[mine]) return
  const col = cell % cols
  const row = (cell - col) / cols
  const neighbours = [
    col > 0 ? cell - 1 : -1,
    col < cols - 1 ? cell + 1 : -1,
    row > 0 ? cell - cols : -1,
    row < rows - 1 ? cell + cols : -1,
  ]
  for (const n of neighbours) {
    if (n < 0) continue
    const theirs = owner[n]
    if (theirs < 0) {
      owner[n] = mine
      distance[n] = distance[cell] + 1
      nextFrontier.push(n)
    } else if (theirs !== mine && regions[mine].operationId === regions[theirs].operationId) {
      const a = find(mine), b = find(theirs)
      if (a !== b) parent[Math.max(a, b)] = Math.min(a, b)
    }
  }
}

function mergeGroupedRegions(regions: readonly ModelDeviationRegion[], find: (i: number) => number): ModelDeviationRegion[] {
  const joined = new Map<number, ModelDeviationRegion>()
  const weight = new Map<number, number>()
  regions.forEach((region, index) => {
    const root = find(index)
    const into = joined.get(root)
    if (!into) {
      joined.set(root, { ...region, bounds: { ...region.bounds }, centroid: { ...region.centroid }, maxDeviationAt: { ...region.maxDeviationAt }, zRange: { ...region.zRange } })
      weight.set(root, region.cellCount)
      return
    }
    const total = (weight.get(root) ?? 0) + region.cellCount
    into.centroid = {
      x: (into.centroid.x * (total - region.cellCount) + region.centroid.x * region.cellCount) / total,
      y: (into.centroid.y * (total - region.cellCount) + region.centroid.y * region.cellCount) / total,
    }
    weight.set(root, total)
    into.cellCount += region.cellCount
    into.area += region.area
    into.bounds = {
      minX: Math.min(into.bounds.minX, region.bounds.minX),
      minY: Math.min(into.bounds.minY, region.bounds.minY),
      maxX: Math.max(into.bounds.maxX, region.bounds.maxX),
      maxY: Math.max(into.bounds.maxY, region.bounds.maxY),
    }
    into.zRange = { min: Math.min(into.zRange.min, region.zRange.min), max: Math.max(into.zRange.max, region.zRange.max) }
    if (region.maxDeviation > into.maxDeviation) {
      into.maxDeviation = region.maxDeviation
      into.maxDeviationAt = { ...region.maxDeviationAt }
    }
  })
  return [...joined.values()]
}

/**
 * Regions of the same class and operation within that operation's reach of
 * each other, joined (issue #1269). A scallop ridge or a strip along a wall
 * reads as many regions where cells between the passes are within the
 * tolerance; one feature should be one finding. Every region of a class floods
 * outward at once for half its operation's reach, in 4-neighbour steps and
 * through cells of any other class (a scallop's peaks are separated by the
 * intended cells between them); two floods of the same operation that meet
 * are one finding. The joined region
 * sums cells and area, takes the union of the bounds, the cell-weighted
 * centroid and the deepest point.
 */
function groupNearbyRegions(
  regions: ModelDeviationRegion[],
  label: Int32Array,
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'cellSize'>,
  groupReach: (operationId: string | null) => number,
): ModelDeviationRegion[] {
  const { cols, rows, cellSize } = grid
  const count = regions.length
  const parent = new Int32Array(count)
  for (let i = 0; i < count; i += 1) parent[i] = i
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const steps = regions.map((region) => Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.floor(Math.max(0, groupReach(region.operationId)) / cellSize / 2)))
  if (steps.every((n) => n === 0)) return regions
  const owner = new Int32Array(cols * rows)
  const distance = new Uint16Array(cols * rows)
  for (const cls of new Set(regions.map((region) => region.class))) {
    owner.fill(-1)
    distance.fill(0)
    let frontier: number[] = []
    for (let cell = 0; cell < owner.length; cell += 1) {
      const region = label[cell]
      if (region < 0 || regions[region].class !== cls) continue
      owner[cell] = region
      if (steps[region] > 0) frontier.push(cell)
    }
    while (frontier.length > 0) {
      const next: number[] = []
      for (const cell of frontier) {
        stepGroupFrontierCell(cell, cols, rows, steps, regions, owner, distance, parent, find, next)
      }
      frontier = next
    }
  }
  return mergeGroupedRegions(regions, find)
}

async function groupNearbyRegionsChunked(
  regions: ModelDeviationRegion[],
  label: Int32Array,
  grid: Pick<SimulationGrid, 'cols' | 'rows' | 'cellSize'>,
  groupReach: (operationId: string | null) => number,
  budget: YieldBudget,
): Promise<ModelDeviationRegion[] | null> {
  const { cols, rows, cellSize } = grid
  const count = regions.length
  const parent = new Int32Array(count)
  for (let i = 0; i < count; i += 1) parent[i] = i
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const steps = regions.map((region) => Math.min(MAX_NEIGHBOURHOOD_CELLS, Math.floor(Math.max(0, groupReach(region.operationId)) / cellSize / 2)))
  if (steps.every((n) => n === 0)) return regions
  const owner = new Int32Array(cols * rows)
  const distance = new Uint16Array(cols * rows)
  for (const cls of new Set(regions.map((region) => region.class))) {
    owner.fill(-1)
    distance.fill(0)
    let frontier: number[] = []
    for (let cell = 0; cell < owner.length; cell += VERIFY_LOOP_SLICE) {
      const end = Math.min(owner.length, cell + VERIFY_LOOP_SLICE)
      for (let i = cell; i < end; i += 1) {
        const region = label[i]
        if (region < 0 || regions[region].class !== cls) continue
        owner[i] = region
        if (steps[region] > 0) frontier.push(i)
      }
      if (budget.tick(end - cell) && !(await budget.yieldNow())) return null
    }
    while (frontier.length > 0) {
      const next: number[] = []
      for (let i = 0; i < frontier.length; i += VERIFY_LOOP_SLICE) {
        const end = Math.min(frontier.length, i + VERIFY_LOOP_SLICE)
        for (let j = i; j < end; j += 1) {
          stepGroupFrontierCell(frontier[j], cols, rows, steps, regions, owner, distance, parent, find, next)
        }
        if (budget.tick(end - i) && !(await budget.yieldNow())) return null
      }
      frontier = next
    }
  }
  return mergeGroupedRegions(regions, find)
}

// ── The whole comparison ────────────────────────────────────────────────────

function unverified(reason: ModelVerificationReason, warnings: ModelVerificationWarning[] = [], operationIds: string[] = []): ModelVerificationResult {
  return {
    status: 'unverified', reason, warnings, grid: null, target: null, cellClasses: null, deviation: null,
    cellOperation: null, operationIds, allowances: null, tolerance: null, regions: [], summary: null, heavyCut: null,
  }
}

/** A flat setup of a round bar seeds the grid with the bar's real profile (issue #1049), as the simulation does. */
function flatRoundBarFor(stock: RoundStock): FlatRoundBarDescriptor {
  return { axis: stock.axis, pivot: barPivotZ(stock), radius: barInscribedRadius(stock), centre: barCentre(stock), length: barLength(stock) }
}

/**
 * The grid options verification builds its fresh grid with, for a flat
 * setup's local project (`modelSetupView(...).localProject`). Exported so the
 * Verify view (issue #1269) can replay other moves into the very same grid.
 */
export function modelVerificationGridOptions(localProject: Project, detailCells?: number): SimulationBuildOptions {
  return {
    ...(detailCells !== undefined ? { targetLongAxisCells: detailCells } : {}),
    ...(isRoundStock(localProject.stock) ? { flatRoundBar: flatRoundBarFor(localProject.stock) } : {}),
  }
}

/**
 * The default vertical tolerance, per unit (issue #1269), and the value the
 * Verify panel offers. Below it, float rounding and the generators' own
 * accuracy start to read as deviation; a requested tolerance may go lower.
 */
export function defaultModelVerticalTolerance(units: Project['meta']['units']): number {
  return units === 'inch' ? 0.0005 : 0.01
}

/**
 * The smallest tolerance the comparison can honestly resolve (issue #1269):
 * sideways one cell plus the model's plan tessellation; vertically the faceted
 * bar surface, if any. A request finer than the default vertical tolerance
 * ({@link defaultModelVerticalTolerance}) is honoured down to this floor.
 */
export function modelDeviationToleranceFloor(grid: Pick<SimulationGrid, 'cellSize'>, project: Project): ModelDeviationTolerance {
  const tessellation = modelTessellationTolerances(project)
  return { lateral: grid.cellSize + tessellation.lateral, vertical: tessellation.vertical }
}

/**
 * The scallop a finish operation is expected to leave, added to its cells'
 * axial allowance (issue #1269): its configured `finishScallopHeight`, or for
 * a ball tool the cusp its stepover implies. 0 for any other operation or tool.
 */
export function expectedScallopHeight(
  operation: Pick<Operation, 'kind' | 'stepover' | 'finishScallopHeight'> | undefined,
  item: Pick<SimulationReplayItem, 'toolType' | 'toolRadius' | 'taperedBall'>,
): number {
  if (!operation || (operation.kind !== 'finish_surface' && operation.kind !== 'finish_surface_cleanup')) return 0
  const tipRadius = item.toolType === 'tapered_ball_endmill'
    ? item.taperedBall?.tipRadius ?? 0
    : item.toolType === 'ball_endmill'
      ? item.toolRadius
      : 0
  if (!(tipRadius > 0)) return 0
  if (operation.finishScallopHeight !== undefined && operation.finishScallopHeight > 0) return operation.finishScallopHeight
  return spacingToScallopHeight(tipRadius, Math.max(0, operation.stepover) * tipRadius * 2) ?? 0
}

/**
 * Verify the cumulative simulated stock after the selected operation against
 * the combined model (issue #1268). Yields via `yieldToHostMacrotask` across
 * rasterization, replay, and classification slices while preserving the
 * non-nullable return contract (`Promise<ModelVerificationResult>`).
 *
 * Rotary work — an Around setup, a rotary operation, or a move that turns the
 * A axis while cutting — is reported `unverified`, as is a project without a
 * model. Items naming an operation the project does not hold are replayed
 * with no allowance and reported as warnings.
 */
export async function verifyAgainstModel(input: VerifyAgainstModelInput): Promise<ModelVerificationResult> {
  const result = await verifyAgainstModelChunked(input)
  if (!result) throw new Error('verifyAgainstModel: unexpected cancellation without AbortSignal')
  return result
}

/**
 * Cancellable, yielding counterpart to {@link verifyAgainstModel} (#1355):
 * yields via `options.yieldNow` (defaulting to `yieldToHostMacrotask`) and returns
 * `null` promptly when `options.signal` aborts.
 */
export async function verifyAgainstModelChunked(
  input: VerifyAgainstModelInput,
  options?: ModelVerificationYieldOptions,
): Promise<ModelVerificationResult | null> {
  if (options?.signal?.aborted) return null
  const { project, setup } = input
  if (setup?.kind === 'around') return unverified('aroundSetup')

  let items = [...input.items]
  if (input.uptoOperationId !== undefined) {
    let last = -1
    items.forEach((item, index) => { if (item.operationId === input.uptoOperationId) last = index })
    if (last < 0) return unverified('uptoOperationNotFound')
    items = items.slice(0, last + 1)
  }
  const operationIds = items.map((item) => item.operationId)

  const operations = new Map(project.operations.map((operation) => [operation.id, operation]))
  const warnings: ModelVerificationWarning[] = []
  for (const id of new Set(operationIds)) {
    const operation = operations.get(id)
    if (!operation) warnings.push({ code: 'unknownOperation', operationId: id })
    else if (isRotaryOperationKind(operation.kind)) return unverified('rotaryOperation', warnings, operationIds)
  }
  for (const item of items) {
    for (const move of item.toolpath.moves) {
      if (moveIsMaterialRemoving(move) && (move.from.a ?? 0) !== (move.to.a ?? 0)) {
        return unverified('rotaryMotion', warnings, operationIds)
      }
    }
  }

  let view: ReturnType<typeof modelSetupView>
  try {
    view = modelSetupView(project, setup)
  } catch {
    return unverified('unsupportedSetup', warnings, operationIds)
  }

  if (options?.signal?.aborted) return null
  const grid = createSimulationGrid(view.localProject, modelVerificationGridOptions(view.localProject, input.detailCells))
  const module = await getManifoldModule()
  if (options?.signal?.aborted) return null
  const target = await rasterModelTargetHeightsChunked(module, grid, project, setup, options)
  if (options?.signal?.aborted) return null
  if (!target) return unverified('noModel', warnings, operationIds)

  const budget = createYieldBudget(options)
  const flatBottomPasses = applyFlatBottomModelTarget(grid, target, view.localProject, view.face, operationIds)
  const vcarveTarget = await applyVCarveModelTargetChunked(
    module, grid, target, view.localProject, view.face, operationIds, flatBottomPasses, budget, options?.signal,
  )
  if (!vcarveTarget) return null
  if (!(await budget.yieldNow())) return null

  const localItems = items.map((item) => ({ ...item, toolpath: translatePathZ(toolpathInSetupFrame(item.toolpath, view.frame), -view.base) }))
  const heavyCut = new HeavyCutRecorder(grid, localItems.map((item) => heavyCutLimit(project, operations.get(item.operationId), item)))
  const attribution = await replayItemsWithRemovalAttributionChunked(
    grid, localItems, { ...options, yieldNow: options?.yieldNow ?? yieldToHostMacrotask }, heavyCut,
  )
  if (!attribution || budget.aborted()) return null
  const { lastItem } = attribution

  const floor = modelDeviationToleranceFloor(grid, view.localProject)
  const requested = input.tolerance ?? defaultModelVerticalTolerance(view.localProject.meta.units)
  const tolerance: ModelDeviationTolerance = {
    lateral: Math.max(requested, floor.lateral),
    vertical: Math.max(requested, floor.vertical),
  }
  const count = grid.cols * grid.rows
  const allowances: ModelCellAllowances = { radial: new Float32Array(count), axial: new Float32Array(count) }
  const itemRadial = items.map(({ operationId }) => (
    flatBottomPasses.has(operationId) || vcarveTarget.plainVCarveOps.has(operationId)
      ? 0
      : Math.max(0, operations.get(operationId)?.stockToLeaveRadial ?? 0)
  ))
  const itemAxial = items.map((item) => {
    if (flatBottomPasses.has(item.operationId)) return 0
    if (vcarveTarget.plainVCarveOps.has(item.operationId)) {
      return vcarveTarget.ridgeAllowanceByOp.get(item.operationId) ?? 0
    }
    const operation = operations.get(item.operationId)
    return Math.max(0, operation?.stockToLeaveAxial ?? 0) + expectedScallopHeight(operation, item)
  })
  for (let cell = 0; cell < count; cell += VERIFY_LOOP_SLICE) {
    const end = Math.min(count, cell + VERIFY_LOOP_SLICE)
    for (let i = cell; i < end; i += 1) {
      // Air was never cut. Bound the target by both original surfaces
      // in this cancellable pass before classifying the remaining stock.
      if (grid.originalBottomZ && grid.originalTopZ) {
        target[i] = target[i] <= grid.originalBottomZ[i] ? 0 : Math.min(target[i], grid.originalTopZ[i])
      }
      const item = lastItem[i]
      if (item >= 0) {
        allowances.radial[i] = itemRadial[item]
        allowances.axial[i] = itemAxial[item]
      }
    }
    if (budget.tick(end - cell) && !(await budget.yieldNow())) return null
  }

  if (!(await spreadAllowancesToUncutCellsChunked(
    grid, allowances, lastItem, itemRadial, itemAxial, tolerance.lateral, items.map((item) => Math.max(0, item.toolRadius)), budget,
  ))) {
    return null
  }

  const routeToolRadius = items.reduce((radius, item) => {
    const kind = operations.get(item.operationId)?.kind
    return kind === 'edge_route_inside' || kind === 'edge_route_outside' ? Math.max(radius, item.toolRadius) : radius
  }, 0)
  const tabCeilings = tabIntendedCeilings(grid, view.localProject.tabs ?? [], routeToolRadius)
  const classification = await classifyModelDeviationChunked(grid, target, allowances, tolerance, tabCeilings ?? undefined, budget)
  if (!classification) return null
  const swept = await cellsSweptByCutterChunked(grid, localItems, options ?? {})
  if (!swept) return null
  if (project.bands || project.stock.shaped) {
    const area = layerVerificationArea(view.localProject, grid, localItems)
    if (area) {
      for (let cell = 0; cell < count; cell += VERIFY_LOOP_SLICE) {
        const end = Math.min(count, cell + VERIFY_LOOP_SLICE)
        for (let i = cell; i < end; i += 1) {
          if (!area[i] && !swept[i] && classification.cellClasses[i] === MODEL_DEVIATION_UNINTENDED_LEFTOVER) {
            classification.cellClasses[i] = MODEL_DEVIATION_OK
          }
        }
        if (budget.tick(end - cell) && !(await budget.yieldNow())) return null
      }
    }
  }
  const scrapCells = await releaseScrapChunked(grid, target, classification, lastItem, swept, tolerance.vertical, budget)
  if (scrapCells === null) return null
  // A region joins its neighbours of the same kind within its operation's tool
  // radius: what one pass could have left is one finding.
  const toolRadiusByOperation = new Map<string, number>()
  for (const item of localItems) {
    toolRadiusByOperation.set(item.operationId, Math.max(toolRadiusByOperation.get(item.operationId) ?? 0, item.toolRadius))
  }
  const regions = await modelDeviationRegionsChunked(grid, target, classification, lastItem, operationIds,
    (operationId) => (operationId === null ? 0 : toolRadiusByOperation.get(operationId) ?? 0), budget)
  if (!regions) return null
  const summary: ModelDeviationSummary = { gougeCells: 0, intendedLeftoverCells: 0, unintendedLeftoverCells: 0, scrapCells }
  for (let cell = 0; cell < classification.cellClasses.length; cell += VERIFY_LOOP_SLICE) {
    const end = Math.min(classification.cellClasses.length, cell + VERIFY_LOOP_SLICE)
    for (let i = cell; i < end; i += 1) {
      const code = classification.cellClasses[i]
      if (code === MODEL_DEVIATION_GOUGE) summary.gougeCells += 1
      else if (code === MODEL_DEVIATION_INTENDED_LEFTOVER) summary.intendedLeftoverCells += 1
      else if (code === MODEL_DEVIATION_UNINTENDED_LEFTOVER) summary.unintendedLeftoverCells += 1
    }
    if (budget.tick(end - cell) && !(await budget.yieldNow())) return null
  }
  if (budget.aborted()) return null

  return {
    status: 'verified',
    warnings,
    grid,
    target,
    cellClasses: classification.cellClasses,
    deviation: classification.deviation,
    cellOperation: lastItem,
    operationIds,
    allowances,
    tolerance,
    regions,
    summary,
    heavyCut: heavyCut.result(),
  }
}
