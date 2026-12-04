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
import { newProject, defaultTool, polygonProfile, rectProfile } from '../../types/project'
import type { Operation, Project, SketchFeature } from '../../types/project'
import { projectWithFeatures } from '../../test/projectFixtures'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { buildSimulationSetupInput } from '../../app/simulationSetup'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { runPostProcessor } from '../gcode/postprocessor'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import type { ToolpathResult } from './types'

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
assert.equal(generate(clearances, noCutMiddle).moves.length, 0)
assert(cutsIntoBranch(generate(clearances, fine)), 'a valid pass without reachable stock allows the next cutter to try')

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
const edgeProject = {
  ...project,
  operations: [rough, middle, fine].map((pass): Operation => ({
    ...pass, kind: 'edge_route_inside', edgeStrategy: 'contour',
  })),
}
const edgePaths = edgeProject.operations.map((operation) => generate(edgeProject, operation))
assert(edgePaths.every((path) => path.moves.some((move) => move.kind === 'cut')), 'contour Rest chains cut each eligible pass')
const trochoidal = {
  ...project,
  operations: [{ ...rough, pocketPattern: 'trochoidal' as const, trochoidalCutWidth: 12 }, middle, fine],
}
assert(generate(trochoidal, trochoidal.operations[0]).moves.length > 0)
assert(cutsIntoBranch(generate(trochoidal, fine)), 'trochoidal root coverage leaves the narrow branch for the smaller cutter')
console.log('Linked Rest Machining tests passed')
