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
 * Waterline finish over sharp ridges (#1473).
 *
 * A steep, long ridge hardly shrinks from one level to the next, so it was not
 * recognised as a top and nothing passed over its crest. Slices closer together
 * than the spacing were dropped with nothing in their place, and a long side
 * between two points off the model stayed up at its slice height.
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceWaterlineRidges.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { slopeTestMesh, surfaceTestProject, type SurfaceTestMesh } from '../../test/surfaceSlopeFixtures'
import { defaultTool, type Operation, type Project } from '../../types/project'
import { buildExactCutterSupport } from './exactCutterSupport'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { buildHeightMap, computeXYBounds } from './finishSurfaceParallel'
import { normalizeToolForProject } from './geometry'
import { lowerLongMovesOntoSurface } from './surfacePathLowering'
import { narrowsToARidge } from './waterlineRidgeTop'
import type { ClipperPath, ToolpathMove } from './types'

const R = 1.5
const TOP = 6
type Height = (x: number, y: number) => number
interface Shape { mesh: SurfaceTestMesh; height: Height; width: number; depth: number }

/** A roof with exact edges: its ends slope too (`hip`), or stand upright at the model's edge (`straight`). */
function roof(kind: 'hip' | 'straight', degrees: number): Shape {
  const slope = Math.tan(degrees * Math.PI / 180)
  const half = TOP / slope, width = 2 * half
  const end = kind === 'hip' ? half : 0
  const depth = kind === 'hip' ? width + 10 : 24
  const corners = (z: number): number[] => [0, 0, z, width, 0, z, width, depth, z, 0, depth, z]
  return {
    width, depth,
    height: (x, y) => Math.min(TOP, (half - Math.abs(x - half)) * slope, kind === 'hip' ? Math.min(y, depth - y) * slope : Infinity),
    mesh: {
      positions: new Float32Array([...corners(0), half, end, TOP, half, depth - end, TOP, ...corners(-1)]),
      index: new Uint32Array([
        0, 1, 4, 1, 2, 5, 1, 5, 4, 2, 3, 5, 3, 0, 4, 3, 4, 5,
        6, 8, 7, 6, 9, 8, 0, 6, 7, 0, 7, 1, 1, 7, 8, 1, 8, 2, 2, 8, 9, 2, 9, 3, 3, 9, 6, 3, 6, 0,
      ]),
    },
  }
}

function heightField(height: Height, width = 36, depth = 30): Shape {
  return { mesh: slopeTestMesh(height, width, depth, 0.25), height, width, depth }
}

interface Finish { uncut: number; points: number; leftover: number; below: number; moves: ToolpathMove[] }

/** Finishes `shape` with a 3 mm ball and measures the surface it leaves, well above the bottom of the stock. */
function finish(shape: Shape, settings: Partial<Operation>): Finish {
  const { project: base, operation } = surfaceTestProject(shape.mesh, 2 * R)
  const project: Project = {
    ...base, tools: [{ ...defaultTool('mm', 1), type: 'ball_endmill', diameter: 2 * R, maxCutDepth: 40, id: base.tools[0].id }],
  }
  const waterline: Operation = {
    ...operation, toolRef: base.tools[0].id, target: { source: 'features', featureIds: [base.features[0].id] },
    pocketPattern: 'waterline', stepdown: 0.5, stockToLeaveAxial: 0, stockToLeaveRadial: 0, ...settings,
  }
  const { moves } = generateFinishSurfaceToolpath({ ...project, operations: [waterline] }, waterline)

  const map = buildHeightMap(shape.mesh.positions, shape.mesh.index, computeXYBounds(shape.mesh.positions), 0.25)
  const tool = normalizeToolForProject(project.tools[0], project)
  // Short by the generator's own 0.01 mm, so a pass touching an upright wall is not read as inside it.
  const support = buildExactCutterSupport(shape.mesh, map, { ...tool, radius: R - 0.01 }, true)!
  const cell = 0.3, columns = Math.floor(shape.width / cell) + 1, rows = Math.floor(shape.depth / cell) + 1
  const swept = new Float64Array(columns * rows).fill(Infinity)
  let below = 0
  for (const { kind, from, to } of moves) {
    if (kind !== 'cut') continue
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) / 0.1))
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps
      const x = from.x + (to.x - from.x) * t, y = from.y + (to.y - from.y) * t, z = from.z + (to.z - from.z) * t
      if (i % 3 === 0) below = Math.max(below, support.tipZAt(x, y, -Infinity) - z)
      for (let c = Math.max(0, Math.ceil((x - R) / cell)); c < columns && c * cell <= x + R; c += 1) {
        for (let r = Math.max(0, Math.ceil((y - R) / cell)); r < rows && r * cell <= y + R; r += 1) {
          const d2 = (c * cell - x) ** 2 + (r * cell - y) ** 2
          if (d2 <= R * R) swept[r * columns + c] = Math.min(swept[r * columns + c], z + R - Math.sqrt(R * R - d2))
        }
      }
    }
  }
  let uncut = 0, points = 0, leftover = 0
  for (let c = 1; c < columns - 1; c += 1) for (let r = 1; r < rows - 1; r += 1) {
    const surface = shape.height(c * cell, r * cell)
    // Lower down, the bottom of the stock or the ground beside the shape stops the ball first.
    if (surface < 2 * R) continue
    points += 1
    const left = swept[r * columns + c] - surface
    if (left > 1) uncut += 1
    else leftover = Math.max(leftover, left)
  }
  return { uncut, points, leftover, below, moves }
}

const SCALLOP = 0.01
const SPACING = 0.5

for (const kind of ['hip', 'straight'] as const) {
  for (const degrees of [20, 30, 45, 60]) {
    test(`${kind} ridge, ${degrees} degrees: crest and sides are finished`, () => {
      const shape = roof(kind, degrees)
      const fine = finish(shape, { finishScallopHeight: SCALLOP })
      const manual = finish(shape, { waterlineMicroStepover: SPACING })
      for (const [name, pass] of [['scallop', fine], ['manual spacing', manual]] as const) {
        console.log(`  ${name}: ${pass.uncut}/${pass.points} uncut, ${pass.leftover.toFixed(3)} mm left, ${pass.below.toFixed(3)} mm below`)
        assert(pass.points > 100)
        assert.equal(pass.uncut, 0, `${name}: nothing is left uncut`)
        // Between its ends a move may pass a quarter of a map cell under the surface.
        assert(pass.below <= 0.075, `${name}: ${pass.below.toFixed(3)} mm into the model`)
      }
      // Passes near the crest are spaced across, so on the slope they lie
      // further apart; twice that leaves room for the ridge's ends.
      const steeper = 1 / Math.cos(degrees * Math.PI / 180) ** 2
      const allowed = (scallop: number): number => 2 * scallop * steeper + 0.01
      assert(fine.leftover <= allowed(SCALLOP), `${fine.leftover.toFixed(3)} mm left at a ${SCALLOP} mm scallop`)
      assert(manual.leftover <= allowed(SPACING ** 2 / (8 * R)), `${manual.leftover.toFixed(3)} mm left at a ${SPACING} mm spacing`)
    })
  }
}

const aroundCentre = (x: number, y: number): number => Math.hypot(x - 18, y - 15)

test('a round rim, a rising crest and two ridges of different height are finished', () => {
  const shapes: Record<string, Height> = {
    rim: (x, y) => Math.max(1, TOP - Math.abs(aroundCentre(x, y) - 8) * Math.tan(Math.PI / 6)),
    rising: (x, y) => Math.max(1, 3 + y * 0.1 - Math.abs(x - 18.3)),
    pair: (x) => Math.max(1, TOP - Math.abs(x - 11.3), 4.7 - Math.abs(x - 24.6)),
  }
  for (const [name, height] of Object.entries(shapes)) {
    const pass = finish(heightField(height), { waterlineMicroStepover: 0.4 })
    console.log(`  ${name}: ${pass.uncut}/${pass.points} uncut, ${pass.leftover.toFixed(3)} mm left`)
    assert.equal(pass.uncut, 0, `${name}: nothing is left uncut`)
    // The 0.25 mm mesh stands up to 0.07 mm off a slanted or round crest.
    assert(pass.leftover <= 0.15, `${name}: ${pass.leftover.toFixed(3)} mm left`)
  }
})

test('a flat top around a hole is finished, and the hole is not capped', () => {
  // The middle of the top lies in the hole, which used to leave the whole top uncut.
  const hole = 5, floor = 1
  const shape = heightField((x, y) => (aroundCentre(x, y) < hole ? floor : TOP))
  const pass = finish(shape, { waterlineMicroStepover: 0.5 })
  assert.equal(pass.uncut, 0, `${pass.uncut}/${pass.points} of the top uncut`)
  const acrossHole = pass.moves.filter(({ kind, source, from, to }) => kind === 'cut' && source === 'projectedCap'
    && [from, to].some(({ x, y, z }) => z > TOP - 1 && aroundCentre(x, y) < hole - R - 0.5))
  assert.equal(acrossHole.length, 0, 'no top pass runs out over the hole')
})

test('only an edge counts as a ridge', () => {
  const SCALE = 10_000
  const box = (halfX: number, halfY: number): ClipperPath => (
    [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => ({ X: Math.round(x * halfX * SCALE), Y: Math.round(y * halfY * SCALE) }))
  )
  const ring = box(5, 12)
  const check = (materialAtZ: (z: number) => ClipperPath[]): boolean => narrowsToARidge(ring, 5, 6, 0.01, materialAtZ)
  assert.equal(check((z) => (z < 5.7 ? [box(5.7 - z, 10)] : [])), true, 'a crest between two levels')
  assert.equal(check((z) => (z < 5.7 ? [box(1, 10)] : [])), false, 'a flat top between two levels')
  assert.equal(check(() => []), false, 'nothing inside the ring')
  const crest = (z: number): ClipperPath[] => (z < 5.7 ? [box(5.7 - z, 10)] : [])
  assert.equal(narrowsToARidge(ring, 5, 6, 0.01, crest, 5.5), false, 'a crest above the stock')
  assert.equal(narrowsToARidge(ring, 5, 6, 0.01, crest, 5.8), true, 'a crest just inside the stock')
})

test('a long move is lowered onto the surface between its ends', () => {
  const valley = (x: number): number => Math.abs(x - 5)
  const ends = [{ x: 0, y: 0, z: 5 }, { x: 10, y: 0, z: 5 }]
  const lowered = lowerLongMovesOntoSurface(ends, valley, 0.5, 0.01, false)
  assert.deepEqual(lowered.map(({ x, z }) => [x, z]), [[0, 5], [5, 0], [10, 5]])
  assert.deepEqual(lowerLongMovesOntoSurface(ends, () => 5, 0.5, 0.01, false), ends, 'a move on the surface is left alone')
  const recess = (x: number): number => (x > 3.3 && x < 7.1 ? 1 : 5)
  const walls = lowerLongMovesOntoSurface(ends, recess, 0.5, 0.01, false)
  assert(walls.some(({ z }) => z === 1), 'the move goes down into a recess')
  for (let i = 1; i < walls.length; i += 1) {
    if (walls[i].z !== walls[i - 1].z) assert(walls[i].x - walls[i - 1].x <= 0.01, 'and changes height right at its walls')
  }
  const square = [[0, 0], [10, 0], [10, 10], [0, 10]].map(([x, y]) => ({ x, y, z: 5 }))
  const closed = lowerLongMovesOntoSurface(square, (_x, y) => (y > 0 && y < 10 ? 2 : 5), 1, 0.01, true)
  assert(closed.slice(4).some(({ x, z }) => x === 0 && z === 2), 'the closing side is lowered too')
  assert.notDeepEqual(closed.at(-1), closed[0], 'the first point is not repeated')
})
