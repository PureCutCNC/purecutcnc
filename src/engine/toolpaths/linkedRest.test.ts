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
import ClipperLib from 'clipper-lib'
import { newProject, defaultTool, polygonProfile, rectProfile } from '../../types/project'
import type { Operation, Project, SketchFeature } from '../../types/project'
import { projectWithFeatures } from '../../test/projectFixtures'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { buildSimulationSetupInput } from '../../app/simulationSetup'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { runPostProcessor } from '../gcode/postprocessor'
import { computeOperationToolpath } from './generateOperation'
import { DEFAULT_CLIPPER_SCALE, normalizeToolForProject } from './geometry'
import { growAreas, sweepPaths } from './linkedRest'
import { differenceClipperPaths, pointInClipperPaths } from './modelProtection'
import { STAY_DOWN_SOURCE } from './stayDown'
import type { ClipperPath, ToolpathResult } from './types'

function shape(id: string, operation: SketchFeature['operation'], profile: SketchFeature['sketch']['profile'], top: number): SketchFeature {
  return {
    id, name: id, kind: 'polygon', folderId: null, operation, z_top: top, z_bottom: 1, visible: true, locked: false,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  }
}

function fixture(endX = 44): Project {
  const blank = newProject('Cumulative Rest', 'mm')
  const base: Project = {
    ...blank,
    meta: { ...blank.meta, units: 'mm' },
    stock: { ...blank.stock, shape: 'block', profile: rectProfile(0, 0, 55, 45), thickness: 8 },
    tools: [10, 4, 2].map((diameter, index) => ({
      ...defaultTool('mm', index + 1), diameter, id: 'cutter-' + index, name: 'Cutter ' + diameter,
      type: 'flat_endmill', maxCutDepth: 12,
    })),
  }
  const boundary = polygonProfile([
    { x: 5, y: 5 }, { x: 31, y: 5 }, { x: 31, y: 16 }, { x: endX, y: 16 },
    { x: endX, y: 19 }, { x: 31, y: 19 }, { x: 31, y: 34 }, { x: 5, y: 34 },
  ])
  const project = projectWithFeatures(base, [
    shape('pocket', 'subtract', boundary, 8),
    shape('island', 'add', rectProfile(20, 22, 4, 4), 6),
    shape('manual-region', 'region', rectProfile(2, 3, 40, 34), 8),
  ])
  const target = { source: 'features' as const, featureIds: ['pocket', 'manual-region'] }
  const rough = {
    ...defaultOperationForTarget(project, 'pocket', 'rough', target, 0),
    id: 'rough', name: 'Rough', toolRef: project.tools[0].id, enabled: true, showToolpath: true,
    stepdown: 2, stepover: 0.4, stockToLeaveRadial: 0, stockToLeaveAxial: 0,
    pocketPattern: 'offset' as const, cornerRelief: 'none' as const, entryStrategy: 'plunge' as const,
  }
  const makeRest = (id: string, index: number): Operation => ({
    ...rough, id, name: id, toolRef: project.tools[index].id, chainLink: { role: 'rest', rootId: rough.id },
  })
  return { ...project, operations: [rough, makeRest('middle rest', 1), makeRest('fine rest', 2)] }
}

function generate(project: Project, operation: Operation): ToolpathResult {
  const envelope = computeOperationToolpath(project, operation)
  assert(envelope)
  return envelope.result
}

function cutsIntoBranch(path: ToolpathResult): boolean {
  return path.moves.some((move) => move.kind === 'cut' && move.to.x > 38 && move.to.z <= 2)
}

const project = fixture()
const [rough, middle, fine] = project.operations
const paths = project.operations.map((operation) => generate(project, operation))
assert(paths[0].moves.length > 0)
assert(paths[1].moves.length > 0)
assert(!cutsIntoBranch(paths[0]) && !cutsIntoBranch(paths[1]))
assert(cutsIntoBranch(paths[2]), 'the smallest cutter reaches the narrow arm')
assert(paths[2].generatedRestRegions && paths[2].generatedRestRegions.length >= 3, 'rest stock is depth dependent')
assert(paths[2].moves.filter((move) => move.kind === 'cut').every((move) => move.to.x <= 42.01), 'the cutter centre stays inside the manual Region')
assert(!paths[2].moves.some((move) => move.kind === 'cut' && move.to.z < 6
  && move.to.x > 20 && move.to.x < 24 && move.to.y > 22 && move.to.y < 26), 'the island stays intact')

const shortened = { ...project, operations: [rough, fine] }
const afterRemoval = generate(shortened, fine)
assert(cutsIntoBranch(afterRemoval))
assert.notDeepEqual(afterRemoval.generatedRestRegions, paths[2].generatedRestRegions, 'middle coverage is subtracted from the fine pass')
const noCutMiddle = { ...middle, stockToLeaveRadial: 20 }
const clearances = { ...project, operations: [rough, noCutMiddle, fine] }
const noCutPath = generate(clearances, noCutMiddle)
assert.equal(noCutPath.moves.length, 0)
assert(!noCutPath.warnings.some(({ code }) => code === 'restNothingToCut'), 'that message is for 3D rough only')
assert(cutsIntoBranch(generate(clearances, fine)), 'a valid pass without reachable stock allows the next cutter to try')

// Stock left on the walls on purpose is not left over (#1511), so no pass runs along it.
const cutLength = (leave: number): number => {
  const operations = project.operations.map((operation) => ({ ...operation, stockToLeaveRadial: leave }))
  return generate({ ...project, operations }, operations[1]).moves
    .filter(({ kind, source }) => kind === 'cut' && source !== STAY_DOWN_SOURCE)
    .reduce((sum, { from, to }) => sum + Math.hypot(to.x - from.x, to.y - from.y), 0)
}
assert(cutLength(0) > 0)
assert(cutLength(0.2) < cutLength(0) * 1.1, 'stock to leave adds no passes along the walls')

const editedShape = fixture(37)
assert(!cutsIntoBranch(generate(editedShape, editedShape.operations[2])), 'the latest outline limits each Rest cut')

const alteredTool = { ...project, tools: project.tools.map((tool, index) => index === 1 ? { ...tool, diameter: 5 } : tool) }
assert.notDeepEqual(generate(alteredTool, fine).generatedRestRegions, paths[2].generatedRestRegions)
const missingTool = { ...project, tools: [project.tools[0], project.tools[2]] }
assert.equal(generate(missingTool, fine).warnings[0]?.code, 'restChainInvalidPass')
const invalidOrder = { ...project, operations: [middle, rough, fine] }
assert.equal(generate(invalidOrder, middle).warnings[0]?.code, 'restChainInvalidLink')
const cycle = { ...project, operations: [{ ...rough, chainLink: { rootId: fine.id, role: 'rest' as const } }, middle, fine] }
assert.equal(generate(cycle, fine).warnings[0]?.code, 'restChainInvalidLink')

const scoped = buildSimulationSetupInput(project, project.setups[0], new Map(paths.map((path) => [path.operationId, path])))
assert.deepEqual(scoped?.operations.map((operation) => operation.id), project.operations.map((operation) => operation.id))

const definition = BUNDLED_DEFINITIONS.find((definition) => definition.id === 'linuxcnc')
assert(definition)
const rows = project.operations.map((operation, index) => ({
  operation, tool: normalizeToolForProject(project.tools[index], project), toolpath: paths[index],
}))
const posted = runPostProcessor({ project, definition, operations: rows, options: { emitToolChanges: true, emitCoolant: false } })
assert.equal(posted.stats.operationCount, 3, 'all three single-tool passes reach the post')
assert(posted.gcode.indexOf(rough.name) < posted.gcode.indexOf(middle.name))
assert(posted.gcode.indexOf(middle.name) < posted.gcode.indexOf(fine.name))
const incomplete = runPostProcessor({ project, definition, operations: [rows[0], rows[2]], options: { emitToolChanges: true, emitCoolant: false } })
assert.equal(incomplete.gcode, '')
assert(incomplete.warnings.some((warning) => warning.code === 'restChainMissingPrerequisite' && warning.params?.prerequisite === middle.name))
const separately = runPostProcessor({ project, definition, operations: [rows[2]], options: { emitToolChanges: true, emitCoolant: false } })
assert.equal(separately.stats.operationCount, 1)
assert(separately.gcode.includes(`1. ${rough.name} [run before this file]`))
assert(separately.gcode.includes(`2. ${middle.name} [run before this file]`))
assert(separately.gcode.includes(`3. ${fine.name} [in this file]`))
const shopbot = BUNDLED_DEFINITIONS.find(({ id }) => id === 'shopbot')
assert(shopbot)
const sbp = runPostProcessor({ project, definition: shopbot, operations: [rows[2]], options: { emitToolChanges: false, emitCoolant: false } })
assert.equal(sbp.stats.operationCount, 1)
assert.match(sbp.gcode, /^' Linked machining sequence$/m)
assert.ok(sbp.gcode.includes(`' 1. ${rough.name} [run before this file]`))
const reordered = runPostProcessor({ project, definition, operations: [rows[2], rows[1]], options: { emitToolChanges: true, emitCoolant: false } })
assert.equal(reordered.gcode, '')
assert(reordered.warnings.some(({ code }) => code === 'restChainMissingPrerequisite'))
const invalidGeometry = runPostProcessor({
  project: missingTool, definition, operations: [{ ...rows[2], toolpath: generate(missingTool, fine) }],
  options: { emitToolChanges: true, emitCoolant: false },
})
assert.equal(invalidGeometry.gcode, '')
assert.equal(invalidGeometry.warnings[0]?.code, 'restChainInvalidPass')

for (const kind of ['edge_route_inside', 'edge_route_outside'] as const) {
  const inside = kind === 'edge_route_inside'
  const edgeBase = inside ? project : projectWithFeatures({ ...project, featureDefinitions: {} }, [
    shape('pocket', 'add', polygonProfile([
      { x: 12, y: 7 }, { x: 43, y: 7 }, { x: 43, y: 19 }, { x: 24, y: 19 },
      { x: 24, y: 22 }, { x: 43, y: 22 }, { x: 43, y: 37 }, { x: 12, y: 37 },
    ]), 8),
  ])
  const passes = inside ? [rough, middle, fine] : [rough, fine]
  const edgeProject = {
    ...edgeBase,
    operations: passes.map((pass): Operation => ({
      ...pass, kind, edgeStrategy: 'contour',
      target: inside ? pass.target : { source: 'features', featureIds: ['pocket'] },
    })),
  }
  const edgePaths = edgeProject.operations.map((operation) => generate(edgeProject, operation))
  assert(edgePaths.every((path) => path.moves.some((move) => move.kind === 'cut')), `${kind} has motion in every pass`)
  const edgeRows = edgeProject.operations.map((operation, index) => ({
    operation, tool: rows.find((row) => row.operation.id === operation.id)!.tool, toolpath: edgePaths[index],
  }))
  const entire = runPostProcessor({ project: edgeProject, definition, operations: edgeRows, options: { emitToolChanges: true, emitCoolant: false } })
  assert.equal(entire.stats.operationCount, passes.length)
  for (const row of edgeRows) {
    const single = runPostProcessor({ project: edgeProject, definition, operations: [row], options: { emitToolChanges: true, emitCoolant: false } })
    assert.equal(single.stats.operationCount, 1)
    assert.ok(single.gcode.includes(`${row.operation.name} [in this file]`))
  }
}
const trochoidal = {
  ...project,
  operations: [{ ...rough, pocketPattern: 'trochoidal' as const, trochoidalCutWidth: 12 }, middle, fine],
}
assert(generate(trochoidal, trochoidal.operations[0]).moves.length > 0)
assert(cutsIntoBranch(generate(trochoidal, fine)), 'trochoidal root coverage leaves the narrow branch for the smaller cutter')

// Sweeps and leftover areas are offset in pieces (#1539). The pieces must add up to one offset of the whole.
const scaled = (points: [number, number][]): ClipperPath => points.map(([x, y]) => ({
  X: Math.round(x * DEFAULT_CLIPPER_SCALE), Y: Math.round(y * DEFAULT_CLIPPER_SCALE),
}))
const areaOf = (paths: ClipperPath[]): number => (
  paths.reduce((sum, path) => sum + ClipperLib.Clipper.Area(path), 0) / DEFAULT_CLIPPER_SCALE ** 2
)
const wholeOffset = (paths: ClipperPath[], radius: number, end: number): ClipperPath[] => {
  const offsetter = new ClipperLib.ClipperOffset(2, 1)
  offsetter.AddPaths(paths, ClipperLib.JoinType.jtRound, end)
  const result: ClipperPath[] = []
  offsetter.Execute(result, radius * DEFAULT_CLIPPER_SCALE)
  return result
}
const assertSameArea = (actual: ClipperPath[], expected: ClipperPath[], label: string) => {
  assert(areaOf(expected) > 0, label)
  const apart = areaOf(differenceClipperPaths(actual, expected)) + areaOf(differenceClipperPaths(expected, actual))
  assert(apart < areaOf(expected) * 1e-5, `${label}: ${apart} apart`)
}
const spiral = scaled(Array.from({ length: 900 }, (_, i): [number, number] => {
  const turn = i / 40
  return [turn * Math.cos(turn * 2), turn * Math.sin(turn * 2)]
}))
const strokes = [spiral, scaled([[30, 0], [40, 0]]), scaled([[30, 5], [40, 5], [40, 9]])]
assertSameArea(sweepPaths(strokes, 0.4), wholeOffset(strokes, 0.4, ClipperLib.EndType.etOpenRound), 'a long sweep')
assert.deepEqual(sweepPaths([], 1), [])

const square = (x: number, y: number, size: number): ClipperPath => (
  scaled([[x, y], [x + size, y], [x + size, y + size], [x, y + size]])
)
// A ring with a small area inside its hole, next to an area whose growth overlaps the ring's.
const areas = [square(0, 0, 20), square(4, 4, 12).reverse(), square(9, 9, 2), square(21, 3, 3)]
const grown = growAreas(areas, 1)
assertSameArea(grown, wholeOffset(areas, 1, ClipperLib.EndType.etClosedPolygon), 'separate areas')
assert(pointInClipperPaths(grown, { x: 0.5, y: 0.5 }))
assert(!pointInClipperPaths(grown, { x: 6, y: 6 }), 'the hole stays open')

// Levels cut by the same earlier passes share one sweep and one leftover search (#1539).
const restOffsets = (stepdown: number): { offsets: number; levels: number } => {
  const deepRough = { ...rough, stepdown: 7 }
  const rest = { ...middle, stepdown }
  const straight = projectWithFeatures({ ...project, featureDefinitions: {} }, [
    shape('pocket', 'subtract', rectProfile(5, 5, 26, 29), 8),
  ])
  const target = { source: 'features' as const, featureIds: ['pocket'] }
  const scopedProject = { ...straight, operations: [{ ...deepRough, target }, { ...rest, target }] }
  const execute = ClipperLib.ClipperOffset.prototype.Execute
  let offsets = 0
  ClipperLib.ClipperOffset.prototype.Execute = function (this: InstanceType<typeof ClipperLib.ClipperOffset>, ...args: Parameters<typeof execute>) {
    // Pocket planning offsets every level too, so count only the calls linkedRest.ts makes.
    if (new Error().stack?.includes('offsetOnce')) offsets += 1
    return execute.apply(this, args)
  }
  try {
    const path = generate(scopedProject, scopedProject.operations[1])
    return { offsets, levels: path.generatedRestRegions?.length ?? 0 }
  } finally {
    ClipperLib.ClipperOffset.prototype.Execute = execute
  }
}
const oneLevel = restOffsets(7)
const manyLevels = restOffsets(1)
assert.equal(oneLevel.levels, 1)
assert(manyLevels.levels >= 7)
assert(oneLevel.offsets > 0)
assert.equal(manyLevels.offsets, oneLevel.offsets, 'more levels over the same cuts add no offsets')
console.log('Linked Rest Machining tests passed')
