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

import assert from 'node:assert/strict'
import { defaultTool, newProject, rectProfile } from '../../types/project'
import type { Operation, Project, SketchFeature, Tool } from '../../types/project'
import { projectWithFeatures } from '../../test/projectFixtures'
import { getTextFontOptions } from '../../text'
import { useProjectStore } from '../../store/projectStore'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { convertProjectUnits } from '../../utils/units'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { simulateReplayItemsHeightfield } from '../simulation/replay'
import type { ToolpathResult } from './types'
import { buildSimulationSetupInput } from '../../app/simulationSetup'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { runPostProcessor } from '../gcode/postprocessor'
import { computeOperationToolpath } from './generateOperation'
import { flatBottomTarget } from './flatBottomVCarveTarget'
import { flatBottomFloor } from './flatBottomVCarveGeometry'
import { normalizeToolForProject } from './geometry'
import { differenceClipperPaths, pointInClipperPaths } from './modelProtection'

function feature(id: string, operation: SketchFeature['operation'], text?: string): SketchFeature {
  return {
    id, name: id, kind: text ? 'text' : 'polygon',
    ...(text ? { text: { text, style: 'outline', fontId: getTextFontOptions('outline')[0].id, size: 26 } } : {}),
    operation, folderId: null, visible: true, locked: false, z_top: 20, z_bottom: 18,
    sketch: {
      profile: text ? rectProfile(35, 30, 26, 28) : rectProfile(10, 10, 75, 60),
      origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [],
    },
  }
}

function fixture(text: string, mode: 'recessed' | 'pocket' | 'raised' | 'open'): Project {
  const tools: Tool[] = [
    { ...defaultTool('mm', 1), id: 'flat', diameter: 2, maxCutDepth: 12, type: 'flat_endmill' },
    { ...defaultTool('mm', 2), id: 'cone', diameter: 12, maxCutDepth: 8, type: 'v_bit', vBitAngle: 60 },
  ]
  const blank = { ...newProject('Flat-bottom V-carve', 'mm'), tools }
  const letter = feature('Letter ' + text, mode === 'recessed' ? 'subtract' : 'add', text)
  const project = projectWithFeatures(blank, mode === 'recessed' || mode === 'open'
    ? [letter] : [feature('Pocket', 'subtract'), letter])
  const target = { source: 'features' as const, featureIds: [mode === 'pocket' ? 'Pocket' : letter.id] }
  const clearance: Operation = {
    ...defaultOperationForTarget(project, 'pocket', 'rough', target, 0),
    id: 'clearance', name: 'Clearance', toolRef: tools[0].id, stepdown: 1, stepover: 0.4,
    stockToLeaveAxial: 0, stockToLeaveRadial: 0, arcFittingEnabled: false,
    flatBottomVCarve: {},
  }
  const finish: Operation = {
    ...defaultOperationForTarget(project, 'v_carve_medial', 'finish', target, 1),
    id: 'finish', name: 'Walls', toolRef: tools[1].id, maxCarveDepth: 4, arcFittingEnabled: false,
    chainLink: { rootId: clearance.id, role: 'required' },
  }
  return { ...project, operations: [clearance, finish] }
}

function targetFor(project: Project) {
  const resolved = flatBottomTarget(project, project.operations[0])
  assert.ok('target' in resolved, JSON.stringify(resolved))
  return resolved.target
}

function pathFor(project: Project, index: number) {
  const result = computeOperationToolpath(project, project.operations[index])?.result
  assert.ok(result)
  return result
}

function heightAfter(project: Project, passes: readonly ToolpathResult[]): (x: number, y: number) => number {
  const items = passes.map((toolpath) => {
    const operation = project.operations.find(({ id }) => id === toolpath.operationId)
    assert.ok(operation)
    const cutter = project.tools.find(({ id }) => id === operation.toolRef)
    assert.ok(cutter)
    const tool = normalizeToolForProject(cutter, project)
    return {
      operationId: operation.id,
      operationName: operation.name,
      toolRef: tool.id,
      toolType: tool.type,
      toolRadius: tool.radius,
      vBitAngle: tool.vBitAngle,
      toolpath,
    }
  })
  const { grid } = simulateReplayItemsHeightfield(project, items, { targetLongAxisCells: 300 })
  return (x, y) => grid.topZ[Math.floor((y - grid.originY) / grid.cellSize) * grid.cols
    + Math.floor((x - grid.originX) / grid.cellSize)]
}

const pocket = fixture('B', 'pocket')
const pocketTarget = targetFor(pocket)
assert.equal(pocketTarget.floorZ, 18)
assert.equal(pocketTarget.regions.length, 3, 'raised B leaves two disconnected enclosed openings')
assert.equal(pocketTarget.walls.filter(({ bevel }) => bevel).length, 4, 'pocket, letter outline, and its two counters')

const raised = fixture('B', 'raised')
const raisedTarget = targetFor(raised)
assert.equal(differenceClipperPaths(pocketTarget.opening, raisedTarget.opening).length, 0)
assert.equal(differenceClipperPaths(raisedTarget.opening, pocketTarget.opening).length, 0)
assert.equal(raisedTarget.walls.filter(({ bevel }) => bevel).length, 3)
const pocketRoot = pocket.operations[0]
const skipOuter = {
  ...pocket,
  operations: [{ ...pocketRoot, flatBottomVCarve: { excludedWallIds: ['Pocket'] } }, pocket.operations[1]],
}
const onlyLetter = targetFor(skipOuter)
assert.deepEqual(onlyLetter.walls.map(({ id, bevel }) => [id, bevel]), raisedTarget.walls.map(({ id, bevel }) => [id, bevel]))
const width = 2 * Math.tan(Math.PI / 6)
assert.ok(!pointInClipperPaths(flatBottomFloor(pocketTarget.opening, pocketTarget.walls, width), { x: 10.5, y: 40 }))
assert.ok(pointInClipperPaths(flatBottomFloor(raisedTarget.opening, raisedTarget.walls, width), { x: 10.5, y: 40 }))

const recessed = targetFor(fixture('B', 'recessed'))
assert.equal(recessed.regions.length, 1)
assert.equal(recessed.regions[0].islands.length, 2, 'the counters of recessed text are protected islands')
const openProject = fixture('A', 'open')
const openA = targetFor(openProject)
assert.equal(openA.floorZ, 18, 'flush lettering clears down to its modeled base')
assert.ok(pointInClipperPaths(openA.opening, { x: 1, y: 1 }))
assert.equal(openA.regions.length, 2)
assert.equal(openA.walls.filter(({ bevel }) => bevel).length, 2)
const panel = { ...feature('Panel', 'add'), z_top: 19, z_bottom: 10 }
const openPanel = projectWithFeatures(openProject, [panel, feature('Letter A', 'add', 'A')])
assert.equal(targetFor(openPanel).floorZ, 19, 'proud lettering clears to the modeled panel surface')
assert.ok(pointInClipperPaths(targetFor(openPanel).opening, { x: 11, y: 11 }))
assert.ok(!pointInClipperPaths(targetFor(openPanel).opening, { x: 1, y: 1 }), 'use the modeled panel edge even when the letter rim is above it')

const deeperPocket = {
  ...raised,
  features: raised.features.map((part) => part.id === 'Pocket' ? { ...part, z_bottom: 17 } : part),
}
assert.equal(targetFor(deeperPocket).floorZ, 17, 'raised text in a pocket follows the pocket floor')
assert.ok(pathFor(deeperPocket, 0).moves.some(({ kind, to }) => kind === 'cut' && to.z === 17))
const island = feature('Lower island', 'add')
island.z_top = 19
island.z_bottom = 10
island.sketch.profile = rectProfile(16, 22, 10, 10)
const steppedPocket = projectWithFeatures(pocket, [feature('Pocket', 'subtract'), feature('Letter B', 'add', 'B'), island])
const pocketClear = pathFor(steppedPocket, 0)
assert.ok(pocketClear.moves.some(({ kind, to }) => kind === 'cut' && to.z === 19))
const pocketHeight = heightAfter(steppedPocket, [pocketClear])
assert.equal(pocketHeight(21, 27), 19, 'the upper Pocket band clears the island top without milling through it')
assert.equal(pocketHeight(33, 27), 18)
assert.equal(targetFor(steppedPocket).walls.find(({ id }) => id === island.id)?.bevel, true)

const shelf = { ...island, sketch: { ...island.sketch, profile: rectProfile(24, 16, 45, 48) } }
const shelfLetter = { ...feature('Letter B', 'add', 'B'), z_bottom: 10 }
const shelfPocket = projectWithFeatures(pocket, [feature('Pocket', 'subtract'), shelfLetter, shelf])
const shelfTarget = targetFor(shelfPocket)
const letterWalls = shelfTarget.walls.filter(({ id }) => id.startsWith('Letter B:text:'))
assert.equal(letterWalls.length, 3, 'the letter and both counters survive wall discovery above the lower shelf')
assert.ok(letterWalls.every(({ selectable, bevel }) => selectable && bevel))
assert.deepEqual(shelfTarget.wallSections.map(({ topZ, floorZ, walls }) => [topZ, floorZ, walls.length]), [
  [20, 18, 1], [20, 19, 3], [19, 18, 1],
])
const shelfClear = pathFor(shelfPocket, 0)
assert.ok(shelfClear.warnings.every(({ code }) => code !== 'bandEmptySubject'))
const shelfFinish = pathFor(shelfPocket, 1)
for (let index = 1; index < shelfFinish.moves.length; index += 1) {
  assert.deepEqual(shelfFinish.moves[index].from, shelfFinish.moves[index - 1].to, 'record safe moves between wall heights')
}
assert.ok(shelfFinish.moves.some(({ kind, to }) => kind === 'cut' && to.z === 19 && to.x > 32 && to.x < 64))
assert.ok(shelfFinish.moves.some(({ kind, to }) => kind === 'cut' && to.z === 18 && to.x > 22 && to.x < 24))
const shelfLetterOnly = {
  ...shelfPocket,
  operations: [
    { ...shelfPocket.operations[0], flatBottomVCarve: { excludedWallIds: ['Pocket', shelf.id] } },
    shelfPocket.operations[1],
  ],
}
const letterFinish = pathFor(shelfLetterOnly, 1)
assert.ok(letterFinish.moves.some(({ kind }) => kind === 'cut'))
assert.ok(letterFinish.moves.every(({ to }) => to.z >= 19), 'deselecting the shelf and pocket leaves only the upper bevel')


const surfaceClear = pathFor(openPanel, 0)
const surfaceHeight = heightAfter(openPanel, [surfaceClear])
for (const [x, y] of [[10.2, 10.2], [84.8, 10.2], [10.2, 69.8], [84.8, 69.8]]) {
  assert.equal(surfaceHeight(x, y), 19, 'Surface Clean coverage clears the free panel corner')
}
assert.ok(surfaceClear.moves.some(({ kind, to }) => kind === 'cut' && (to.x < 10 || to.x > 85)))

const clearance = pathFor(raised, 0)
const finishing = pathFor(raised, 1)
assert.ok(clearance.moves.some(({ kind, to }) => kind === 'cut' && to.z === 18), JSON.stringify(clearance.warnings))
assert.ok(finishing.moves.some(({ kind, to }) => kind === 'cut' && to.z === 18), JSON.stringify(finishing.warnings))
assert.ok(finishing.moves.every(({ to }) => to.z >= 18))
assert.ok(finishing.moves.some(({ kind, to }) => kind === 'cut' && to.z > 18 && to.z < 20), 'V-bit rises into corners')
const capped = { ...raised, operations: [raised.operations[0], { ...raised.operations[1], maxCarveDepth: 1 }] }
const shallow = pathFor(capped, 1)
assert.ok(shallow.moves.length > 0)
assert.ok(shallow.moves.every(({ to }) => to.z >= 19))
assert.ok(shallow.warnings.some(({ code }) => code === 'flatBottomWallIncomplete'))
const toolChanged = { ...raised, tools: [raised.tools[0], { ...raised.tools[1], vBitAngle: 90 }] }
const widerBevel = pathFor(toolChanged, 0)
assert.notDeepEqual(widerBevel.generatedRestRegions, clearance.generatedRestRegions)
assert.ok(differenceClipperPaths(raisedTarget.opening, flatBottomFloor(raisedTarget.opening, raisedTarget.walls, width)).length > 0)

const input = buildSimulationSetupInput(raised, raised.setups[0], new Map([[clearance.operationId, clearance], [finishing.operationId, finishing]]))
assert.deepEqual(input?.operations.map(({ id }) => id), ['clearance', 'finish'])
const definition = BUNDLED_DEFINITIONS.find(({ id }) => id === 'linuxcnc')
assert.ok(definition)
const rows = raised.operations.map((operation, index) => ({
  operation,
  tool: normalizeToolForProject(raised.tools[index], raised),
  toolpath: index === 0 ? clearance : finishing,
}))
const exported = runPostProcessor({ project: raised, definition, operations: rows, options: { emitToolChanges: true, emitCoolant: false } })
assert.ok(exported.gcode, JSON.stringify(exported.warnings))
const missing = runPostProcessor({ project: raised, definition, operations: rows.slice(1), options: { emitToolChanges: true, emitCoolant: false } })
assert.equal(missing.gcode, '')
assert.ok(missing.warnings.some(({ code }) => code === 'restChainMissingPrerequisite'))

useProjectStore.setState({ project: raised })
const encoded = JSON.parse(useProjectStore.getState().saveProject())
assert.ok(encoded.operations.every((operation: Operation) => !operation.enabled && operation.toolRef === null))
encoded.operations[0].flatBottomVCarve.floorDepth = 0.25
const reopened = decodeProjectFormat(encoded).project
assert.ok(reopened.operations.every((operation) => operation.enabled && operation.toolRef))
assert.deepEqual(reopened.operations.map(({ chainLink }) => chainLink), raised.operations.map(({ chainLink }) => chainLink))
assert.deepEqual(reopened.operations[0].flatBottomVCarve, {}, 'test-build depth overrides are discarded on reopen')
assert.equal(targetFor(reopened).floorZ, 18)
assert.equal(targetFor(convertProjectUnits(reopened, 'inch')).floorZ, 18 / 25.4)
useProjectStore.getState().createRestOperation(raised.operations[0].id)
assert.deepEqual(useProjectStore.getState().project.operations.map(({ chainLink }) => chainLink?.role), [undefined, 'rest', 'required'])
useProjectStore.getState().deleteOperation(raised.operations[0].id)
assert.equal(useProjectStore.getState().project.operations.length, 0)
useProjectStore.getState().undo()
assert.equal(useProjectStore.getState().project.operations.length, 3)

console.log('Flat-bottom V-carve geometry, depth and linked-pass checks passed')
