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
import { defaultTool, newProject, rectProfile, roundStock } from '../../types/project'
import { squareStock } from '../../types/barStock'
import type { Operation, Project, SketchFeature, Tool } from '../../types/project'
import { projectWithFeatures, withBottomSetup } from '../../test/projectFixtures'
import { checkLetteringCase, letteringProject, type LetteringCase } from '../../test/vcarveLettering'
import { letteringVerdict } from '../../test/vcarveLetteringCases'
import { getTextFontOptions } from '../../text'
import { useProjectStore } from '../../store/projectStore'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { defaultSetupForFace } from '../../store/helpers/provisionalSetup'
import { aroundFrame, unwrapPoint } from '../aroundFrame'
import { convertProjectUnits } from '../../utils/units'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { simulateReplayItemsHeightfield } from '../simulation/replay'
import type { ToolpathResult } from './types'
import { computeSimulationResult } from '../../app/simulationCompute'
import { buildSimulationSetupInput } from '../../app/simulationSetup'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { runPostProcessor } from '../gcode/postprocessor'
import { verifyExportedOperation } from '../gcode/exportParity'
import { computeOperationToolpath } from './generateOperation'
import { generateFlatBottomVCarve } from './flatBottomVCarve'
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

const connectedCorners = pathFor(pocket, 1)
assert.ok(connectedCorners.moves.filter(({ kind }) => kind === 'plunge').length <= 20,
  'each corner cleanup uses connected runs instead of re-entering for individual graph edges')
assert.ok(connectedCorners.moves.some(({ kind, from, to }) => kind === 'cut' && from.z !== to.z),
  'connected cleanup still cuts the V ramps')

// Outlines and corners are not listed in a useful cutting order (#1591).
const wordTravel = pathFor(fixture('BOARD', 'pocket'), 1).moves.filter(({ kind }) => kind === 'rapid')
  .reduce((sum, { from, to }) => sum + Math.hypot(to.x - from.x, to.y - from.y), 0)
assert.ok(wordTravel < 300, `walls and corners are cut nearest first: ${wordTravel.toFixed(0)} mm of travel`)

const clearance = pathFor(raised, 0)
const finishing = pathFor(raised, 1)
assert.ok(clearance.moves.some(({ kind, to }) => kind === 'cut' && to.z === 18), JSON.stringify(clearance.warnings))
assert.ok(finishing.moves.some(({ kind, to }) => kind === 'cut' && to.z === 18), JSON.stringify(finishing.warnings))
assert.ok(finishing.moves.every(({ to }) => to.z >= 18))
assert.ok(finishing.moves.some(({ kind, to }) => kind === 'cut' && to.z > 18 && to.z < 20), 'V-bit rises into corners')
// Worker snapshots can reuse a successful prerequisite, including the whole Rest prefix.
const pocketFeature = feature('Pocket', 'subtract')
pocketFeature.sketch.profile = rectProfile(10, 10, 8, 6)
const cachePocket = projectWithFeatures(pocket, [pocketFeature])
const [cacheClearance, cacheFinish] = cachePocket.operations
const cacheRest: Operation = {
  ...cacheClearance,
  id: 'rest',
  name: 'Rest',
  flatBottomVCarve: undefined,
  toolRef: 'fine',
  chainLink: { rootId: cacheClearance.id, role: 'rest' },
}
const cacheProject = {
  ...cachePocket,
  tools: [...cachePocket.tools, { ...cachePocket.tools[0], id: 'fine', diameter: 1 }],
  operations: [cacheClearance, cacheRest, cacheFinish],
}
const validatedFlatBottomClearance = new Set<string>()
const snapshotOptions = { validatedFlatBottomClearance }
assert.ok(computeOperationToolpath(cacheProject, cacheClearance, snapshotOptions)?.result.moves.length)
assert.deepEqual([...validatedFlatBottomClearance], ['clearance'])
const coldFinish = computeOperationToolpath(cacheProject, cacheFinish, snapshotOptions)
assert.ok(coldFinish?.result.moves.length)
assert.deepEqual([...validatedFlatBottomClearance], ['clearance'])
computeOperationToolpath(cacheProject, cacheRest, snapshotOptions)
assert.deepEqual([...validatedFlatBottomClearance], ['clearance', 'rest'])
assert.deepEqual(computeOperationToolpath(cacheProject, cacheFinish, snapshotOptions), coldFinish)
const fastFinish = generateFlatBottomVCarve(cacheProject, cacheFinish, cacheProject.operations, () => {
  assert.fail('wall finishing must not regenerate an already validated Rest prefix')
}, undefined, validatedFlatBottomClearance)
assert.ok(fastFinish.moves.length)

const editedProject = {
  ...cacheProject,
  tools: cacheProject.tools.map((tool) => tool.id === 'fine' ? { ...tool, diameter: 2 } : tool),
}
const editedSnapshot = { validatedFlatBottomClearance: new Set<string>() }
computeOperationToolpath(editedProject, cacheRest, editedSnapshot)
assert.equal(editedSnapshot.validatedFlatBottomClearance.size, 0)
const blockedFinish = computeOperationToolpath(editedProject, cacheFinish, editedSnapshot)?.result
assert.ok(blockedFinish)
assert.equal(blockedFinish.moves.length, 0)
assert.equal(blockedFinish.warnings[0]?.code, 'restChainInvalidPass')

const capped = { ...raised, operations: [raised.operations[0], { ...raised.operations[1], maxCarveDepth: 1 }] }
const shallow = pathFor(capped, 1)
assert.ok(shallow.moves.length > 0)
assert.ok(shallow.moves.every(({ to }) => to.z >= 19))
assert.ok(shallow.warnings.some(({ code }) => code === 'flatBottomWallIncomplete'))
// Skeleton depths a few microns too deep used to drop whole wall cuts (#1569).
for (const glyph of [{ char: '+', fontId: 'optimer_regular' }, { char: '@', fontId: 'droid_serif_bold' }] as const) {
  const letter: LetteringCase = { operation: 'flatPocketed', source: 'text', glyph, bitAngle: 90 }
  assert.ok(pathFor(letteringProject(letter).project, 1).warnings.every(({ code }) => code !== 'flatBottomWallIncomplete'),
    `${glyph.char}: a wall with room for the bit is not reported unfinished`)
  assert.deepEqual(letteringVerdict(checkLetteringCase(letter)), { status: 'correct', messages: [] })
}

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
for (const [index, row] of rows.entries()) {
  const single = runPostProcessor({ project: raised, definition, operations: [row], options: { emitToolChanges: true, emitCoolant: false } })
  assert.equal(single.stats.operationCount, 1)
  assert.match(single.gcode, /Linked machining sequence/)
  assert.ok(single.gcode.includes(index === 0 ? '2. Walls [run after this file]' : '1. Clearance [run before this file]'))
  assert.ok(single.gcode.includes(`${index + 1}. ${row.operation.name} [in this file]`))
}

const verifiedWalls = verifyExportedOperation({ project: raised, definition, ...rows[1] })
assert.equal(verifiedWalls.motion.status, 'verified', 'Verify posts the linked wall pass on its own')
assert.equal(verifiedWalls.parity.verdict, 'verified')
assert.equal(verifiedWalls.parity.deviationCount, 0)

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

function onAround(mode: 'recessed' | 'pocket' | 'open') {
  const flat = fixture('B', mode)
  const stock = roundStock(40, mode === 'open' ? 38 : 60, 'x')
  const frame = aroundFrame(stock)
  const base: Project = { ...flat, stock, featureDefinitions: {}, meta: { ...flat.meta, projectType: 'rotary' } }
  const setup = { ...defaultSetupForFace('around', base), id: 'around' }
  const seam = frame.sheetStart + frame.circumference
  const pocket = feature('Pocket', 'subtract')
  pocket.sketch.profile = rectProfile(14, seam - 13, 29, 26)
  const letter = feature('Letter B', mode === 'recessed' ? 'subtract' : 'add', 'B')
  letter.sketch.profile = mode === 'pocket'
    ? rectProfile(25, seam - 7, 11, 14)
    : rectProfile(mode === 'open' ? 9 : 25, seam - 10, 20, 22)
  const parts = mode === 'pocket' ? [pocket, letter] : [letter]
  const project = projectWithFeatures(base, parts.map((part) => ({
    ...part, authoringFace: 'around', z_top: 40, z_bottom: 38,
  })))
  project.setups.push(setup)
  project.activeSetupId = setup.id
  project.operations = flat.operations.map((operation) => ({
    ...operation, setupId: setup.id, stepover: mode === 'pocket' ? 0.65 : 0.4, ...(mode === 'open' ? { pocketPattern: 'parallel' as const } : {}),
  }))
  return { project, setup, frame }
}

for (const mode of ['recessed', 'pocket', 'open'] as const) {
  const { project, setup, frame } = onAround(mode)
  const rough = pathFor(project, 0)
  const finish = pathFor(project, 1)
  assert.ok(rough.flatBottomPreview?.walls.some(({ bevel }) => bevel), mode)
  assert.equal(rough.flatBottomPreview?.floorDepth, 2)
  for (const result of [rough, finish]) {
    assert.ok(result.moves.some(({ kind, to }) => kind === 'cut' && Math.abs(to.z - 38) < 1e-8),
      `${mode} ${result.operationId}: ${JSON.stringify(result.warnings)}`)
    assert.ok(result.moves.every(({ to }) => to.a !== undefined && to.z >= 38))
    const cuts = result.moves.filter(({ kind }) => kind === 'cut').map(({ to }) => to.a!)
    assert.ok(cuts.some((a) => a < 180) && cuts.some((a) => a > 180), `${mode} ${result.operationId} wraps across the seam`)
  }

  assert.ok(finish.warnings.every(({ code }) => code !== 'flatBottomWallIncomplete'), `${mode}: every wall cut fits (#1569)`)

  if (mode === 'pocket') {
    const map = new Map([[rough.operationId, rough], [finish.operationId, finish]])
    const input = buildSimulationSetupInput(project, setup, map)
    assert.deepEqual(input?.operations.map(({ id }) => id), ['clearance', 'finish'])
    assert.ok(finish.moves.some(({ kind, to }) => kind === 'cut' && Math.abs(unwrapPoint(to, frame).y - (frame.zero + frame.circumference / 2)) < 7))
    const { grid, stats } = computeSimulationResult({
      setupInput: input, project, simulationMode: 'visible', simulationDetailCells: 250, selectedInSetup: null, paths: map,
    })
    assert.ok(stats.processedMoveCount > 0)
    const at = (x: number, y: number) => grid.topZ[Math.floor((y - grid.originY) / grid.cellSize) * grid.cols
      + Math.floor((x - grid.originX) / grid.cellSize)]
    for (const y of [frame.sheetStart + 2, frame.sheetStart + frame.circumference - 2]) {
      assert.ok(Math.abs(at(20, y) - 18) < 0.08, 'the floor is cleared at the seam from both directions')
      assert.equal(at(11, y), 20, 'the outside of the pocket keeps its full radius')
    }
    const rotaryDefinition = { ...definition, rotary: { about: 'x' as const, drive: 'own' as const, reversed: false, inverseTimeFeed: { on: 'G93', off: 'G94' } } }
    const posted = runPostProcessor({ project, definition: rotaryDefinition, operations: project.operations.map((operation, index) => ({
      operation, tool: normalizeToolForProject(project.tools[index], project), toolpath: map.get(operation.id)!,
    })), options: { emitToolChanges: true, emitCoolant: false } })
    assert.match(posted.gcode, /\bA-?\d/, JSON.stringify(posted.warnings))
  }
}

const { project: wrappedPocket } = onAround('pocket')
const aroundWithRest = { ...wrappedPocket, features: wrappedPocket.features.filter(({ id }) => id === 'Pocket') }
aroundWithRest.tools.push({ ...aroundWithRest.tools[0], id: 'fine', diameter: 1 })
aroundWithRest.operations.splice(1, 0, {
  ...aroundWithRest.operations[0], id: 'rest', flatBottomVCarve: undefined,
  toolRef: 'fine', chainLink: { rootId: 'clearance', role: 'rest' },
})
const aroundRest = pathFor(aroundWithRest, 1)
assert.ok(aroundRest.moves.some(({ kind, to }) => kind === 'cut' && to.a !== undefined), JSON.stringify(aroundRest.warnings))
assert.ok(pathFor(aroundWithRest, 2).moves.some(({ kind }) => kind === 'cut'))
const unsafe = { ...aroundWithRest, features: aroundWithRest.features.map((part) => (
  part.id === 'Pocket' ? { ...part, z_bottom: 20 } : part
)) }
const blockedCentreline = pathFor(unsafe, 0)
assert.equal(blockedCentreline.moves.length, 0)
assert.ok(blockedCentreline.warnings.some(({ code }) => code === 'aroundCentreline'))

const squareSource = onAround('pocket').project
const squareBase = { ...squareSource, stock: squareStock(40, 105, 'x'), features: [], featureDefinitions: {}, operations: [] }
useProjectStore.setState({ project: squareBase })
const turn = useProjectStore.getState().addRotarySolid({ kind: 'turn', start: 9, length: 86, diameter: 32 })
assert.ok(turn.ok)
const onTurn = { ...feature('Pocket', 'subtract'), authoringFace: 'around' as const, z_top: 36, z_bottom: 34 }
onTurn.sketch.profile = rectProfile(24, 7, 51, 21)
const square = projectWithFeatures(useProjectStore.getState().project, [...useProjectStore.getState().project.features, onTurn])
square.operations = squareSource.operations
for (const [index] of square.operations.entries()) {
  const result = pathFor(square, index)
  assert.ok(result.moves.some(({ kind, to }) => kind === 'cut' && to.z === 34 && to.a !== undefined), JSON.stringify(result.warnings))
}
const unturned = projectWithFeatures({ ...squareBase, operations: square.operations }, [onTurn])
assert.equal(pathFor(unturned, 0).moves.length, 0)
assert.equal(pathFor(unturned, 1).moves.length, 0)

const bottom = withBottomSetup(pocket, { operationIds: pocket.operations.map(({ id }) => id) })
const bottomProject = { ...bottom, features: bottom.features.map((part) => ({
  ...part, authoringFace: 'bottom' as const, z_top: 2, z_bottom: 0,
})) }
assert.ok(pathFor(bottomProject, 1).moves.some(({ kind, to }) => kind === 'cut' && to.z === 2))

console.log('Flat-bottom V-carve geometry, depth and linked-pass checks passed')
