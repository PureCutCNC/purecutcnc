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
 * Waterline with stock to leave leaves that stock (#1592).
 *
 * It used to drop the cutter on the model only with no stock to leave, so any
 * stock to leave let passes and links cut below the model.
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceWaterlineLeave.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectWithFeatures } from '../../test/projectFixtures'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import { defaultTool, rectProfile, type Operation, type Project, type SketchFeature, type Tool } from '../../types/project'
import { buildExactCutterSupport } from './exactCutterSupport'
import { buildHeightMap, computeXYBounds } from './finishSurfaceParallel'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { normalizeToolForProject } from './geometry'
import { inflateToolForRadialLeave } from './radialLeaveTool'
import { checkHeightMapSegment } from './surfacePathCliffs'
import type { NormalizedTool, ToolpathMove } from './types'

const WIDTH = 30
const DEPTH = 20
type Height = (x: number, y: number) => number
interface Leave { axial: number; radial: number }

const SHAPES: Record<string, Height> = {
  /** A shallow dome on a level foot: caps and bands between the slices. */
  dome: (x, y) => Math.max(2, 7 - ((x - 15) ** 2 + (y - 10) ** 2) / 14),
  /** A steep step between two level floors. */
  step: (x) => (x < 15 ? 3 : Math.min(7, 3 + (x - 15) * 8)),
  /** Small bumps close together, so links pass over what stands between rings. */
  bumps: (x, y) => 4 + 1.5 * Math.sin(x / 2) * Math.cos(y / 2.5),
}
const TOOLS: Record<string, Partial<Tool>> = {
  ball: { type: 'ball_endmill', diameter: 3 },
  flat: { type: 'flat_endmill', diameter: 3 },
  'tapered ball': { type: 'tapered_ball_endmill', diameter: 6, tipRadius: 1, taperAngle: 10, cuttingLength: 20 },
}
const LEAVES: Leave[] = [{ axial: 0.4, radial: 0 }, { axial: 0, radial: 0.4 }, { axial: 0.4, radial: 0.3 }]

interface Box { x0: number; x1: number; y0: number; y1: number; top: number }

function addFeature(box: Box): SketchFeature {
  return {
    id: 'crossing-add', name: 'Crossing add', kind: 'rect', folderId: null, operation: 'add',
    sketch: {
      profile: rectProfile(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0),
      origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [],
    },
    z_top: box.top, z_bottom: 0, visible: true, locked: false,
  }
}

function finish(shape: Height, toolPatch: Partial<Tool>, leave: Leave, box?: Box): { moves: ToolpathMove[]; tool: NormalizedTool } {
  const { project: base, operation } = surfaceTestProject(slopeTestMesh(shape, WIDTH, DEPTH, 0.5))
  const project: Project = {
    ...(box ? projectWithFeatures(base, [...base.features, addFeature(box)]) : base),
    tools: [{ ...defaultTool('mm', 1), maxCutDepth: 40, ...toolPatch, id: base.tools[0].id }],
  }
  const waterline: Operation = {
    ...operation, toolRef: base.tools[0].id, target: { source: 'features', featureIds: [base.features[0].id] },
    pocketPattern: 'waterline', stepdown: 0.8, waterlineMicroStepover: 0.6,
    stockToLeaveAxial: leave.axial, stockToLeaveRadial: leave.radial,
  }
  const { moves } = generateFinishSurfaceToolpath({ ...project, operations: [waterline] }, waterline)
  assert(moves.some(({ kind }) => kind === 'cut'), 'expected cutting moves')
  return { moves, tool: normalizeToolForProject(project.tools[0], project) }
}

function* samples(moves: readonly ToolpathMove[]): Generator<{ x: number; y: number; z: number }> {
  for (const { kind, from, to } of moves) {
    if (kind === 'rapid') continue
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 0.2))
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps
      yield { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, z: from.z + (to.z - from.z) * t }
    }
  }
}

/** How far `tool` goes into the model raised by `raised`, past what 0.03 mm sideways explains. */
function deepest(shape: Height, moves: readonly ToolpathMove[], tool: NormalizedTool, raised: number): number {
  const mesh = slopeTestMesh(shape, WIDTH, DEPTH, 0.5)
  const index = mesh.index!
  const map = buildHeightMap(mesh.positions, index, computeXYBounds(mesh.positions), 0.25)
  const support = buildExactCutterSupport({ positions: mesh.positions, index }, map, tool, true)!
  let worst = 0
  for (const { x, y, z } of samples(moves)) {
    const into = (dx: number, dy: number): number => support.tipZAt(x + dx, y + dy, -Infinity) + raised - z
    if (into(0, 0) <= worst) continue
    worst = Math.max(worst, Math.min(...[[0, 0], [0.03, 0], [-0.03, 0], [0, 0.03], [0, -0.03]].map(([dx, dy]) => into(dx, dy))))
  }
  return worst
}

/**
 * A move may pass a quarter of a map cell under the surface between its ends
 * (`refineSurfacePathAtCliffs`), here 0.075 mm. Where the same cut without
 * stock to leave passes lower, as a flat end mill does on a dome, stock to
 * leave must not make it worse.
 */
const allowance = (bare: number): number => Math.max(0.075, bare * 1.15)

for (const [shapeName, shape] of Object.entries(SHAPES)) {
  for (const [toolName, patch] of Object.entries(TOOLS)) {
    test(`${shapeName}, ${toolName}: stock to leave stays on`, () => {
      const bare = finish(shape, patch, { axial: 0, radial: 0 })
      const allowed = allowance(deepest(shape, bare.moves, bare.tool, 0))
      for (const leave of LEAVES) {
        const { moves, tool } = finish(shape, patch, leave)
        const into = deepest(shape, moves, inflateToolForRadialLeave(tool, leave.radial), leave.axial)
        assert(into <= allowed, `axial ${leave.axial}, radial ${leave.radial}: ${into.toFixed(3)} mm into the stock, ${allowed.toFixed(3)} allowed`)
      }
    })
  }
}

test('level floors keep the axial stock and none of the radial', () => {
  for (const patch of Object.values(TOOLS)) {
    for (const leave of LEAVES) {
      const { moves } = finish(SHAPES.step, patch, leave)
      // Well clear of the step, the rim and the cutter's reach of either.
      const onFloor = [...samples(moves)].filter(({ x, y }) => x > 4 && x < 9 && y > 4 && y < 16)
      assert(onFloor.length > 0, 'the floor is cut')
      assert(Math.abs(Math.min(...onFloor.map(({ z }) => z)) - (3 + leave.axial)) < 0.01, `axial ${leave.axial}, radial ${leave.radial}`)
    }
  }
})

test('an add crossing the model keeps its stock too', () => {
  const box: Box = { x0: 20, x1: 24, y0: 6, y1: 14, top: 8 }
  const distance = (x: number, y: number): number => Math.hypot(Math.max(box.x0 - x, 0, x - box.x1), Math.max(box.y0 - y, 0, y - box.y1))
  for (const type of ['ball', 'flat'] as const) {
    const bare = finish(SHAPES.dome, TOOLS[type], { axial: 0, radial: 0 }, box)
    const allowed = allowance(deepest(SHAPES.dome, bare.moves, bare.tool, 0))
    for (const leave of LEAVES) {
      const { moves, tool } = finish(SHAPES.dome, TOOLS[type], leave, box)
      const radius = tool.radius + leave.radial
      let into = 0
      for (const { x, y, z } of samples(moves)) {
        const d = distance(x, y)
        if (d >= radius) continue
        const clear = box.top + leave.axial - (type === 'ball' ? radius - Math.sqrt(radius * radius - d * d) : 0)
        into = Math.max(into, Math.min(radius - d, clear - z))
      }
      assert(into <= 0.02, `${type}, axial ${leave.axial}, radial ${leave.radial}: ${into.toFixed(3)} mm into the add's stock`)
      const model = deepest(SHAPES.dome, moves, inflateToolForRadialLeave(tool, leave.radial), leave.axial)
      assert(model <= allowed, `${type}, axial ${leave.axial}, radial ${leave.radial}: ${model.toFixed(3)} mm into the model's stock`)
    }
  }
})

test('the segment check counts axial stock as raising the surface', () => {
  const mesh = slopeTestMesh(SHAPES.bumps, WIDTH, DEPTH, 0.5)
  const index = mesh.index!
  const map = buildHeightMap(mesh.positions, index, computeXYBounds(mesh.positions), 0.25)
  const leave = 0.4
  let found = 0
  for (const patch of [TOOLS.ball, TOOLS.flat]) {
    const tool = { type: patch.type, radius: 1.5, diameter: 3 } as NormalizedTool
    const support = buildExactCutterSupport({ positions: mesh.positions, index }, map, tool, true)!
    for (let i = 0; i < 60; i += 1) {
      const a = { x: 5 + (i % 10) * 2, y: 5 + Math.floor(i / 10), z: 0 }
      const b = { x: a.x + 2.5 * Math.cos(i), y: a.y + 2.5 * Math.sin(i), z: 0 }
      a.z = support.tipZAt(a.x, a.y, -Infinity)
      b.z = support.tipZAt(b.x, b.y, -Infinity)
      const check = (raise: number): ReturnType<typeof checkHeightMapSegment> => checkHeightMapSegment(
        map, { ...a, z: a.z + raise }, { ...b, z: b.z + raise }, tool, 0.06, 0.125, raise, false, true, support,
      )
      const plain = check(0)
      const raised = check(leave)
      if (typeof plain === 'string' || typeof raised === 'string') {
        assert.equal(raised, plain)
        continue
      }
      found += 1
      assert(Math.abs(raised.t - plain.t) < 1e-9 && Math.abs(raised.z - plain.z - leave) < 1e-9, `raised by ${raised.z - plain.z}`)
    }
  }
  assert(found > 5, `expected violations to compare, got ${found}`)
})
