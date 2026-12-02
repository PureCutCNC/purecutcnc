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
 * The cutter dropped exactly on the mesh where the height map can under-read
 * it (issue #1295).
 *
 * Run with: npx tsx src/engine/toolpaths/exactCutterSupport.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildExactCutterSupport } from './exactCutterSupport'
import { buildHeightMap, smoothToolTipZAt } from './finishSurfaceParallel'
import type { NormalizedTool } from './types'

const ball = (radius: number) => ({ type: 'ball_endmill', diameter: 2 * radius, radius, vBitAngle: null }) as NormalizedTool
const flat = (radius: number) => ({ type: 'flat_endmill', diameter: 2 * radius, radius, vBitAngle: null }) as NormalizedTool

type Corner = [number, number, number]

function quadMesh(quads: Corner[][]): { positions: Float32Array; index: Uint32Array } {
  const positions: number[] = []
  const index: number[] = []
  for (const quad of quads) {
    const offset = positions.length / 3
    for (const corner of quad) positions.push(...corner)
    index.push(offset, offset + 1, offset + 2, offset, offset + 2, offset + 3)
  }
  return { positions: new Float32Array(positions), index: new Uint32Array(index) }
}

/** A plateau at Z 3 for x < `edge` and a floor at Z 0 beyond, with the wall between. */
function plateau(edge: number) {
  return quadMesh([
    [[0, 0, 3], [edge, 0, 3], [edge, 4, 3], [0, 4, 3]],
    [[edge, 0, 0], [10, 0, 0], [10, 4, 0], [edge, 4, 0]],
    [[edge, 0, 0], [edge, 4, 0], [edge, 4, 3], [edge, 0, 3]],
  ])
}

const CELL = 0.2
const BOUNDS = { minX: 0, maxX: 10, minY: 0, maxY: 4 }

test('a wall edge between cell centres is found by the exact drop, for a ball and a flat end mill', () => {
  // Cell centres fall at 4.9 and 5.1; the plateau ends at 5.09, so the map
  // places its edge at 5.0 and a cutter 0.9 from the true edge reads the floor.
  const mesh = plateau(5.09)
  const map = buildHeightMap(mesh.positions, mesh.index, BOUNDS, CELL)
  const x = 5.09 + 0.9
  const y = 2

  const tool = ball(1)
  const mapped = smoothToolTipZAt(x, y, map, tool)
  assert(mapped < 1, `the map must under-read here for the test to mean anything (read ${mapped})`)
  const support = buildExactCutterSupport(mesh, map, tool)
  assert(support, 'a ball has an exact support')
  const exact = 3 - 1 + Math.sqrt(1 - 0.9 * 0.9)
  assert(Math.abs(support.tipZAt(x, y, mapped) - exact) < 1e-6, `ball on the edge: ${support.tipZAt(x, y, mapped)} against ${exact}`)

  const flatSupport = buildExactCutterSupport(mesh, map, flat(1))
  assert(flatSupport, 'a flat end mill has an exact support')
  assert(Math.abs(flatSupport.tipZAt(x, y, smoothToolTipZAt(x, y, map, flat(1))) - 3) < 1e-6, 'a flat end mill over the edge stands on the plateau')
})

test('face, edge and vertex contacts match their closed forms', () => {
  // One triangle, so every query is near the edge of the sampled surface.
  const mesh = { positions: new Float32Array([0, 0, 1, 4, 0, 1, 0, 4, 2]), index: new Uint32Array([0, 1, 2]) }
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: -2, maxX: 6, minY: -2, maxY: 6 }, CELL)
  const support = buildExactCutterSupport(mesh, map, ball(0.5))
  assert(support)

  // Face: the plane z = 1 + y/4, so a ball tangent to it sits R (sec(theta) - 1) above it.
  const slope = 0.25
  const faceExpected = 1 + 1 * slope + 0.5 * (Math.sqrt(1 + slope * slope) - 1)
  assert(Math.abs(support.tipZAt(1, 1, -Infinity) - faceExpected) < 1e-6, 'face contact')

  // Edge: the level edge along y = 0 at Z 1, the axis 0.3 off it in -y.
  const edgeExpected = 1 - 0.5 + Math.sqrt(0.25 - 0.09)
  assert(Math.abs(support.tipZAt(2, -0.3, -Infinity) - edgeExpected) < 1e-6, 'edge contact')

  // Vertex: the top corner (0, 4, 2), the axis 0.3 beyond it in +y.
  const vertexExpected = 2 - 0.5 + Math.sqrt(0.25 - 0.09)
  assert(Math.abs(support.tipZAt(-0.0, 4.3, -Infinity) - vertexExpected) < 1e-6, 'vertex contact')
})

test('away from a cliff the map\'s answer stands unchanged', () => {
  const mesh = quadMesh([[[0, 0, 1], [10, 0, 1], [10, 4, 1], [0, 4, 1]]])
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: -2, maxX: 12, minY: -2, maxY: 6 }, CELL)
  const support = buildExactCutterSupport(mesh, map, ball(0.5))
  assert(support, 'the sheet\'s border is a cliff, so there is a support')
  assert.equal(support.tipZAt(5, 2, 1.234), 1.234, 'the middle of a flat sheet keeps the given answer')
  assert(support.tipZAt(0.1, 2, 0) >= 1 - 1e-9, 'beside the border it drops exactly')
})

test('a cutter it cannot drop exactly gets no support', () => {
  const mesh = plateau(5)
  const map = buildHeightMap(mesh.positions, mesh.index, BOUNDS, CELL)
  assert.equal(buildExactCutterSupport(mesh, map, { type: 'v_bit', diameter: 2, radius: 1, vBitAngle: 90 } as NormalizedTool), null)
})

test('a keep-down link over a crest is refused straight and follows the surface lifted (issue #1295)', async () => {
  const { buildLinkCheck } = await import('./finishSurfaceConstantScallop')
  const { buildLiftedLink } = await import('./liftedLink')
  // A sphere cap of radius 20 peaking at Z 10 over (10, 10): a 4 mm chord
  // across its top sags 0.1 mm below the surface — less than the half-cell
  // (0.1 mm) cushion the link check used to allow, so it used to pass.
  const size = 20
  const cap = (x: number, y: number): number => 10 - 20 + Math.sqrt(Math.max(0, 400 - (x - 10) ** 2 - (y - 10) ** 2))
  const positions: number[] = []
  const index: number[] = []
  const n = 80
  for (let row = 0; row <= n; row += 1) for (let col = 0; col <= n; col += 1) {
    const x = col * size / n, y = row * size / n
    positions.push(x, y, cap(x, y))
  }
  for (let row = 0; row < n; row += 1) for (let col = 0; col < n; col += 1) {
    const a = row * (n + 1) + col, b = a + 1, d = a + n + 1, c = d + 1
    index.push(a, b, c, a, c, d)
  }
  const map = buildHeightMap(new Float32Array(positions), new Uint32Array(index), { minX: 0, maxX: size, minY: 0, maxY: size }, 0.2)
  const tool = ball(1)
  const at = (x: number, y: number) => ({ x, y, z: smoothToolTipZAt(x, y, map, tool) })
  const from = at(8, 10)
  const to = at(12, 10)
  const sag = smoothToolTipZAt(10, 10, map, tool) - (from.z + to.z) / 2
  assert(sag > 0.05 && sag < 0.1, `the chord must sag below the surface by less than the old cushion (sagged ${sag.toFixed(4)})`)

  const inside = () => true
  const check = buildLinkCheck(map, tool, 0, inside, null, null)
  assert.equal(check(from, to), false, 'a straight link through the crest is refused')

  const lift = buildLiftedLink({
    surfaceTipZ: (x, y) => smoothToolTipZAt(x, y, map, tool),
    spacing: map.cellSize / 2,
    linkInside: inside,
    retainedCheck: null,
    safeZ: 100,
    maxDistance: 50,
  })
  const lifted = lift(from, to)
  assert(lifted, 'the link is lifted over the crest instead')
  let worst = 0
  for (let i = 1; i < lifted.length; i += 1) {
    for (let k = 0; k <= 10; k += 1) {
      const t = k / 10
      const x = lifted[i - 1].x + (lifted[i].x - lifted[i - 1].x) * t
      const y = lifted[i - 1].y + (lifted[i].y - lifted[i - 1].y) * t
      const z = lifted[i - 1].z + (lifted[i].z - lifted[i - 1].z) * t
      worst = Math.max(worst, smoothToolTipZAt(x, y, map, tool) - z)
    }
  }
  assert(worst < 0.005, `the lifted link stays on the surface (dips ${worst.toFixed(4)})`)
})
