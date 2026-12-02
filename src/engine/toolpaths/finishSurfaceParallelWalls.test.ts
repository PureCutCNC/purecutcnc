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
 * The parallel 3D finish stays out of a wall whose edge falls between the
 * height map's cell centres, and its links stay on the surface over a crest
 * (issue #1301).
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceParallelWalls.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { buildHeightMap, buildScanlineLinkCheck, smoothToolTipZAt } from './finishSurfaceParallel'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import type { Operation, Project } from '../../types/project'
import type { NormalizedTool, ToolpathMove } from './types'

const TOOL_DIAMETER = 4
const TOOL_RADIUS = TOOL_DIAMETER / 2

function generate(project: Project, operation: Operation): ToolpathMove[] {
  const op: Operation = { ...operation, pocketPattern: 'parallel', stepover: 0.25, pocketAngle: 0 }
  return generateFinishSurfaceToolpath({ ...project, operations: [op] }, op).moves
}

/** Each cut move sampled every `step`, as (x, y, tip Z). */
function samples(moves: ToolpathMove[], step: number): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = []
  for (const move of moves) {
    if (move.kind !== 'cut') continue
    const length = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    const steps = Math.max(1, Math.ceil(length / step))
    for (let k = 0; k <= steps; k += 1) {
      const t = k / steps
      out.push([
        move.from.x + (move.to.x - move.from.x) * t,
        move.from.y + (move.to.y - move.from.y) * t,
        move.from.z + (move.to.z - move.from.z) * t,
      ])
    }
  }
  return out
}

test('a wall edge between the map\'s cell centres is not cut into', () => {
  // A plateau at Z 6 ending at x = 20.18 above a floor at Z 2. The parallel
  // finish samples its map at a third of the radius, 0.667 mm, so the edge
  // falls between centres; measured as the ball's overlap with the solid in
  // 3D, since a vertical depth beside a wall reads the wall's height.
  const edge = 20.18
  const quads: Array<Array<[number, number, number]>> = [
    [[0, 0, 6], [edge, 0, 6], [edge, 20, 6], [0, 20, 6]],
    [[edge, 0, 2], [40, 0, 2], [40, 20, 2], [edge, 20, 2]],
    [[edge, 0, 2], [edge, 20, 2], [edge, 20, 6], [edge, 0, 6]],
  ]
  const positions: number[] = []
  const index: number[] = []
  for (const quad of quads) {
    const offset = positions.length / 3
    for (const corner of quad) positions.push(...corner)
    index.push(offset, offset + 1, offset + 2, offset, offset + 2, offset + 3)
  }
  const { project, operation } = surfaceTestProject({ positions: new Float32Array(positions), index: new Uint32Array(index) }, TOOL_DIAMETER)
  const overlap = (x: number, tipZ: number): number => {
    const centreZ = tipZ + TOOL_RADIUS
    const dx = Math.max(0, x - edge)
    const dz = Math.max(0, centreZ - 6)
    const toPlateau = dx === 0 && dz === 0 ? -Math.min(edge - x, 6 - centreZ) : Math.hypot(dx, dz)
    return Math.max(TOOL_RADIUS - toPlateau, 2 - tipZ)
  }
  let worst = 0
  let near = 0
  for (const [x, y, z] of samples(generate(project, operation), 0.01)) {
    if (y < TOOL_RADIUS || y > 20 - TOOL_RADIUS || x < TOOL_RADIUS || x > 40 - TOOL_RADIUS) continue
    if (Math.abs(x - edge) < TOOL_RADIUS) near += 1
    worst = Math.max(worst, overlap(x, z))
  }
  assert(near > 0, 'the finish passes beside the wall')
  // Within the cliff refinement's quarter-cell tolerance (0.167 mm here).
  assert(worst <= 0.167, `the ball overlaps the plateau by ${worst.toFixed(4)} mm`)
})

test('a link over a crest is refused even where it sags less than the old cushion', () => {
  // A sphere cap of radius 20 peaking at Z 10: a 4 mm chord across its top
  // sags about 0.1 mm below the surface, inside the half-cell (0.1 mm)
  // cushion the scanline link check used to allow.
  const size = 20
  const cap = (x: number, y: number): number => 10 - 20 + Math.sqrt(Math.max(0, 400 - (x - 10) ** 2 - (y - 10) ** 2))
  const mesh = slopeTestMesh(cap, size, size, 0.25)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: size, minY: 0, maxY: size }, 0.2)
  const tool = { type: 'ball_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool
  const at = (x: number, y: number) => ({ x, y, z: smoothToolTipZAt(x, y, map, tool) })
  const from = at(8, 10)
  const to = at(12, 10)
  const sag = smoothToolTipZAt(10, 10, map, tool) - (from.z + to.z) / 2
  assert(sag > 0.05 && sag < 0.1, `the chord must sag by less than the old cushion (sagged ${sag.toFixed(4)})`)
  const check = buildScanlineLinkCheck(map, tool, null, () => true, null)
  assert.equal(check(from, to), false, 'a straight link through the crest is refused')
  assert.equal(check(from, at(8.4, 10)), true, 'a short link on the surface is allowed')
})
