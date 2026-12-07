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

import { deepStrictEqual, equal, match, ok, throws } from 'node:assert/strict'
import { bowlTrayGeometry, bowlTrayReach, bowlTraySurfaceOffset } from '../../bowlTrayGeometry'
import { listExportOperationOptions } from '../../components/export/exportOperationSelection'
import { normalizeProject } from '../../store/helpers/projectFormat'
import { useProjectStore } from '../../store/projectStore'
import { toolMatchesImportedDefinition } from '../../store/helpers/operationDefaults'
import { projectWithFeatures, withBottomSetup } from '../../test/projectFixtures'
import { readCustomToolLibrary, serializeProjectToolLibrary } from '../../toolLibrary'
import { defaultTool, newProject, rectProfile, type Operation, type Tool } from '../../types/project'
import { convertProjectUnits, convertToolUnits } from '../../utils/units'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { runPostProcessor } from '../gcode/postprocessor'
import { createSimulationGrid } from '../simulation/grid'
import { PlaybackController } from '../simulation/playback'
import { simulateOperationHeightfield, simulateOperationHeightfieldChunked } from '../simulation/replay'
import type { SimulationGrid } from '../simulation/types'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import { generatePocketToolpath } from './pocket'

function near(actual: number, expected: number, tolerance = 1e-6) {
  ok(Math.abs(actual - expected) <= tolerance, 'expected ' + expected + ', got ' + actual)
}

const tool: Tool = {
  ...defaultTool('inch'),
  name: 'Bowl and tray cutter',
  type: 'bowl_tray',
  diameter: 3 / 4,
  cornerRadius: 1 / 4,
  cuttingLength: 5 / 8,
  number: 6,
  defaultStepover: 0.29,
  presets: [{ name: 'Walnut', feed: 40, plungeFeed: 20, rpm: 18000, stepdown: 0.15, stepover: 0.29 }],
}

const operation: Operation = {
  id: 'tray-pocket',
  name: 'Tray recess',
  kind: 'pocket',
  pass: 'rough',
  enabled: true,
  showToolpath: true,
  debugToolpath: false,
  target: { source: 'features', featureIds: ['tray'] },
  toolRef: tool.id,
  stepdown: 0.15,
  stepover: 0.29,
  feed: 40,
  plungeFeed: 20,
  rpm: 18000,
  pocketPattern: 'offset',
  roundOutsideCorners: true,
  roundLinkCorners: true,
  pocketAngle: 0,
  stockToLeaveRadial: 0,
  stockToLeaveAxial: 0,
  finishWalls: false,
  finishFloor: false,
  carveDepth: 0,
  maxCarveDepth: 0,
}

function trayProject(floor = 0.25, width = 2.5) {
  const base = newProject('Shallow tray', 'inch')
  const project = projectWithFeatures(base, [{
    id: 'tray',
    name: 'Tray',
    kind: 'rect',
    folderId: null,
    sketch: { profile: rectProfile(0.75, 0.75, width, 1.5), origin: { x: 0, y: 0 },
      orientationAngle: 0, dimensions: [], constraints: [] },
    operation: 'subtract',
    z_top: base.stock.thickness,
    z_bottom: floor,
    visible: true,
    locked: false,
  }])
  project.tools = [tool]
  project.operations = [operation]
  return project
}

function stockAt(grid: SimulationGrid, x: number, y: number) {
  const col = Math.floor((x - grid.originX) / grid.cellSize)
  const row = Math.floor((y - grid.originY) / grid.cellSize)
  return { z: grid.topZ[row * grid.cols + col], x: grid.originX + (col + 0.5) * grid.cellSize }
}

async function run() {
  const profile = bowlTrayGeometry(tool)!
  near(profile.flatRadius * 2, 0.25)
  near(bowlTraySurfaceOffset(profile, 0.125), 0)
  near(bowlTraySurfaceOffset(profile, 0.375), 0.25)
  const second = bowlTrayGeometry({ ...tool, diameter: 7 / 16, cornerRadius: 1 / 8, cuttingLength: 5 / 16 })!
  near(second.flatRadius * 2, 3 / 16)
  near(bowlTrayReach(second, bowlTraySurfaceOffset(second, 0.19)), 0.19)

  const project = trayProject()
  const result = computeOperationToolpath(project, operation)!.result
  const moves = result.moves.filter(({ kind }) => kind !== 'rapid')
  ok(moves.length, JSON.stringify(result.warnings))
  deepStrictEqual([...new Set(moves.map(({ to }) => Number(to.z.toFixed(2))))].sort(), [0.25, 0.3, 0.45, 0.6])
  ok(moves.every(({ from, to }) => from.x >= 1.125 - 1e-6 && from.x <= 2.875 + 1e-6
    && to.x >= 1.125 - 1e-6 && to.x <= 2.875 + 1e-6 && to.y >= 1.125 - 1e-6 && to.y <= 1.875 + 1e-6))
  ok(moves.every(({ from, to }) => from.z === to.z || (from.x === to.x && from.y === to.y)),
    'Only constant-depth sweeps and stationary plunges are supported.')

  const simOptions = { targetLongAxisCells: 450 }
  const { grid } = simulateOperationHeightfield(project, operation, result, simOptions)
  // At XY corners the flat itself has a round swept envelope. Compare the
  // entire floor against the section at the nearest reachable cutter centre.
  for (let row = 0; row < grid.rows; row += 1) {
    const y = grid.originY + (row + 0.5) * grid.cellSize
    for (let col = 0; col < grid.cols; col += 1) {
      const x = grid.originX + (col + 0.5) * grid.cellSize
      const distance = Math.hypot(Math.max(1.125 - x, x - 2.875, 0), Math.max(1.125 - y, y - 1.875, 0))
      const expected = distance > 0.375 ? 0.75 : 0.25 + bowlTraySurfaceOffset(profile, distance)
      const actual = grid.topZ[row * grid.cols + col]
      ok(Math.abs(actual - expected) < 1e-6, 'x=' + x + ', y=' + y + ', expected ' + expected + ', got ' + actual)
    }
  }
  for (const x of [0.759, 0.79, 0.85, 0.92, 0.97]) {
    const sample = stockAt(grid, x, 1.5)
    const rise = 0.25 - Math.sqrt(0.25 ** 2 - (1 - sample.x) ** 2)
    near(sample.z, 0.25 + rise)
  }
  near(stockAt(grid, 0.74, 1.5).z, 0.75)
  near(stockAt(grid, 3.26, 1.5).z, 0.75)
  const chunked = await simulateOperationHeightfieldChunked(project, operation, result, simOptions)
  deepStrictEqual(chunked?.grid.topZ, grid.topZ)
  equal(chunked?.grid.bowlTrayReplay, true)

  const playback = new PlaybackController(createSimulationGrid(project, simOptions), result.moves, {
    toolType: tool.type, toolRadius: profile.radius, vBitAngle: null, bowlTray: profile,
  })
  playback.seekToFraction(1)
  deepStrictEqual(playback.liveGrid.topZ, grid.topZ)
  ok(!toolMatchesImportedDefinition(tool, { ...tool, cornerRadius: 0.2 }))
  ok(!toolMatchesImportedDefinition(tool, { ...tool, cuttingLength: 0.56 }))

  const machine = BUNDLED_DEFINITIONS.find(({ id }) => id === 'mach3')!
  const row = { operation, tool: normalizeToolForProject(tool, project), toolpath: result }
  const postOptions = { emitToolChanges: true, emitCoolant: false }
  const posted = runPostProcessor({ project, definition: machine, operations: [row], options: postOptions })
  ok(posted.gcode, JSON.stringify(posted.warnings))
  match(posted.gcode, /\bT6\b/)
  for (const [operationPatch, code] of [
    [{ stepover: 0.5 }, 'bowlTrayStepover'],
    [{ stockToLeaveRadial: 0.1 }, 'bowlTrayPocketSettings'],
    [{ entryStrategy: 'helix' }, 'bowlTrayPocketSettings'],
    [{ kind: 'edge_route_inside' }, 'bowlTrayTopPocketOnly'],
  ] as const) {
    const unsupported = { ...operation, ...operationPatch }
    const incompatible = { ...project, operations: [unsupported] }
    const refused = computeOperationToolpath(incompatible, unsupported)!.result
    equal(refused.moves.length, 0)
    equal(refused.warnings[0]?.code, code)
    const flat = defaultTool('inch', 2)
    const valid = { ...operation, id: 'other', toolRef: flat.id }
    const combined = { ...project, tools: [tool, flat], operations: [unsupported, valid] }
    // A previously valid cached toolpath must still be refused.
    const output = runPostProcessor({ project: combined, definition: machine, operations: [
      { ...row, operation: unsupported },
      { ...row, operation: valid, tool: normalizeToolForProject(flat, project), toolpath: { ...result, operationId: valid.id } },
    ], options: postOptions })
    equal(output.gcode, '')
    equal(output.warnings[0]?.code, code)
  }
  equal(generatePocketToolpath(trayProject(0.1), operation).warnings[0]?.code, 'bowlTrayPocketDepth')
  equal(generatePocketToolpath(trayProject(0.6), operation).warnings[0]?.code, 'bowlTrayPocketDepth')
  equal(generatePocketToolpath(trayProject(0), operation).warnings[0]?.code, 'bowlTrayPocketTarget')
  equal(generatePocketToolpath(trayProject(0.25, 0.5), operation).warnings[0]?.code, 'bowlTrayNoFit')
  const bottom = withBottomSetup(project, { operationIds: [operation.id] })
  equal(computeOperationToolpath(bottom, bottom.operations[0])?.result.warnings[0]?.code, 'bowlTrayTopPocketOnly')

  const store = useProjectStore.getState
  for (const unit of ['inch', 'mm'] as const) {
    const measuredTool = convertToolUnits(tool, unit)
    near(measuredTool.cornerRadius!, unit === 'inch' ? 0.25 : 6.35)
    near(measuredTool.cuttingLength!, unit === 'inch' ? 0.625 : 15.875)
    const library = serializeProjectToolLibrary('Test library', [measuredTool])
    const { id: _id, ...settings } = measuredTool
    deepStrictEqual(readCustomToolLibrary(library).tools[0], { ...settings, key: 'tool_1' })
    throws(() => readCustomToolLibrary(library.replace('"bowl_tray"', '"flat_endmill"')), /cornerRadius|field/)
    const unitProject = unit === 'inch' ? project : convertProjectUnits(project, unit)
    store().openProjectFromText(JSON.stringify(unitProject), null)
    const file = store().saveProject()
    const legacyView = JSON.parse(file)
    equal(legacyView.version, '3.4')
    equal(legacyView.operations[0].toolRef, null)
    equal(legacyView.operations[0].enabled, false)
    equal(listExportOperationOptions(normalizeProject(legacyView)).filter(({ exportable }) => exportable).length, 0)
    store().openProjectFromText(file, null)
    equal(store().project.operations[0].toolRef, tool.id)
    equal(store().project.operations[0].enabled, true)
    deepStrictEqual(store().project.tools[0], unitProject.tools[0])
    legacyView.tools[0].cornerRadius = 1000
    throws(() => store().openProjectFromText(JSON.stringify(legacyView), null), /cornerRadius/)
  }
  console.log('Bowl/tray Pocket geometry, replay, export and file compatibility passed.')
}
void run().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
