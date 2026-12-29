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
 * How deep and how wide each pass really cuts (issue #1479). The replay reports
 * every cell a move lowers; this adds up what neighbouring short moves of one
 * pass take from a cell and measures how wide the over-deep part of the cut is.
 *
 * - **Depth**: the height one pass takes off a cell. A cell met again within
 *   two tool radii of travel is still in the same pass; after a longer way
 *   round, a rapid or an entry to the next level, it is a new one.
 * - **Width**: the area cut deeper than the limit per unit of travel. Each cell
 *   counts where the tool passes beside it, so splitting a move does not change
 *   the result, and a tall wall's thin skin reads as thin.
 *
 * A cut is heavy when it is both deeper than its limit and wider than
 * {@link HEAVY_CUT_WIDTH_SHARE} of the cutter's tip. Of a finish with a small
 * stepover, only the line that enters a step is that wide.
 *
 * It only reads heights: the simulated stock is the same with or without it.
 */

import { normalizeToolForProject } from '../toolpaths/geometry'
import type { ToolpathMove } from '../toolpaths/types'
import type { Operation, Project } from '../../types/project'
import type { SimulationGrid, SimulationReplayItem } from './types'

/** Told what a replay removes. It must not change the grid. */
export interface RemovalObserver {
  beginItem(itemIndex: number): void
  beginMove(move: ToolpathMove): void
  /** `cell` was just lowered from `before` to the grid's current height. */
  lowered(cell: number, before: number): void
  endMove(): void
  /** A move that does not cut: whatever comes next is another pass. */
  travel(): void
  finish(): void
}

export interface HeavyCutLimit {
  /** The most height one pass should take. */
  depth: number
  /** The diameter the width is judged against: a tapered ball's tip, else the tool's. */
  tipDiameter: number
  toolRadius: number
}

/** One operation's heavy cuts. Coordinates are the grid's frame. */
export interface HeavyCut {
  /** Index of the replayed item. */
  item: number
  /** The most height one pass took, and the limit it is over. */
  depth: number
  limit: number
  /** Plan area of every heavy cell. */
  area: number
  /** The deepest cell, and the extent of the connected spot around it. */
  at: { x: number; y: number; z: number }
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  zRange: { min: number; max: number }
  cells: Uint32Array
}

export interface HeavyCutResult {
  /** In replay order, at most one per item. */
  cuts: HeavyCut[]
  /** Items that cut too deep where the grid is too coarse to tell how wide. */
  unjudged: number[]
}

/** The share of the tip diameter a too-deep cut may be wide: a wall finish's corners stay under it (issue #1479). */
export const HEAVY_CUT_WIDTH_SHARE = 0.4
/** With fewer cells across the tip a wall finish's corners read too wide. */
export const HEAVY_CUT_MIN_TIP_CELLS = 5
/** Smaller spots are noise at the grid's resolution. */
const MIN_SPOT_CELLS = 3
/** Room for rounding, so a rough at exactly its stepdown is within the limit. */
const DEPTH_SLACK = 1.01
/**
 * Width is averaged over one tip diameter of travel, so a wall finish's short
 * spike in a corner does not read as a wide cut. Coarse cells need a few more.
 */
const MIN_BIN_CELLS = 3
const BINS_PER_CLOSE = 8
const UNCOUNTED = -1
const CLOSED = -2

/** The limits of one replayed operation, or null when depth of cut does not apply (drilling, plasma). */
export function heavyCutLimit(project: Project, operation: Operation | undefined, item: SimulationReplayItem): HeavyCutLimit | null {
  if (!operation || operation.kind === 'drilling' || item.toolType === 'drill' || item.toolType === 'plasma') return null
  const record = project.tools.find(({ id }) => id === item.toolRef)
  if (!record) return null
  const tool = normalizeToolForProject(record, project)
  // A 3D finish's Stepdown is pass spacing, not depth of cut.
  const finish3d = operation.kind === 'finish_surface' || operation.kind === 'finish_surface_cleanup'
  let depth = finish3d ? tool.defaultStepdown : Math.max(tool.defaultStepdown, operation.stepdown)
  if (tool.maxCutDepth > 0) depth = depth > 0 ? Math.min(depth, tool.maxCutDepth) : tool.maxCutDepth
  if (!(depth > 0)) return null
  return {
    depth,
    tipDiameter: 2 * (item.taperedBall?.tipRadius ?? item.toolRadius),
    toolRadius: item.toolRadius,
  }
}

export class HeavyCutRecorder implements RemovalObserver {
  /** Per cell, the deepest heavy cut and the item that made it, or -1. */
  private readonly depth: Float32Array
  private readonly item: Int32Array
  /** Too-deep cells per item, where the grid is too coarse to judge the width. */
  private readonly unjudgedCells = new Map<number, number>()
  private readonly grid: SimulationGrid
  private readonly limits: readonly (HeavyCutLimit | null)[]
  private readonly passTop: Float32Array
  /** Travel at which each cell was last lowered. */
  private readonly passAt: Float64Array
  /** The cell's entry in the pending list, `UNCOUNTED` or `CLOSED`. */
  private readonly slot: Int32Array
  private pendingCell: number[] = []
  private pendingBin: number[] = []
  private pendingDepth: number[] = []
  private binArea = new Map<number, number>()
  private itemIndex = -1
  private limit: HeavyCutLimit | null = null
  private widthLimit = 0
  private judged = true
  private depthLimit = 0
  private samePass = 0
  private binLength = 1
  private closedBin = -Infinity
  /** Distance travelled so far, over all items. */
  private travelled = 0
  private x0 = 0
  private y0 = 0
  private ux = 0
  private uy = 0
  private length = 0
  private entering = false

  constructor(grid: SimulationGrid, limits: readonly (HeavyCutLimit | null)[]) {
    const count = grid.cols * grid.rows
    this.grid = grid
    this.limits = limits
    this.depth = new Float32Array(count)
    this.item = new Int32Array(count).fill(-1)
    this.passTop = new Float32Array(count)
    this.passAt = new Float64Array(count).fill(-Infinity)
    this.slot = new Int32Array(count).fill(UNCOUNTED)
  }

  beginItem(itemIndex: number): void {
    this.travel()
    this.itemIndex = itemIndex
    this.limit = this.limits[itemIndex] ?? null
    if (!this.limit) return
    this.depthLimit = this.limit.depth * DEPTH_SLACK
    this.widthLimit = this.limit.tipDiameter * HEAVY_CUT_WIDTH_SHARE
    this.judged = this.limit.tipDiameter >= HEAVY_CUT_MIN_TIP_CELLS * this.grid.cellSize
    this.samePass = 2 * this.limit.toolRadius
    this.binLength = Math.max(this.limit.tipDiameter, MIN_BIN_CELLS * this.grid.cellSize)
    this.travel()
  }

  beginMove(move: ToolpathMove): void {
    const dx = move.to.x - move.from.x
    const dy = move.to.y - move.from.y
    this.length = Math.hypot(dx, dy)
    // Going down to the next level starts another pass, also without a rapid.
    const entering = move.kind === 'plunge' || move.kind === 'lead_in'
      || (this.length < 1e-6 && move.to.z < move.from.z)
    if (entering && !this.entering) this.travel()
    this.entering = entering
    this.x0 = move.from.x
    this.y0 = move.from.y
    this.ux = this.length > 0 ? dx / this.length : 0
    this.uy = this.length > 0 ? dy / this.length : 0
  }

  lowered(cell: number, before: number): void {
    if (!this.limit) return
    const { grid, slot, passTop, passAt } = this
    const col = cell % grid.cols
    const row = (cell - col) / grid.cols
    const at = this.travelled
      + (grid.originX + (col + 0.5) * grid.cellSize - this.x0) * this.ux
      + (grid.originY + (row + 0.5) * grid.cellSize - this.y0) * this.uy
    if (at > passAt[cell] + this.samePass) {
      passTop[cell] = before
      slot[cell] = UNCOUNTED
      passAt[cell] = at
    } else if (at > passAt[cell]) {
      passAt[cell] = at
    }
    const entry = slot[cell]
    if (entry === CLOSED) return
    // An earlier setup may have taken the underside already.
    const height = grid.bottomZ ? Math.max(grid.topZ[cell], grid.bottomZ[cell]) : grid.topZ[cell]
    const depth = passTop[cell] - height
    if (entry >= 0) {
      this.pendingDepth[entry] = depth
    } else if (depth > this.depthLimit) {
      const bin = Math.floor(at / this.binLength)
      slot[cell] = this.pendingCell.length
      this.pendingCell.push(cell)
      this.pendingBin.push(bin)
      this.pendingDepth.push(depth)
      this.binArea.set(bin, (this.binArea.get(bin) ?? 0) + grid.cellSize * grid.cellSize)
    }
  }

  endMove(): void {
    this.travelled += this.length
    if (this.pendingCell.length === 0 || !this.limit) return
    // The tool can still widen a stretch until it is well past it.
    const done = Math.floor((this.travelled - 3 * this.limit.toolRadius) / this.binLength)
    if (done >= this.closedBin + BINS_PER_CLOSE) this.close(done)
  }

  travel(): void {
    if (this.pendingCell.length > 0) this.close(Infinity)
    if (this.limit) this.travelled += 2 * this.samePass + this.binLength
  }

  finish(): void {
    if (this.pendingCell.length > 0) this.close(Infinity)
  }

  /** Settle every pending cell in a stretch before `end`. */
  private close(end: number): void {
    const { pendingCell, pendingBin, pendingDepth, slot, binArea } = this
    let kept = 0
    for (let i = 0; i < pendingCell.length; i += 1) {
      const cell = pendingCell[i]
      const bin = pendingBin[i]
      if (bin >= end) {
        if (slot[cell] === i) slot[cell] = kept
        pendingCell[kept] = cell
        pendingBin[kept] = bin
        pendingDepth[kept] = pendingDepth[i]
        kept += 1
        continue
      }
      if (slot[cell] === i) slot[cell] = CLOSED
      if (!this.judged) {
        this.unjudgedCells.set(this.itemIndex, (this.unjudgedCells.get(this.itemIndex) ?? 0) + 1)
      } else if (binArea.get(bin)! / this.binLength > this.widthLimit && pendingDepth[i] > this.depth[cell]) {
        this.depth[cell] = pendingDepth[i]
        this.item[cell] = this.itemIndex
      }
    }
    pendingCell.length = kept
    pendingBin.length = kept
    pendingDepth.length = kept
    for (const bin of binArea.keys()) if (bin < end) binArea.delete(bin)
    this.closedBin = Number.isFinite(end) ? end : Math.floor(this.travelled / this.binLength)
  }
  /** The heavy cuts of the whole replay, one per item. */
  result(): HeavyCutResult {
    const { grid, depth, item, limits } = this
    const { cols, rows, cellSize, originX, originY, topZ } = grid
    const seen = new Uint8Array(item.length)
    const found = new Map<number, HeavyCut & { list: number[] }>()
    for (let start = 0; start < item.length; start += 1) {
      const owner = item[start]
      if (owner < 0 || seen[start]) continue
      seen[start] = 1
      const spot = [start]
      let deepest = start
      let minCol = cols, maxCol = 0, minRow = rows, maxRow = 0, minZ = Infinity, maxZ = -Infinity
      for (let i = 0; i < spot.length; i += 1) {
        const cell = spot[i]
        const col = cell % cols
        const row = (cell - col) / cols
        if (depth[cell] > depth[deepest]) deepest = cell
        minCol = Math.min(minCol, col)
        maxCol = Math.max(maxCol, col)
        minRow = Math.min(minRow, row)
        maxRow = Math.max(maxRow, row)
        minZ = Math.min(minZ, topZ[cell])
        maxZ = Math.max(maxZ, topZ[cell])
        for (let r = Math.max(0, row - 1); r <= Math.min(rows - 1, row + 1); r += 1) {
          for (let c = Math.max(0, col - 1); c <= Math.min(cols - 1, col + 1); c += 1) {
            const next = r * cols + c
            if (seen[next] || item[next] !== owner) continue
            seen[next] = 1
            spot.push(next)
          }
        }
      }
      if (spot.length < MIN_SPOT_CELLS) continue
      const known = found.get(owner)
      const list = known?.list ?? []
      for (const cell of spot) list.push(cell)
      if (known && known.depth >= depth[deepest]) continue
      const col = deepest % cols
      found.set(owner, {
        item: owner,
        depth: depth[deepest],
        limit: limits[owner]!.depth,
        area: 0,
        at: { x: originX + (col + 0.5) * cellSize, y: originY + ((deepest - col) / cols + 0.5) * cellSize, z: topZ[deepest] },
        bounds: {
          minX: originX + minCol * cellSize, minY: originY + minRow * cellSize,
          maxX: originX + (maxCol + 1) * cellSize, maxY: originY + (maxRow + 1) * cellSize,
        },
        zRange: { min: minZ, max: maxZ },
        cells: new Uint32Array(0),
        list,
      })
    }
    return {
      cuts: [...found.values()].sort((a, b) => a.item - b.item)
        .map(({ list, ...cut }) => ({ ...cut, area: list.length * cellSize * cellSize, cells: Uint32Array.from(list) })),
      unjudged: [...this.unjudgedCells].filter(([, cells]) => cells >= MIN_SPOT_CELLS).map(([index]) => index),
    }
  }
}
