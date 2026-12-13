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
 * A model taller than the stock (#1402).
 *
 * Both workflows machine the same band. Only the material to clear differs.
 *
 * Run with: npx tsx src/engine/toolpaths/modelAboveStock.test.ts
 */

import { editBands } from '../../store/helpers/bandEdits'
import { bandFrame, bandProblem } from '../zBands'
import { cacheInputsValid, captureCacheInputs } from '../../app/toolpathGeneration/cacheInputs'
import { setupFrameForOperation } from '../setupOrientation'
import { toolpathInSetupFrame } from '../setupFrameProject'
import { deepStrictEqual, equal, ok } from 'node:assert/strict'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { runPostProcessor } from '../gcode/postprocessor'
import { computeOperationToolpath } from './generateOperation'
import { applyClampWarnings } from './clamps'
import { buildLiftedLink } from './liftedLink'
import { runsBelowStockTop } from './surfacePathCliffs'
import { diffToolpathInputs } from './toolpathDependencies'
import { generateFinishSurfaceCleanupToolpath } from './finishSurfaceCleanup'
import { defaultTool, newProject, rectProfile, type Operation, type Project, type SketchFeature, type Tool } from '../../types/project'
import { serializeImportedMesh } from '../importedMesh'
import { projectWithFeatures } from '../../test/projectFixtures'
import { generateRoughSurfaceToolpath } from './roughSurface'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { getOperationClearance, getOperationSafeZ, normalizeToolForProject } from './geometry'
import type { ToolpathMove } from './types'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const EPS = 1e-6
const BOX = { minX: 20, maxX: 80, minY: 20, maxY: 60 }
const MODEL_TOP = 15

function makeTool(): Tool {
  return {
    ...defaultTool('mm', 1),
    id: 'tool1',
    name: '6 mm flat endmill',
    type: 'flat_endmill',
    diameter: 6,
    defaultStepdown: 2,
    defaultStepover: 0.4,
    maxCutDepth: 40,
  }
}

function makeOperation(kind: 'rough_surface' | 'finish_surface'): Operation {
  return {
    id: kind,
    name: kind,
    kind,
    pass: kind === 'rough_surface' ? 'rough' : 'finish',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target: { source: 'features', featureIds: ['model1'] },
    toolRef: 'tool1',
    stepdown: 2,
    stepover: 0.4,
    feed: 800,
    plungeFeed: 300,
    rpm: 18000,
    pocketPattern: kind === 'rough_surface' ? 'offset' : 'parallel',
    pocketAngle: 0,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: true,
    finishFloor: true,
    carveDepth: 1,
    maxCarveDepth: 1,
    cutDirection: 'conventional',
    machiningOrder: 'level_first',
  } as unknown as Operation
}

/** A closed box mesh from z 0 to `MODEL_TOP`, centred in the default 100 x 80 stock. */
function boxMesh(): { positions: Float32Array; index: Uint32Array } {
  const { minX, maxX, minY, maxY } = BOX
  const z0 = 0, z1 = MODEL_TOP
  const v = [
    [minX, minY, z0], [maxX, minY, z0], [maxX, maxY, z0], [minX, maxY, z0],
    [minX, minY, z1], [maxX, minY, z1], [maxX, maxY, z1], [minX, maxY, z1],
  ]
  const faces = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
  ]
  return { positions: new Float32Array(v.flat()), index: new Uint32Array(faces.flat()) }
}

/** A closed prism with low shoulders on both sides of a tall ridge. */
function ridgeMesh() {
  const { minX, maxX, minY, maxY } = BOX
  const section = [[minX, 0], [maxX, 0], [maxX, 2], [50, MODEL_TOP], [minX, 2]]
  const vertices = [minY, maxY].flatMap((y) => section.flatMap(([x, z]) => [x, y, z]))
  const faces = [0, 1, 2, 0, 2, 3, 0, 3, 4, 5, 7, 6, 5, 8, 7, 5, 9, 8]
  for (let i = 0; i < 5; i++) {
    const j = (i + 1) % 5
    faces.push(i, i + 5, j + 5, i, j + 5, j)
  }
  return { positions: new Float32Array(vertices), index: new Uint32Array(faces) }
}

function makeProject(stockThickness: number, ridge = false): Project {
  const { minX, maxX, minY, maxY } = BOX
  const mesh = ridge ? ridgeMesh() : boxMesh()
  const model: SketchFeature = {
    id: 'model1',
    name: 'Box',
    kind: 'stl',
    folderId: null,
    stl: {
      format: 'stl',
      meshAssetId: 'box-mesh',
      scale: 1,
      axisSwap: 'none',
      silhouettePaths: [[
        { x: minX, y: minY }, { x: maxX, y: minY }, { x: maxX, y: maxY }, { x: minX, y: maxY },
      ]],
    },
    sketch: {
      profile: rectProfile(minX, minY, maxX - minX, maxY - minY),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: 'model',
    z_top: MODEL_TOP,
    z_bottom: 0,
    visible: true,
    locked: false,
  } as unknown as SketchFeature

  const project = projectWithFeatures({
    ...newProject('model-above-stock', 'mm'),
    tools: [makeTool()],
    modelAssets: {
      'box-mesh': serializeImportedMesh({
        ...mesh,
        bounds: { minX, maxX, minY, maxY, minZ: 0, maxZ: MODEL_TOP },
      }, 'stl'),
    },
  }, [model])
  project.stock.thickness = stockThickness
  return project
}

/**
 * Rapids that do not descend: travels and retracts. Both run at the safe
 * height; only a rapid down toward the next cut may end lower.
 */
function retractAndTravelRapids(moves: ToolpathMove[]): ToolpathMove[] {
  return moves.filter((move) => move.kind === 'rapid' && move.to.z >= move.from.z - EPS)
}

function testRoughStaysInsideStock(): void {
  console.log('Testing 3D rough cuts nothing above the stock top...')
  const project = makeProject(6)
  const result = generateRoughSurfaceToolpath(project, makeOperation('rough_surface'))
  const cuts = result.moves.filter((move) => move.kind === 'cut')
  assert(cuts.length > 0, 'rough emitted cutting moves')
  const highest = cuts.reduce((z, move) => Math.max(z, move.from.z, move.to.z), -Infinity)
  assert(highest <= 6 + EPS, `highest rough cut at ${highest} is above the 6 mm stock top`)
  const lowest = cuts.reduce((z, move) => Math.min(z, move.to.z), Infinity)
  assert(lowest <= EPS, `rough still reaches the stock floor (lowest ${lowest})`)
}

function generate(project: Project, operation: Operation) {
  if (operation.kind === 'rough_surface') return generateRoughSurfaceToolpath(project, operation)
  if (operation.kind === 'finish_surface_cleanup') return generateFinishSurfaceCleanupToolpath(project, operation)
  return generateFinishSurfaceToolpath(project, operation)
}

function post(project: Project, operation: Operation, machine: 'grbl' | 'shopbot') {
  const definition = BUNDLED_DEFINITIONS.find((d) => d.id === machine)
  ok(definition)
  const output = runPostProcessor({
    project,
    definition,
    operations: [{
      operation,
      tool: normalizeToolForProject(project.tools[0], project),
      toolpath: generate(project, operation),
    }],
    options: { emitToolChanges: false, emitCoolant: false },
  })
  ok(output.gcode.length > 0)
  return output.gcode
}

const rough = makeOperation('rough_surface')
const cleanup: Operation = { ...makeOperation('finish_surface'), kind: 'finish_surface_cleanup' }
const finishes = (['parallel', 'waterline', 'constant_scallop'] as const).map((pocketPattern) => ({
  ...makeOperation('finish_surface'), pocketPattern,
}))
const operations = [rough, cleanup, ...finishes]

testRoughStaysInsideStock()
for (const mode of ['already_machined', 'not_cut_yet'] as const) {
  const project = makeProject(6, true)
  project.meta.modelAboveStock = mode
  project.origin.z = project.stock.thickness
  const expectedZ = (mode === 'not_cut_yet' ? 6 : MODEL_TOP) + getOperationClearance(project)
  for (const operation of operations) {
    const label = [operation.kind, operation.pocketPattern, mode].join(' ')
    const result = generate(project, operation)
    const cuts = result.moves.filter((move) => move.kind === 'cut')
    ok(cuts.length > 0, label + ': expected in-band cuts ' + JSON.stringify(result.warnings))
    ok(cuts.every(({ from, to }) => Math.max(from.z, to.z) <= 6 + EPS), label + ': cut above stock')
    ok(result.stepLevels.every((z) => z <= 6 + EPS), label + ': level above stock')
    if (operation.kind === 'finish_surface' && operation.pocketPattern !== 'waterline') {
      // The ridge crosses the stock plane twice. No seam or feed link may connect the sides.
      ok(cuts.some(({ to }) => to.x < 40) && cuts.some(({ to }) => to.x > 60), label + ': both sides')
      ok(cuts.every(({ from, to }) => Math.max(from.x, to.x) < 40 || Math.min(from.x, to.x) > 60),
        label + ': cut across the protected ridge')
    }
    const rapids = retractAndTravelRapids(result.moves)
    ok(rapids.length > 0 && rapids.every(({ to }) => Math.abs(to.z - expectedZ) < EPS), label + ': rapid Z')
  }
  for (const machine of ['grbl', 'shopbot'] as const) {
    const program = post(project, rough, machine)
    const heights = [...program.matchAll(machine === 'grbl' ? /^G0 Z(-?[\d.]+)/gm : /^JZ,(-?[\d.]+)/gm)]
    ok(heights.length >= 2, machine + ': start and end heights')
    for (const match of [heights[0], heights[heights.length - 1]]) {
      equal(Number(match[1]), expectedZ - project.origin.z, machine + ': posted Z relative to origin')
    }
  }
}

// With only an elevated horizontal face there is nothing for parallel finish to cut.
const box = makeProject(6)
equal(generate(box, finishes[0]).moves.length, 0)
for (const operation of operations) {
  const above = makeProject(6)
  above.features[0].z_bottom = 8
  equal(generate(above, operation).moves.length, 0, operation.kind + ': entire model above stock')
}

for (const [value, top] of [[undefined, 15], ['invalid', 15], ['already_machined', 15], ['not_cut_yet', 6]] as const) {
  const source = { ...box, meta: { ...box.meta, modelAboveStock: value } }
  const { project } = decodeProjectFormat(JSON.parse(JSON.stringify(source)))
  equal(getOperationSafeZ(project), top + getOperationClearance(project))
}

const separate = { ...box, meta: { ...box.meta, modelAboveStock: 'not_cut_yet' as const } }
equal(getOperationSafeZ(separate, [{ top: 9, bottom: 0, min: 0, max: 9, height: 9 }]), 9 + getOperationClearance(box))
const travelWarning = (project: Project, maxTravelZ: number) =>
  computeOperationToolpath({ ...project, meta: { ...project.meta, maxTravelZ } }, rough)
    ?.result.warnings.find((warning) => warning.code === 'modelTravelLimitExceeded')
const required = MODEL_TOP + getOperationClearance(box)
deepStrictEqual(travelWarning(box, required - 1)?.params, {
  requiredZ: required.toFixed(3), maxZ: (required - 1).toFixed(3),
})
equal(travelWarning(box, required), undefined)
equal(travelWarning(separate, required - 1), undefined)
ok(diffToolpathInputs(box, separate).invalidatesEveryOperation)
const raised = { ...box, features: box.features.map((f) => ({ ...f, z_top: 19 })) }
ok(diffToolpathInputs(box, raised).invalidatesEveryOperation, 'distant model raises every retract')
const below = { ...box, features: box.features.map((f) => ({ ...f, z_bottom: -3 })) }
ok(diffToolpathInputs(box, below).invalidatesEveryOperation, 'bottom setup sees the other side')

// A separate blank still requires clamp clearance. A taller clamp adds
// its own warning even when the upper model band is absent.
const clamped: Project = {
  ...separate,
  meta: { ...separate.meta, maxTravelZ: 25, clampClearanceZ: 2 },
  clamps: [{ id: 'clamp', name: 'Fixture', type: 'step_clamp', x: 45, y: 10, w: 10, h: 10, height: 18, visible: true }],
}
const z = getOperationSafeZ(clamped)
const crossing: ToolpathMove = { kind: 'rapid', from: { x: 5, y: 15, z }, to: { x: 95, y: 15, z } }
const travel = { operationId: rough.id, moves: [crossing], warnings: [], bounds: null }
ok(applyClampWarnings(clamped, travel, rough).moves.some((move) => move.to.z === 20))
clamped.meta.maxTravelZ = 19
ok(applyClampWarnings(clamped, travel, rough).warnings.some((warning) => warning.code === 'clampTravelLimitExceeded'))

// Closing a split contour or lifting a short feed link must not restore a skipped crest.
const points = [3, 4, 8, 3, 4].map((height, x) => ({ x, y: 0, z: height }))
deepStrictEqual(runsBelowStockTop({ points, closed: true }, 6), [
  { points: [points[3], points[4], points[0], points[1]], closed: false },
])
const link = buildLiftedLink({
  surfaceTipZ: () => 8, spacing: 0.25, linkInside: () => true, retainedCheck: null,
  safeZ: 20, cutCeiling: 6, maxDistance: 5,
})
equal(link(points[1], points[3]), null)

// A flush face that rounds upward in the transformed Float32Array is still
// machinable. The export parity matrix exercises the Bottom/inch case too.
const flush = makeProject(12.1)
flush.features[0].z_top = flush.stock.thickness
ok(Math.fround(flush.stock.thickness) > flush.stock.thickness)
ok(generate(flush, finishes[0]).moves.some((move) => move.kind === 'cut'))

const fits = makeProject(20)
equal(getOperationSafeZ(fits), 20 + getOperationClearance(fits))
const fitsSeparate = { ...fits, meta: { ...fits.meta, modelAboveStock: 'not_cut_yet' as const } }
for (const operation of operations) {
  deepStrictEqual(generate(fits, operation), generate(fitsSeparate, operation))
  for (const machine of ['grbl', 'shopbot'] as const) {
    equal(post(fits, operation, machine), post(fitsSeparate, operation, machine))
  }
}

// Both shoulders rise above the split, with a lower web between them.
function neckMesh() {
  const section = [[20, 0], [80, 0], [80, 15], [72, 15], [60, 4], [36, 4], [28, 12], [20, 12]]
  const vertices = [20, 60].flatMap(y => section.flatMap(([x, z]) => [x, y, z]))
  const front = [0, 1, 4, 0, 4, 5, 1, 2, 3, 1, 3, 4, 0, 5, 6, 0, 6, 7]
  const faces = [...front, ...front.slice().reverse().map(i => i + 8)]
  for (let i = 0; i < 8; i++) {
    const j = (i + 1) % 8
    faces.push(i, i + 8, j + 8, i, j + 8, j)
  }
  return { positions: new Float32Array(vertices), index: new Uint32Array(faces) }
}

for (const glued of [true, false]) {
  const base = makeProject(15)
  base.origin.z = 15
  base.modelAssets['box-mesh'] = serializeImportedMesh({ ...neckMesh(), bounds: { ...BOX, minZ: 0, maxZ: 15 } }, 'stl')
  const project = editBands(base, { action: 'split', splits: [7], glued })
  ok(project)
  const [upper, lower, back] = project.setups
  const topRough = { ...rough, id: 'upper', setupId: upper.id }
  const lowerRough = { ...rough, id: 'lower', setupId: lower.id }
  project.operations = [topRough, lowerRough]
  equal(project.features, base.features)
  for (const setup of [upper, lower, back]) {
    const { base: start, height, zero } = bandFrame(project, setup)
    equal(zero, glued ? start + height : 15)
    for (const template of [rough, cleanup, finishes[0]]) {
      const operation = { ...template, setupId: setup.id }
      const computed = computeOperationToolpath(project, operation)
      ok(computed)
      const path = toolpathInSetupFrame(computed.result, setupFrameForOperation(project, operation))
      const cuts = path.moves.filter(m => m.kind === 'cut')
      ok(cuts.length, JSON.stringify(path.warnings))
      for (const move of cuts) {
        ok(move.to.z >= start - EPS && move.to.z <= start + height + EPS)
        if (setup === upper && template === finishes[0]) {
          ok(!(move.to.x > 42 && move.to.x < 54 && Math.abs(move.to.z - 7) < EPS), 'no flat pass across the web')
        }
      }
      const safe = (glued ? start + height : 15) + getOperationClearance(project)
      ok(path.moves.some(m => m.kind === 'rapid' && Math.abs(m.to.z - safe) < EPS))
      for (const id of ['grbl', 'shopbot']) {
        const definition = BUNDLED_DEFINITIONS.find(d => d.id === id)!
        const result = runPostProcessor({ project, definition, operations: [{
          operation, tool: normalizeToolForProject(project.tools[0], project), toolpath: computed.result,
        }], options: { emitToolChanges: false, emitCoolant: false } })
        ok(result.gcode.includes('Band ' + ((setup.band ?? 0) + 1)), JSON.stringify(result.warnings))
      }
    }
  }
  equal(!!bandProblem(project, lowerRough, new Set()), !glued)
  equal(bandProblem(project, lowerRough, new Set([topRough.id])), null)
  const stamp = captureCacheInputs(project, lowerRough)
  const moved = editBands(project, { action: 'split', splits: [8], glued })!
  equal(cacheInputsValid(stamp, lowerRough, moved), false)
  equal(cacheInputsValid(stamp, lowerRough, { ...project, operations: [lowerRough] }), false)
  equal(moved.features, base.features)
  const blocked = computeOperationToolpath(project, { ...lowerRough, kind: 'drilling' })
  equal(blocked?.result.warnings[0]?.code, 'bandBlocked')
}

console.log('modelAboveStock and Z bands: all tests passed')
