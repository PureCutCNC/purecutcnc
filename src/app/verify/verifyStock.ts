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

import { createSimulationGrid } from '../../engine/simulation/grid'
import { MODEL_DEVIATION_CLASSES } from '../../engine/simulation/modelDeviation'
import { replayItemsIntoGridChunked, type SimulationChunkOptions } from '../../engine/simulation/replay'
import type { SimulationBuildOptions, SimulationGrid, SimulationReplayItem } from '../../engine/simulation/types'
import type { Project } from '../../types/project'
import type { VerifyDisplay, VerifyFinding } from './verifyRun'

export type StockFindingKind = 'extraRemoval' | 'exportedLeftover'

// These follow the model classes and the unverified cell code used by both comparisons.
export const VERIFY_CELL_EXTRA_REMOVAL = MODEL_DEVIATION_CLASSES.length + 1
export const VERIFY_CELL_EXPORTED_LEFTOVER = MODEL_DEVIATION_CLASSES.length + 2

interface AttributedStock {
  grid: SimulationGrid
  lastItem: Int32Array
}

async function replayStock(
  grid: SimulationGrid,
  items: readonly SimulationReplayItem[],
  chunk: SimulationChunkOptions,
): Promise<AttributedStock | null> {
  const lastItem = new Int32Array(grid.topZ.length).fill(-1)
  const previous = grid.topZ.slice()
  const replay = await replayItemsIntoGridChunked(grid, items, chunk, (itemIndex) => {
    for (let cell = 0; cell < previous.length; cell += 1) {
      const top = grid.topZ[cell]
      if (top < previous[cell]) lastItem[cell] = itemIndex
      previous[cell] = top
    }
  })
  return replay ? { grid, lastItem } : null
}

interface CompareStockOptions {
  exportedProject?: Project
  tolerance: number
  minRegionCells: number
  signal?: AbortSignal
  yieldNow: () => Promise<void>
}

async function stockRegions(
  internal: AttributedStock,
  exported: AttributedStock,
  items: readonly SimulationReplayItem[],
  { tolerance, minRegionCells, signal, yieldNow }: CompareStockOptions,
): Promise<{ display: VerifyDisplay; findings: VerifyFinding[] } | null> {
  const { grid } = internal
  const { topZ, cols, cellSize, originX, originY } = grid
  const postedZ = exported.grid.topZ
  const cellCodes = new Uint8Array(topZ.length)
  const visited = new Uint8Array(topZ.length)
  const region = new Int32Array(topZ.length)
  const findings: VerifyFinding[] = []
  const cellsPerYield = 16_384

  function codeAt(cell: number): number {
    const delta = topZ[cell] - postedZ[cell]
    if (delta > tolerance) return VERIFY_CELL_EXTRA_REMOVAL
    if (delta < -tolerance) return VERIFY_CELL_EXPORTED_LEFTOVER
    return 0
  }

  for (let start = 0; start < topZ.length; start += 1) {
    if (start % cellsPerYield === 0) {
      await yieldNow()
      if (signal?.aborted) return null
    }
    if (visited[start]) continue
    const code = codeAt(start)
    if (code === 0) continue
    const attribution = code === VERIFY_CELL_EXTRA_REMOVAL ? exported.lastItem : internal.lastItem
    const itemIndex = attribution[start]
    const col = start % cols
    const row = Math.floor(start / cols)
    let minCol = col, maxCol = col, minRow = row, maxRow = row
    let minZ = Infinity, maxZ = -Infinity
    let worst = start, depth = 0, count = 1
    region[0] = start
    visited[start] = 1

    function add(cell: number): void {
      if (visited[cell] || attribution[cell] !== itemIndex || codeAt(cell) !== code) return
      visited[cell] = 1
      region[count] = cell
      count += 1
    }

    // A region joins edge-adjacent cells of the same sign and responsible cut.
    for (let cursor = 0; cursor < count; cursor += 1) {
      if (cursor !== 0 && cursor % cellsPerYield === 0) {
        await yieldNow()
        if (signal?.aborted) return null
      }
      const cell = region[cursor]
      const col = cell % cols
      const row = Math.floor(cell / cols)
      minCol = Math.min(minCol, col)
      maxCol = Math.max(maxCol, col)
      minRow = Math.min(minRow, row)
      maxRow = Math.max(maxRow, row)
      minZ = Math.min(minZ, topZ[cell], postedZ[cell])
      maxZ = Math.max(maxZ, topZ[cell], postedZ[cell])
      const difference = Math.abs(topZ[cell] - postedZ[cell])
      if (difference > depth) {
        depth = difference
        worst = cell
      }
      if (col > 0) add(cell - 1)
      if (col + 1 < cols) add(cell + 1)
      if (cell >= cols) add(cell - cols)
      if (cell + cols < topZ.length) add(cell + cols)
    }
    if (count < minRegionCells) continue
    for (let index = 0; index < count; index += 1) cellCodes[region[index]] = code

    findings.push({
      id: `stock:${start}`,
      kind: code === VERIFY_CELL_EXTRA_REMOVAL ? 'extraRemoval' : 'exportedLeftover',
      operationId: items[itemIndex]?.operationId ?? null,
      size: depth,
      area: count * cellSize * cellSize,
      at: {
        x: originX + (worst % cols + 0.5) * cellSize,
        y: originY + (Math.floor(worst / cols) + 0.5) * cellSize,
        z: topZ[worst],
      },
      bounds: {
        minX: originX + minCol * cellSize,
        maxX: originX + (maxCol + 1) * cellSize,
        minY: originY + minRow * cellSize,
        maxY: originY + (maxRow + 1) * cellSize,
      },
      zRange: { min: minZ, max: maxZ },
    })
  }
  return { display: { grid, cellCodes }, findings }
}

/** Compare two full replays in one setup frame. Only the internal grid is displayed. */
export async function compareStock(
  project: Project,
  gridOptions: SimulationBuildOptions,
  internalItems: readonly SimulationReplayItem[],
  exportedItems: readonly SimulationReplayItem[],
  options: CompareStockOptions,
): Promise<{ display: VerifyDisplay; findings: VerifyFinding[] } | null> {
  const chunk = { signal: options.signal, yieldToPaint: options.yieldNow }
  const internal = await replayStock(createSimulationGrid(project, gridOptions), internalItems, chunk)
  if (!internal || options.signal?.aborted) return null

  const exportedGrid = createSimulationGrid(options.exportedProject ?? project, gridOptions)
  // The comparison only reads cell-centre heights from this grid.
  delete exportedGrid.edgeCrossings
  delete exportedGrid.winners
  delete exportedGrid.moveTable
  const exported = await replayStock(exportedGrid, exportedItems, chunk)
  if (!exported || options.signal?.aborted) return null

  return stockRegions(internal, exported, internalItems, options)
}
