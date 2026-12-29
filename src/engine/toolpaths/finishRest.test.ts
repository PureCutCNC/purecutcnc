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
 * 3D finish Rest passes cut only where no earlier cutter fits (#1588).
 *
 * Run with: npx tsx src/engine/toolpaths/finishRest.test.ts
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import { projectWithFeatures } from '../../test/projectFixtures'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { defaultTool, polygonProfile, rectProfile, type Operation, type Project, type SketchFeature, type Tool } from '../../types/project'
import { buildExactCutterSupport } from './exactCutterSupport'
import { resolveFinishModelSurface } from './finishModelSurface'
import { buildHeightMap, computeXYBounds } from './finishSurfaceParallel'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import { shapeFromProfiles } from '../shapedStock'
import { LIFTED_LINK_SOURCE } from './liftedLink'
import type { ToolpathMove, ToolpathResult } from './types'

const WIDTH = 40
const DEPTH = 24
const PATTERNS = ['parallel', 'constant_scallop', 'waterline'] as const
type Height = (x: number, y: number) => number

const flat: Height = () => 6
const slope: Height = (x) => 2 + x * 0.2
const bowl: Height = (x, y) => 3 + ((x - 20) ** 2 + (y - 12) ** 2) / 120
/** A U-shaped groove along y, `wide` across, whose sides lean by half a mm. */
const grooveAt = (x: number, middle: number, wide: number): number => (
  Math.max(0, Math.min(1, (wide / 2 + 0.5 - Math.abs(x - middle)) / 0.5))
)
const groove: Height = (x) => 8 - 4 * grooveAt(x, 20, 5)
/** One wall with a wide floor on either side, so its foot is the only spot. */
const wall: Height = (x) => (x < 20 ? 3 : Math.min(7, 3 + (x - 20) * 8))
const twoGrooves: Height = (x) => 8 - 4 * grooveAt(x, 10, 5) - 4 * grooveAt(x, 30, 5)

const ball = (diameter: number): Partial<Tool> => ({ type: 'ball_endmill', diameter })
const flatEnd = (diameter: number): Partial<Tool> => ({ type: 'flat_endmill', diameter })
const tapered = (tipRadius: number): Partial<Tool> => ({ type: 'tapered_ball_endmill', diameter: 12, tipRadius, taperAngle: 10, cuttingLength: 20 })

function fixture(height: Height, tools: Partial<Tool>[], settings: Partial<Operation> = {}, passes: Partial<Operation>[] = []): Project {
  const { project, operation } = surfaceTestProject(slopeTestMesh(height, WIDTH, DEPTH, 0.5))
  return {
    ...project,
    tools: tools.map((tool, i) => ({ ...defaultTool('mm', i + 1), maxCutDepth: 40, ...tool, id: 'tool-' + i })),
    operations: tools.map((_, i): Operation => ({
      ...operation, id: 'pass-' + i, name: 'pass ' + i, toolRef: 'tool-' + i, enabled: true,
      pocketPattern: 'parallel', stepover: 0.15, stepdown: 1, stockToLeaveAxial: 0, stockToLeaveRadial: 0,
      ...(i > 0 ? { chainLink: { rootId: 'pass-0', role: 'rest' as const } } : {}),
      ...settings, ...passes[i],
    })),
  }
}

function generate(project: Project, index = project.operations.length - 1): ToolpathResult {
  const envelope = computeOperationToolpath(project, project.operations[index])
  assert(envelope)
  return envelope.result
}

const codes = (result: ToolpathResult): string[] => result.warnings.map(({ code }) => code)
const cuts = (moves: readonly ToolpathMove[]): ToolpathMove[] => moves.filter(({ kind, source }) => kind === 'cut' && source !== LIFTED_LINK_SOURCE)
const cutLength = (moves: readonly ToolpathMove[]): number => (
  moves.reduce((sum, { from, to }) => sum + Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z), 0)
)
const cutsNear = (result: ToolpathResult, x: number, within = 3): boolean => cuts(result.moves).some(({ from }) => Math.abs(from.x - x) <= within)
/** The furthest any cut runs from the nearest of `xs`. */
const furthestFrom = (moves: readonly ToolpathMove[], ...xs: number[]): number => (
  moves.reduce((most, { from, to }) => Math.max(most, ...[from, to].map((p) => Math.min(...xs.map((x) => Math.abs(p.x - x))))), 0)
)
const spotArea = (result: ToolpathResult): number => Math.abs((result.generatedRestRegions ?? []).flatMap(({ loops }) => loops)
  .reduce((sum, loop) => sum + loop.reduce((area, p, i) => area + p.x * loop[(i + 1) % loop.length].y - loop[(i + 1) % loop.length].x * p.y, 0) / 2, 0))

/** How far the last pass's cutter goes into the model grown by `leave` upwards, past what 0.03 mm sideways explains. */
function deepestGouge(project: Project, result: ToolpathResult, leave = 0): number {
  const index = project.operations.length - 1
  const tool = normalizeToolForProject(project.tools[Number(project.operations[index].toolRef?.slice(-1))], project)
  const models = resolvedProjectFeatures(project).filter(({ operation }) => operation === 'model')
  const { positions, index: triangles } = resolveFinishModelSurface(project, models)!.mesh
  const map = buildHeightMap(positions, triangles, computeXYBounds(positions), 0.25)
  const support = buildExactCutterSupport({ positions, index: triangles }, map, tool, true)!
  let deepest = 0
  for (const { kind, from, to } of result.moves) {
    if (kind === 'rapid') continue
    for (const t of [0, 0.5, 1]) {
      const [x, y, z] = [from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, from.z + (to.z - from.z) * t]
      deepest = Math.max(deepest, Math.min(...[[0, 0], [0.03, 0], [-0.03, 0], [0, 0.03], [0, -0.03]]
        .map(([dx, dy]) => support.tipZAt(x + dx, y + dy, -Infinity) + leave - z)))
    }
  }
  return deepest
}

/** The same pass over the whole surface, and how deep it gouges. */
function wholeSurface(project: Project): { project: Project; result: ToolpathResult } {
  const alone = { ...project, operations: [{ ...project.operations[project.operations.length - 1], chainLink: undefined }] }
  return { project: alone, result: generate(alone) }
}

for (const [name, shape] of Object.entries({ flat, slope, bowl })) {
  for (const leave of [0, 0.4]) {
    test(`a ${name} surface has no spots, leaving ${leave}`, () => {
      for (const tools of [[ball(6), ball(3)], [ball(6), tapered(1)]]) {
        const rest = generate(fixture(shape, tools, { stockToLeaveAxial: leave, stockToLeaveRadial: leave }))
        assert.deepEqual(codes(rest), ['restNothingToCut'])
        assert.equal(rest.moves.length, 0)
        assert.deepEqual(rest.generatedRestRegions, [])
      }
    })
  }
}

for (const pattern of PATTERNS) {
  for (const [name, tools] of Object.entries({
    'ball after ball': [ball(12), ball(3)], 'tapered ball after ball': [ball(12), tapered(1)], 'flat after flat': [flatEnd(12), flatEnd(3)],
  })) {
    test(`${pattern}, ${name}: cuts the groove only, and nothing below the model`, () => {
      const project = fixture(groove, tools, { pocketPattern: pattern })
      const rest = generate(project)
      assert(cuts(rest.moves).length > 0, codes(rest).join())
      assert(furthestFrom(cuts(rest.moves), 20) < 5, `cuts ${furthestFrom(cuts(rest.moves), 20)} from the groove`)
      assert(Math.min(...cuts(rest.moves).map(({ to }) => to.z)) < 4.1, 'the groove floor is reached')
      const whole = wholeSurface(project)
      assert(deepestGouge(project, rest) <= Math.max(0.03, deepestGouge(whole.project, whole.result)), 'nothing cuts into the model')
      assert(cutLength(rest.moves) < cutLength(whole.result.moves) / 2, 'shorter than finishing everything')
    })
  }

  test(`${pattern}: the foot of a wall is a spot, and stock to leave stays on`, () => {
    for (const leave of [0, 0.4]) {
      const project = fixture(wall, [ball(10), ball(3)], { pocketPattern: pattern, stockToLeaveAxial: leave })
      const rest = generate(project)
      assert(cutsNear(rest, 20), codes(rest).join())
      assert(furthestFrom(cuts(rest.moves), 20) < 7)
      // A Waterline finish clears level floors down to the model whatever its stock to leave.
      assert(deepestGouge(project, rest, pattern === 'waterline' ? 0 : leave) <= 0.03)
    }
  })

  test(`${pattern}: Full retract lifts between spots`, () => {
    const rest = generate(fixture(twoGrooves, [ball(12), ball(3)], { pocketPattern: pattern, movesBetweenCuts: 'full_retract' }))
    assert(cutsNear(rest, 10) && cutsNear(rest, 30))
    assert.equal(rest.moves.filter(({ source }) => source === LIFTED_LINK_SOURCE && pattern === 'waterline').length, 0)
  })

  test(`${pattern}: a region limits the rest pass`, () => {
    const project = fixture(twoGrooves, [ball(12), ball(3)], { pocketPattern: pattern })
    const region: SketchFeature = {
      id: 'region', name: 'region', kind: 'rect', folderId: null, operation: 'region', z_top: 8, z_bottom: 0, visible: true, locked: false,
      sketch: { profile: rectProfile(0, 0, 18, DEPTH), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    }
    const limited = projectWithFeatures(project, [...resolvedProjectFeatures(project), region])
    const operations = project.operations.map((operation): Operation => ({
      ...operation, target: { source: 'features', featureIds: limited.features.map(({ id }) => id) },
    }))
    const rest = generate({ ...limited, operations })
    assert(cutsNear(rest, 10), codes(rest).join())
    assert(!cutsNear(rest, 30))
  })

  test(`${pattern}: keeps off a clamp and holds a tab`, () => {
    const project = fixture(groove, [ball(12), ball(3)], { pocketPattern: pattern })
    const box = { x: 15, y: 8, w: 10, h: 6, visible: true }
    const clamped = generate({ ...project, clamps: [{ ...box, id: 'clamp', name: 'clamp', type: 'step_clamp', height: 10 }] })
    assert(cuts(clamped.moves).length > 0)
    for (const { from } of cuts(clamped.moves)) assert(!(from.x > 13.6 && from.x < 26.4 && from.y > 6.6 && from.y < 15.4), 'cuts into the clamp')
    const tabbed = generate({ ...project, tabs: [{ ...box, id: 'tab', name: 'tab', z_top: 6, z_bottom: 0 }] })
    for (const { from } of cuts(tabbed.moves)) assert(!(from.x > 15 && from.x < 25 && from.y > 8 && from.y < 14) || from.z >= 6 - 1e-6, 'cuts into the tab')
  })
}

test('a second rest pass cuts only what the first one left', () => {
  // 5 mm fits the wide groove, not the narrow one.
  const two: Height = (x) => 8 - 3 * grooveAt(x, 10, 8) - 3 * grooveAt(x, 30, 2.5)
  const project = fixture(two, [ball(16), ball(5), ball(1.5)])
  const afterBoth = generate(project)
  const afterFirst = generate({ ...project, operations: [project.operations[0], project.operations[2]] })
  assert(cuts(afterBoth.moves).length > 0)
  assert(cutsNear(afterBoth, 30) && spotArea(afterBoth) < spotArea(afterFirst) * 0.8, `${spotArea(afterBoth)} of ${spotArea(afterFirst)}`)
})

test('scallops as high as the leftover are not chased', () => {
  const shallow: Height = (x) => 6 - 0.3 * grooveAt(x, 20, 1.5)
  assert(cuts(generate(fixture(shallow, [ball(8), ball(1)])).moves).length > 0)
  assert.deepEqual(codes(generate(fixture(shallow, [ball(8), ball(1)], {}, [{ finishScallopHeight: 0.4 }]))), ['restNothingToCut'])
})

test('ground the first finish skipped for its slope is no spot, and is not crossed', () => {
  // A 45 degree ramp between two grooves, which the first finish leaves alone.
  const ramp: Height = (x) => 4 + Math.max(0, Math.min(6, x - 17)) - 3 * grooveAt(x, 8, 4) - 3 * grooveAt(x, 32, 4)
  const project = fixture(ramp, [ball(10), ball(3)], {}, [{ finishSlopeMax: 30 }])
  const rest = generate(project)
  assert(cutsNear(rest, 8) && cutsNear(rest, 32), codes(rest).join())
  assert(!rest.moves.some(({ kind, from }) => kind !== 'rapid' && from.x > 18.5 && from.x < 21.5))
})

test('smaller means a smaller tip, whatever the shank', () => {
  assert(cuts(generate(fixture(groove, [ball(10), tapered(1)])).moves).length > 0)
  assert.deepEqual(codes(generate(fixture(groove, [ball(3), tapered(2)]))), ['restChainSmallerTool'])
  assert.deepEqual(codes(generate(fixture(groove, [ball(6), ball(6)]))), ['restChainSmallerTool'])
})

test('an earlier pass that cannot run, or no cutter, is named', () => {
  const project = fixture(groove, [ball(12), ball(3)])
  const [first, rest] = project.operations
  assert.deepEqual(codes(generate({ ...project, operations: [{ ...first, toolRef: null }, rest] })), ['restChainInvalidPass'])
  assert.deepEqual(codes(generate({ ...project, operations: [first, { ...rest, toolRef: null }] })), ['noToolAssigned'])
  assert.deepEqual(codes(generate({ ...project, operations: [{ ...first, finishSlopeMin: 80, finishSlopeMax: 10 }, rest] })), ['restChainInvalidPass'])
})

test('several models are finished together', () => {
  const project = fixture(groove, [ball(12), ball(3)])
  const [model] = resolvedProjectFeatures(project)
  const second: SketchFeature = { ...model, id: 'second', name: 'second', sketch: { ...model.sketch, origin: { x: 50, y: 0 } } }
  const both = projectWithFeatures({ ...project, stock: { ...project.stock, profile: rectProfile(0, 0, 100, DEPTH) } }, [model, second])
  const target = { source: 'features' as const, featureIds: both.features.map(({ id }) => id) }
  const result = generate({ ...both, operations: project.operations.map((operation) => ({ ...operation, target })) })
  assert(cuts(result.moves).length > 0, codes(result).join())
  assert(cutsNear(result, 20))
})

test('works on shaped stock, higher at one end', () => {
  for (const pattern of PATTERNS) {
    const project = fixture(twoGrooves, [ball(12), ball(3)], { pocketPattern: pattern })
    // 10 mm high up to x = 22, then only 6 mm, which is below the top of the second groove.
    const side = polygonProfile([[0, 0], [22, 0], [22, 4], [WIDTH, 4], [WIDTH, 10], [0, 10]].map(([x, y]) => ({ x, y })))
    const stepped = shapeFromProfiles(rectProfile(0, 0, WIDTH, DEPTH), side, { ...project.features[0], id: 'side' }, { axis: 'x', reverse: false, offset: 0 })
    assert(typeof stepped !== 'string')
    const shaped = { ...project, stock: { ...project.stock, ...stepped } }
    const rest = generate(shaped)
    assert(cutsNear(rest, 10) && cutsNear(rest, 30), codes(rest).join())
    assert(deepestGouge(shaped, rest) <= 0.03)
  }
})

test('a barely smaller cutter finds nothing beside upright walls, but a small pit is still a spot', () => {
  const file = JSON.parse(readFileSync(new URL('../test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8'))
  const { project } = decodeProjectFormat(file)
  const saved = project.operations.find(({ kind }) => kind === 'rough_surface')!
  for (const type of ['ball_endmill', 'flat_endmill'] as const) {
    const tools = [0.25, 0.248].map((diameter, i) => ({ ...project.tools[0], id: 'tool-' + i, type, diameter }))
    const first: Operation = {
      ...saved, id: 'pass-0', kind: 'finish_surface', pass: 'finish', pocketPattern: 'parallel', stepover: 0.2,
      toolRef: 'tool-0', stockToLeaveAxial: 0, stockToLeaveRadial: 0,
    }
    const rest: Operation = { ...first, id: 'pass-1', toolRef: 'tool-1', chainLink: { rootId: 'pass-0', role: 'rest' } }
    assert.deepEqual(codes(generate({ ...project, tools, operations: [first, rest] })), ['restNothingToCut'])
  }
  const pit: Height = (x, y) => 6 - Math.max(0, 1 - Math.hypot(x - 20, y - 12))
  assert(cutsNear(generate(fixture(pit, [ball(12), ball(3)])), 20))
})
