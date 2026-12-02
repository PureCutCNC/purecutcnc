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
 * The 3D finishes stay out of a sharp crest on a gentle surface, whose top the
 * height map's cell centres miss (issue #1303).
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceCrest.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { buildExactCutterSupport } from './exactCutterSupport'
import { buildHeightMap, smoothToolTipZAt, type HeightMap } from './finishSurfaceParallel'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import type { Operation } from '../../types/project'
import type { NormalizedTool } from './types'

const TOOL_DIAMETER = 4
const R = TOOL_DIAMETER / 2
const SIZE = 40

const roof = (_x: number, y: number): number => 10 - Math.abs(y - 20) * Math.tan(30 * Math.PI / 180)
const cone = (x: number, y: number): number => Math.max(2, 12 - Math.hypot(x - 20, y - 20) * 0.6)

/** The ball's worst 3D overlap with the solid under a fine map, along every cut move. */
function worstOverlap(surface: (x: number, y: number) => number, pattern: 'parallel' | 'constant_scallop'): number {
  const mesh = slopeTestMesh(surface, SIZE, SIZE, 0.5)
  const { project, operation } = surfaceTestProject(mesh, TOOL_DIAMETER)
  const op: Operation = { ...operation, pocketPattern: pattern, stepover: 0.25, pocketAngle: 0 }
  const moves = generateFinishSurfaceToolpath({ ...project, operations: [op] }, op).moves
  const fine: HeightMap = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: SIZE, minY: 0, maxY: SIZE }, 0.05)
  const reach = Math.ceil(R / fine.cellSize)
  let worst = 0
  for (const move of moves) {
    if (move.kind !== 'cut') continue
    const length = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    const steps = Math.max(1, Math.ceil(length / 0.1))
    for (let k = 0; k <= steps; k += 1) {
      const t = k / steps
      const x = move.from.x + (move.to.x - move.from.x) * t
      const y = move.from.y + (move.to.y - move.from.y) * t
      if (x < R + 1 || x > SIZE - R - 1 || y < R + 1 || y > SIZE - R - 1) continue
      const centreZ = move.from.z + (move.to.z - move.from.z) * t + R
      const col = Math.floor(x / fine.cellSize)
      const row = Math.floor(y / fine.cellSize)
      let nearest = Infinity
      for (let r = row - reach; r <= row + reach; r += 1) {
        for (let c = col - reach; c <= col + reach; c += 1) {
          if (r < 0 || c < 0 || r >= fine.height || c >= fine.width) continue
          const top = fine.data[r * fine.width + c]
          if (!Number.isFinite(top)) continue
          const across = Math.hypot((c + 0.5) * fine.cellSize - x, (r + 0.5) * fine.cellSize - y)
          nearest = Math.min(nearest, Math.hypot(across, Math.max(0, centreZ - top)))
        }
      }
      worst = Math.max(worst, R - nearest)
    }
  }
  return worst
}

// Each bound sits between the measured overlap with the crest trigger and
// without it (mm): roof parallel 0.0064 / 0.087, roof constant scallop
// 0.0043 / 0.065, cone constant scallop 0.012 / 0.147, cone parallel
// 0.061 / 0.197. The cone's parallel remainder is the cliff refinement's own
// tolerance between vertices, within the quarter cell (0.125 mm) the plan set.
for (const [name, surface, pattern, bound] of [
  ['a 30-degree roof', roof, 'parallel', 0.05],
  ['a 30-degree roof', roof, 'constant_scallop', 0.05],
  ['a cone\'s apex', cone, 'constant_scallop', 0.05],
  ['a cone\'s apex', cone, 'parallel', 0.1],
] as const) {
  test(`${pattern} stays out of ${name}`, () => {
    const worst = worstOverlap(surface, pattern)
    assert(worst <= bound, `the ball overlaps the crest by ${worst.toFixed(4)} mm`)
  })
}

test('a smooth surface marks no crest, so the map\'s answer stands', () => {
  // A broad sphere cap: its bend across a cell is curvature times a cell.
  const cap = (x: number, y: number): number => Math.sqrt(100 * 100 - (x - 20) ** 2 - (y - 20) ** 2) - 90
  const mesh = slopeTestMesh(cap, SIZE, SIZE, 0.5)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: SIZE, minY: 0, maxY: SIZE }, 0.4)
  const tool = { type: 'ball_endmill', diameter: TOOL_DIAMETER, radius: R, vBitAngle: null } as NormalizedTool
  const support = buildExactCutterSupport(mesh, map, tool)
  for (const [x, y] of [[20, 20], [12, 25], [28, 14]]) {
    const mapped = smoothToolTipZAt(x, y, map, tool)
    assert.equal(support?.tipZAt(x, y, mapped) ?? mapped, mapped, `(${x}, ${y}) keeps the map's answer`)
  }
})
