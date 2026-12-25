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


/**
 * Holes in a raised letter whose outline and holes are separate features, as a
 * DXF import or expanded text leaves them (issue #1537).
 */

import assert from 'node:assert/strict'
import { simulateReplayItemsHeightfield } from '../simulation/replay'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { projectWithFeatures } from '../../test/projectFixtures'
import { defaultTool, newProject, polygonProfile, rectProfile, type Operation, type Point, type Project, type SketchFeature } from '../../types/project'
import { computeOperationToolpath } from './generateOperation'
import { flatBottomTarget } from './flatBottomVCarveTarget'
import { normalizeToolForProject } from './geometry'
import { pointInClipperPaths } from './modelProtection'

const OUTLINE: Point[] = [[30, 20], [62, 20], [70, 28], [70, 44], [64, 50], [70, 56], [70, 72], [62, 80], [30, 80]]
  .map(([x, y]) => ({ x, y }))

function part(id: string, operation: 'add' | 'subtract', profile: SketchFeature['sketch']['profile'], top = 20, bottom = 18): SketchFeature {
  return {
    id, name: id, kind: 'polygon', folderId: null, visible: true, locked: false, operation, z_top: top, z_bottom: bottom,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  }
}

const letter = part('Letter', 'add', polygonProfile(OUTLINE))
const lower = part('Lower hole', 'subtract', rectProfile(40, 25, 18, 15))
const upper = part('Upper hole', 'subtract', rectProfile(40, 55, 18, 15))
const proudBoard = part('Board', 'add', rectProfile(0, 0, 100, 100), 18, 0)
const fullBoard = part('Board', 'add', rectProfile(0, 0, 100, 100), 20, 0)
const pocket = part('Pocket', 'subtract', rectProfile(12, 8, 76, 84))

function flatBottom(features: SketchFeature[], targetId = 'Letter', excludedWallIds?: string[]): Project {
  const blank = newProject('Raised letter', 'mm')
  blank.stock = { ...blank.stock, profile: rectProfile(0, 0, 100, 100), thickness: 20 }
  blank.tools = [
    { ...defaultTool('mm', 1), id: 'flat', diameter: 3, maxCutDepth: 12, type: 'flat_endmill' },
    { ...defaultTool('mm', 2), id: 'cone', diameter: 12, maxCutDepth: 6, type: 'v_bit', vBitAngle: 90 },
  ]
  const project = projectWithFeatures(blank, features)
  const target = { source: 'features' as const, featureIds: [targetId] }
  const root: Operation = {
    ...defaultOperationForTarget(project, 'pocket', 'rough', target, 0),
    id: 'clearance', toolRef: 'flat', stepdown: 2, stepover: 0.4, arcFittingEnabled: false,
    flatBottomVCarve: excludedWallIds ? { excludedWallIds } : {},
  }
  const finish: Operation = {
    ...defaultOperationForTarget(project, 'v_carve_medial', 'finish', target, 1),
    id: 'finish', toolRef: 'cone', maxCarveDepth: 4, arcFittingEnabled: false,
    chainLink: { rootId: root.id, role: 'required' },
  }
  return { ...project, operations: [root, finish] }
}

function planFor(project: Project) {
  const resolved = flatBottomTarget(project, project.operations[0])
  assert.ok('target' in resolved, JSON.stringify(resolved))
  return resolved.target
}

function wallStates(project: Project): Record<string, string> {
  return Object.fromEntries(planFor(project).walls.map(({ id, selectable, bevel }) => (
    [id.startsWith('contour:') ? 'contour' : id, bevel ? 'bevel' : selectable ? 'excluded' : 'straight']
  )))
}

/** Stock height after both passes. The bevel is 2 mm wide, so 1 mm from a wall it is at Z 19. */
function cutHeight(project: Project): (x: number, y: number) => number {
  const items = project.operations.map((operation, index) => {
    const toolpath = computeOperationToolpath(project, operation)?.result
    assert.ok(toolpath)
    const tool = normalizeToolForProject(project.tools[index], project)
    return {
      operationId: operation.id, operationName: operation.name, toolRef: tool.id, toolType: tool.type,
      toolRadius: tool.radius, vBitAngle: tool.vBitAngle, toolpath,
    }
  })
  const { grid } = simulateReplayItemsHeightfield(project, items, { targetLongAxisCells: 400 })
  return (x, y) => grid.topZ[Math.floor((y - grid.originY) / grid.cellSize) * grid.cols
    + Math.floor((x - grid.originX) / grid.cellSize)]
}

function near(actual: number, expected: number, message: string) {
  assert.ok(Math.abs(actual - expected) < 0.2, `${message}: ${actual}, expected ${expected}`)
}

for (const [layout, features] of [
  ['proud', [proudBoard, letter, lower, upper]],
  ['flush', [fullBoard, letter, lower, upper]],
  ['pocket', [fullBoard, pocket, letter, lower, upper]],
] as const) {
  const project = flatBottom([...features])
  const states = wallStates(project)
  for (const id of ['Letter', 'Lower hole', 'Upper hole']) assert.equal(states[id], 'bevel', `${layout}: ${id}`)
  if (layout === 'pocket') assert.equal(states.Pocket, 'straight', 'selecting the letter still leaves the pocket wall alone')
  const height = cutHeight(project)
  near(height(41.05, 32), 19, `${layout}: the lower hole is bevelled`)
  near(height(41.05, 62), 19, `${layout}: the upper hole is bevelled`)
  near(height(29.05, 50), 19, `${layout}: the outline is bevelled`)
  near(height(49, 32), 18, `${layout}: the hole floor is flat`)
  near(height(35, 50), 20, `${layout}: the letter face is untouched`)
}

const excluded = wallStates(flatBottom([proudBoard, letter, lower, upper], 'Letter', ['Lower hole']))
assert.equal(excluded['Lower hole'], 'excluded', 'the wall picker can turn one hole off')
assert.equal(excluded['Upper hole'], 'bevel')

// A subtract crossing the outline reshapes the letter; its new edge is bevelled.
const notch = part('Notch', 'subtract', rectProfile(20, 45, 18, 10))
for (const features of [[proudBoard, letter, notch], [fullBoard, pocket, letter, notch]]) {
  const project = flatBottom(features)
  assert.equal(wallStates(project).contour, 'bevel', 'the notched outline belongs to the letter')
  const height = cutHeight(project)
  near(height(37, 50), 19, 'the notch is bevelled')
  near(height(29.05, 65), 19, 'the rest of the outline is bevelled')
}

// Subtracts that leave the letter solid at the floor stay uncut without a pocket.
const inHole = { x: 49, y: 32 }
const shallow = part('Lower hole', 'subtract', rectProfile(40, 25, 18, 15), 20, 19)
assert.ok(!pointInClipperPaths(planFor(flatBottom([proudBoard, letter, shallow])).opening, inHole))
assert.ok(!pointInClipperPaths(planFor(flatBottom([proudBoard, lower, letter])).opening, inHole), 'the later letter fills the earlier subtract')

// Another letter's holes are cleared as before, and its walls stay straight.
const other = part('Other', 'add', rectProfile(74, 20, 20, 30))
const otherHole = part('Other hole', 'subtract', rectProfile(79, 26, 10, 18))
const neighbours = flatBottom([proudBoard, letter, lower, other, otherHole])
assert.deepEqual(wallStates(neighbours), {
  Board: 'straight', Letter: 'bevel', 'Lower hole': 'bevel', Other: 'straight', 'Other hole': 'straight',
})

// Selecting the pocket already covered every wall.
assert.deepEqual(wallStates(flatBottom([fullBoard, pocket, letter, lower, upper], 'Pocket')), {
  Pocket: 'bevel', Letter: 'bevel', 'Lower hole': 'bevel', 'Upper hole': 'bevel',
})

console.log('Flat-bottom V-carve raised letter hole checks passed')
