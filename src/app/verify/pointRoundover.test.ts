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

import { deepStrictEqual, equal, ok, throws } from 'node:assert/strict'
import { invalidCutterProfileField, pointRoundoverReach, pointRoundoverSurfaceOffset } from '../../pointRoundoverGeometry'
import { getActiveMachineDefinition } from '../../engine/gcode/definitions'
import { verifyExportedOperation } from '../../engine/gcode/exportParity'
import { runPostProcessor } from '../../engine/gcode/postprocessor'
import { createSimulationGrid } from '../../engine/simulation/grid'
import { PlaybackController } from '../../engine/simulation/playback'
import { simulateOperationHeightfield } from '../../engine/simulation/replay'
import type { SimulationGrid } from '../../engine/simulation/types'
import { computeOperationToolpath } from '../../engine/toolpaths/generateOperation'
import { normalizeToolForProject } from '../../engine/toolpaths/geometry'
import { activeSetup } from '../../store/helpers/activeFace'
import { useProjectStore } from '../../store/projectStore'
import { pointRoundoverProject } from '../../test/pointRoundoverFixture'
import { readCustomToolLibrary, serializeProjectToolLibrary } from '../../toolLibrary'
import type { Operation, Project } from '../../types/project'
import { convertProjectUnits, convertToolUnits } from '../../utils/units'
import { runVerification } from './verifyRun'
import { VERIFY_COMPARISONS } from './verifyRequest'

const radius = 0.25
const detailCells = 300

function near(actual: number, expected: number, tolerance = 1e-6) {
  ok(Math.abs(actual - expected) <= tolerance, 'expected ' + expected + ', got ' + actual)
}

function checkSection(grid: SimulationGrid, guideY: number, cutDepth: number) {
  const col = Math.floor((1.5 - grid.originX) / grid.cellSize)
  let cutCells = 0
  for (let row = 0; row < grid.rows; row += 1) {
    const y = grid.originY + (row + 0.5) * grid.cellSize
    const distance = Math.abs(y - guideY)
    // Use the independent circle-centre equation for the manufacturer's section.
    const expected = distance >= radius ? 0.75
      : Math.min(0.75, 0.75 - cutDepth + Math.sqrt(radius ** 2 - (distance - radius) ** 2))
    near(grid.topZ[row * grid.cols + col], expected)
    if (expected < 0.75) cutCells += 1
  }
  ok(cutCells > 0)
}

async function checkReplay(guideY: number, depth: number) {
  const project = pointRoundoverProject(guideY, depth)
  const [operation] = project.operations
  const [tool] = project.tools
  const path = computeOperationToolpath(project, operation)?.result
  ok(path)
  deepStrictEqual(path.warnings, [])
  const cut = path.moves.find(({ kind }) => kind === 'cut')
  ok(cut && cut.from.x === 0.5 && cut.to.x === 2.5)
  for (const endpoint of [cut.from, cut.to]) {
    equal(endpoint.y, guideY)
    equal(endpoint.z, 0.75 - depth)
  }
  const definition = getActiveMachineDefinition(project)!
  const { motion, parity } = verifyExportedOperation({ project, operation, toolpath: path, definition })
  equal(motion.status, 'verified')
  equal(parity.verdict, 'verified')

  const options = { targetLongAxisCells: detailCells }
  const internal = simulateOperationHeightfield(project, operation, path, options).grid
  const exported = simulateOperationHeightfield(project, operation, { ...path, moves: motion.moves }, options).grid
  checkSection(internal, guideY, depth)
  checkSection(exported, guideY, depth)
  const playback = new PlaybackController(createSimulationGrid(project, options), path.moves, {
    toolType: tool.type, toolRadius: radius, vBitAngle: null,
  })
  playback.seekToFraction(1)
  checkSection(playback.liveGrid, guideY, depth)
  deepStrictEqual(playback.liveGrid.topZ, internal.topZ)
  equal(internal.profiledCutterReplay, true)

  for (const comparison of VERIFY_COMPARISONS) {
    const verification = await runVerification({
      request: { project, setupId: project.activeSetupId, comparison, uptoOperationId: operation.id, detailCells },
      setup: activeSetup(project), operations: [operation], toolpaths: new Map([[operation.id, path]]), definition,
    }, { yieldNow: async () => {} })
    ok(verification?.display?.grid.profiledCutterReplay)
    const [report] = verification.operations
    if (comparison === 'internalExported') {
      equal(verification.stockComparison, 'compared')
      equal(report.verdict, 'verified')
    } else {
      // The CAD body has a sharp edge, so Verify must show the removed material.
      equal(report.verdict, 'deviation')
      ok(report.findings.some(({ kind }) => kind === 'gouge'))
    }
  }
}

function checkValidationAndFiles() {
  const project = pointRoundoverProject()
  const [operation] = project.operations
  const [tool] = project.tools
  const validPath = computeOperationToolpath(project, operation)!.result
  const definition = getActiveMachineDefinition(project)!
  const options = { emitToolChanges: false, emitCoolant: false }
  const unsupported: Operation = { ...operation, carveStrategy: 'trochoidal' }
  const invalid: Project = { ...project, tools: [{ ...tool, cuttingLength: 0.1 }] }
  for (const [candidate, op, code] of [
    [project, unsupported, 'pointRoundoverDirectOnly'],
    [invalid, operation, 'pointRoundoverInvalidGeometry'],
  ] as const) {
    const generated = computeOperationToolpath(candidate, op)?.result
    ok(generated)
    equal(generated.moves.length, 0)
    ok(generated.warnings.some((warning) => warning.code === code))
    const posted = runPostProcessor({ project: candidate, definition,
      operations: [{ operation: op, tool: normalizeToolForProject(candidate.tools[0], candidate), toolpath: validPath }], options })
    equal(posted.gcode, '')
    ok(posted.warnings.some((warning) => warning.code === code))
  }

  const store = useProjectStore.getState
  for (const unit of ['inch', 'mm'] as const) {
    const converted = convertToolUnits(tool, unit)
    near(converted.cuttingLength!, unit === 'inch' ? 0.5 : 12.7)
    const library = serializeProjectToolLibrary('Roundover test', [converted])
    const { id: _id, ...settings } = converted
    deepStrictEqual(readCustomToolLibrary(library).tools[0], { ...settings, key: 'tool_1' })
    throws(() => readCustomToolLibrary(library.replace('"point_roundover"', '"flat_endmill"')), /cuttingLength/)
    const unitProject = { ...convertProjectUnits(project, unit), tools: [converted] }
    store().openProjectFromText(JSON.stringify(unitProject), null)
    const encoded = store().saveProject()
    const saved = JSON.parse(encoded)
    equal(saved.version, '3.5')
    equal(saved.operations[0].toolRef, null)
    equal(saved.operations[0].enabled, false)
    deepStrictEqual(saved.operations[0].pointRoundoverToolState, { toolRef: tool.id, enabled: true })
    store().openProjectFromText(encoded, null)
    const decoded = store().project
    equal(decoded.operations[0].toolRef, tool.id)
    equal(decoded.operations[0].enabled, true)
    deepStrictEqual(decoded.tools[0], unitProject.tools[0])
    equal(invalidCutterProfileField({ ...converted, cuttingLength: Infinity }), 'cuttingLength')
    near(normalizeToolForProject(decoded.tools[0], decoded).radius, unit === 'inch' ? 0.25 : 6.35)
    store().updateTool(tool.id, { type: 'flat_endmill' })
    equal(store().project.tools[0].cuttingLength, undefined)
    store().updateTool(tool.id, { type: 'point_roundover', cuttingLength: converted.cuttingLength })
    deepStrictEqual(store().project.tools[0], unitProject.tools[0])
  }
}

async function run() {
  near(pointRoundoverSurfaceOffset(radius, 0), 0)
  near(pointRoundoverSurfaceOffset(radius, radius), radius)
  near(pointRoundoverSurfaceOffset(radius, pointRoundoverReach(radius, 0.125)), 0.125)
  await checkReplay(0, radius)
  await checkReplay(1, 0.125)
  checkValidationAndFiles()
  console.log('Point-cutting roundover guide, stock, post, verification and file handling passed.')
}
void run().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
