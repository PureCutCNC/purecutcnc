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
 * The pure simulation computation behind `useSimulationModel.ts`.
 *
 * Every stock shape takes the same heightfield path (issue #1016 C2): a square
 * blank is the round bar's radial heightfield whose cells start at the blank's
 * true cross section, so there is no separate square job and no worker. The
 * synchronous entry point is the reference; `computeSimulationResultAsync`
 * drives the same engine in yielding, cancellable slices so the app can commit
 * the simulation tab before a heavy replay (issue #1112 review P1). This module
 * stays free of React, the store and browser-only code: it holds the one
 * definition of "a simulation result for this input" and the prior-operation
 * replay the playback starting stock is built from.
 */

import { findOperationTool } from '../toolPolicy'
import { createSimulationGrid } from '../engine/simulation/grid'
import {
  simulateReplayItemsHeightfield,
  simulateReplayItemsHeightfieldChunked,
  type SimulationChunkOptions,
} from '../engine/simulation/replay'
import type {
  SimulationBuildOptions,
  SimulationGrid,
  SimulationReplayItem,
  SimulationResult,
} from '../engine/simulation/types'
import { normalizeToolForProject } from '../engine/toolpaths/geometry'
import type { ToolpathResult } from '../engine/toolpaths/types'
import type { Operation, Project } from '../types/project'
import type { SimulationSetupInput } from './simulationSetup'

/** Stable empty set, so "nothing to acquire" does not churn a replay. */
const NO_PATHS: ReadonlyMap<string, ToolpathResult> = new Map()

/**
 * The one grid/build option set every simulation entry point uses (issue
 * #1016 C2-R2V): the same periodic sheet and the same transient bar
 * descriptors, so the static grid, the selected cut, the visible replay and
 * the playback base grid cannot disagree about what blank is being cut. A flat
 * round bar's profile (issue #1049) rides here with the same contract as the
 * square blank's.
 */
export function simulationBuildOptions(setupInput: SimulationSetupInput | null, detailCells: number, freshStock = false): SimulationBuildOptions {
  const bar = setupInput?.bar
  const squareBar = setupInput?.squareBar
  const flatRoundBar = setupInput?.flatRoundBar
  return {
    targetLongAxisCells: detailCells,
    freshStock,
    ...(bar
      ? { wrap: { axis: bar.frame.axis === 'x' ? 'y' as const : 'x' as const, period: bar.frame.circumference } }
      : {}),
    ...(squareBar ? { squareBar } : {}),
    ...(flatRoundBar ? { flatRoundBar } : {}),
  }
}

/**
 * The empty result's statistics. A square blank's virgin surface is its true
 * cross section, whose lowest top is the inscribed radius over the grid's own
 * cells; `stockTopZ` there is the corner maximum. A flat round bar's virgin
 * surface is its curved upper half (issue #1049), and its empty cells outside
 * the bar start at the stock bottom, so the uniform top is wrong for it too.
 * The optional immutable baseline is the signal for both: the lowest of a
 * grid's own starting heights is what it reports (the replay's minimum over
 * `topZ` includes the same empty cells, so the two agree). Flat and round grids
 * without one keep the exact stock-thickness value they always reported.
 */
function emptySimulationStats(grid: SimulationGrid): SimulationResult['stats'] {
  let minTopZ = grid.stockTopZ
  if (grid.initialTopZ) {
    const baseline = grid.initialTopZ
    for (let index = 0; index < baseline.length; index += 1) {
      if (baseline[index] < minTopZ) minTopZ = baseline[index]
    }
  }
  return { removedCellCount: 0, minTopZ, maxRemovedDepth: 0, processedMoveCount: 0 }
}

export type SimulationMode = 'selected' | 'through' | 'visible'

/**
 * One simulation result in any mode (issue #1016 C2-R2V
 * keeps this the single place the result modes are dispatched, so every mode
 * receives the same square initialization input and periodic sheet). Exported
 * from here and re-exported by `useSimulationModel.ts` for the focused wiring
 * test: the hook calls this very function, so a mode that drops the descriptor
 * fails there and cannot pass behind a test-only copy.
 */
export interface SimulationResultInput {
  setupInput: SimulationSetupInput | null
  project: Project
  simulationMode: SimulationMode
  simulationDetailCells: number
  selectedInSetup: Operation | null
  /** `null` while the acquired paths are still pending. */
  paths: ReadonlyMap<string, ToolpathResult> | null
}

interface SimulationContext {
  localProject: Project
  localPaths: ReadonlyMap<string, ToolpathResult>
  options: SimulationBuildOptions
}

/**
 * The setup-local inputs every mode starts from. The empty result is **not**
 * built here: a mode that has something to replay throws it away, and a fresh
 * grid is the most expensive thing a build allocates (issue #1112 rt2-e). It is
 * built on demand by {@link emptySimulationResult}.
 */
function simulationContext(input: SimulationResultInput): SimulationContext {
  const { setupInput, project, simulationDetailCells, simulationMode, selectedInSetup } = input
  const freshStock = simulationMode === 'selected' || (simulationMode === 'through' && !selectedInSetup)
  return {
    localProject: setupInput?.project ?? project,
    localPaths: setupInput?.toolpaths ?? NO_PATHS,
    options: simulationBuildOptions(setupInput, simulationDetailCells, freshStock),
  }
}

/**
 * No operation to draw: the blank itself, built through the same option set as
 * every other mode so a square blank's or round bar's seeded surface is what
 * the panel reports.
 */
function emptySimulationResult(context: SimulationContext): SimulationResult {
  const grid = createSimulationGrid(context.localProject, context.options)
  return {
    grid,
    stats: emptySimulationStats(grid),
    warnings: [],
  }
}

/**
 * The exact active-setup sequence for acquisition, replay and cache keys.
 * Through uses machining order even when a path's eye is off. A disabled
 * endpoint still sets the stopping position, but contributes no cut.
 */
export function simulationOperations(
  project: Project,
  operations: readonly Operation[],
  selected: Operation | null,
  mode: SimulationMode,
): Operation[] {
  if (mode === 'selected') return selected ? [selected] : []
  if (mode === 'through' && !selected) return []
  const end = mode === 'visible' ? operations.length : operations.findIndex(op => op.id === selected?.id) + 1
  return operations.slice(0, end).filter(op =>
    op.enabled && (mode === 'through' || op.showToolpath) && op.toolRef && findOperationTool(project, op) !== null,
  )
}

export function visibleReplayOperations(project: Project, operations: readonly Operation[]): Operation[] {
  return simulationOperations(project, operations, null, 'visible')
}

function replayItems(
  project: Project,
  operations: readonly Operation[],
  paths: ReadonlyMap<string, ToolpathResult>,
): SimulationReplayItem[] {
  return operations.flatMap((operation): SimulationReplayItem[] => {
    const toolpath = paths.get(operation.id)
    const tool = findOperationTool(project, operation)
    if (!toolpath || !tool) return []
    const normalized = normalizeToolForProject(tool, project)
    return [{
      operationId: operation.id,
      operationName: operation.name,
      toolRef: tool.id,
      toolType: tool.type,
      toolRadius: normalized.radius,
      vBitAngle: normalized.vBitAngle,
      ...(normalized.bowlTray ? { bowlTray: normalized.bowlTray } : {}),
      ...(normalized.taperedBall ? { taperedBall: normalized.taperedBall } : {}),
      toolpath,
    }]
  })
}

function simulationItems(input: SimulationResultInput, context: SimulationContext): SimulationReplayItem[] {
  if (input.simulationMode === 'visible' && input.paths === null) return []
  const operations = simulationOperations(input.project, input.setupInput?.operations ?? [], input.selectedInSetup, input.simulationMode)
  return replayItems(context.localProject, operations, context.localPaths)
}

/**
 * The synchronous result (issue #1016 C2). Kept for the tests and consumers
 * that already hold every input; the app opens the simulation tab through
 * `computeSimulationResultAsync` so the render that switches tabs is never the
 * one that replays a heavy selected operation (issue #1112 review P1).
 */
export function computeSimulationResult(input: SimulationResultInput): SimulationResult {
  const context = simulationContext(input)
  const items = simulationItems(input, context)
  return items.length === 0 ? emptySimulationResult(context)
    : simulateReplayItemsHeightfield(context.localProject, items, context.options)
}

/**
 * The same result, built in yielding slices and cancellable (issue #1112
 * review P1). The tab, its loading state and any loading overlay commit before
 * the first slice runs; a superseded build returns null instead of installing a
 * result the current selection no longer describes.
 */
export async function computeSimulationResultAsync(
  input: SimulationResultInput,
  chunk: SimulationChunkOptions = {},
): Promise<SimulationResult | null> {
  const context = simulationContext(input)
  const items = simulationItems(input, context)
  return items.length === 0 ? emptySimulationResult(context)
    : simulateReplayItemsHeightfieldChunked(context.localProject, items, context.options, chunk)
}

/** Through selected playback starts immediately before the selected cut. */
export function buildPriorReplayItems(
  project: Project,
  operations: readonly Operation[],
  paths: ReadonlyMap<string, ToolpathResult>,
  selectedOperationId: string,
): SimulationReplayItem[] {
  const selected = operations.find(op => op.id === selectedOperationId) ?? null
  const before = simulationOperations(project, operations, selected, 'through').filter(op => op.id !== selectedOperationId)
  return replayItems(project, before, paths)
}

/**
 * The playback starting stock as a whole result: the prior operations replayed
 * into a fresh grid.
 *
 * A full result rather than a bare grid because the replay is the same work a
 * selected cut of the last prior operation is (issue #1112 rt2-h): the panel's
 * result cache keys both, so pressing play on the finish reuses the heightfield
 * the rough already built instead of replaying 24k moves again (89 ms on Frank's
 * project).
 */
export function priorReplayResult(
  project: Project,
  operations: readonly Operation[],
  paths: ReadonlyMap<string, ToolpathResult>,
  selectedOperationId: string,
  options: SimulationBuildOptions,
): SimulationResult {
  return simulateReplayItemsHeightfield(
    project,
    options.freshStock ? [] : buildPriorReplayItems(project, operations, paths, selectedOperationId),
    options,
  )
}

/** The playback starting stock: the prior operations replayed into a fresh grid. */
export function priorReplayGrid(
  project: Project,
  operations: readonly Operation[],
  paths: ReadonlyMap<string, ToolpathResult>,
  selectedOperationId: string,
  options: SimulationBuildOptions,
): SimulationGrid {
  return priorReplayResult(project, operations, paths, selectedOperationId, options).grid
}
