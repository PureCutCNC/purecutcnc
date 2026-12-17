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
 * Deviation of simulated stock from the combined model (issue #1268).
 *
 * Synthetic grids pin each class and the lateral tolerance/allowance rule;
 * a 60 × 40 × 10 mm block with a 20 × 20 × 4 mm pocket pins the whole
 * comparison: a rough with stock-to-leave reads as intended leftover, the
 * finish's square corners left by a round tool as unintended leftover, an
 * injected over-deep move as a gouge attributed to its operation, the same job
 * cut from a Bottom setup, and rotary work as unverified.
 *
 * Run with: npx tsx src/engine/simulation/modelDeviation.test.ts
 */

import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { BOTTOM_SETUP_ID, projectWithFeatures, withBottomSetup } from '../../test/projectFixtures'
import { newProject, rectProfile, type MachiningSetup, type Operation, type OperationKind, type Project, type SketchFeature, type SketchProfile } from '../../types/project'
import { toolpathInStockFrame } from '../setupFrameProject'
import { setupFrame } from '../setupOrientation'
import type { ToolpathMove } from '../toolpaths/types'
import {
  classifyModelDeviation,
  MODEL_DEVIATION_CLASSES,
  MODEL_DEVIATION_GOUGE,
  MODEL_DEVIATION_INTENDED_LEFTOVER,
  MODEL_DEVIATION_OK,
  MODEL_DEVIATION_UNINTENDED_LEFTOVER,
  cellsSweptByCutter,
  cellsSweptByCutterChunked,
  spreadAllowancesToUncutCells,
  tabIntendedCeilings,
  expectedScallopHeight,
  modelDeviationRegions,
  gougeDepth,
  modelWallReach,
  releaseScrap,
  replayItemsWithRemovalAttribution,
  replayItemsWithRemovalAttributionChunked,
  verifyAgainstModel,
  verifyAgainstModelChunked,
  type ModelCellAllowances,
  type ModelVerificationResult,
} from './modelDeviation'
import { buildModelTargetHeights, profileChordError } from './modelTarget'
import { createSimulationGrid } from './grid'
import { simulateReplayItemsHeightfield } from './replay'
import type { SimulationGrid, SimulationReplayItem } from './types'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

// ── Synthetic grids ─────────────────────────────────────────────────────────

function syntheticGrid(cols: number, rows: number, top: number): SimulationGrid {
  return {
    originX: 0, originY: 0, cellSize: 1, cols, rows, stockBottomZ: 0, stockTopZ: top,
    topZ: new Float32Array(cols * rows).fill(top),
  }
}

function zeroAllowances(count: number): ModelCellAllowances {
  return { radial: new Float32Array(count), axial: new Float32Array(count) }
}

function testSyntheticClasses(): void {
  console.log('Testing each class on a synthetic grid...')
  const grid = syntheticGrid(10, 10, 5)
  const target = new Float32Array(100).fill(5)
  const allowances = zeroAllowances(100)
  const at = (col: number, row: number) => row * 10 + col
  grid.topZ[at(2, 2)] = 3 // 2 below the model
  grid.topZ[at(5, 5)] = 5.2 // inside the tolerance
  grid.topZ[at(7, 7)] = 5.8 // beyond the tolerance, within its axial allowance
  allowances.axial[at(7, 7)] = 0.5
  grid.topZ[at(7, 2)] = 7 // far beyond its allowance
  allowances.axial[at(7, 2)] = 0.5
  grid.topZ[at(2, 7)] = 5.8 // above the model, never cut: allowance 0
  const { cellClasses, deviation } = classifyModelDeviation(grid, target, allowances, 0.5)
  assert(cellClasses[at(2, 2)] === MODEL_DEVIATION_GOUGE, 'a cell 2 below the model is a gouge')
  assert(cellClasses[at(5, 5)] === MODEL_DEVIATION_OK, 'a cell within the tolerance is ok')
  assert(cellClasses[at(7, 7)] === MODEL_DEVIATION_INTENDED_LEFTOVER, 'a cell within its allowance is intended leftover')
  assert(cellClasses[at(7, 2)] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'a cell beyond its allowance is unintended leftover')
  assert(cellClasses[at(2, 7)] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'an uncut cell above tolerance has no allowance')
  assert(cellClasses[at(0, 0)] === MODEL_DEVIATION_OK, 'an exact cell is ok')
  assert(Math.abs(deviation[at(2, 2)] + 2) < 1e-6 && Math.abs(deviation[at(7, 2)] - 2) < 1e-6, 'deviation is simulated minus target')
  assert(MODEL_DEVIATION_CLASSES[MODEL_DEVIATION_GOUGE] === 'gouge', 'codes index the class list')

  const cellOperation = new Int32Array(100).fill(-1)
  cellOperation[at(2, 2)] = 1
  cellOperation[at(7, 7)] = 0
  const regions = modelDeviationRegions(grid, target, { cellClasses, deviation }, cellOperation, ['rough', 'probe'])
  assert(regions.length === 4, `four single-cell regions, got ${regions.length}`)
  const gouge = regions[0]
  assert(gouge.class === 'gouge' && gouge.operationId === 'probe', 'the gouge region comes first and names the cutting operation')
  assert(Math.abs(gouge.maxDeviation - 2) < 1e-6 && gouge.cellCount === 1 && gouge.area === 1, 'gouge size and area')
  assert(gouge.centroid.x === 2.5 && gouge.centroid.y === 2.5, 'centroid at the cell centre')
  assert(gouge.bounds.minX === 2 && gouge.bounds.maxX === 3, 'bounds are the cell extent')
  const intended = regions.find((region) => region.class === 'intendedLeftover')
  assert(intended?.operationId === 'rough', 'an intended leftover names the operation whose allowance applies')
  assert(regions.filter((region) => region.class === 'unintendedLeftover').every((region) => region.operationId === null), 'never-cut leftover has no operation')
}

function testSyntheticWalls(): void {
  console.log('Testing a wall: lateral tolerance and a radial skin...')
  // The model is a 10-high wall over columns 0..4 and a floor at 0 beyond.
  const grid = syntheticGrid(12, 3, 10)
  const target = new Float32Array(36)
  for (let row = 0; row < 3; row += 1) for (let col = 0; col < 5; col += 1) target[row * 12 + col] = 10
  for (let row = 0; row < 3; row += 1) for (let col = 8; col < 12; col += 1) grid.topZ[row * 12 + col] = 0

  // Columns 5..7 stand at full height with no allowance: unintended, and the
  // region runs to the wall — the cell a wall could merely be off by belongs to
  // the leftover beside it (issue #1269).
  let classes = classifyModelDeviation(grid, target, zeroAllowances(36), 1).cellClasses
  assert(classes[12 + 6] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'two cells beside the wall is leftover')
  assert(classes[12 + 5] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'the leftover runs to the wall')
  assert(classes[12 + 9] === MODEL_DEVIATION_OK, 'the floor is ok')

  // A 2.0 radial stock-to-leave makes the skin intended out to 2 + tolerance.
  const allowances = zeroAllowances(36)
  allowances.radial.fill(2)
  classes = classifyModelDeviation(grid, target, allowances, 0.5).cellClasses
  assert(classes[12 + 6] === MODEL_DEVIATION_INTENDED_LEFTOVER, 'a skin 2 from the wall is within a 2 radial allowance')
  assert(classes[12 + 7] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'a skin 3 from the wall is beyond it')

  // A cut one cell into the wall is not a gouge at a 1.0 tolerance; two cells
  // in are, and the gouge runs to the wall.
  const oneIn = syntheticGrid(12, 3, 10)
  for (let row = 0; row < 3; row += 1) for (let col = 4; col < 12; col += 1) oneIn.topZ[row * 12 + col] = 0
  classes = classifyModelDeviation(oneIn, target, zeroAllowances(36), 1).cellClasses
  assert(classes[12 + 4] === MODEL_DEVIATION_OK, 'a wall one cell off is within the lateral tolerance')
  const cut = syntheticGrid(12, 3, 10)
  for (let row = 0; row < 3; row += 1) for (let col = 3; col < 12; col += 1) cut.topZ[row * 12 + col] = 0
  classes = classifyModelDeviation(cut, target, zeroAllowances(36), 1).cellClasses
  assert(classes[12 + 4] === MODEL_DEVIATION_GOUGE, 'a gouge two cells in runs to the wall')
  assert(classes[12 + 3] === MODEL_DEVIATION_GOUGE, 'two cells into the wall is a gouge')
}

// ── A real block, pocket and replay ─────────────────────────────────────────

const POCKET = { minX: 20, minY: 10, maxX: 40, maxY: 30, floor: 6 }

function feature(id: string, operation: SketchFeature['operation'], profile: SketchProfile, zTop: number, zBottom: number, face: 'top' | 'bottom' = 'top'): SketchFeature {
  return {
    id, name: id, kind: 'rect', folderId: null,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    operation, z_top: zTop, z_bottom: zBottom, authoringFace: face, visible: true, locked: false,
  }
}

function operation(project: Project, id: string, kind: OperationKind, radial: number, axial: number): Operation {
  return {
    ...defaultOperationForTarget(project, kind, 'rough', { source: 'features', featureIds: ['pocket'] }, 0),
    id, name: id, stockToLeaveRadial: radial, stockToLeaveAxial: axial,
  }
}

function blockProject(pocketFace: 'top' | 'bottom' = 'top'): Project {
  const base = newProject('Verify', 'mm')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, 60, 40), thickness: 10 }
  const pocketZ = pocketFace === 'top' ? [10, POCKET.floor] : [10 - POCKET.floor, 0]
  const project = projectWithFeatures(base, [
    feature('base', 'add', rectProfile(0, 0, 60, 40), 10, 0, pocketFace),
    feature('pocket', 'subtract', rectProfile(POCKET.minX, POCKET.minY, 20, 20), pocketZ[0], pocketZ[1], pocketFace),
  ])
  return {
    ...project,
    operations: [
      operation(project, 'rough', 'pocket', 0.5, 0.5),
      operation(project, 'finish', 'pocket', 0, 0),
      operation(project, 'deep', 'pocket', 0, 0),
      operation(project, 'turn', 'rotary_rough', 0, 0),
    ],
  }
}

/** A zig-zag over the tool-centre rectangle plus its perimeter loop, at one Z. */
function rasterMoves(minX: number, minY: number, maxX: number, maxY: number, z: number, step: number): ToolpathMove[] {
  const moves: ToolpathMove[] = []
  let at = { x: minX, y: minY, z: 12 }
  const to = (x: number, y: number, kind: ToolpathMove['kind'] = 'cut', toZ = z) => {
    const next = { x, y, z: toZ }
    moves.push({ kind, from: at, to: next })
    at = next
  }
  to(minX, minY, 'plunge')
  let forward = true
  for (let y = minY; ; y = Math.min(maxY, y + step)) {
    to(at.x, y)
    to(forward ? maxX : minX, y)
    forward = !forward
    if (y >= maxY) break
  }
  to(minX, maxY)
  to(minX, minY)
  to(maxX, minY)
  to(maxX, maxY)
  to(minX, maxY)
  return moves
}

function item(operationId: string, toolRadius: number, moves: ToolpathMove[]): SimulationReplayItem {
  return {
    operationId, operationName: operationId, toolRef: null, toolType: 'flat_endmill', toolRadius, vBitAngle: null,
    toolpath: { operationId, moves, warnings: [], bounds: null },
  }
}

/** The rough: a 2 mm radius flat endmill leaving 0.5 mm on walls and floor. */
function roughItem(): SimulationReplayItem {
  const inset = 2 + 0.5
  return item('rough', 2, rasterMoves(POCKET.minX + inset, POCKET.minY + inset, POCKET.maxX - inset, POCKET.maxY - inset, POCKET.floor + 0.5, 1.5))
}

/** The finish: a 4 mm radius flat endmill to size, which cannot reach the square corners. */
function finishItem(): SimulationReplayItem {
  const inset = 4
  return item('finish', 4, rasterMoves(POCKET.minX + inset, POCKET.minY + inset, POCKET.maxX - inset, POCKET.maxY - inset, POCKET.floor, 3))
}

/** A short cut 1.5 mm below the pocket floor in its middle. */
function deepItem(): SimulationReplayItem {
  const z = POCKET.floor - 1.5
  return item('deep', 1, [
    { kind: 'plunge', from: { x: 28, y: 20, z: 12 }, to: { x: 28, y: 20, z } },
    { kind: 'cut', from: { x: 28, y: 20, z }, to: { x: 32, y: 20, z } },
  ])
}

function verified(result: ModelVerificationResult): Extract<ModelVerificationResult, { status: 'verified' }> {
  assert(result.status === 'verified', `expected verified, got ${result.status} (${result.reason ?? ''})`)
  return result
}

function classAt(result: Extract<ModelVerificationResult, { status: 'verified' }>, x: number, y: number): string {
  const { grid } = result
  const col = Math.floor((x - grid.originX) / grid.cellSize)
  const row = Math.floor((y - grid.originY) / grid.cellSize)
  return MODEL_DEVIATION_CLASSES[result.cellClasses[row * grid.cols + col]]
}

async function testTarget(): Promise<void> {
  console.log('Testing the model target is the combined model\'s top surface...')
  const project = blockProject()
  const grid = createSimulationGrid(project, {})
  const target = await buildModelTargetHeights(grid, project)
  assert(target, 'a block with a base add has a model')
  const at = (x: number, y: number) => target[Math.floor(y / grid.cellSize) * grid.cols + Math.floor(x / grid.cellSize)]
  assert(Math.abs(at(30, 20) - POCKET.floor) < 1e-4, `pocket floor at ${POCKET.floor}, got ${at(30, 20)}`)
  assert(Math.abs(at(5, 5) - 10) < 1e-4, `stock top at 10, got ${at(5, 5)}`)
  const empty = newProject('Empty', 'mm')
  assert(await buildModelTargetHeights(createSimulationGrid(empty, {}), empty) === null, 'no model reads null')
}

function testAttributionParity(): void {
  console.log('Testing the attribution replay leaves the batch replay\'s heights...')
  const project = blockProject()
  const items = [roughItem(), finishItem(), deepItem()]
  const batch = simulateReplayItemsHeightfield(project, items, {}).grid
  const grid = createSimulationGrid(project, {})
  const { lastItem } = replayItemsWithRemovalAttribution(grid, items)
  assert(Buffer.from(grid.topZ.buffer).equals(Buffer.from(batch.topZ.buffer)), 'heights equal the batch replay byte for byte')
  assert(grid.edgeCrossings && batch.edgeCrossings && Buffer.from(grid.edgeCrossings).equals(Buffer.from(batch.edgeCrossings)),
    'wall crossings equal the batch replay too: an earlier item\'s walls keep theirs')
  const col = Math.floor(30 / grid.cellSize)
  const row = Math.floor(20 / grid.cellSize)
  assert(lastItem[row * grid.cols + col] === 2, 'the deep move cut the pocket centre last')
  assert(lastItem[0] === -1, 'an uncut corner of the stock has no item')
}

async function testRoughIntendedLeftover(): Promise<void> {
  console.log('Testing a rough with stock-to-leave reads as intended leftover...')
  const project = blockProject()
  const result = verified(await verifyAgainstModel({ project, items: [roughItem(), finishItem()], uptoOperationId: 'rough' }))
  assert(result.operationIds.join() === 'rough', 'only the rough is replayed up to it')
  assert(classAt(result, 30, 20) === 'intendedLeftover', `floor centre: intended, got ${classAt(result, 30, 20)}`)
  assert(classAt(result, POCKET.minX + 0.4, 20) === 'intendedLeftover', `wall skin: intended, got ${classAt(result, POCKET.minX + 0.4, 20)}`)
  assert(classAt(result, 5, 5) === 'ok', 'untouched stock outside the pocket is ok')
  assert(result.summary.gougeCells === 0, 'a rough leaving stock gouges nothing')
  const largest = result.regions.find((region) => region.class === 'intendedLeftover')
  assert(largest?.operationId === 'rough', 'the intended leftover names the rough')
  assert(result.tolerance.lateral >= result.grid.cellSize && result.tolerance.vertical < result.tolerance.lateral, 'the lateral tolerance is at least one cell, the vertical one finer')
}

async function testFinishCornersUnintended(): Promise<void> {
  console.log('Testing a round tool in a square corner leaves unintended leftover...')
  const project = blockProject()
  // The rough and the finish together leave nothing to cut on the floor and walls.
  const both = verified(await verifyAgainstModel({ project, items: [roughItem(), finishItem()] }))
  assert(classAt(both, 30, 20) === 'ok' && both.summary.gougeCells === 0, 'rough then finish: the floor is ok, nothing gouged')
  // The finish alone: its corners are left beyond any allowance. (After the
  // rough, part of each corner is the rough's cut and reads against the rough's
  // allowance — the last operation that removed material.)
  const result = verified(await verifyAgainstModel({ project, items: [finishItem()] }))
  assert(classAt(result, 30, 20) === 'ok', `finished floor: ok, got ${classAt(result, 30, 20)}`)
  assert(classAt(result, POCKET.minX + 0.2, 20) === 'ok', 'finished wall: ok')
  assert(result.summary.gougeCells === 0 && result.summary.intendedLeftoverCells === 0, 'no gouge and no allowance left')
  const corners = result.regions.filter((region) => region.class === 'unintendedLeftover')
  assert(corners.length === 4, `one unintended region per corner, got ${corners.length}`)
  for (const corner of corners) {
    assert(corner.operationId === 'finish', `a corner names the finish, got ${corner.operationId}`)
    const nearX = Math.min(Math.abs(corner.centroid.x - POCKET.minX), Math.abs(corner.centroid.x - POCKET.maxX))
    const nearY = Math.min(Math.abs(corner.centroid.y - POCKET.minY), Math.abs(corner.centroid.y - POCKET.maxY))
    assert(nearX < 2 && nearY < 2, `the region sits in a corner, at (${corner.centroid.x}, ${corner.centroid.y})`)
    assert(corner.maxDeviation > 3, 'the corner stands near full pocket depth')
  }
}

async function testDeepMoveGouges(): Promise<void> {
  console.log('Testing an injected over-deep move is a gouge...')
  const project = blockProject()
  const result = verified(await verifyAgainstModel({ project, items: [roughItem(), finishItem(), deepItem()] }))
  const gouges = result.regions.filter((region) => region.class === 'gouge')
  assert(gouges.length === 1, `one gouge region, got ${gouges.length}`)
  assert(gouges[0].operationId === 'deep', 'the gouge names the deep operation')
  assert(Math.abs(gouges[0].maxDeviation - 1.5) < 1e-3, `1.5 mm deep, got ${gouges[0].maxDeviation}`)
  assert(gouges[0].bounds.minX >= 26.5 && gouges[0].bounds.maxX <= 33.5, 'the gouge spans the move and its cutter')
}

async function testHiddenFeaturesStayInTheModel(): Promise<void> {
  console.log('Testing a hidden feature is still part of the model (issue #1269)...')
  const shown = blockProject()
  const hidden: Project = {
    ...shown,
    features: shown.features.map((entry) => (entry.id === 'pocket' ? { ...entry, visible: false } : entry)),
  }
  const grid = createSimulationGrid(hidden, {})
  const target = await buildModelTargetHeights(grid, hidden)
  assert(target, 'the hidden project still has a model')
  const centre = target[Math.floor(20 / grid.cellSize) * grid.cols + Math.floor(30 / grid.cellSize)]
  assert(Math.abs(centre - POCKET.floor) < 1e-4, `a hidden pocket still lowers the target to its floor, got ${centre}`)
  const result = verified(await verifyAgainstModel({ project: hidden, items: [roughItem(), finishItem()] }))
  assert(result.summary.gougeCells === 0, 'machining a hidden pocket is not a gouge')
}

async function testBottomSetup(): Promise<void> {
  console.log('Testing a Bottom setup verifies in its own frame...')
  const project = withBottomSetup(blockProject('bottom'))
  const setup = project.setups.find((entry) => entry.id === BOTTOM_SETUP_ID) as MachiningSetup
  const frame = setupFrame(setup.orientation, project.stock)
  // The same setup-local job as Top, carried into canonical stock space.
  const canonical = [roughItem(), finishItem()].map((entry) => ({ ...entry, toolpath: toolpathInStockFrame(entry.toolpath, frame) }))
  const bottom = verified(await verifyAgainstModel({ project, items: canonical, setup }))
  assert(classAt(bottom, 30, 20) === 'ok', `bottom floor: ok, got ${classAt(bottom, 30, 20)}`)
  assert(bottom.summary.gougeCells === 0, 'the bottom job gouges nothing from its own face')
  assert(bottom.regions.filter((region) => region.class === 'unintendedLeftover').length === 4, 'its four corners are left')
  // The same canonical moves read from Top cut into the solid top face: the
  // blind Bottom pocket is not reachable there, so the model is solid.
  const top = verified(await verifyAgainstModel({ project, items: canonical }))
  assert(top.summary.gougeCells > 0, 'read from Top, the bottom job gouges the top face')
}

async function testUnverified(): Promise<void> {
  console.log('Testing rotary work and missing inputs are unverified...')
  const project = blockProject()
  const around: Pick<MachiningSetup, 'orientation' | 'kind'> = { kind: 'around', orientation: { axis: 'x', angleDeg: 0 } }
  let result = await verifyAgainstModel({ project, items: [finishItem()], setup: around })
  assert(result.status === 'unverified' && result.reason === 'aroundSetup', 'an Around setup is unverified')
  result = await verifyAgainstModel({ project, items: [item('turn', 2, finishItem().toolpath.moves)] })
  assert(result.status === 'unverified' && result.reason === 'rotaryOperation', 'a rotary operation is unverified')
  const turning: ToolpathMove = { kind: 'cut', from: { x: 30, y: 20, z: 8, a: 0 }, to: { x: 32, y: 20, z: 8, a: 90 } }
  result = await verifyAgainstModel({ project, items: [item('finish', 2, [turning])] })
  assert(result.status === 'unverified' && result.reason === 'rotaryMotion', 'a move turning A while cutting is unverified')
  result = await verifyAgainstModel({ project, items: [finishItem()], uptoOperationId: 'missing' })
  assert(result.status === 'unverified' && result.reason === 'uptoOperationNotFound', 'an unknown selection is unverified')
  const empty = newProject('Empty', 'mm')
  result = await verifyAgainstModel({ project: empty, items: [finishItem()] })
  assert(result.status === 'unverified' && result.reason === 'noModel', 'a project with no model is unverified')
  assert(result.warnings.some((warning) => warning.code === 'unknownOperation' && warning.operationId === 'finish'), 'an unknown operation is a warning')
}

function testScrap(): void {
  console.log('Testing scrap: stock the cuts separate from the part reads ok...')
  // 20×20 stock 10 high, no model outside a 6×6 part at columns/rows 7..12.
  // When routed, a one-cell kerf at 6 and 13 cuts the part out.
  const n = 20
  const sweptOf = (cellOperation: Int32Array) => Uint8Array.from(cellOperation, (op) => (op >= 0 ? 1 : 0))
  const at = (col: number, row: number) => row * n + col
  const inside = (c: number, r: number, lo: number, hi: number) => c >= lo && c <= hi && r >= lo && r <= hi
  const build = (routed: boolean) => {
    const grid = syntheticGrid(n, n, 10)
    const target = new Float32Array(n * n) // no model: the stock bottom
    const cellOperation = new Int32Array(n * n).fill(-1)
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c < n; c += 1) {
        if (inside(c, r, 7, 12)) target[at(c, r)] = 10
        if (routed && inside(c, r, 6, 13) && !inside(c, r, 7, 12)) {
          grid.topZ[at(c, r)] = 0
          cellOperation[at(c, r)] = 0
        }
      }
    }
    return { grid, target, cellOperation }
  }

  // Routed: the outside is scrap.
  let { grid, target, cellOperation } = build(true)
  // A 4×4 through hole at 8..11, routed on its inside edge: a one-cell kerf
  // leaves a 2×2 slug at 9..10.
  for (let r = 8; r <= 11; r += 1) {
    for (let c = 8; c <= 11; c += 1) {
      target[at(c, r)] = 0
      if (inside(c, r, 9, 10)) continue
      grid.topZ[at(c, r)] = 0
      cellOperation[at(c, r)] = 1
    }
  }
  let classification = classifyModelDeviation(grid, target, zeroAllowances(n * n), 0.5)
  assert(classification.cellClasses[at(0, 0)] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'uncut stock outside the part reads above the model')
  let released = releaseScrap(grid, target, classification, cellOperation, sweptOf(cellOperation), 0.5)
  assert(classification.cellClasses[at(0, 0)] === MODEL_DEVIATION_OK, 'stock outside a cut-out is scrap')
  assert(classification.cellClasses[at(9, 9)] === MODEL_DEVIATION_OK, 'the slug of a through hole is scrap')
  assert(released === n * n - 8 * 8 + 4, `scrap counted, got ${released}`)

  // Not routed: the outside still touches the part, so it stays a leftover.
  ;({ grid, target, cellOperation } = build(false))
  classification = classifyModelDeviation(grid, target, zeroAllowances(n * n), 0.5)
  released = releaseScrap(grid, target, classification, cellOperation, sweptOf(cellOperation), 0.5)
  assert(released === 0 && classification.cellClasses[at(0, 0)] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'a forgotten cut-out stays a leftover')

  // An uncleared island on a pocket floor sits on model material: not scrap.
  const pocket = syntheticGrid(10, 10, 10)
  const floor = new Float32Array(100).fill(4)
  const cutBy = new Int32Array(100).fill(0)
  pocket.topZ.fill(4)
  pocket.topZ[at2(5, 5)] = 10
  cutBy[at2(5, 5)] = -1
  classification = classifyModelDeviation(pocket, floor, zeroAllowances(100), 0.5)
  released = releaseScrap(pocket, floor, classification, cutBy, sweptOf(cutBy), 0.5)
  assert(released === 0 && classification.cellClasses[at2(5, 5)] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'an island on the floor stays a leftover')

  function at2(col: number, row: number): number { return row * 10 + col }

  // A kerf on a cell edge lowers no cell centre, but sweeps both cells beside it.
  const thin = syntheticGrid(10, 10, 5)
  const route = (z: number): SimulationReplayItem => ({
    operationId: 'route', operationName: 'route', toolRef: null, toolType: 'flat_endmill', toolRadius: 0.1, vBitAngle: null,
    toolpath: { moves: [{ kind: 'cut', from: { x: 3, y: 1, z }, to: { x: 3, y: 8, z } }] } as unknown as SimulationReplayItem['toolpath'],
  })
  let swept = cellsSweptByCutter(thin, [route(0)])
  assert(swept[at2(2, 4)] === 1 && swept[at2(3, 4)] === 1, 'both cells beside an edge kerf are swept')
  assert(swept[at2(5, 4)] === 0 && swept[at2(3, 9)] === 0, 'cells beyond the cutter are not swept')
  swept = cellsSweptByCutter(thin, [route(6)])
  assert(swept.every((value) => value === 0), 'a move above the stock sweeps nothing')
}

function testSplitToleranceAndScallops(): void {
  console.log('Testing the split tolerance resolves a scallop, and the expected scallop is allowance...')
  // A flat floor at 0 with 0.04 ridges on every other column, cell size 1.
  const grid = syntheticGrid(10, 3, 0)
  for (let row = 0; row < 3; row += 1) for (let col = 1; col < 10; col += 2) grid.topZ[row * 10 + col] = 0.04
  const target = new Float32Array(30)
  const ridge = 10 + 3
  // One tolerance both ways hides the ridge; a fine vertical one finds it.
  let classes = classifyModelDeviation(grid, target, zeroAllowances(30), 1.05).cellClasses
  assert(classes[ridge] === MODEL_DEVIATION_OK, 'a ball tolerance of one cell hides a 0.04 ridge')
  classes = classifyModelDeviation(grid, target, zeroAllowances(30), { lateral: 1.05, vertical: 0.001 }).cellClasses
  assert(classes[ridge] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'a fine vertical tolerance finds the ridge')
  // The expected scallop as axial allowance makes it intended; a taller ridge is not.
  const allowances = zeroAllowances(30)
  allowances.axial.fill(0.04)
  grid.topZ[ridge + 2] = 0.07
  classes = classifyModelDeviation(grid, target, allowances, { lateral: 1.05, vertical: 0.001 }).cellClasses
  assert(classes[ridge] === MODEL_DEVIATION_INTENDED_LEFTOVER, 'a ridge within the expected scallop is intended')
  assert(classes[ridge + 2] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'a ridge beyond it is unintended')

  // A wall a fraction of a cell off is still within the lateral tolerance.
  const wall = syntheticGrid(6, 1, 0)
  const wallTarget = new Float32Array([5, 5, 5, 0, 0, 0])
  wall.topZ.set([5, 5, 5, 5, 0, 0])
  classes = classifyModelDeviation(wall, wallTarget, zeroAllowances(6), { lateral: 1.05, vertical: 0.001 }).cellClasses
  assert(classes[3] === MODEL_DEVIATION_OK, 'a wall one cell off is within the lateral tolerance')

  const ball = { toolType: 'ball_endmill' as const, toolRadius: 0.125 }
  const finish = { kind: 'finish_surface' as const, stepover: 0.5, finishScallopHeight: undefined }
  assert(Math.abs(expectedScallopHeight({ ...finish, finishScallopHeight: 0.04 }, ball) - 0.04) < 1e-12, 'a configured scallop height is expected')
  const implied = 0.125 - Math.sqrt(0.125 * 0.125 - 0.125 * 0.125 / 4)
  assert(Math.abs(expectedScallopHeight(finish, ball) - implied) < 1e-9, 'a ball stepover implies its cusp')
  assert(expectedScallopHeight({ ...finish, kind: 'pocket' }, ball) === 0, 'a pocket expects no scallop')
  assert(expectedScallopHeight(finish, { toolType: 'flat_endmill', toolRadius: 0.125 }) === 0, 'a flat tool expects no scallop')
}

function testSlopeScallops(): void {
  console.log('Testing scallops on a slope are not hidden by the sideways tolerance...')
  // A smooth 26.6° slope (0.5 per cell) with 0.04 ridges on odd columns.
  const cols = 12
  const grid = syntheticGrid(cols, 3, 0)
  const target = new Float32Array(cols * 3)
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      target[row * cols + col] = col * 0.5
      grid.topZ[row * cols + col] = col * 0.5 + (col % 2 === 1 ? 0.04 : 0)
    }
  }
  const tolerance = { lateral: 3, vertical: 0.001 }
  assert(modelWallReach(target, cols, 3, 1, 3).every((value) => value === 0), 'a smooth slope has no wall')
  const ridge = cols + 5
  let classes = classifyModelDeviation(grid, target, zeroAllowances(cols * 3), tolerance).cellClasses
  assert(classes[ridge] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'a ridge on a slope is not matched to the higher model beside it')
  assert(classes[ridge - 1] === MODEL_DEVIATION_OK, 'the valley on the slope is ok')
  const allowances = zeroAllowances(cols * 3)
  allowances.axial.fill(0.04)
  classes = classifyModelDeviation(grid, target, allowances, tolerance).cellClasses
  assert(classes[ridge] === MODEL_DEVIATION_INTENDED_LEFTOVER, 'a ridge within the expected scallop reads intended on a slope')

  // A vertical step makes its neighbourhood a wall, out to the sideways reach.
  const step = new Float32Array(cols)
  for (let col = 6; col < cols; col += 1) step[col] = 10
  const near = modelWallReach(step, cols, 1, 1, 2)
  assert(near[5] === 1 && near[6] === 1 && near[3] === 1 && near[8] === 1, 'cells within two of the step are near the wall')
  assert(near[2] === 0 && near[9] === 0, 'cells beyond the reach are not')
}

function testUncutSkinAllowance(): void {
  console.log('Testing a radial skin the tool never touched takes its operation\'s allowance...')
  // A wall at x = 5 (model 10 up to col 4, floor 0 beyond). The rough left a
  // 2-wide radial skin (cols 5..6 stand at 10, never cut) and cut from col 7.
  const cols = 14
  const grid = syntheticGrid(cols, 1, 10)
  const target = new Float32Array(cols)
  const lastItem = new Int32Array(cols).fill(-1)
  for (let col = 0; col < 5; col += 1) target[col] = 10
  for (let col = 7; col < cols; col += 1) { grid.topZ[col] = 0; lastItem[col] = 0 }
  const allowances = zeroAllowances(cols)
  for (let col = 7; col < cols; col += 1) allowances.radial[col] = 2
  let classes = classifyModelDeviation(grid, target, allowances, { lateral: 1, vertical: 0.01 }).cellClasses
  assert(classes[6] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'without spreading, the uncut skin has no allowance')
  spreadAllowancesToUncutCells(grid, allowances, lastItem, [2], [0], 1)
  assert(allowances.radial[5] === 2 && allowances.radial[6] === 2, 'the uncut skin beside the cut takes its radial allowance')
  assert(allowances.radial[0] === 0, 'stock beyond the allowance and the tolerance takes none')
  classes = classifyModelDeviation(grid, target, allowances, { lateral: 1, vertical: 0.01 }).cellClasses
  assert(classes[5] !== MODEL_DEVIATION_UNINTENDED_LEFTOVER && classes[6] === MODEL_DEVIATION_INTENDED_LEFTOVER, 'the skin reads intended')

  // Into a sharp corner a round tool stays its radius away: skin cells there are
  // further from the cut than the allowance alone, within it plus the tool radius.
  const corner = { radial: new Float32Array(cols), axial: new Float32Array(cols) }
  const farCut = new Int32Array(cols).fill(-1)
  for (let col = 11; col < cols; col += 1) farCut[col] = 0
  spreadAllowancesToUncutCells(grid, corner, farCut, [2], [0], 1)
  const skinRadial = (cell: number): number => corner.radial[cell]
  assert(skinRadial(6) === 0, 'without the tool radius, a skin cell five from the cut takes nothing')
  spreadAllowancesToUncutCells(grid, corner, farCut, [2], [0], 1, [3])
  assert(skinRadial(6) === 2 && skinRadial(4) === 0, 'with a radius-3 tool it takes the allowance, out to radius + allowance + tolerance')
}

function testChordError(): void {
  console.log('Testing the lateral tessellation comes from the model\'s own curves...')
  assert(profileChordError(rectProfile(0, 0, 100, 50)) === 0, 'straight lines add no chord error')
  const circle = { start: { x: 10, y: 0 }, segments: [{ type: 'circle' as const, center: { x: 0, y: 0 }, to: { x: 10, y: 0 }, clockwise: false }], closed: true }
  const expected = 10 * (1 - Math.cos(Math.PI / 36))
  assert(Math.abs(profileChordError(circle) - expected) < 1e-9, `a radius-10 circle at 10° steps, got ${profileChordError(circle)}`)
}

function testTabsAreIntended(): void {
  console.log('Testing material a tab leaves reads intended, above it unintended...')
  // A route through to the bottom (model none there) with a tab 3 high over cols 4..5.
  const cols = 10
  const grid = syntheticGrid(cols, 1, 10)
  const target = new Float32Array(cols)
  grid.topZ.fill(0)
  grid.topZ[4] = 3
  grid.topZ[5] = 3
  grid.topZ[8] = 3 // outside the tab: the same height is a leftover
  const ceilings = tabIntendedCeilings(grid, [{ x: 4, y: 0, w: 2, h: 1, z_top: 3 }])
  assert(ceilings && ceilings[4] === 3 && ceilings[5] === 3 && ceilings[3] === Number.NEGATIVE_INFINITY, 'the tab covers its footprint\'s cell centres only')
  let classes = classifyModelDeviation(grid, target, zeroAllowances(cols), 0.1, ceilings!).cellClasses
  assert(classes[4] === MODEL_DEVIATION_INTENDED_LEFTOVER && classes[5] === MODEL_DEVIATION_INTENDED_LEFTOVER, 'the tab is intended')
  assert(classes[8] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'the same material outside a tab is not')
  grid.topZ[4] = 5
  classes = classifyModelDeviation(grid, target, zeroAllowances(cols), 0.1, ceilings!).cellClasses
  assert(classes[4] === MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'material above the tab\'s top is not')
  assert(tabIntendedCeilings(grid, []) === null, 'no tabs, no ceilings')
  const grown = tabIntendedCeilings(grid, [{ x: 4, y: 0, w: 2, h: 1, z_top: 3 }], 1)
  assert(grown && grown[3] === 3 && grown[6] === 3 && grown[2] === Number.NEGATIVE_INFINITY, 'the footprint grows by the route\'s tool radius')
}
function testTerraceGrazesSlope(): void {
  console.log('Testing a terrace cut into a gentle slope is a gouge, whatever wall the cut has beside it...')
  // A 26.6° slope, 0.2 above the cell grid's levels, cut by a flat terrace at
  // 2.3 that runs one column (col 5) past where the model rises above it. The
  // terrace's own step at col 6-7 is a wall of the cut, not of the model: at
  // col 5's centre the cut is 0.4 below the model, which is material removed
  // (issue #1307), and the verdict must not depend on the step beside it.
  const cols = 10
  const grid = syntheticGrid(cols, 1, 10)
  const target = new Float32Array(cols)
  for (let col = 0; col < cols; col += 1) {
    target[col] = col * 0.5 + 0.2
    grid.topZ[col] = col <= 6 ? 2.3 : 10
  }
  const tolerance = { lateral: 1, vertical: 0.001 }
  const beside = classifyModelDeviation(grid, target, zeroAllowances(cols), tolerance).cellClasses
  assert(beside[5] === MODEL_DEVIATION_GOUGE, 'a cut into the slope beside the terrace\'s step is a gouge')
  // The same cut with the terrace's step gone (the rest of the slope finished
  // to the model) reads the same.
  const finished = syntheticGrid(cols, 1, 10)
  for (let col = 0; col < cols; col += 1) finished.topZ[col] = col <= 6 ? 2.3 : target[col]
  const alone = classifyModelDeviation(finished, target, zeroAllowances(cols), tolerance).cellClasses
  assert(alone[5] === MODEL_DEVIATION_GOUGE && alone[6] === MODEL_DEVIATION_GOUGE, 'and the same with no step beside it')

  // Beside a wall of the model, the cut a cell off is that wall, a little off.
  const step = new Float32Array(cols)
  const cut = syntheticGrid(cols, 1, 10)
  for (let col = 0; col < cols; col += 1) {
    step[col] = col >= 5 ? 6 : 2
    cut.topZ[col] = col >= 6 ? 6 : 2
  }
  const wall = classifyModelDeviation(cut, step, zeroAllowances(cols), tolerance).cellClasses
  assert(wall[5] !== MODEL_DEVIATION_GOUGE, 'a model wall cut a cell off is excused')
}

function testWallGougeDepth(): void {
  console.log('Testing a nick in a steep wall is sized by how far it goes in, not by the wall height...')
  // A 10-tall wall at col 5 (cell 1); the cut runs two columns into it, down to the floor.
  const cols = 12
  const grid = syntheticGrid(cols, 1, 10)
  const target = new Float32Array(cols)
  for (let col = 0; col < cols; col += 1) {
    target[col] = col >= 5 ? 10 : 0
    grid.topZ[col] = col <= 6 ? 0 : 10
  }
  const classification = classifyModelDeviation(grid, target, zeroAllowances(cols), { lateral: 0.5, vertical: 0.001 })
  const regions = modelDeviationRegions(grid, target, classification, new Int32Array(cols).fill(0), ['op'])
  const gouge = regions.find((region) => region.class === 'gouge')
  assert(gouge && gouge.cellCount === 2, 'the two cells cut into the wall are one gouge')
  assert(Math.abs(gouge.maxDeviation - 2) < 1e-9, `the nick is two cells into the wall, not the wall's 10 (got ${gouge.maxDeviation})`)
  assert(gouge.maxDeviationAt.x === 6.5, 'the deepest point is the cell furthest into the wall')
  // A gouge in a floor, with no lower model nearby, keeps its vertical depth.
  const floor = syntheticGrid(3, 1, 0)
  floor.topZ[1] = -2
  assert(Math.abs(gougeDepth(new Float32Array(3), floor.topZ, 3, 1, 1, 1, 0) - 2) < 1e-9, 'a floor gouge is its depth below the floor')
}

function testNearbyRegionsGroup(): void {
  console.log('Testing fragments of one feature within the tool radius are one finding...')
  // One row: unintended fragments (3) at cols 2, 4 and 6 with intended cells (2)
  // between them, the way a scallop's peaks stand between its valleys, then a
  // fragment at col 14 well beyond the reach.
  const cols = 18
  const grid = syntheticGrid(cols, 1, 0)
  const classes = new Uint8Array(cols)
  for (const col of [2, 4, 6, 14]) classes[col] = MODEL_DEVIATION_UNINTENDED_LEFTOVER
  for (const col of [3, 5]) classes[col] = MODEL_DEVIATION_INTENDED_LEFTOVER
  const deviation = new Float32Array(cols).fill(0)
  deviation[4] = 0.5
  const classification = { cellClasses: classes, deviation }
  const target = new Float32Array(cols)
  const cut = new Int32Array(cols).fill(0)
  const unintended = (regions: ReturnType<typeof modelDeviationRegions>) => regions.filter((region) => region.class === 'unintendedLeftover')

  assert(unintended(modelDeviationRegions(grid, target, classification, cut, ['finish'])).length === 4, 'ungrouped, each fragment stands alone')
  const grouped = unintended(modelDeviationRegions(grid, target, classification, cut, ['finish'], () => 4))
  assert(grouped.length === 2, `fragments within reach join through the intended cells between them (got ${grouped.length})`)
  const feature = grouped.find((region) => region.cellCount === 3)
  assert(feature && feature.bounds.minX === 2 && feature.bounds.maxX === 7 && Math.abs(feature.maxDeviation - 0.5) < 1e-9, 'the joined finding spans its fragments and keeps the deepest')
  assert(Math.abs(feature.area - 3) < 1e-9 && Math.abs(feature.centroid.x - 4.5) < 1e-9, 'its area sums and its centroid weighs the cells')
  assert(feature.zRange.min === 0 && feature.zRange.max === 0, 'its height range spans its fragments\' cut and model')

  // Another operation's fragment beside them is not joined.
  const otherCut = new Int32Array(cols).fill(0)
  otherCut[6] = 1
  const split = unintended(modelDeviationRegions(grid, target, classification, otherCut, ['finish', 'rough'], () => 4))
  assert(split.length === 3, `a fragment another operation left stays its own (got ${split.length})`)
}

function testSlopedSurfacePassLeavesNoPhantomLeftover(): void {
  console.log('Testing Verify on a 45° sloped surface pass leaves no phantom leftover (issue #1374)...')
  // A 45° sloped target plane z(x) = 2 + 1.0 * (x - 8) across x ∈ [10, 26],
  // sampled on a 40×20 grid at 0.5 mm cells.
  const cols = 80
  const rows = 40
  const cellSize = 0.5
  const target = new Float32Array(cols * rows)
  const planeZ = (x: number): number => Math.max(0, Math.min(25, 2 + (x - 8)))
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      target[row * cols + col] = planeZ((col + 0.5) * cellSize)
    }
  }

  // 1) Ball-nose finish passes tangent to the 45° plane: the sphere centre sits
  //    normal to the plane at distance R, so tipZ(x) = planeZ(x) + R*(sqrt(2) - 1).
  //    With single-pose t_xy replay this left 0.414*R (~1.24 mm) of phantom stock.
  const ballR = 3
  const ballTipOffset = ballR * (Math.SQRT2 - 1)
  const ballMoves: ToolpathMove[] = []
  for (let y = 1; y <= 19; y += 0.5) {
    ballMoves.push({
      kind: 'cut',
      from: { x: 4, y, z: 2 + (4 - 8) + ballTipOffset },
      to: { x: 34, y, z: 2 + (34 - 8) + ballTipOffset },
    })
  }
  const ballGrid: SimulationGrid = {
    originX: 0, originY: 0, cellSize, cols, rows, stockBottomZ: 0, stockTopZ: 25,
    topZ: new Float32Array(cols * rows).fill(25),
  }
  const ballItem: SimulationReplayItem = {
    operationId: 'ball-slope', operationName: 'ball-slope', toolRef: null, toolType: 'ball_endmill',
    toolRadius: ballR, vBitAngle: null,
    toolpath: { operationId: 'ball-slope', moves: ballMoves, warnings: [], bounds: null },
  }
  replayItemsWithRemovalAttribution(ballGrid, [ballItem])
  const ballClass = classifyModelDeviation(ballGrid, target, zeroAllowances(cols * rows), { lateral: cellSize, vertical: 0.05 })
  for (let row = 10; row < 30; row += 1) {
    for (let col = 26; col < 52; col += 1) {
      const idx = row * cols + col
      assert(
        ballClass.cellClasses[idx] === MODEL_DEVIATION_OK,
        `ball 45° slope cell (${col},${row}) expected ok, got ${MODEL_DEVIATION_CLASSES[ballClass.cellClasses[idx]]} (dev=${ballClass.deviation[idx].toFixed(4)})`,
      )
    }
  }

  // 2) Flat endmill ramping down at 45° whose leading edge grazes the 45° plane:
  //    tipZ(x) = planeZ(x) + R (since the leading rim at x + R sits at tipZ(x)).
  //    With single-pose t_xy replay this left 1.0*R (2.0 mm) of phantom stock.
  const flatR = 2
  const flatMoves: ToolpathMove[] = []
  for (let y = 1; y <= 19; y += 0.25) {
    flatMoves.push({
      kind: 'cut',
      from: { x: 34, y, z: 2 + (34 - 8) + flatR },
      to: { x: 4, y, z: 2 + (4 - 8) + flatR },
    })
  }
  const flatGrid: SimulationGrid = {
    originX: 0, originY: 0, cellSize, cols, rows, stockBottomZ: 0, stockTopZ: 25,
    topZ: new Float32Array(cols * rows).fill(25),
  }
  const flatItem: SimulationReplayItem = {
    operationId: 'flat-slope', operationName: 'flat-slope', toolRef: null, toolType: 'flat_endmill',
    toolRadius: flatR, vBitAngle: null,
    toolpath: { operationId: 'flat-slope', moves: flatMoves, warnings: [], bounds: null },
  }
  replayItemsWithRemovalAttribution(flatGrid, [flatItem])
  const flatClass = classifyModelDeviation(flatGrid, target, zeroAllowances(cols * rows), { lateral: cellSize, vertical: 0.05 })
  for (let row = 12; row < 28; row += 1) {
    for (let col = 26; col < 52; col += 1) {
      const idx = row * cols + col
      assert(
        flatClass.cellClasses[idx] === MODEL_DEVIATION_OK,
        `flat 45° ramp cell (${col},${row}) expected ok, got ${MODEL_DEVIATION_CLASSES[flatClass.cellClasses[idx]]} (dev=${flatClass.deviation[idx].toFixed(4)})`,
      )
    }
  }
}

async function testCancellationWithYieldStub(): Promise<void> {
  console.log('Testing verifyAgainstModel cancels mid-comparison when yieldNow aborts on its k-th call...')
  const project = blockProject()
  // Enough moves to exercise multiple mid-replay yields as well as rasterization/classification yields.
  const denseMoves = rasterMoves(POCKET.minX + 2, POCKET.minY + 2, POCKET.maxX - 2, POCKET.maxY - 2, POCKET.floor, 0.02)
  assert(denseMoves.length > 1100, `expected > 1100 moves for multi-slice replay, got ${denseMoves.length}`)
  const dense = item('finish', 2, denseMoves)

  let totalYields = 0
  const baselineRaw = await verifyAgainstModelChunked(
    { project, items: [roughItem(), dense], detailCells: 240 },
    { yieldNow: async () => { totalYields += 1 } },
  )
  assert(baselineRaw !== null, 'expected uncancelled verification result')
  const baseline = verified(baselineRaw)
  assert(totalYields >= 5, `expected multiple comparison yields, got ${totalYields}`)

  for (const abortAtCall of [1, 2, 4, Math.max(5, Math.floor(totalYields / 2))]) {
    const controller = new AbortController()
    let calls = 0
    const cancelled = await verifyAgainstModelChunked(
      { project, items: [roughItem(), dense], detailCells: 240 },
      {
        signal: controller.signal,
        yieldNow: async () => {
          calls += 1
          if (calls === abortAtCall) controller.abort()
        },
      },
    )
    assert(cancelled === null, `aborting on yield #${abortAtCall} must return null`)
    assert(calls === abortAtCall, `aborting on yield #${abortAtCall} must stop immediately, ran ${calls} yields`)
  }

  // Also verify already-aborted signals resolve null before any early unverified branch.
  const preAbortedAround = new AbortController()
  preAbortedAround.abort()
  assert(
    await verifyAgainstModelChunked(
      { project, items: [roughItem()], setup: { kind: 'around', orientation: { axis: 'x', angleDeg: 0 } } },
      { signal: preAbortedAround.signal },
    ) === null,
    'already-aborted signal must return null even for around setup early return',
  )
  assert(
    await verifyAgainstModelChunked(
      { project, items: [roughItem()], uptoOperationId: 'missing-operation-id' },
      { signal: preAbortedAround.signal },
    ) === null,
    'already-aborted signal must return null even when uptoOperationId is missing',
  )

  // Cancelling inside the per-item attribution scan (onItemComplete) must yield & abort cleanly on large grids (single item, single move).
  const largeGrid = createSimulationGrid(project, { targetLongAxisCells: 900 })
  const attrController = new AbortController()
  let attrYieldCalls = 0
  const oneCutItem = roughItem()
  oneCutItem.toolpath = {
    ...oneCutItem.toolpath,
    moves: [oneCutItem.toolpath.moves[0]!],
  }
  const attrAbortedResult = await replayItemsWithRemovalAttributionChunked(
    largeGrid,
    [oneCutItem],
    {
      signal: attrController.signal,
      yieldNow: async () => {
        attrYieldCalls += 1
        // Yield #1 is initial paint yield in replayItemsIntoGridChunked; yield #2 happens inside onItemComplete attribution scan.
        if (attrYieldCalls === 2) attrController.abort()
      },
    },
  )
  assert(attrAbortedResult === null && attrYieldCalls === 2, `attribution scan must yield and abort cleanly (yieldCalls=${attrYieldCalls})`)

  // Cancelling mid-way through a single huge-radius move's swept-cell bounding box traversal must yield and abort cleanly.
  const hugeSweptGrid = createSimulationGrid(project, { targetLongAxisCells: 920 })
  const bigSweptItem = item('finish', 60, [{ kind: 'cut', from: { x: 5, y: 5, z: 6 }, to: { x: 55, y: 35, z: 6 } }])
  const syncSwept = cellsSweptByCutter(hugeSweptGrid, [bigSweptItem])
  let sweptCompleteYields = 0
  const chunkSwept = await cellsSweptByCutterChunked(
    hugeSweptGrid,
    [bigSweptItem],
    { yieldNow: async () => { sweptCompleteYields += 1 } },
  )
  assert(chunkSwept !== null && sweptCompleteYields >= 1, `single huge move must yield at least once in swept traversal (yields=${sweptCompleteYields})`)
  assert(Buffer.from(chunkSwept).equals(Buffer.from(syncSwept)), 'chunked swept-cell mask must match sync cellsSweptByCutter byte-for-byte')

  const sweepAbortController = new AbortController()
  let sweepAbortCalls = 0
  const sweepCancelled = await cellsSweptByCutterChunked(
    hugeSweptGrid,
    [bigSweptItem],
    {
      signal: sweepAbortController.signal,
      yieldNow: async () => {
        sweepAbortCalls += 1
        if (sweepAbortCalls === 1) sweepAbortController.abort()
      },
    },
  )
  assert(sweepCancelled === null && sweepAbortCalls === 1, 'single huge move must return null immediately when aborted mid-swept traversal')

  // Also test cancelling on initial yield and mid-replay across > VERIFY_MOVES_PER_YIELD (16,384) moves
  // so multi-slice yielding is deterministic even on fast hosts where < 16 ms elapses.
  const multiSliceMoves = rasterMoves(29.5, 12, 30.5, 28, POCKET.floor, 0.0018)
  assert(multiSliceMoves.length > 16_384, `expected > 16,384 moves to cross two move slices cleanly, got ${multiSliceMoves.length}`)
  const multiSliceItem = item('finish', 1, multiSliceMoves)

  const firstYieldController = new AbortController()
  let firstYieldCalls = 0
  const stoppedAtFirstYield = await replayItemsWithRemovalAttributionChunked(
    createSimulationGrid(project, {}),
    [roughItem(), multiSliceItem],
    {
      signal: firstYieldController.signal,
      yieldNow: async () => {
        firstYieldCalls += 1
        if (firstYieldCalls === 1) firstYieldController.abort()
      },
    },
  )
  assert(stoppedAtFirstYield === null && firstYieldCalls === 1, 'attribution replay stops cleanly when aborted on first yield')

  const replayGrid = createSimulationGrid(project, {})
  const replayController = new AbortController()
  let replayYields = 0
  const cancelledReplay = await replayItemsWithRemovalAttributionChunked(
    replayGrid,
    [roughItem(), multiSliceItem],
    {
      signal: replayController.signal,
      yieldNow: async () => {
        replayYields += 1
        if (replayYields === 2) replayController.abort()
      },
    },
  )
  assert(cancelledReplay === null && replayYields === 2, 'attribution replay stops mid-replay when aborted')

  // Verify chunked attribution matches synchronous attribution byte-for-byte across multiple move slices.
  const syncGrid = createSimulationGrid(project, {})
  const syncAttr = replayItemsWithRemovalAttribution(syncGrid, [roughItem(), multiSliceItem])
  const chunkGrid = createSimulationGrid(project, {})
  let chunkYields = 0
  const chunkAttr = await replayItemsWithRemovalAttributionChunked(
    chunkGrid,
    [roughItem(), multiSliceItem],
    { yieldNow: async () => { chunkYields += 1 } },
  )
  assert(chunkAttr !== null && chunkYields >= 2, 'chunked attribution yields across slices and completes')
  assert(Buffer.from(chunkGrid.topZ.buffer).equals(Buffer.from(syncGrid.topZ.buffer)), 'chunked topZ matches sync byte-for-byte')
  assert(Buffer.from(chunkAttr.lastItem.buffer).equals(Buffer.from(syncAttr.lastItem.buffer)), 'chunked lastItem matches sync byte-for-byte')
  assert(chunkGrid.edgeCrossings && syncGrid.edgeCrossings
    && Buffer.from(chunkGrid.edgeCrossings).equals(Buffer.from(syncGrid.edgeCrossings)), 'chunked edgeCrossings match sync byte-for-byte')
  assert(chunkAttr.processedMoveCount === syncAttr.processedMoveCount, 'chunked processedMoveCount matches sync')

  // And verify macrotask-yielding verifyAgainstModel matches the stubbed run identically.
  const macrotaskResult = verified(await verifyAgainstModel({ project, items: [roughItem(), dense], detailCells: 240 }))
  assert(Buffer.from(macrotaskResult.cellClasses).equals(Buffer.from(baseline.cellClasses)), 'macrotask cellClasses match')
  assert(Buffer.from(macrotaskResult.deviation.buffer).equals(Buffer.from(baseline.deviation.buffer)), 'macrotask deviation matches')
  assert(JSON.stringify(macrotaskResult.regions) === JSON.stringify(baseline.regions), 'macrotask regions match')
}

async function main(): Promise<void> {
  testSyntheticClasses()
  testSyntheticWalls()
  testScrap()
  testSplitToleranceAndScallops()
  testSlopeScallops()
  testTerraceGrazesSlope()
  testWallGougeDepth()
  testNearbyRegionsGroup()
  testSlopedSurfacePassLeavesNoPhantomLeftover()
  testUncutSkinAllowance()
  testChordError()
  testTabsAreIntended()
  await testTarget()
  testAttributionParity()
  await testRoughIntendedLeftover()
  await testFinishCornersUnintended()
  await testDeepMoveGouges()
  await testHiddenFeaturesStayInTheModel()
  await testBottomSetup()
  await testUnverified()
  await testCancellationWithYieldStub()
  console.log('modelDeviation tests passed')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
