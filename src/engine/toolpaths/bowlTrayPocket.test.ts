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
import { projectWithFeatures } from '../../test/projectFixtures'
import { toolDefaultStepover } from '../../toolPresets'
import { readCustomToolLibrary, serializeProjectToolLibrary } from '../../toolLibrary'
import { defaultTool, newProject, rectProfile, type Operation, type Tool } from '../../types/project'
import { convertProjectUnits, convertToolUnits } from '../../utils/units'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { verifyExportedOperation } from '../gcode/exportParity'
import { runPostProcessor } from '../gcode/postprocessor'
import { createSimulationGrid } from '../simulation/grid'
import { PlaybackController } from '../simulation/playback'
import { simulateOperationHeightfield, simulateOperationHeightfieldChunked } from '../simulation/replay'
import type { SimulationGrid } from '../simulation/types'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject, toClipperPath } from './geometry'
import { generateLinkedRest } from './linkedRest'
import { pointInClipperPaths } from './modelProtection'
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

function trayProject(floor = 0.25, width = 2.5, surroundingAdd = false) {
  const base = newProject('Shallow tray', 'inch')
  const project = projectWithFeatures(base, [...(surroundingAdd ? [{
    id: 'body',
    name: 'Tray body',
    kind: 'rect' as const,
    folderId: null,
    sketch: { profile: rectProfile(0.5, 0.5, 3, 2), origin: { x: 0, y: 0 },
      orientationAngle: 0, dimensions: [], constraints: [] },
    operation: 'add' as const,
    z_top: base.stock.thickness,
    z_bottom: 0,
    visible: true,
    locked: false,
  }] : []), {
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
  near(stockAt(grid, 1.125, 1.5).z, 0.25)
  for (const x of [0.759, 0.79, 0.85, 0.92, 0.97]) {
    const sample = stockAt(grid, x, 1.5)
    const rise = 0.25 - Math.sqrt(0.25 ** 2 - (1 - sample.x) ** 2)
    near(sample.z, 0.25 + rise)
  }
  near(stockAt(grid, 0.74, 1.5).z, 0.75)
  near(stockAt(grid, 3.26, 1.5).z, 0.75)
  const chunked = await simulateOperationHeightfieldChunked(project, operation, result, simOptions)
  deepStrictEqual(chunked?.grid.topZ, grid.topZ)
  equal(chunked?.grid.profiledCutterReplay, true)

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
  const enclosingBody = trayProject(0.25, 2.5, true)
  const enclosed = computeOperationToolpath(enclosingBody, operation)!.result
  ok(enclosed.moves.length > 0, JSON.stringify(enclosed.warnings))
  const parallel: Operation = { ...operation, pocketPattern: 'parallel' }
  const parallelResult = computeOperationToolpath(enclosingBody, parallel)!.result
  ok(parallelResult.moves.length > 0, JSON.stringify(parallelResult.warnings))
  const finish: Operation = { ...parallel, pass: 'finish', finishWalls: true, finishFloor: true }
  const finishing = computeOperationToolpath(enclosingBody, finish)!.result
  ok(finishing.moves.length > 0, JSON.stringify(finishing.warnings))

  near(toolDefaultStepover({ ...tool, defaultStepover: 0.8 }), 1 / 3)
  near(toolDefaultStepover(tool), 0.29)
  for (const [operationPatch, code] of [
    [{ stepover: 0.8 }, 'bowlTrayStepover'],
    [{ entryStrategy: 'helix' }, 'bowlTrayPocketEntry'],
  ] as const) {
    const custom = { ...operation, ...operationPatch }
    const customProject = { ...project, operations: [custom] }
    const advisory = computeOperationToolpath(customProject, custom)!.result
    ok(advisory.moves.length > 0, JSON.stringify(advisory.warnings))
    ok(advisory.warnings.some((warning) => warning.code === code))
    const output = runPostProcessor({ project: customProject, definition: machine, operations: [
      { ...row, operation: custom, toolpath: advisory },
    ], options: postOptions })
    ok(output.gcode, JSON.stringify(output.warnings))
    ok(output.warnings.some((warning) => warning.code === code))
  }

  const wide = { ...parallel, stepover: 0.8 }
  const wideResult = computeOperationToolpath(project, wide)!.result
  const wideStock = simulateOperationHeightfield(project, wide, wideResult, simOptions).grid
  ok(stockAt(wideStock, 2, 1.28).z > stockAt(grid, 2, 1.28).z,
    'A wider stepover should leave more material between passes.')
  const grbl = BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!
  const verified = verifyExportedOperation({ project, definition: grbl, operation: wide, toolpath: wideResult })
  const exportedStock = simulateOperationHeightfield(project, wide, { ...wideResult, moves: verified.motion.moves }, simOptions).grid
  equal(verified.motion.status, 'verified')
  near(stockAt(exportedStock, 2, 1.28).z, stockAt(wideStock, 2, 1.28).z, 1e-4)

  const invalid = { ...project, tools: [{ ...tool, cornerRadius: tool.diameter }] }
  equal(computeOperationToolpath(invalid, operation)!.result.moves.length, 0)
  const invalidOutput = runPostProcessor({ project: invalid, definition: machine, operations: [row], options: postOptions })
  equal(invalidOutput.gcode, '')
  equal(invalidOutput.warnings[0]?.code, 'bowlTrayInvalidGeometry')
  const invalidStepdown = { ...operation, stepdown: Infinity }
  equal(computeOperationToolpath(project, invalidStepdown)!.result.moves.length, 0)
  const staleOutput = runPostProcessor({ project, definition: machine, operations: [
    { ...row, operation: invalidStepdown },
  ], options: postOptions })
  equal(staleOutput.gcode, '')
  equal(staleOutput.warnings[0]?.code, 'stepdownPositive')
  const wrongOperation: Operation = { ...operation, kind: 'edge_route_inside' }
  equal(computeOperationToolpath(project, wrongOperation)!.result.warnings[0]?.code, 'bowlTrayMillingOperationOnly')
  ok(generatePocketToolpath(trayProject(0.6), operation).moves.length > 0)
  equal(generatePocketToolpath(trayProject(0.25, 0.5), operation).moves.length, 0)
  const tooDeepTool = { ...project, tools: [{ ...tool, cuttingLength: 0.4 }] }
  ok(generatePocketToolpath(tooDeepTool, operation).warnings.some(({ code }) => code === 'cutDepthExceedsToolMax'))
  const restTool = { ...defaultTool('inch', 2), diameter: 0.1 }
  const rest: Operation = { ...operation, id: 'rest', toolRef: restTool.id, chainLink: { rootId: operation.id, role: 'rest' } }
  const stockArea = [toClipperPath([{ x: 1, y: 1 }, { x: 3, y: 1 }, { x: 3, y: 2 }, { x: 1, y: 2 }])]
  const sampleSweep = { ...result, moves: [{
    kind: 'cut' as const, from: { x: 1.1, y: 1.5, z: 0.25 }, to: { x: 2.9, y: 1.5, z: 0.25 },
  }] }
  const restResult = generateLinkedRest({ ...project, tools: [tool, restTool] }, rest, [operation], (pass, domain) => {
    if (pass.id === operation.id) return sampleSweep
    ok(domain, 'the linked Rest pass must receive depth-aware coverage')
    const hasRestAt = (z: number, y: number) => pointInClipperPaths(domain.area(z, stockArea, stockArea), { x: 2, y })
    equal(hasRestAt(0.25, 1.5), false, 'the tool cleared material along its centerline')
    equal(hasRestAt(0.25, 1.75), true, 'the rounded flank leaves stock at the floor')
    equal(hasRestAt(0.5, 1.75), false, 'the full cutting width reached the same point higher up')
    return { ...result, operationId: pass.id, moves: [] }
  })
  ok(restResult.generatedRestRegions?.length)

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
