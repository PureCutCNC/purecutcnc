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

import { shapeFromProfiles, columnAt } from '../shapedStock'
import { polygonProfile } from '../../types/project'

/**
 * A model taller than the stock (#1402).
 *
 * Both workflows machine the same band. Only the material to clear differs.
 *
 * Run with: npx tsx src/engine/toolpaths/modelAboveStock.test.ts
 */

import { layerPieces } from './layerProjection'
import { loadSTLTransformedGeometry } from '../csg'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { setupHeaderLines } from '../gcode/setupPrograms'
import { pinRotaryAxis } from '../gcode/types'
import { machineToProjectPoint, projectToMachinePoint } from '../gcode/utils'
import { exportOperationMotion } from '../gcode/exportedMotion'
import { suggestLayerTabs } from '../operations/layerTabs'
import { verifyAgainstModel, MODEL_DEVIATION_OK, MODEL_DEVIATION_UNINTENDED_LEFTOVER } from '../simulation/modelDeviation'
import { withStartingStock } from '../simulation/combinedStock'
import { internalReplayItem, runVerification } from '../../app/verify/verifyRun'
import type { ToolpathResult } from './types'
import { assessLayer } from '../simulation/layerSupport'
import { localBandProject } from './bandFrame'
import { editBands, layerRows, previewBandEdit } from '../../store/helpers/bandEdits'
import { bandFrame, bandProgram, bandProblem, validBandProject } from '../zBands'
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
import type { ToolpathWarning } from './warningCodes'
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

// A self-touching projected contour can split off a rounding sliver
// during union. It must not request tabs or report a false narrow gap.
{
  const local = makeProject(15)
  const stl = local.featureDefinitions[local.features[0].definitionId].stl!
  stl.silhouettePaths = [[[20, 20], [19.99, 20], [20, 19.9999], [20, 20], [80, 20], [80, 60], [20, 60]]
    .map(([x, y]) => ({ x, y }))]
  equal(layerPieces(local, [rough]).length, 1)
}

{
  const whole = makeProject(15, true)
  const op = { ...rough, setupId: whole.activeSetupId }
  const tabs = suggestLayerTabs(whole, op)
  equal(tabs.length, 4, 'whole-model silhouette without layers')
  equal(Math.min(...tabs.map(t => t.x + t.w / 2)), BOX.minX)
  ok(tabs.every(t => t.z_bottom === 0))
  const split = editBands(whole, { action: 'split', splits: [8] })!
  const upper = suggestLayerTabs(split, { ...op, setupId: split.activeSetupId })
  equal(upper.length, 4)
  ok(upper.every(t => t.z_bottom === 8 && t.x > BOX.minX && t.x + t.w < BOX.maxX),
    'tapered upper layer anchors to its own footprint')
}

{
  const overhang = makeProject(15)
  const mesh = boxMesh()
  for (let i = 0; i < 12; i += 3) mesh.positions[i] += mesh.positions[i] < 50 ? 12 : -12
  overhang.modelAssets['box-mesh'] = serializeImportedMesh({ ...mesh, bounds: { ...BOX, minZ: 0, maxZ: 15 } }, 'stl')
  const tabs = suggestLayerTabs(overhang, { ...rough, setupId: overhang.activeSetupId })
  equal(tabs.length, 4)
  ok(tabs.every(t => t.x + t.w > 32 && t.x < 68), 'an overhang cannot leave whole-model tabs in air')
}

{
  const raised = makeProject(15)
  raised.features[0].z_bottom = 4
  const op = { ...rough, setupId: raised.activeSetupId }
  const tabs = suggestLayerTabs(raised, op)
  equal(tabs.length, 4)
  ok(tabs.every(t => t.z_bottom === 4 && t.z_top > 4), 'tabs meet the raised model')
  const edge = { ...op, kind: 'edge_route_outside' as const }
  equal(suggestLayerTabs(raised, edge).length, 4)
  deepStrictEqual(suggestLayerTabs({ ...raised, tabs }, edge), [], 'repeat placement on a raised model')
  const split = editBands(raised, { action: 'split', splits: [3, 8] })!
  const forLayer = (band: number, angleDeg: number) => suggestLayerTabs(split, {
    ...op, setupId: split.setups.find(s => s.band === band && s.orientation.angleDeg === angleDeg)!.id,
  })
  equal(forLayer(0, 0).length, 0, 'a blank entirely below the mesh has no material to attach to')
  for (const angle of [0, 180]) {
    const middle = forLayer(1, angle)
    equal(middle.length, 4)
    ok(middle.every(t => t.z_bottom === 3 && t.z_top > 4 && t.z_top <= 8), 'reach the raised foot from the blank floor')
    ok(forLayer(2, angle).every(t => t.z_bottom === 8), 'a section crossing the split uses the layer floor')
  }
}

{
  const p = editBands(makeProject(15), { action: 'split', splits: [7] })!
  const [upper, lower, , flipped] = p.setups
  for (const second of [lower, flipped]) {
    const operations = [upper, second].map(s => ({ ...rough, id: s.id, setupId: s.id }))
    const rows = operations.map(operation => ({
      operation, tool: normalizeToolForProject(p.tools[0], p), toolpath: computeOperationToolpath(p, operation)!.result,
    }))
    for (const id of ['grbl', 'shopbot']) {
      const refused = runPostProcessor({
        project: { ...p, operations }, operations: rows, definition: BUNDLED_DEFINITIONS.find(d => d.id === id)!,
        options: { emitToolChanges: false, emitCoolant: false },
      })
      equal(refused.gcode, '', 'a mixed program must contain no machine instructions')
      equal(refused.stats.moveCount, 0)
      ok(refused.warnings.some(w => w.code === 'postMixedSetups'))
    }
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

{
  const base = makeProject(15)
  base.origin.z = 15
  base.modelAssets['box-mesh'] = serializeImportedMesh({ ...neckMesh(), bounds: { ...BOX, minZ: 0, maxZ: 15 } }, 'stl')
  const project = editBands(base, { action: 'split', splits: [7] })
  ok(project)
  const [upper, lower, back] = project.setups
  const topRough = { ...rough, id: 'upper', setupId: upper.id }
  const lowerRough = { ...rough, id: 'lower', setupId: lower.id }
  project.operations = [topRough, lowerRough]
  equal(project.features, base.features)
  for (const setup of [upper, lower, back]) {
    const { base: start, height, zero } = bandFrame(project, setup)
    equal(zero, start + height)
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
      const safe = (start + height) + getOperationClearance(project)
      ok(path.moves.some(m => m.kind === 'rapid' && Math.abs(m.to.z - safe) < EPS))
      for (const id of ['grbl', 'shopbot']) {
        const definition = BUNDLED_DEFINITIONS.find(d => d.id === id)!
        const result = runPostProcessor({ project, definition, operations: [{
          operation, tool: normalizeToolForProject(project.tools[0], project), toolpath: computed.result,
        }], options: { emitToolChanges: false, emitCoolant: false } })
        ok(result.gcode.includes('Layer ' + ((setup.band ?? 0) + 1)), JSON.stringify(result.warnings))
      }
    }
  }
  const edge = { ...topRough, id: 'edge', kind: 'edge_route_outside' as const, pass: 'finish' as const }
  project.operations = [topRough, edge]
  const generated = (p: Project) => p.operations.map(operation => ({
    operation, toolpath: computeOperationToolpath(p, operation)!.result,
  }))
  const cuts = generated(project)
  const status = assessLayer(project, 1, cuts)!
  equal(status.pieces.length, 2, 'disconnected heel and headstock')
  equal(status.released.size, 2)
  for (const op of [edge, topRough, cleanup, finishes[0]]) {
    const output = computeOperationToolpath(project, { ...op, setupId: upper.id })!.result
    ok(output.moves.some(m => m.kind === 'cut' && m.to.x < 35))
    ok(output.moves.some(m => m.kind === 'cut' && m.to.x > 70))
    for (const m of output.moves) {
      if (Math.min(m.from.x, m.to.x) < 51 && Math.max(m.from.x, m.to.x) > 45) {
        ok(m.kind === 'rapid' && Math.min(m.from.z, m.to.z) >= 15, 'stay clear of standing web')
      }
    }
  }
  equal(project.tabs.length, 0, 'CAM alone places no tabs')
  const tabs = suggestLayerTabs(project, topRough)
  equal(tabs.length, 8, 'four positions per disconnected piece')
  equal(tabs.filter(t => t.x < 45).length, 4)
  ok(tabs.every(t => t.z_bottom === 7 && t.z_top <= 15))
  const centres = (items: typeof tabs) => items.map(t => [t.x + t.w / 2, t.y + t.h / 2])
  const bottomOp = { ...topRough, setupId: project.setups[3].id }
  deepStrictEqual(centres(suggestLayerTabs({ ...project, activeSetupId: bottomOp.setupId }, bottomOp)),
    centres(tabs), 'both faces use the same physical bottom')
  const manual = { ...tabs[0], id: 'manual' }
  const partial = { ...project, tabs: [manual], bands: { ...project.bands!, layerTabs: [[], [manual]] } }
  deepStrictEqual(centres(suggestLayerTabs(partial, topRough)), centres(tabs.slice(1)), 'leave manual tab in place')
  deepStrictEqual(centres(suggestLayerTabs({ ...project, operations: [] }, topRough)), centres(tabs),
    'placement only needs the target outline, even without any cuts')
  const held = { ...project, tabs, bands: { ...project.bands!, layerTabs: [[], tabs] } }
  const merge = { action: 'apply' as const, layers: [{ ...layerRows(held)[0], sources: [0, 1] }],
    datum: 'surface' as const, splits: [], confirmed: false }
  equal(editBands(held, merge), null, 'must explicitly accept combining operations')
  merge.confirmed = true
  const incompatible = { ...held, setups: held.setups.map(s => s === lower ? { ...s, notes: 'Other registration' } : s) }
  equal(editBands(incompatible, merge), null, 'cannot silently replace registration notes')
  deepStrictEqual(previewBandEdit(incompatible, merge), {
    conflict: 'setup', first: upper.name, second: lower.name, fields: ['notes'],
  })
  const bottomSetups = held.setups.filter(s => s.orientation.angleDeg === 180)
  const registered = { ...held, setups: held.setups.map(s => !bottomSetups.includes(s) ? s : {
    ...s, orientation: { ...s.orientation, axis: s === bottomSetups[0] ? 'x' as const : 'y' as const },
    registration: [{ id: 'pin', kind: 'dowel' as const,
      target: { type: 'point' as const, point: { x: s === bottomSetups[0] ? 5 : 10, y: 0 } } }],
  }) }
  deepStrictEqual(previewBandEdit(registered, merge), {
    conflict: 'setup', first: bottomSetups[0].name, second: bottomSetups[1].name, fields: ['axis', 'registration'],
  })
  equal(editBands(registered, merge), null)
  const conflict = { ...held, bands: { ...held.bands, layerTabs: [[{ ...tabs[0], id: 'duplicate' }], tabs] } }
  deepStrictEqual(previewBandEdit(conflict, merge), {
    conflict: 'tabs', first: 'Layer 1 · ' + tabs[0].name, second: 'Layer 2 · ' + tabs[0].name,
  })
  equal(editBands(conflict, merge), null, 'do not merge overlapping tabs')
  equal(validBandProject({ ...held, setups: held.setups.slice(0, -1) }), false)
  const combined = editBands(held, merge)!
  deepStrictEqual(combined.tabs, tabs)
  equal(combined.operations.length, 2)
  ok(combined.operations.every(o => !o.enabled))
  const rows = layerRows(held)
  rows[1].name = '  LAYER 1 '
  const rename = { ...merge, splits: [8], layers: rows }
  deepStrictEqual(previewBandEdit(held, rename), { conflict: 'name', layer: 2 })
  deepStrictEqual(previewBandEdit(held, { ...rename, splits: [0] }), { conflict: 'height' })
  equal(editBands(held, rename), null)
  rows[1].name = 'Crown'
  const named = editBands(held, rename)!
  equal(named.bands!.layers[1].id, held.bands.layers[1].id)
  equal(named.bands!.layerTabs[1][0].z_bottom, 8)
  equal(named.setups[0].name, 'Crown · Top')
  equal(named.operations[0].setupId, upper.id)
  const checked = assessLayer(held, 1, generated(held))!
  equal(checked.released.size, 0, 'tabs connect both pieces')
  equal(checked.liveTabs.size, tabs.length)
  deepStrictEqual(suggestLayerTabs(held, edge), [], 'repeat placement leaves existing tabs alone')
  for (const [source, sequence, expected] of [[project, cuts, 2], [held, generated(held), 0]] as const) {
    const result = await runVerification({
      request: { project: source, setupId: upper.id, comparison: 'modelInternal', uptoOperationId: edge.id, detailCells: 240 },
      setup: upper, operations: source.operations, definition: null,
      toolpaths: new Map(sequence.map(c => [c.operation.id, c.toolpath])),
    })
    equal(result?.supportWarnings?.filter(w => w.code === 'layerReleased').length, expected, 'Verify reports loose parts')
    ok(!result?.supportWarnings?.some(w => w.code === 'layerTabLost'))
  }
  const reverse = { ...edge, id: 'reverse', setupId: project.setups[3].id }
  const empty = { ...cuts[1].toolpath, moves: [] }
  const safeReturn = { operation: reverse, toolpath: { ...empty, moves: [{
    kind: 'cut' as const, from: { x: 48, y: 20, z: 8 }, to: { x: 48, y: 60, z: 8 },
  }] } }
  // Shaped stock preserves the support at both pieces but lifts the far
  // end of the headstock off the table. The middle has no upper layer.
  const plan = rectProfile(0,0,100,80)
  const elevation = polygonProfile([[0,0],[32,0],[44,9],[54,9],[68,1],[84,1],[100,0],[100,10],[84,15],[0,15]]
    .map(([x,y]) => ({x,y})))
  const shape = shapeFromProfiles(plan, elevation, {...held.features[0],id:'sideSource'}, {axis:'x',reverse:false,offset:0})
  ok(typeof shape !== 'string')
  const shaped = { ...held, stock: { ...held.stock, ...shape, profile: plan } }
  const shapedCuts = generated(shaped)
  const shapedFree = { ...shaped, tabs: [], bands: { ...shaped.bands, layerTabs: [[], []] } }
  const proposed = suggestLayerTabs(shapedFree, topRough)
  ok(proposed.length > 0)
  ok(proposed.every(t => t.z_bottom >= 7 && t.z_top > t.z_bottom))
  equal(shapedFree.tabs.length, 0, 'suggestions never write the project')
  for (const mode of [rough,cleanup,...finishes]) {
    const op = {...mode,setupId:upper.id}
    const result = computeOperationToolpath(shaped,op)!.result
    ok(result.moves.some(m => m.kind === 'cut'),mode.kind+' has no material passes')
    ok(!result.moves.some(m => m.kind === 'cut' && m.to.x > 46 && m.to.x < 52),'no cutting through the gap')
  }
  const shapedDrill = {...topRough,kind:'drilling' as const}
  equal(bandProblem(shaped,shapedDrill), null)
  ok(bandProblem(shaped, { ...shapedDrill, kind: 'plasma_profile' }))
  const airTab = {...tabs[0],id:'air',x:49,y:45,w:2,h:2}
  const withAir = {...shaped,bands:{...shaped.bands,layerTabs:[[],[...tabs,airTab]]}}
  ok(!assessLayer(withAir,1,shapedCuts)!.liveTabs.has(airTab.id))
  const support = assessLayer(shaped,1,shapedCuts)!
  equal(support.liveTabs.size,tabs.length)
  equal(assessLayer(shaped,1,[...shapedCuts,safeReturn])!.liveTabs.size,tabs.length)
  equal(columnAt(shaped.stock,{x:92,y:40})!.low,2.5)
  for (const cut of shapedCuts) {
    const motion = exportOperationMotion({project:shaped,...cut,definition:BUNDLED_DEFINITIONS.find(d=>d.id==='grbl')!})
    equal(motion.status,'verified')
    ok(motion.moves.length)
  }
  const verification = await verifyAgainstModel({project:shaped,setup:upper,
    items:shapedCuts.map(c=>internalReplayItem(shaped,c.operation,c.toolpath)!),detailCells:240})
  ok(verification.status === 'verified')
  const {grid} = verification
  const mid = Math.floor((40-grid.originY)/grid.cellSize)*grid.cols + Math.floor((50-grid.originX)/grid.cellSize)
  equal(grid.originalTopZ?.[mid],0)
  equal(grid.topZ[mid],0)
  equal(verification.cellClasses[mid],MODEL_DEVIATION_OK)
  const heldCuts = generated(held)
  equal(assessLayer(held, 1, [...heldCuts, safeReturn])!.liveTabs.size, tabs.length, 'a flip alone leaves tabs')
  const sever = { operation: reverse, toolpath: { ...empty, moves: cuts[1].toolpath.moves.filter(m => m.kind === 'cut').map(m =>
    ({ ...m, from: { ...m.from, z: 15 }, to: { ...m.to, z: 15 } })) } }
  equal(assessLayer(shaped,1,[...shapedCuts,sever])!.released.size,2)
  const after = assessLayer(held, 1, [...heldCuts, sever])!
  equal(after.released.size, 2)
  ok([...after.released.values()].every(id => id === reverse.id), 'actual reverse cut severs the connections')
  const reordered = { ...held, setups: [...held.setups].reverse() }
  equal(assessLayer(reordered, 1, [...heldCuts, sever])!.liveTabs.size, 0)
  const bottom = project.setups[3]
  project.operations = [topRough, { ...topRough, id: 'reverse-rough', setupId: bottom.id }]
  for (const posted of [false, true]) {
    const paths = new Map<string, ToolpathResult>()
    for (const operation of project.operations) {
      const setup = operation === topRough ? upper : bottom
      const path = computeOperationToolpath(project, operation)!.result
      const moves = posted ? exportOperationMotion({ project, operation, toolpath: path,
        definition: BUNDLED_DEFINITIONS.find(d => d.id === 'grbl')! }).moves : path.moves
      const toolpath = { ...path, moves }
      paths.set(operation.id, toolpath)
      const result = await verifyAgainstModel({ project: withStartingStock(project, setup, paths),
        setup, items: [internalReplayItem(project, operation, toolpath)!], detailCells: 240 })
      ok(result.status === 'verified')
      const grid = result.grid
      const at = (x: number) => Math.floor((40 - grid.originY) / grid.cellSize) * grid.cols
        + Math.floor((x - grid.originX) / grid.cellSize)
      equal(result.summary.gougeCells, 0)
      equal(grid.topZ[at(50)], 8)
      equal(result.cellClasses[at(50)], MODEL_DEVIATION_OK, 'standing web is outside machining area')
      if (setup === upper) {
        equal(result.cellClasses[at(30)], MODEL_DEVIATION_UNINTENDED_LEFTOVER, 'still show unfinished taper')
      } else {
        equal(grid.bottomZ?.[at(30)], 4, 'reverse face inherits roughing on the upper blank')
        equal(grid.bottomZ?.[at(50)], 0)
      }
    }
  }
  project.operations = [topRough, lowerRough]
  equal(bandProblem(project, lowerRough), null)
  const stamp = captureCacheInputs(project, lowerRough)
  const moved = editBands(project, { action: 'split', splits: [8] })!
  equal(cacheInputsValid(stamp, lowerRough, moved), false)
  equal(cacheInputsValid(stamp, lowerRough, { ...project, operations: [lowerRough] }), false, 'target ownership changed')
  equal(cacheInputsValid(stamp, lowerRough, { ...project, operations: [{ ...topRough, feed: 100 }, lowerRough] }), true)
  equal(cacheInputsValid(stamp, { ...lowerRough, setupId: upper.id }, project), false)
  const meshFor = (source: Project) => {
    const local = localBandProject(source, lower, source)
    return loadSTLTransformedGeometry(resolvedProjectFeatures(local)[0], local)
  }
  const mesh = meshFor(project)
  ok(mesh && mesh === meshFor(project), 'share projection across passes')
  ok(meshFor(moved) !== mesh, 'split changes the projection ceiling')
  equal(cacheInputsValid(stamp, { ...lowerRough, feed: lowerRough.feed + 1 }, project), false)
  equal(cacheInputsValid(stamp, lowerRough, { ...project, bands: { ...project.bands!,
    datum: project.bands!.datum === 'surface' ? 'table' : 'surface' } }), false)
  equal(moved.features, base.features)
  const unsupported = { ...lowerRough, kind: 'drilling' as const }
  const blocked = computeOperationToolpath(project, unsupported)
  ok(blocked)
  equal(blocked.result.warnings[0]?.code, 'bandBlocked')
  for (const machine of ['grbl', 'shopbot']) {
    const refuse = (warnings: ToolpathWarning[]): ReturnType<typeof runPostProcessor> => runPostProcessor({
      project: { ...project, operations: [unsupported] },
      definition: BUNDLED_DEFINITIONS.find(d => d.id === machine)!,
      operations: [{ operation: unsupported, tool: normalizeToolForProject(project.tools[0], project),
        toolpath: { ...blocked.result, warnings } }],
      options: { emitToolChanges: false, emitCoolant: false },
    })
    for (const warnings of [[], blocked.result.warnings]) {
      const result = refuse(warnings)
      equal(result.gcode, '')
      deepStrictEqual(result.warnings, blocked.result.warnings, 'the same layer refusal is shown once')
    }
    const distinct: ToolpathWarning[] = [...blocked.result.warnings, { code: 'bandBlocked', params: { reason: 'Second reason' } }]
    deepStrictEqual(refuse(distinct).warnings, distinct, 'different layer problems remain visible')
  }
}

for (const angleDeg of [0, 180] as const) {
  const project = makeProject(15)
  project.setups = ['First', 'Second'].map(name => ({ ...project.setups[0], id: name, name, orientation: { axis: 'x', angleDeg } }))
  const split = { action: 'split' as const, splits: [7] }
  deepStrictEqual(previewBandEdit(project, split), { conflict: 'sameFace', bottom: angleDeg === 180, names: 'First, Second' })
  equal(editBands(project, split), null, 'never combine setups implicitly')
}

for (const [type, version] of [['flat_endmill', '3.3'], ['bowl_tray', '3.4'], ['point_roundover', '3.5']] as const) {
  const project = newProject('roundtrip', 'mm')
  project.tools = [{ ...makeTool(), type, ...(type !== 'flat_endmill' && { cuttingLength: 6 }),
    ...(type === 'bowl_tray' && { cornerRadius: 1 }) }]
  const split = editBands(project, { action: 'split', splits: [project.stock.thickness / 2] })!
  equal(split.version, '3.6')
  const reopened = decodeProjectFormat(JSON.parse(JSON.stringify(split))).project
  equal(reopened.version, split.version)
  const merged = editBands(reopened, { action: 'apply', splits: [], datum: 'surface', confirmed: true,
    layers: [{ ...layerRows(reopened)[0], sources: [0, 1] }] })!
  equal(merged.version, version, type)
  equal(decodeProjectFormat(JSON.parse(JSON.stringify(merged))).project.version, version)
}

// A separated head and shoulder share only material below the split.
// The 6 mm cutter reaches the overlapping strip in an 8 mm gap. A 4 mm
// gap cannot be cleared to full depth without gouging a finished wall.
for (const gap of [8, 4, 26]) {
  const mesh = neckMesh()
  for (let i = 0; i < mesh.positions.length; i += 3) {
    const x = mesh.positions[i]
    if (x === 36 || x === 28) mesh.positions[i] = 50 - gap / 2
    if (x === 60 || x === 72) mesh.positions[i] = 50 + gap / 2
  }
  const base = makeProject(15)
  base.modelAssets['box-mesh'] = serializeImportedMesh({ ...mesh, bounds: { ...BOX, minZ: 0, maxZ: 15 } }, 'stl')
  const p = editBands(base, { action: 'split', splits: [7] })!
  for (const setup of p.setups.filter(s => s.band === 1)) {
    const operation = { ...rough, setupId: setup.id }
    const path = computeOperationToolpath(p, operation)!.result
    equal(path.warnings.some(w => w.code === 'layerGap'), gap === 4)
    const wallPasses = path.moves.filter(m => m.kind === 'cut' && Math.abs(m.to.x - 50) < gap / 2
      && Math.max(m.from.y, m.to.y) >= 22 && Math.min(m.from.y, m.to.y) <= 58 && m.to.z <= 9)
    equal(wallPasses.length > 0, gap >= 6)
    for (const pass of wallPasses) {
      ok(Math.abs(pass.to.x - 50) <= gap / 2 - 3 + EPS)
      ok(Math.abs(pass.to.x - 50) >= gap / 2 - 3.01)
    }
    const read = exportOperationMotion({ project: p, operation, toolpath: path,
      definition: BUNDLED_DEFINITIONS.find(d => d.id === 'grbl')! })
    equal(read.status, 'verified')
    if (gap === 26) for (const move of read.moves) {
      if (Math.min(move.from.x, move.to.x) < 52 && Math.max(move.from.x, move.to.x) > 48) {
        equal(move.kind, 'rapid', 'posted transfers clear the retained stock')
      }
    }
  }
}

for (const axis of ['x', 'y'] as const) {
  const base = makeProject(30)
  base.features[0].z_top = 30
  base.origin.z = 30
  const p = editBands(base, { action: 'split', splits: [12] })!
  const definition = BUNDLED_DEFINITIONS.find(d => d.id === 'grbl')!
  const machine = pinRotaryAxis(definition, p.stock)
  for (const setup of p.setups.filter(s => s.band === 1)) {
    setup.orientation.axis = axis
    const bottom = setup.orientation.angleDeg === 180
    const operation = { ...rough, setupId: setup.id }
    const frame = setupFrameForOperation(p, operation)
    for (const datum of ['surface', 'table'] as const) {
      p.bands!.datum = datum
      const mapping = bandFrame(p, setup)
      equal(mapping.height, 18)
      equal(mapping.canonicalZero, (bottom === (datum === 'surface')) ? 12 : 30)
      const header = setupHeaderLines(p, setup, definition).join(' ')
      ok(header.includes('table 0') && header.includes('local Z0 = ' + mapping.datum))
      ok(header.includes('assembly Z0 = ' + mapping.canonicalZero))
      const fixture = { ...p, clamps: clamped.clamps }
      equal(localBandProject(fixture, setup, fixture).clamps[0].height, 18)
      const point = { x: 22, y: 27, z: 20 }
      const { origin } = bandProgram(p, operation)
      const posted = projectToMachinePoint(point, origin, machine, frame)
      equal(posted.z, (bottom ? 10 : 8) - (datum === 'surface' ? 18 : 0))
      deepStrictEqual(machineToProjectPoint(posted, origin, machine, frame), point)
      const local = localBandProject(p, setup, p)
      equal(local.stock.thickness, 18)
      equal(local.origin.z, datum === 'surface' ? 18 : 0)
      const toolpath = computeOperationToolpath(p, operation)!.result
      ok(toolpath.moves.length, JSON.stringify(toolpath.warnings))
      const read = exportOperationMotion({ project: p, operation, toolpath, definition })
      equal(read.status, 'verified', JSON.stringify(read.reasons))
      ok(read.moves.some(m => m.kind === 'cut' && m.to.z >= 12 - EPS && m.to.z <= 30 + EPS))
      equal(p.origin.z, 30)
    }
  }
}

console.log('modelAboveStock and Z bands: all tests passed')
