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

import { deepStrictEqual, equal, ok } from 'node:assert/strict'
import { bowlTrayGeometry, bowlTrayReach, bowlTraySurfaceOffset } from '../../bowlTrayGeometry'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { projectWithFeatures } from '../../test/projectFixtures'
import { defaultTool, newProject, type Operation, type Tool } from '../../types/project'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { verifyExportedOperation } from '../gcode/exportParity'
import { runPostProcessor } from '../gcode/postprocessor'
import { simulateOperationHeightfield } from '../simulation/replay'
import type { SimulationGrid } from '../simulation/types'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'

const tool: Tool = {
  ...defaultTool('inch'), name: 'Bowl and tray cutter', type: 'bowl_tray',
  diameter: 0.75, cornerRadius: 0.25, cuttingLength: 0.625,
}
const profile = bowlTrayGeometry(tool)!
const start = { x: 0.75, y: 1.5 }
const end = { x: 3.25, y: 1.5 }
const project = projectWithFeatures(newProject('Follow Line bowl/tray', 'inch'), [{
  id: 'guide', name: 'Engraving guide', kind: 'polygon', folderId: null, operation: 'subtract',
  sketch: {
    profile: { start, segments: [{ type: 'line', to: end }], closed: false },
    origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [],
  },
  z_top: 0.75, z_bottom: 0, visible: true, locked: false,
}])
project.tools = [tool]

const baseOperation = defaultOperationForTarget(project, 'follow_line', 'rough', { source: 'features', featureIds: ['guide'] }, 0)
const definition = BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!
const normalizedTool = normalizeToolForProject(tool, project)
const channelWidth = 1
const depth = 0.0625
const stockTop = project.stock.thickness
const floor = stockTop - depth
const simOptions = { targetLongAxisCells: 160 }

function near(actual: number, expected: number, tolerance: number) {
  ok(Math.abs(actual - expected) <= tolerance, 'expected ' + expected + ', got ' + actual)
}

function sectionAt(grid: SimulationGrid, x: number) {
  const col = Math.floor((x - grid.originX) / grid.cellSize)
  return Array.from({ length: grid.rows }, (_, row) => ({
    y: grid.originY + (row + 0.5) * grid.cellSize,
    z: grid.topZ[row * grid.cols + col],
  }))
}

for (const carveStrategy of ['direct', 'trochoidal'] as const) {
  const trochoidal = carveStrategy === 'trochoidal'
  const operation: Operation = {
    ...baseOperation, carveStrategy, carveDepth: depth, stepdown: depth, toolRef: tool.id,
    entryStrategy: trochoidal ? 'helix' : 'plunge', trochoidalCutWidth: channelWidth, trochoidalAdvance: 0.08,
  }
  const fixture = { ...project, operations: [operation] }
  const toolpath = computeOperationToolpath(fixture, operation)!.result
  const cuts = toolpath.moves.filter((move) => move.kind === 'cut')
  ok(cuts.length, JSON.stringify(toolpath.warnings))
  const expectedWarnings = trochoidal
    ? ['bowlTrayEngravingProfile', 'bowlTrayTrochoidalGrooveFloor']
    : ['bowlTrayEngravingProfile']
  deepStrictEqual(toolpath.warnings.map(({ code }) => code), expectedWarnings)
  if (trochoidal) {
    ok(cuts.some(({ to }) => Math.abs(to.y - start.y) > 0.1))
  } else {
    ok(cuts.every(({ from, to }) => from.y === start.y && to.y === start.y && to.z === floor))
    const endpoints = cuts.flatMap(({ from, to }) => [from.x, to.x])
    equal(Math.min(...endpoints), start.x)
    equal(Math.max(...endpoints), end.x)
  }

  const row = { operation, tool: normalizedTool, toolpath }
  const options = { emitToolChanges: true, emitCoolant: false }
  const output = runPostProcessor({ project: fixture, definition, operations: [row], options })
  ok(output.gcode, JSON.stringify(output.warnings))
  for (const code of expectedWarnings) ok(output.warnings.some((warning) => warning.code === code))
  const verified = verifyExportedOperation({ project: fixture, operation, toolpath, definition })
  equal(verified.motion.status, 'verified')
  equal(verified.parity.verdict, 'verified', JSON.stringify(verified.parity.deviations))

  const internal = simulateOperationHeightfield(fixture, operation, toolpath, simOptions).grid
  const replay = simulateOperationHeightfield(
    fixture, operation, { ...toolpath, moves: verified.motion.moves }, simOptions,
  ).grid
  const section = sectionAt(internal, 2)
  const exportedSection = sectionAt(replay, 2)
  let hasShoulder = false
  let hasFloor = false
  for (const [index, sample] of section.entries()) {
    near(exportedSection[index].z, sample.z, 0.001)
    const distance = Math.abs(sample.y - start.y)
    if (!trochoidal) {
      const expected = distance <= bowlTrayReach(profile, depth)
        ? floor + bowlTraySurfaceOffset(profile, distance)
        : stockTop
      near(sample.z, expected, 1e-6)
    }
    if (sample.z > floor + 1e-6 && sample.z < stockTop - 1e-6) hasShoulder = true
    if (Math.abs(sample.z - floor) < 1e-6) hasFloor = true
    if (trochoidal && distance >= channelWidth / 2) near(sample.z, stockTop, 1e-6)
  }
  ok(hasFloor && hasShoulder, 'the stock section must retain both the flat floor and shoulder')
  if (trochoidal) {
    const flatWidth = section.filter((sample) => Math.abs(sample.z - floor) < 1e-6).length * internal.cellSize
    ok(flatWidth < channelWidth, 'the bowl/tray floor is narrower than the programmed channel')
  }

  const invalid = { ...fixture, tools: [{ ...tool, cornerRadius: 0.5 }] }
  equal(computeOperationToolpath(invalid, operation)!.result.warnings[0]?.code, 'bowlTrayInvalidGeometry')
  const staleExport = runPostProcessor({ project: invalid, definition, operations: [row], options })
  equal(staleExport.gcode, '')
  equal(staleExport.warnings[0]?.code, 'bowlTrayInvalidGeometry')
}

console.log('Bowl/tray Follow Line geometry, advisories and exported-stock replay passed.')
