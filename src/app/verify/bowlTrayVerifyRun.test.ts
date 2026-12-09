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

import { equal, ok } from 'node:assert/strict'
import { BUNDLED_DEFINITIONS } from '../../engine/gcode/definitions'
import { verifyExportedOperation } from '../../engine/gcode/exportParity'
import { toolpathInSetupFrame } from '../../engine/setupFrameProject'
import { defaultModelVerticalTolerance, modelVerificationGridOptions } from '../../engine/simulation/modelDeviation'
import { setupFrame } from '../../engine/setupOrientation'
import { simulateOperationHeightfield } from '../../engine/simulation/replay'
import { computeOperationToolpath } from '../../engine/toolpaths/generateOperation'
import { getOperationSafeZ } from '../../engine/toolpaths/geometry'
import { offeredPocketPatterns } from '../../engine/toolpaths/pocketPatterns'
import type { ToolpathResult } from '../../engine/toolpaths/types'
import { activeSetup } from '../../store/helpers/activeFace'
import { bowlTrayVerificationProject } from '../../test/bowlTrayVerificationFixture'
import type { Operation, Project } from '../../types/project'
import { convertProjectUnits } from '../../utils/units'
import { internalReplayItem, runVerification, VERIFY_MIN_REGION_CELLS } from './verifyRun'
import { compareStock, VERIFY_CELL_EXPORTED_LEFTOVER, VERIFY_CELL_EXTRA_REMOVAL } from './verifyStock'
import { VERIFY_COMPARISONS, type VerifyComparison } from './verifyRequest'

const template = bowlTrayVerificationProject()
const [pocket, engrave] = template.operations
const grbl = BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!
const mach3 = BUNDLED_DEFINITIONS.find(({ id }) => id === 'mach3')!

function toolpath(project: Project, operation: Operation): ToolpathResult {
  const result = computeOperationToolpath(project, operation)?.result
  ok(result, operation.name + ' should generate a toolpath')
  ok(result.moves.some(({ kind }) => kind === 'cut'), operation.name + ' should generate cutting moves')
  return result
}

function verifyInput(project: Project, comparison: VerifyComparison, paths: Map<string, ToolpathResult>, tolerance?: number) {
  return {
    request: { project, setupId: project.activeSetupId, comparison,
      uptoOperationId: project.operations.at(-1)!.id, detailCells: 196, tolerance },
    setup: activeSetup(project), operations: project.operations, toolpaths: paths, definition: grbl,
  }
}

async function verify(project: Project, comparison: VerifyComparison, paths: Map<string, ToolpathResult>, tolerance?: number) {
  const result = await runVerification(verifyInput(project, comparison, paths, tolerance), { yieldNow: async () => {} })
  ok(result && result.status === 'verified', comparison + ': ' + JSON.stringify(result?.reason))
  ok(result.display?.grid.profiledCutterReplay, comparison + ' must replay the real bowl profile')
  return result
}

function assertSafePostedApproach() {
  for (const pass of ['rough', 'finish'] as const) {
    for (const toolRef of ['large-bowl', 'flat']) {
      const operation: Operation = {
        ...pocket, pass, toolRef, entryStrategy: 'helix', trochoidalCutWidth: 1.05,
        finishWalls: pass === 'finish', finishFloor: pass === 'finish',
      }
      const project = { ...template, operations: [operation] }
      const result = toolpath(project, operation)
      const [initial] = result.moves
      equal(initial.kind, 'rapid', pass + ' ' + toolRef + ': missing initial positioning directive')
      const expectedZ = getOperationSafeZ(project)
      for (const definition of [grbl, mach3]) {
        const { motion, parity } = verifyExportedOperation({ project, operation, toolpath: result, definition })
        equal(motion.status, 'verified', definition.id)
        equal(parity.verdict, 'verified', definition.id + ': ' + JSON.stringify(parity.deviations))
        const [lift, position] = motion.moves
        equal(lift.kind, 'rapid')
        equal(lift.from.x, lift.to.x, 'first move must lift in place')
        equal(lift.from.y, lift.to.y, 'first move must lift in place')
        ok(lift.to.z > lift.from.z && Math.abs(lift.to.z - expectedZ) < 0.0005, 'lift before traveling to entry')
        equal(position.kind, 'rapid')
        ok(Math.abs(position.from.z - expectedZ) < 0.0005 && Math.abs(position.to.z - expectedZ) < 0.0005)
        ok(Math.hypot(position.to.x - initial.to.x, position.to.y - initial.to.y) < 0.0005)
        const feed = motion.moves.find(({ kind }) => kind !== 'rapid')!
        ok(Math.hypot(feed.from.x - position.to.x, feed.from.y - position.to.y, feed.from.z - position.to.z) < 0.0005)
        const replay = simulateOperationHeightfield(project, operation, { ...result, moves: motion.moves }, {
          targetLongAxisCells: 150,
        }).grid
        // This patch lies just past the deliberately lowered XY/Z origin and
        // well outside the cut. The unsafe diagonal feed crossed it.
        const col = Math.floor((0.32 - replay.originX) / replay.cellSize)
        const row = Math.floor((3.70 - replay.originY) / replay.cellSize)
        equal(replay.topZ[row * replay.cols + col], project.stock.thickness)
      }
    }
  }
}

async function assertVerifyMatrix() {
  for (const pass of ['rough', 'finish'] as const) {
    let offsetMoves: string | undefined
    for (const pocketPattern of offeredPocketPatterns('pocket')) {
      const operation: Operation = {
        ...pocket, pass, pocketPattern, stepover: pocketPattern === 'trochoidal' ? 0.5 : 0.3,
        finishWalls: pass === 'finish', finishFloor: pass === 'finish',
      }
      const project = { ...template, operations: [operation] }
      const generated = toolpath(project, operation)
      if (pocketPattern === 'offset') offsetMoves = JSON.stringify(generated.moves)
      if (pocketPattern === 'seeded_offset') {
        ok(offsetMoves && JSON.stringify(generated.moves) !== offsetMoves, pass + ' must exercise actual seeded circles')
      }
      const paths = new Map([[operation.id, generated]])
      for (const comparison of VERIFY_COMPARISONS) {
        const result = await verify(project, comparison, paths)
        const [report] = result.operations
        const label = [pass, pocketPattern, comparison].join(' ')
        if (comparison === 'internalExported') {
          equal(result.stockComparison, 'compared', label)
          equal(verifyExportedOperation({ project, operation, toolpath: generated, definition: grbl }).parity.verdict, 'verified', label)
          if (pocketPattern === 'seeded_offset') {
            equal(report.verdict, 'deviation', label)
            ok(report.findings.some(({ kind }) => kind === 'extraRemoval'), label)
            ok(report.findings.some(({ kind }) => kind === 'exportedLeftover'), label)
          } else if (pocketPattern === 'trochoidal' && pass === 'rough') {
            equal(report.verdict, 'deviation', label)
            ok(report.findings.some(({ kind }) => kind === 'extraRemoval'), label)
          } else {
            equal(report.verdict, 'verified', label)
            equal(report.findings.length, 0, label)
          }
        } else {
          ok(report.findings.some(({ kind }) => kind === 'unintendedLeftover'), label + ' should show stock around the square recess')
          ok(report.findings.every(({ kind }) => kind !== 'gouge'), label + ' must not gouge the solid outside the recess')
        }
      }
    }
  }
  for (const carveStrategy of ['direct', 'trochoidal'] as const) {
    const cut: Operation = {
      ...engrave, carveStrategy, entryStrategy: carveStrategy === 'trochoidal' ? 'helix' : 'plunge',
      trochoidalCutWidth: 1, trochoidalAdvance: 0.08,
    }
    const project = { ...template, operations: [pocket, cut] }
    const paths = new Map(project.operations.map((operation) => [operation.id, toolpath(project, operation)]))
    for (const comparison of VERIFY_COMPARISONS) {
      const { operations: [pocketReport, engraveReport], stockComparison } = await verify(project, comparison, paths)
      if (comparison === 'internalExported') {
        equal(stockComparison, 'compared')
        equal(pocketReport.verdict, 'deviation')
        ok(pocketReport.findings.every(({ operationId }) => operationId === pocket.id))
        if (carveStrategy === 'direct') {
          equal(engraveReport.verdict, 'verified')
          equal(engraveReport.findings.length, 0)
        } else {
          equal(engraveReport.verdict, 'deviation')
          ok(engraveReport.findings.some(({ kind, operationId }) => kind === 'extraRemoval' && operationId === cut.id))
        }
      } else {
        equal(pocketReport.verdict, 'included')
        ok(engraveReport.findings.some(({ kind, operationId }) => kind === 'gouge' && operationId === cut.id),
          comparison + ' must report the open-guide engraving against the solid CAD model')
      }
    }
  }
}

async function assertStockComparison() {
  const operation: Operation = { ...pocket, pocketPattern: 'seeded_offset', stepover: 0.3 }
  const project = { ...template, operations: [operation] }
  const generated = toolpath(project, operation)
  const paths = new Map([[operation.id, generated]])
  const input = verifyInput(project, 'internalExported', paths)
  const inch = await verify(project, 'internalExported', paths)
  const { display } = inch
  ok(display)
  for (const [kind, cellCode] of [['extraRemoval', VERIFY_CELL_EXTRA_REMOVAL], ['exportedLeftover', VERIFY_CELL_EXPORTED_LEFTOVER]] as const) {
    const regions = inch.operations[0].findings.filter((finding) => finding.kind === kind)
    ok(regions.length > 0)
    ok(display.cellCodes.includes(cellCode))
    const { cellSize } = display.grid
    for (const finding of regions) {
      ok(finding.area !== null && finding.area >= VERIFY_MIN_REGION_CELLS * cellSize ** 2 - Number.EPSILON)
      ok(finding.size > 0.0005 && finding.zRange)
      equal(finding.operationId, operation.id)
    }
  }

  const relaxed = await verify(project, 'internalExported', paths, 0.005)
  equal(relaxed.operations[0].verdict, 'verified')
  ok(relaxed.display?.cellCodes.every((code) => code === 0))

  const metricProject = convertProjectUnits({ ...template, operations: [engrave] }, 'mm')
  const [metricOp] = metricProject.operations
  const metricPath = toolpath(metricProject, metricOp)
  const metric = await verify(metricProject, 'internalExported', new Map([[metricOp.id, metricPath]]))
  equal(metric.stockComparison, 'compared')
  equal(metric.operations[0].verdict, 'verified')

  // Impose a known height error on the flat bottom of the metric engraving.
  const metricItem = internalReplayItem(metricProject, metricOp, metricPath)
  ok(metricItem)
  const shiftDepth = (delta: number) => ({
    ...metricItem,
    toolpath: { ...metricPath, moves: metricPath.moves.map((move) => ({
      ...move, from: { ...move.from, z: move.from.z + delta }, to: { ...move.to, z: move.to.z + delta },
    })) },
  })
  const metricOptions = {
    tolerance: defaultModelVerticalTolerance('mm'), minRegionCells: VERIFY_MIN_REGION_CELLS, yieldNow: async () => {},
  }
  const gridOptions = modelVerificationGridOptions(metricProject, 196)
  const belowTolerance = await compareStock(metricProject, gridOptions, [metricItem], [shiftDepth(0.005)], metricOptions)
  equal(belowTolerance?.findings.length, 0)
  const shallowExport = shiftDepth(0.02)
  const metricDifference = await compareStock(metricProject, gridOptions, [metricItem], [shallowExport], metricOptions)
  ok(metricDifference?.findings.some(({ kind, size }) => kind === 'exportedLeftover' && Math.abs(size - 0.02) < 0.0001))
  const cleanup = { ...shiftDepth(-0.03), operationId: 'cleanup' }
  const cleaned = await compareStock(metricProject, gridOptions, [metricItem, cleanup], [shallowExport, cleanup], metricOptions)
  equal(cleaned?.findings.length, 0)

  const bottom = { ...input.setup, name: 'Flipped', orientation: { axis: 'x', angleDeg: 180 } as const }
  const bottomProject = { ...project, setups: [bottom] }
  // Supply the generated moves in canonical stock space, as Verify receives them on Bottom.
  const frame = setupFrame(bottom.orientation, project.stock)
  const flipped = new Map([[operation.id, toolpathInSetupFrame(generated, frame)]])
  const bottomRun = await verify(bottomProject, 'internalExported', flipped)
  equal(bottomRun.stockComparison, 'compared')
  ok(bottomRun.operations[0].findings.some(({ kind }) => kind === 'extraRemoval'))

  const withEngraving = { ...project, operations: [operation, engrave] }
  const engravingPath = toolpath(withEngraving, engrave)
  const cumulative = await verify(withEngraving, 'internalExported', new Map([...paths, [engrave.id, engravingPath]]))
  const [first, last] = cumulative.operations
  equal(last.verdict, 'verified')
  ok(first.findings.some(({ kind, operationId }) => kind === 'exportedLeftover' && operationId === operation.id))

  const missing = await verify(withEngraving, 'internalExported', new Map([[engrave.id, engravingPath]]))
  equal(missing.stockComparison, 'unavailable')
  equal(missing.operations[0].verdict, 'unverified')
  ok(missing.operations[0].reasons.some(({ code }) => code === 'noToolpath'))

  const refusedProject = { ...withEngraving, tools: project.tools.map((tool) => (
    tool.id === operation.toolRef ? { ...tool, cornerRadius: tool.diameter } : tool
  )) }
  const refused = await verify(refusedProject, 'internalExported', new Map([...paths, [engrave.id, engravingPath]]))
  equal(refused.stockComparison, 'unavailable')
  equal(refused.operations[0].verdict, 'unverified')
  ok(refused.operations[0].reasons.some(({ code }) => code === 'exportFailed'))
  equal(refused.operations[1].verdict, 'verified')

  const abort = new AbortController()
  let yields = 0
  const cancelled = await runVerification(input, {
    signal: abort.signal,
    yieldNow: async () => {
      // One yield for posting and one before the stock phase. Stop inside the replay phase.
      if (++yields === 4) abort.abort()
    },
  })
  equal(yields, 4)
  equal(cancelled, null)
}

async function run() {
  assertSafePostedApproach()
  await assertVerifyMatrix()
  await assertStockComparison()
  console.log('Verified the safe approach, bowl/tray strategy matrix and exported stock comparison.')
}

void run().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
