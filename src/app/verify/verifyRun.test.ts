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
 * One Verify run end to end (issue #1269), on a 60 × 40 × 10 mm block with a
 * 20 × 20 × 4 mm pocket cut by a 4 mm flat endmill: the exported items are
 * the posted program read back, every comparison reports every covered
 * operation, an operation without a path is listed unverified (and its cells
 * marked), an exported comparison without a machine is refused, and a
 * cancelled run resolves null.
 *
 * Run with: npx tsx src/app/verify/verifyRun.test.ts
 */

import { readFileSync } from 'node:fs'
import { BUNDLED_DEFINITIONS } from '../../engine/gcode/definitions'
import { verifyExportedOperation } from '../../engine/gcode/exportParity'
import { exportOperationMotion } from '../../engine/gcode/exportedMotion'
import { validateMachineDefinition, type MachineDefinition } from '../../engine/gcode/types'
import { getManifoldModule } from '../../engine/csg'
import { createSimulationGrid } from '../../engine/simulation/grid'
import {
  classifyModelDeviation,
  defaultModelVerticalTolerance,
  MODEL_DEVIATION_GOUGE,
  MODEL_DEVIATION_OK,
  MODEL_DEVIATION_UNINTENDED_LEFTOVER,
  cellsSweptByCutter,
  expectedScallopHeight,
  modelDeviationRegions,
  modelDeviationToleranceFloor,
  modelVerificationGridOptions,
  releaseScrap,
  replayItemsWithRemovalAttribution,
  spreadAllowancesToUncutCells,
  tabIntendedCeilings,
  type ModelCellAllowances,
  type ModelDeviationRegion,
} from '../../engine/simulation/modelDeviation'
import { rasterModelTargetHeights, modelSetupView } from '../../engine/simulation/modelTarget'
import { applyFlatBottomModelTarget } from '../../engine/simulation/flatBottomModelTarget'
import { translatePathZ } from '../../engine/toolpaths/bandFrame'
import { toolpathInSetupFrame } from '../../engine/setupFrameProject'
import { computeOperationToolpath } from '../../engine/toolpaths/generateOperation'
import { flatBottomVerificationProject } from '../../test/flatBottomVerificationFixture'
import type { ToolpathMove, ToolpathResult } from '../../engine/toolpaths/types'
import { activeSetup } from '../../store/helpers/activeFace'
import { normalizeProject, type ProjectFormatInput } from '../../store/helpers/projectFormat'
import { syncProjectSetups } from '../../store/helpers/setups'
import { BOTTOM_SETUP_ID, projectWithFeatures, withBottomSetup } from '../../test/projectFixtures'
import { defaultTool, newProject, rectProfile, type Operation, type Project, type SketchFeature } from '../../types/project'
import { setupOperations } from '../simulationSetup'
import { activeVerifyCellCodes, exportedReplayItem, internalReplayItem, isAdviceFindingKind, isDeviationFindingKind, modelFindings, motionReasons, runVerification, VERIFY_CELL_TIP_RUBBING, VERIFY_CELL_UNVERIFIED, type VerifyRunResult } from './verifyRun'
import { VERIFY_CELL_HEAVY_CUT } from './verifyHeavyCut'
import { verifyOperations, type VerifyComparison, type VerifyRequest } from './verifyRequest'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const POCKET = { minX: 20, minY: 10, maxX: 40, maxY: 30, floor: 6 }

function feature(id: string, operation: SketchFeature['operation'], minX: number, minY: number, w: number, h: number, zBottom: number): SketchFeature {
  return {
    id, name: id, kind: 'rect', folderId: null,
    sketch: { profile: rectProfile(minX, minY, w, h), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    operation, z_top: 10, z_bottom: zBottom, authoringFace: 'top', visible: true, locked: false,
  }
}

function op(id: string): Operation {
  return {
    id, name: `Op ${id}`, kind: 'pocket', pass: 'rough', enabled: true, showToolpath: true, debugToolpath: false,
    target: { source: 'features', featureIds: ['pocket'] }, toolRef: 't1', stepdown: 2, stepover: 0.4,
    feed: 600, plungeFeed: 180, rpm: 12000, pocketPattern: 'offset', pocketAngle: 0,
    stockToLeaveRadial: 0, stockToLeaveAxial: 0, finishWalls: false, finishFloor: false, carveDepth: 0, maxCarveDepth: 0,
  }
}

function project(): Project {
  const base = newProject('Verify run', 'mm')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, 60, 40), thickness: 10 }
  base.origin = { name: 'Origin', x: 0, y: 40, z: 10, visible: true }
  base.tools = [{ ...defaultTool('mm', 1), id: 't1', diameter: 4 }]
  const withFeatures = projectWithFeatures(base, [
    feature('base', 'add', 0, 0, 60, 40, 0),
    feature('pocket', 'subtract', POCKET.minX, POCKET.minY, 20, 20, POCKET.floor),
  ])
  const setupId = withFeatures.activeSetupId
  return syncProjectSetups({ ...withFeatures, operations: [{ ...op('clear'), setupId }, { ...op('missing'), setupId }] })
}

/** A raster that clears the pocket floor to size with a 2 mm radius tool. */
function clearPath(): ToolpathResult {
  const inset = 2
  const z = POCKET.floor
  const moves: ToolpathMove[] = []
  let at = { x: POCKET.minX + inset, y: POCKET.minY + inset, z: 12 }
  const to = (x: number, y: number, kind: ToolpathMove['kind'] = 'cut', toZ = z) => {
    const next = { x, y, z: toZ }
    moves.push({ kind, from: at, to: next })
    at = next
  }
  // A real path starts with a rapid to its first point; the program does too.
  moves.push({ kind: 'rapid', from: { x: 0, y: 0, z: 12 }, to: at })
  to(at.x, at.y, 'plunge')
  let forward = true
  for (let y = POCKET.minY + inset; y <= POCKET.maxY - inset + 1e-9; y += 1.5) {
    to(at.x, Math.min(y, POCKET.maxY - inset))
    to(forward ? POCKET.maxX - inset : POCKET.minX + inset, at.y)
    forward = !forward
  }
  to(POCKET.minX + inset, POCKET.maxY - inset)
  to(POCKET.minX + inset, POCKET.minY + inset)
  to(POCKET.maxX - inset, POCKET.minY + inset)
  to(POCKET.maxX - inset, POCKET.maxY - inset)
  to(POCKET.minX + inset, POCKET.maxY - inset)
  to(at.x, at.y, 'rapid', 12)
  return { operationId: 'clear', moves, warnings: [], bounds: null }
}

function grbl(): MachineDefinition {
  const found = BUNDLED_DEFINITIONS.find((definition) => definition.id === 'grbl')
  assert(found, 'the bundled GRBL definition')
  return validateMachineDefinition(structuredClone(found))
}

async function run(p: Project, comparison: VerifyComparison, definition: MachineDefinition | null = grbl(), signal?: AbortSignal): Promise<VerifyRunResult | null> {
  const setup = activeSetup(p)
  const request: VerifyRequest = { project: p, setupId: setup.id, comparison, uptoOperationId: 'missing', detailCells: 240 }
  return runVerification({
    request, setup, operations: p.operations, toolpaths: new Map([['clear', clearPath()]]), definition,
  }, { signal, yieldNow: () => Promise.resolve() })
}

function testExportedItems(): void {
  console.log('Testing an exported item cuts the program read back...')
  const p = project()
  const internal = internalReplayItem(p, p.operations[0], clearPath())
  assert(internal && internal.toolRadius === 2 && internal.toolType === 'flat_endmill', 'the internal item carries the operation\'s tool')
  const motion = exportOperationMotion({ project: p, operation: p.operations[0], toolpath: clearPath(), definition: grbl() })
  assert(motion.status === 'verified', `the GRBL program reads back, got ${motion.status}`)
  const exported = exportedReplayItem(internal, motion)
  assert(exported.toolpath.moves === motion.moves && exported.toolRadius === 2, 'the exported item replays the read-back moves with the same tool')
  assert(internalReplayItem(p, { ...p.operations[0], toolRef: 'none' }, clearPath()) === null, 'no tool, no item')
  assert(motionReasons([
    { code: 'machineCoordinateRetract', severity: 'info', count: 1 },
    { code: 'unsupportedCommand', severity: 'unsupported', count: 2, line: 7, command: 'G91' },
  ]).map((reason) => `${reason.code}:${reason.line}:${reason.command}`).join() === 'unsupportedCommand:7:G91', 'only reasons that change the status are listed')
}

function testModelFindings(): void {
  console.log('Testing model findings drop tiny regions and collapse intended leftover per operation...')
  const region = (kind: ModelDeviationRegion['class'], cellCount: number, operationId: string | null, max: number, x: number): ModelDeviationRegion => ({
    class: kind, cellCount, area: cellCount, operationId, maxDeviation: max,
    bounds: { minX: x, minY: 0, maxX: x + 1, maxY: 1 }, centroid: { x: x + 0.5, y: 0.5 },
    maxDeviationAt: { x: x + 0.5, y: 0.5, simulatedZ: max, targetZ: 0 },
    zRange: { min: 0, max },
  })
  const findings = modelFindings([
    region('gouge', 5, 'finish', 0.2, 0),
    region('unintendedLeftover', 2, 'finish', 0.6, 10),
    region('unintendedLeftover', 4, null, 0.6, 20),
    region('intendedLeftover', 10, 'finish', 0.03, 30),
    region('intendedLeftover', 6, 'finish', 0.04, 40),
    region('intendedLeftover', 8, 'rough', 0.5, 50),
  ])
  assert(findings.length === 4, `gouge, one leftover and two intended groups, got ${findings.length}`)
  assert(!findings.some((finding) => finding.at.x === 10.5), 'a two-cell region is not listed')
  const finish = findings.find((finding) => finding.kind === 'intendedLeftover' && finding.operationId === 'finish')
  assert(finish && finish.area === 16 && finish.size === 0.04 && finish.at.x === 40.5, 'intended leftover is one finding per operation: total area, worst height')
  assert(finish.bounds.minX === 30 && finish.bounds.maxX === 41, 'its bounds span the merged regions')
}

async function testModelComparisons(): Promise<void> {
  for (const comparison of ['modelInternal', 'modelExported'] as const) {
    console.log(`Testing ${comparison}: the corners are unintended, the missing path is unverified...`)
    const result = await run(project(), comparison)
    assert(result && result.status === 'verified', `${comparison} compares`)
    assert(result.operations.map((entry) => entry.operationId).join() === 'clear,missing', 'every covered operation is listed')
    const [clear, missing] = result.operations
    assert(missing.verdict === 'unverified' && missing.reasons[0]?.code === 'noToolpath', 'a missing path is listed unverified with its reason')
    // Model findings describe the stock after the selection, so they are listed
    // on it and name the operation that cut there (issue #1269).
    assert(clear.verdict === 'included' && !clear.findings.some(({ kind }) => isDeviationFindingKind(kind)), `an earlier operation reads included, with no deviations of its own, got ${clear.verdict}`)
    const corners = missing.findings.filter((finding) => finding.kind === 'unintendedLeftover')
    assert(corners.length === 4, `four corner regions on the selected operation, got ${corners.length}`)
    assert(corners.every((finding) => finding.operationId === 'clear'), 'each corner names the clear')
    assert(missing.findings.every((finding) => finding.kind !== 'gouge'), 'nothing is gouged')
    assert(result.display !== null, 'the cumulative stock is shown')
    const codes = result.display.cellCodes
    assert(codes.includes(MODEL_DEVIATION_UNINTENDED_LEFTOVER), 'corner cells carry their class')
    assert(!codes.includes(VERIFY_CELL_UNVERIFIED), 'no unverified operation cut anything')
  }
}

async function testInternalExported(): Promise<void> {
  console.log('Testing Internal ↔ Exported reports the parity verdict per operation...')
  const result = await run(project(), 'internalExported')
  assert(result && result.status === 'verified', 'the comparison runs')
  const [clear, missing] = result.operations
  assert(clear.verdict === 'verified' && clear.findings.length === 0, `the program cuts the toolpath, got ${clear.verdict} with ${clear.findings.length} deviations`)
  assert(missing.verdict === 'unverified', 'the missing path is unverified')
  assert(result.display !== null && result.display.grid.topZ.some((z) => z < 10), 'the internal stock is shown')
}

async function testRefusals(): Promise<void> {
  console.log('Testing a run without a machine or a model, and a cancelled run...')
  const noMachine = await run(project(), 'modelExported', null)
  assert(noMachine?.status === 'unverified' && noMachine.reason?.code === 'noMachine', 'an exported comparison needs a machine')
  assert(noMachine.operations.every((entry) => entry.verdict === 'unverified'), 'every operation is still listed, unverified')
  const internalOnly = await run(project(), 'modelInternal', null)
  assert(internalOnly?.status === 'verified', 'Model ↔ Internal needs no machine')

  const bare = project()
  const noModel = await run({ ...bare, features: bare.features.filter(() => false) }, 'modelInternal')
  assert(noModel?.status === 'unverified' && noModel.reason?.code === 'noModel', `no model is unverified, got ${noModel?.reason?.code}`)
  assert(noModel.operations.length === 2 && noModel.display === null, 'listed, nothing to show')

  const controller = new AbortController()
  controller.abort()
  assert(await run(project(), 'modelInternal', grbl(), controller.signal) === null, 'a cancelled run resolves null')
}

async function testFlatBottomModelComparisons(): Promise<void> {
  const p = flatBottomVerificationProject()
  const setup = activeSetup(p)
  const [clearance, walls] = p.operations
  const paths = new Map(p.operations.map((op) => [op.id, computeOperationToolpath(p, op)!.result]))
  const compare = (comparison: VerifyComparison, toolpaths = paths, operations = p.operations) => {
    const request: VerifyRequest = { project: p, setupId: setup.id, comparison, uptoOperationId: operations.at(-1)!.id, detailCells: 240 }
    return runVerification({ request, setup, operations, toolpaths, definition: grbl() }, { yieldNow: () => Promise.resolve() })
  }
  const atWall = (result: VerifyRunResult | null) => {
    assert(result?.display?.cellCodes, 'the scoped stock was compared')
    const { grid, cellCodes } = result.display
    const col = Math.floor((21 - grid.originX) / grid.cellSize)
    const row = Math.floor((20 - grid.originY) / grid.cellSize)
    return { code: cellCodes[row * grid.cols + col], z: grid.topZ[row * grid.cols + col] }
  }
  for (const comparison of ['modelInternal', 'modelExported'] as const) {
    const result = await compare(comparison)
    assert(result?.status === 'verified', `${comparison} compares the linked passes`)
    assert(atWall(result).code === MODEL_DEVIATION_OK, `${comparison} accepts the planned finished bevel`)
    assert(result.unattributed.length === 2, 'both uncut stock strips have their own group')
    assert(result.unattributed.every(({ operationId, bounds }) => operationId === null
      && (bounds.maxX <= 4.01 || bounds.minX >= 55.99)), 'untouched exterior rather than any pocket residue')
    assert(result.operations.at(-1)?.findings.some(({ kind, bounds }) => (
      kind === 'unintendedLeftover' && bounds.minX >= 7.99 && bounds.maxX <= 12.01
    )), 'an untouched interior through-hole remains a genuine finding')
  }
  const afterClearance = await compare('modelInternal', paths, [clearance])
  assert(atWall(afterClearance).code === MODEL_DEVIATION_OK, 'the flat pass is meant to leave the bevel stock for finishing')

  const missingWalls = new Map(paths)
  missingWalls.set(walls.id, { ...paths.get(walls.id)!, moves: [] })
  assert(atWall(await compare('modelInternal', missingWalls)).code === MODEL_DEVIATION_UNINTENDED_LEFTOVER,
    'a finish that missed its bevel still reports material above the target')

  const tooDeep = new Map(paths)
  tooDeep.set(walls.id, { ...paths.get(walls.id)!, moves: [
    { kind: 'cut', from: { x: 21.125, y: 18, z: 6.4 }, to: { x: 21.125, y: 22, z: 6.4 } },
  ] })
  const gouge = atWall(await compare('modelInternal', tooDeep))
  assert(gouge.code === MODEL_DEVIATION_GOUGE && gouge.z > POCKET.floor, 'a cut into the bevel is a gouge even above the CAD floor')
}

async function testCancelDuringModelComparison(): Promise<void> {
  console.log('Testing cancelling mid-comparison with a yieldNow stub for Model ↔ Internal and Model ↔ Exported...')
  const p = project()
  const setup = activeSetup(p)
  const paths = new Map([['clear', clearPath()]])

  for (const comparison of ['modelInternal', 'modelExported'] as const) {
    const request: VerifyRequest = { project: p, setupId: setup.id, comparison, uptoOperationId: 'missing', detailCells: 240 }
    // `runVerification` yields once per operation (2) and once before `modelComparison` (3),
    // then `verifyAgainstModel` yields around Manifold and inside rasterization/replay/classification.
    // Aborting on call #5 cancels after `verifyAgainstModel` has started.
    const controller = new AbortController()
    let yieldCalls = 0
    let lastDone = -1
    let lastTotal = -1
    const cancelled = await runVerification(
      { request, setup, operations: p.operations, toolpaths: paths, definition: grbl() },
      {
        signal: controller.signal,
        onProgress: (done, total) => { lastDone = done; lastTotal = total },
        yieldNow: async () => {
          yieldCalls += 1
          if (yieldCalls === 5) controller.abort()
        },
      },
    )
    assert(cancelled === null, `${comparison}: mid-comparison cancel must resolve null`)
    assert(yieldCalls === 5, `${comparison}: expected stop on 5th yield, saw ${yieldCalls}`)
    assert(lastDone >= 0 && lastDone < lastTotal, `${comparison}: must not emit final progress after cancel`)
  }
}

async function syncModelParityReference(
  p: Project,
  setup: ReturnType<typeof activeSetup>,
  items: ReturnType<typeof internalReplayItem>[],
  detailCells: number,
  tolerance?: number,
) {
  const nonNullItems = items.filter((item): item is NonNullable<typeof item> => item !== null)
  const view = modelSetupView(p, setup)
  const grid = createSimulationGrid(view.localProject, modelVerificationGridOptions(view.localProject, detailCells))
  const module = await getManifoldModule()
  const target = rasterModelTargetHeights(module, grid, p, setup)
  assert(target, 'expected sync reference target')
  const operationIds = nonNullItems.map((item) => item.operationId)
  const flatBottomPasses = applyFlatBottomModelTarget(grid, target, view.localProject, view.face, operationIds)
  const localItems = nonNullItems.map((item) => ({ ...item, toolpath: translatePathZ(toolpathInSetupFrame(item.toolpath, view.frame), -view.base) }))
  const { lastItem } = replayItemsWithRemovalAttribution(grid, localItems)
  const floor = modelDeviationToleranceFloor(grid, view.localProject)
  const requested = tolerance ?? defaultModelVerticalTolerance(view.localProject.meta.units)
  const tol = { lateral: Math.max(requested, floor.lateral), vertical: Math.max(requested, floor.vertical) }
  const operations = new Map(p.operations.map((entry) => [entry.id, entry]))
  const count = grid.cols * grid.rows
  const allowances: ModelCellAllowances = { radial: new Float32Array(count), axial: new Float32Array(count) }
  const itemRadial = nonNullItems.map(({ operationId }) => (
    flatBottomPasses.has(operationId) ? 0 : Math.max(0, operations.get(operationId)?.stockToLeaveRadial ?? 0)
  ))
  const itemAxial = nonNullItems.map((entry) => {
    if (flatBottomPasses.has(entry.operationId)) return 0
    const operation = operations.get(entry.operationId)
    return Math.max(0, operation?.stockToLeaveAxial ?? 0) + expectedScallopHeight(operation, entry)
  })
  for (let cell = 0; cell < count; cell += 1) {
    const idx = lastItem[cell]
    if (idx >= 0) {
      allowances.radial[cell] = itemRadial[idx]
      allowances.axial[cell] = itemAxial[idx]
    }
  }
  spreadAllowancesToUncutCells(grid, allowances, lastItem, itemRadial, itemAxial, tol.lateral, nonNullItems.map((entry) => Math.max(0, entry.toolRadius)))
  const routeToolRadius = nonNullItems.reduce((radius, entry) => {
    const kind = operations.get(entry.operationId)?.kind
    return kind === 'edge_route_inside' || kind === 'edge_route_outside' ? Math.max(radius, entry.toolRadius) : radius
  }, 0)
  const tabCeilings = tabIntendedCeilings(grid, view.localProject.tabs ?? [], routeToolRadius)
  const classification = classifyModelDeviation(grid, target, allowances, tol, tabCeilings ?? undefined)
  const swept = cellsSweptByCutter(grid, localItems)
  releaseScrap(grid, target, classification, lastItem, swept, tol.vertical)
  const toolRadiusByOperation = new Map<string, number>()
  for (const entry of localItems) {
    toolRadiusByOperation.set(entry.operationId, Math.max(toolRadiusByOperation.get(entry.operationId) ?? 0, entry.toolRadius))
  }
  const regions = modelDeviationRegions(grid, target, classification, lastItem, operationIds,
    (operationId) => (operationId === null ? 0 : toolRadiusByOperation.get(operationId) ?? 0))
  return { grid, cellClasses: classification.cellClasses, findings: modelFindings(regions) }
}

async function testExistingFixtureParity(): Promise<void> {
  console.log('Testing parity against synchronous baseline on existing fixtures (Model ↔ Internal & Model ↔ Exported)...')
  const badgeRaw = readFileSync(new URL('../../../public/examples/badge.camj', import.meta.url), 'utf8')
  const badge = syncProjectSetups(normalizeProject(JSON.parse(badgeRaw) as ProjectFormatInput))
  const bottomBase = withBottomSetup(project())
  const bottomProject: Project = {
    ...bottomBase,
    features: bottomBase.features.map((entry) => (
      entry.id === 'pocket' ? { ...entry, authoringFace: 'bottom', z_top: 10 - POCKET.floor, z_bottom: 0 } : entry
    )),
    operations: bottomBase.operations.map((entry) => ({ ...entry, setupId: BOTTOM_SETUP_ID })),
  }
  const bottomSetup = bottomProject.setups.find((entry) => entry.id === BOTTOM_SETUP_ID)!
  const bottomFrame = { axis: bottomSetup.orientation.axis, angleDeg: bottomSetup.orientation.angleDeg, pivot: { x: 30, y: 20, z: 5 }, stockSize: { x: 60, y: 40, z: 10 } }
  const bottomClear = { ...clearPath(), moves: clearPath().moves.map((move) => ({ ...move, from: { ...move.from, y: 40 - move.from.y, z: 10 - move.from.z }, to: { ...move.to, y: 40 - move.to.y, z: 10 - move.to.z } })) }
  void bottomFrame

  const fixtures: Array<{ name: string; project: Project; setup: ReturnType<typeof activeSetup>; toolpaths: Map<string, ToolpathResult> }> = [
    {
      name: 'flatBottomVerificationFixture',
      project: flatBottomVerificationProject(),
      setup: activeSetup(flatBottomVerificationProject()),
      toolpaths: new Map(flatBottomVerificationProject().operations.map((entry) => [entry.id, computeOperationToolpath(flatBottomVerificationProject(), entry)!.result])),
    },
    {
      name: 'badge',
      project: badge,
      setup: activeSetup(badge),
      toolpaths: new Map(badge.operations.flatMap((entry) => {
        const computed = computeOperationToolpath(badge, entry)?.result
        return computed ? [[entry.id, computed] as const] : []
      })),
    },
    {
      name: 'bottomSetup',
      project: bottomProject,
      setup: bottomSetup,
      toolpaths: new Map([['clear', bottomClear]]),
    },
  ]

  for (const fixture of fixtures) {
    const ops = setupOperations(fixture.project, fixture.setup)
    const upto = ops.at(-1)!.id
    const covered = verifyOperations(fixture.project, ops, upto)
    for (const comparison of ['modelInternal', 'modelExported'] as const) {
      const request: VerifyRequest = { project: fixture.project, setupId: fixture.setup.id, comparison, uptoOperationId: upto, detailCells: 240 }
      let yields = 0
      const actual = await runVerification(
        { request, setup: fixture.setup, operations: covered, toolpaths: fixture.toolpaths, definition: grbl() },
        { yieldNow: async () => { yields += 1 } },
      )
      assert(actual && actual.status === 'verified' && actual.display, `${fixture.name} ${comparison}: expected verified result`)
      assert(yields >= 5, `${fixture.name} ${comparison}: expected multiple yields, got ${yields}`)

      // Build expected items using the same export/internal conversion and compare against sync reference.
      const items = covered.flatMap((entry) => {
        const tp = fixture.toolpaths.get(entry.id)
        const internal = tp ? internalReplayItem(fixture.project, entry, tp) : null
        if (!internal) return []
        if (comparison === 'modelInternal') return [internal]
        const checked = verifyExportedOperation({ project: fixture.project, operation: entry, toolpath: tp!, definition: grbl() })
        return [exportedReplayItem(internal, checked.motion)]
      })
      const expected = await syncModelParityReference(fixture.project, fixture.setup, items, 240)
      assert(Buffer.from(actual.display.grid.topZ.buffer).equals(Buffer.from(expected.grid.topZ.buffer)),
        `${fixture.name} ${comparison}: grid topZ must match synchronous baseline`)
      assert(Buffer.from(actual.display.cellCodes).equals(Buffer.from(expected.cellClasses)),
        `${fixture.name} ${comparison}: cellClasses must match synchronous baseline`)
      const actualFindings = actual.operations.at(-1)?.findings ?? []
      assert(actualFindings.length === expected.findings.length || actual.unattributed.length > 0,
        `${fixture.name} ${comparison}: finding count parity`)
      for (const finding of actualFindings) {
        const match = expected.findings.find((candidate) => (
          candidate.kind === finding.kind
          && candidate.operationId === finding.operationId
          && Math.abs(candidate.at.x - finding.at.x) < 1e-9
          && Math.abs(candidate.at.y - finding.at.y) < 1e-9
          && Math.abs(candidate.at.z - finding.at.z) < 1e-9
        ))
        assert(match, `${fixture.name} ${comparison}: finding ${finding.kind}/${finding.operationId} at (${finding.at.x},${finding.at.y},${finding.at.z}) matches sync baseline`)
      }
    }
  }
}

async function testEarlierFace(): Promise<void> {
  const p = project()
  const setup = { ...activeSetup(p), id: 'reverse', orientation: { axis: 'y' as const, angleDeg: 180 as const }, operationIds: ['reverse-pass'] }
  p.setups[0].operationIds = ['clear']
  p.setups.push(setup)
  p.activeSetupId = setup.id
  const reverse = { ...op('reverse-pass'), setupId: setup.id }
  p.operations = [p.operations[0], reverse]
  const path = clearPath()
  const flip = (point: { x: number; y: number; z: number }) => ({ ...point, z: 10 - point.z })
  const toolpaths = new Map([[reverse.id, { ...path, operationId: reverse.id, moves: path.moves.map(m =>
    ({ ...m, from: flip(m.from), to: flip(m.to) })) }]])
  for (const comparison of ['modelInternal', 'modelExported'] as const) {
    const request = { project: p, setupId: setup.id, comparison, uptoOperationId: reverse.id, detailCells: 240 }
    const check = () => runVerification({ request, setup, operations: [reverse], toolpaths, definition: grbl() })
    toolpaths.delete('clear')
    assert((await check())?.reason?.code === 'noToolpath', 'the earlier face is required')
    toolpaths.set('clear', path)
    const result = await check()
    const grid = result?.display?.grid
    assert(grid?.bottomZ, comparison + ' retains the first program on the underside')
    const cell = Math.floor((20 - grid.originY) / grid.cellSize) * grid.cols + Math.floor((30 - grid.originX) / grid.cellSize)
    assert(Math.abs(grid.bottomZ[cell] - 4) < 0.001 && Math.abs(grid.topZ[cell] - 6) < 0.001, comparison + ' two-sided web')
  }
}

async function testTipRubbingAdvice(): Promise<void> {
  console.log('Testing ball finish tipRubbing advice stays non-blocking and tints only when selected...')
  const base = project()
  base.tools = [{ ...defaultTool('mm', 1), id: 'ball-1', type: 'ball_endmill', diameter: 4 }]
  const finishOp: Operation = {
    ...op('finish-flat'),
    kind: 'finish_surface',
    pass: 'finish',
    toolRef: 'ball-1',
    pocketPattern: 'parallel',
    stepdown: 1,
    stepover: 0.25,
  }
  finishOp.setupId = base.activeSetupId
  const p = syncProjectSetups({ ...base, operations: [finishOp] })
  const setup = activeSetup(p)
  const toolpath: ToolpathResult = { ...clearPath(), operationId: finishOp.id }
  const request: VerifyRequest = { project: p, setupId: setup.id, comparison: 'modelInternal', uptoOperationId: finishOp.id, detailCells: 160 }
  const result = await runVerification({
    request, setup, operations: [finishOp], toolpaths: new Map([[finishOp.id, toolpath]]), definition: null,
  }, { yieldNow: () => Promise.resolve() })

  assert(result && result.status === 'verified' && result.display, 'ball finish verifies')
  const report = result.operations[0]
  assert(report.cutterContact && report.cutterContact.totalCutDistance > 0, 'cutterContact attached on demand')
  const advice = report.findings.find((f) => f.kind === 'tipRubbing')
  assert(advice && advice.tier === 'advice', 'tipRubbing advice emitted')
  assert(report.findings.length >= 2 && report.findings.at(-1)?.kind === 'tipRubbing', 'tipRubbing listed after gouges and leftovers')
  const firstAdvice = report.findings.findIndex((f) => isAdviceFindingKind(f.kind))
  assert(report.findings.slice(firstAdvice).every((f) => isAdviceFindingKind(f.kind)), 'gouges and leftovers precede advice')
  assert(isAdviceFindingKind('tipRubbing') && !isDeviationFindingKind('tipRubbing'), 'advice tier helper excludes tipRubbing from deviations')
  assert(!report.findings.some((f) => isDeviationFindingKind(f.kind)) ? report.verdict === 'verified' : report.verdict === 'deviation', 'verdict ignores advice-only findings')

  const defaultCodes = activeVerifyCellCodes(result.display, null)
  assert(!defaultCodes.includes(VERIFY_CELL_TIP_RUBBING), 'tipRubbing tint is off by default')
  const selectedCodes = activeVerifyCellCodes(result.display, advice.id)
  assert(selectedCodes.includes(VERIFY_CELL_TIP_RUBBING), 'tipRubbing tint turns on when selected')

  // Cancel during analyzeVerifyCutterContactChunked resolves null before final progress.
  // Freeze Date.now so yield counts depend only on work items, never CPU speed.
  const realDateNow = Date.now
  Date.now = () => 0
  try {
    const denseMoves = Array.from({ length: 600 }, (_, i) => {
      const y = 12 + (i % 16)
      return { kind: 'cut' as const, from: { x: 12, y, z: 6 }, to: { x: 48, y, z: 6 } }
    })
    const denseMap = new Map([[finishOp.id, { ...toolpath, moves: denseMoves }]])
    let totalYields = 0
    await runVerification({ request, setup, operations: [finishOp], toolpaths: denseMap, definition: null },
      { yieldNow: async () => { totalYields += 1 } })
    const controller = new AbortController()
    let seen = 0, lastDone = -1, lastTotal = -1
    const cancelled = await runVerification({ request, setup, operations: [finishOp], toolpaths: denseMap, definition: null }, {
      signal: controller.signal,
      onProgress: (done, total) => { lastDone = done; lastTotal = total },
      yieldNow: async () => { if (++seen === totalYields) controller.abort() },
    })
    assert(cancelled === null && seen === totalYields && lastDone < lastTotal, 'cancel during cutter-contact check resolves null')
  } finally {
    Date.now = realDateNow
  }
}

async function testHeavyCutAdvice(): Promise<void> {
  console.log('Testing a heavy cut is advice under the operation that makes it...')
  const base = project()
  // The 4 mm deep clearing pass takes twice its 2 mm stepdown; the pass after it cuts nothing.
  const operations = [base.operations[0], { ...base.operations[0], id: 'again', name: 'Again' }]
  const p = syncProjectSetups({ ...base, tools: [{ ...base.tools[0], defaultStepdown: 2 }], operations })
  const setup = activeSetup(p)
  const toolpaths = new Map(operations.map(({ id }) => [id, { ...clearPath(), operationId: id }]))
  const runAt = async (comparison: VerifyComparison, detailCells: number) => {
    const request: VerifyRequest = { project: p, setupId: setup.id, comparison, uptoOperationId: 'again', detailCells }
    const result = await runVerification({ request, setup, operations, toolpaths, definition: grbl() }, { yieldNow: () => Promise.resolve() })
    assert(result?.display, 'verified')
    return result
  }
  for (const comparison of ['modelInternal', 'modelExported'] as const) {
    const result = await runAt(comparison, 240)
    const [first, second] = result.operations
    const cut = first.findings.find(({ kind }) => kind === 'heavyCut')
    assert(cut && cut.tier === 'advice' && Math.abs(cut.size - 4) < 0.01 && cut.depthLimit === 2, `${comparison}: marked with its depth and limit`)
    assert(first.verdict === 'included', `${comparison}: advice gives no verdict`)
    assert(!second.findings.some(({ kind }) => kind === 'heavyCut'), `${comparison}: the pass that cuts nothing is not marked`)
    assert(!activeVerifyCellCodes(result.display!, null).includes(VERIFY_CELL_HEAVY_CUT), 'no tint until selected')
    assert(activeVerifyCellCodes(result.display!, cut.id).includes(VERIFY_CELL_HEAVY_CUT), 'tinted while selected')
  }
  assert(isAdviceFindingKind('heavyCut') && !isDeviationFindingKind('heavyCut'), 'heavy cuts are advice')
  const coarse = await runAt('modelInternal', 40)
  assert(coarse.operations[0].heavyCutUnjudged && !coarse.operations[0].findings.some(({ kind }) => kind === 'heavyCut'), 'a coarse grid is said, not shown clean')
}

await testEarlierFace()
testExportedItems()
testModelFindings()
await testModelComparisons()
await testFlatBottomModelComparisons()
await testInternalExported()
await testTipRubbingAdvice()
await testHeavyCutAdvice()
await testRefusals()
await testCancelDuringModelComparison()
await testExistingFixtureParity()
console.log('verifyRun tests passed')
