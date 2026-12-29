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

/// <reference types="node" />

/**
 * Heavy cuts (issue #1479): too deep and too wide in one pass.
 *
 * Run with: npx tsx src/engine/simulation/heavyCut.test.ts
 */

import { defaultTool, newProject, rectProfile, type Operation } from '../../types/project'
import type { ToolpathMove, ToolpathPoint } from '../toolpaths/types'
import { createSimulationGrid } from './grid'
import { HEAVY_CUT_MIN_TIP_CELLS, HeavyCutRecorder, heavyCutLimit, type HeavyCut, type HeavyCutLimit, type HeavyCutResult } from './heavyCut'
import { replayItemsIntoGrid, replayItemsIntoGridChunked } from './replay'
import type { SimulationGrid, SimulationReplayItem } from './types'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

const project = { ...newProject('heavy cut', 'mm') }
project.stock = { ...project.stock, profile: rectProfile(0, 0, 60, 40), thickness: 10 }
/** 0.25 mm cells. */
const freshGrid = () => createSimulationGrid(project, { targetLongAxisCells: 240 })
const at = (x: number, y: number, z: number): ToolpathPoint => ({ x, y, z })

/** A cut through `points`, each leg split into `pieces`, entered by a rapid. */
function pass(points: ToolpathPoint[], pieces = 1): ToolpathMove[] {
  const moves: ToolpathMove[] = [{ kind: 'rapid', from: at(-20, -20, 20), to: { ...points[0], z: 20 } }]
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1], points[i]]
    const lerp = (t: number) => at(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t)
    for (let k = 0; k < pieces; k += 1) moves.push({ kind: 'cut', from: lerp(k / pieces), to: lerp((k + 1) / pieces) })
  }
  return moves
}

function item(operationId: string, toolType: SimulationReplayItem['toolType'], toolRadius: number, moves: ToolpathMove[]): SimulationReplayItem {
  return {
    operationId, operationName: operationId, toolRef: null, toolType, toolRadius, vBitAngle: null,
    toolpath: { operationId, moves, warnings: [], bounds: null },
  }
}

const limit = (depth: number, toolRadius: number): HeavyCutLimit => ({ depth, toolRadius, tipDiameter: 2 * toolRadius })

async function run(items: SimulationReplayItem[], limits: (HeavyCutLimit | null)[], grid = freshGrid()): Promise<HeavyCutResult & { grid: SimulationGrid }> {
  const recorder = new HeavyCutRecorder(grid, limits)
  await replayItemsIntoGridChunked(grid, items, { yieldToPaint: async () => {}, removal: recorder })
  return { grid, ...recorder.result() }
}

/** Clears the left half (x < 30) down to `floor`, leaving a step for the finish. */
const rough = (floor: number) => item('rough', 'flat_endmill', 5, [-3, 5, 13, 21, 29, 37, 45].flatMap((y) => pass([at(-10, y, floor), at(25, y, floor)])))
const finishLine = (pieces: number) => item('finish', 'ball_endmill', 3, pass([at(-10, 20, 5), at(70, 20, 5)], pieces))

async function testStepIsMarkedWhereItIs(): Promise<void> {
  const { grid, cuts, unjudged } = await run([rough(5), finishLine(1)], [null, limit(2, 3)])
  assert(cuts.length === 1 && cuts[0].item === 1 && unjudged.length === 0, 'a finish through a 5 mm step is marked, once, for the finish')
  const cut: HeavyCut = cuts[0]
  for (const cell of cut.cells) {
    const x = grid.originX + ((cell % grid.cols) + 0.5) * grid.cellSize
    const y = grid.originY + (Math.floor(cell / grid.cols) + 0.5) * grid.cellSize
    // The round-ended rough leaves the step between x = 28 and 30.
    assert(x > 28 && Math.abs(y - 20) < 3, `marked at the step, not at ${x}, ${y}`)
  }
  assert(cut.limit === 2 && cut.depth > 4.9 && cut.depth < 5.001, `depth ${cut.depth}`)
  assert(Math.abs(cut.at.y - 20) < 0.5 && Math.abs(cut.at.z - 5) < 0.1, 'located at the deepest cell')
  assert(cut.at.x > cut.bounds.minX && cut.at.x < cut.bounds.maxX && cut.bounds.maxX > 59, 'its spot reaches the far side')
  assert(Math.abs(cut.area - cut.cells.length * grid.cellSize ** 2) < 1e-6, 'its area is its cells')
}

async function testLowerStepIsNotMarked(): Promise<void> {
  const { cuts } = await run([rough(5), item('rough2', 'flat_endmill', 5, [5, 13, 21, 29, 37].flatMap((y) => pass([at(20, y, 6.5), at(70, y, 6.5)]))), finishLine(1)],
    [null, null, limit(2, 3)])
  assert(cuts.length === 0, 'a 1.5 mm step is within a 2 mm limit')
}

async function testMissingRoughMarksTheFinish(): Promise<void> {
  const { cuts } = await run([finishLine(1)], [limit(2, 3)])
  assert(cuts[0].area > 60 * 5, 'full stock is marked along the whole pass')
}

async function testCoarseGridSaysSo(): Promise<void> {
  const coarse = createSimulationGrid(project, { targetLongAxisCells: 40 })
  assert(6 / coarse.cellSize < HEAVY_CUT_MIN_TIP_CELLS, 'fixture: too few cells across the tip')
  const deep = await run([finishLine(1)], [limit(2, 3)], coarse)
  assert(deep.cuts.length === 0 && deep.unjudged.join() === '0', 'too deep on a coarse grid is unjudged, not clean')
  const shallow = await run([finishLine(1)], [limit(6, 3)], createSimulationGrid(project, { targetLongAxisCells: 40 }))
  assert(shallow.cuts.length === 0 && shallow.unjudged.length === 0, 'within its depth there is nothing to judge')
}

function testDepthLimit(): void {
  const withTool = (maxCutDepth: number) => ({ ...project, tools: [{ ...defaultTool('mm', 1), id: 't', defaultStepdown: 2, maxCutDepth }] })
  const op = (kind: Operation['kind'], stepdown: number) => ({ kind, stepdown }) as Operation
  const of = (kind: Operation['kind'], stepdown: number, max = 0, toolType: SimulationReplayItem['toolType'] = 'flat_endmill') => (
    heavyCutLimit(withTool(max), op(kind, stepdown), { ...item('o', toolType, 3, []), toolRef: 't' })?.depth ?? null)
  assert(of('pocket', 1) === 2, 'the tool default')
  assert(of('pocket', 3) === 3, "the operation's own when larger")
  assert(of('pocket', 3, 1.5) === 1.5, 'a smaller max cut depth wins')
  assert(of('finish_surface', 3) === 2, "a 3D finish's Stepdown is pass spacing")
  assert(of('drilling', 3) === null && of('pocket', 3, 0, 'drill') === null && of('pocket', 3, 0, 'plasma') === null, 'drills and plasma are skipped')
}

async function testThinWallSkinIsNotWide(): Promise<void> {
  // Rough leaves 0.5 mm on a 10 mm wall; the finish takes it off full height.
  const { cuts } = await run([
    item('rough', 'flat_endmill', 3, pass([at(-10, 20, 0), at(70, 20, 0)])),
    item('finish', 'flat_endmill', 3, pass([at(-10, 20.5, 0), at(70, 20.5, 0)], 40)),
  ], [null, limit(2, 3)])
  assert(cuts.length === 0, 'a 0.5 mm skin is thin')
  // The same, going down a slope into the wall: thin along the travel instead.
  const down = await run([
    item('rough', 'flat_endmill', 3, pass([at(-10, 20, 0), at(30, 20, 0)])),
    item('finish', 'flat_endmill', 3, pass([at(-10, 20, 0), at(30.5, 20, 0)])),
  ], [null, limit(2, 3)])
  assert(down.cuts.length === 0, 'a skin met head on is thin')
}

async function testLevelsWithinStepdownAreNotMarked(): Promise<void> {
  const levels = [8, 6, 4, 2].flatMap((z) => pass([at(5, 5, z), at(55, 5, z), at(55, 35, z), at(5, 35, z), at(5, 5, z)], 7))
  const result = await run([item('rough', 'flat_endmill', 3, levels)], [limit(2, 3)])
  assert(result.cuts.length === 0, 'levels at the stepdown are within the limit')
}

async function testLevelsJoinedWithoutARapid(): Promise<void> {
  const ring = (z: number) => [at(5, 5, z), at(55, 5, z), at(55, 35, z), at(5, 35, z), at(5, 5, z)]
  for (const kind of ['plunge', 'cut'] as const) {
    const moves = pass(ring(8))
    moves.push({ kind, from: at(5, 5, 8), to: at(5, 5, 6) }, ...pass(ring(6)).slice(1))
    const result = await run([item('rough', 'flat_endmill', 3, moves)], [limit(2, 3)])
    assert(result.cuts.length === 0, `a level started by a ${kind} straight down is its own pass`)
  }
}

async function testSplittingMovesChangesNothing(): Promise<void> {
  const whole = await run([rough(5), finishLine(1)], [null, limit(2, 3)])
  for (const pieces of [7, 80, 400]) {
    const split = await run([rough(5), finishLine(pieces)], [null, limit(2, 3)])
    const a = whole.cuts[0].cells.length
    const b = split.cuts[0].cells.length
    assert(Math.abs(a - b) <= a * 0.02, `${pieces} pieces mark ${b} cells, not ${a}`)
  }
}

async function testStockIsUnchanged(): Promise<void> {
  const items = [rough(5), finishLine(40)]
  const watched = await run(items, [limit(2, 5), limit(2, 3)])
  const plain = freshGrid()
  replayItemsIntoGrid(plain, items)
  assert(Buffer.from(watched.grid.topZ.buffer).equals(Buffer.from(plain.topZ.buffer)), 'the same heights')
  assert(Buffer.from(watched.grid.edgeCrossings!.buffer).equals(Buffer.from(plain.edgeCrossings!.buffer)), 'the same crossings')
}

await testStepIsMarkedWhereItIs()
await testLowerStepIsNotMarked()
await testMissingRoughMarksTheFinish()
await testCoarseGridSaysSo()
testDepthLimit()
await testThinWallSkinIsNotWide()
await testLevelsWithinStepdownAreNotMarked()
await testLevelsJoinedWithoutARapid()
await testSplittingMovesChangesNothing()
await testStockIsUnchanged()
console.log('heavyCut: ok')
