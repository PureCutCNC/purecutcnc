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
import { simulateOperationHeightfield } from '../../engine/simulation/replay'
import { computeOperationToolpath } from '../../engine/toolpaths/generateOperation'
import { getOperationSafeZ } from '../../engine/toolpaths/geometry'
import { offeredPocketPatterns } from '../../engine/toolpaths/pocketPatterns'
import type { ToolpathResult } from '../../engine/toolpaths/types'
import { activeSetup } from '../../store/helpers/activeFace'
import { bowlTrayVerificationProject } from '../../test/bowlTrayVerificationFixture'
import type { Operation, Project } from '../../types/project'
import { runVerification } from './verifyRun'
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

async function verify(project: Project, comparison: VerifyComparison, paths: Map<string, ToolpathResult>) {
  const result = await runVerification({
    request: { project, setupId: project.activeSetupId, comparison,
      uptoOperationId: project.operations.at(-1)!.id, detailCells: 196, tolerance: 0.0005 },
    setup: activeSetup(project), operations: project.operations, toolpaths: paths, definition: grbl,
  }, { yieldNow: async () => {} })
  ok(result && result.status === 'verified', comparison + ': ' + JSON.stringify(result?.reason))
  ok(result.display?.grid.bowlTrayReplay, comparison + ' must replay the real bowl profile')
  return result.operations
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
        const [report] = await verify(project, comparison, paths)
        const label = [pass, pocketPattern, comparison].join(' ')
        if (comparison === 'internalExported') {
          equal(report.verdict, 'verified', label + ': ' + JSON.stringify(report.findings))
          equal(report.findings.length, 0, label)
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
      const [pocketReport, engraveReport] = await verify(project, comparison, paths)
      if (comparison === 'internalExported') {
        equal(pocketReport.verdict, 'verified')
        equal(engraveReport.verdict, 'verified', JSON.stringify(engraveReport.findings))
      } else {
        equal(pocketReport.verdict, 'included')
        ok(engraveReport.findings.some(({ kind, operationId }) => kind === 'gouge' && operationId === cut.id),
          comparison + ' must report the open-guide engraving against the solid CAD model')
      }
    }
  }
}

async function run() {
  assertSafePostedApproach()
  await assertVerifyMatrix()
  console.log('Verified Trochoidal Pocket safe start and all ten bowl/tray strategy combinations.')
}

void run().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
