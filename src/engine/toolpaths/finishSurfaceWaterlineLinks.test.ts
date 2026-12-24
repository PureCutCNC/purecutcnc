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
 * A waterline finish follows the surface to its next cut instead of lifting
 * (issue #1519).
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceWaterlineLinks.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taperedBallGeometry, taperedBallSurfaceOffset } from '../../taperedBallGeometry'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import type { MovesBetweenCuts, Operation, Tool } from '../../types/project'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { buildSurfaceLink, LIFTED_LINK_SOURCE, type SurfaceLinkOptions } from './liftedLink'
import type { ToolpathMove, ToolpathPoint } from './types'

const WALL_X = 5
const options: SurfaceLinkOptions = {
  tipZ: (x) => (x >= WALL_X ? 4 : 0),
  allowed: () => true,
  cellSize: 0.2,
  retainedCheck: null,
  safeZ: 10,
  maxTravel: 100,
}
const at = (x: number, z: number): ToolpathPoint => ({ x, y: 0, z })

/** How far the path runs below the step at `WALL_X`, sampled finely. */
function deepestInWall(path: ToolpathPoint[]): number {
  let deepest = 0
  for (let i = 1; i < path.length; i += 1) {
    for (let s = 0; s <= 200; s += 1) {
      const t = s / 200
      const x = path[i - 1].x + (path[i].x - path[i - 1].x) * t
      const z = path[i - 1].z + (path[i].z - path[i - 1].z) * t
      if (x > WALL_X + 1e-9) deepest = Math.max(deepest, 4 - z)
    }
  }
  return deepest
}

test('a link goes up a wall before moving over it, and over before going down', () => {
  for (const [from, to] of [[at(3, 0), at(7, 4)], [at(7, 4), at(3, 0)]]) {
    const path = buildSurfaceLink(from, to, options)
    assert.ok(path, 'expected a link')
    assert.deepEqual([path[0], path[path.length - 1]], [from, to])
    assert.ok(deepestInWall(path) <= options.cellSize / 4 + 1e-9, `cut ${deepestInWall(path).toFixed(3)} into the wall`)
  }
})

test('a link is refused where only a lift will do', () => {
  const from = at(3, 0), to = at(7, 4)
  assert.equal(buildSurfaceLink(from, to, { ...options, allowed: (x) => x < 4 || x > 6 }), null, 'off the model')
  assert.equal(buildSurfaceLink(from, to, { ...options, safeZ: 4 }), null, 'at safe Z')
  assert.equal(buildSurfaceLink(from, to, { ...options, maxTravel: 6 }), null, 'too far')
})

const SPAN_X = 24, SPAN_Y = 16
const ridge = (x: number): number => Math.max(1, 6 - Math.abs(x - SPAN_X / 2) * Math.tan(Math.PI / 6))
const TAPERED = { diameter: 3, tipRadius: 0.5, taperAngle: 10, cuttingLength: 10 }

function finish(tool: Partial<Tool>, movesBetweenCuts: MovesBetweenCuts): ToolpathMove[] {
  const { project, operation } = surfaceTestProject(slopeTestMesh(ridge, SPAN_X, SPAN_Y, 0.5), 3)
  project.tools[0] = { ...project.tools[0], vBitAngle: null, ...tool }
  const waterline: Operation = {
    ...operation, pocketPattern: 'waterline', stepdown: 0.5, stockToLeaveRadial: 0, stockToLeaveAxial: 0, movesBetweenCuts,
  }
  return generateFinishSurfaceToolpath({ ...project, operations: [waterline] }, waterline).moves
}

const isLink = (move: ToolpathMove): boolean => move.source === LIFTED_LINK_SOURCE
const lifts = (moves: ToolpathMove[]): number => moves.filter((move) => move.kind === 'rapid' && move.to.z > move.from.z).length

const profile = taperedBallGeometry({ type: 'tapered_ball_endmill', ...TAPERED })
assert.ok(profile)
const BALL_R = 1.5
const cutters: Array<[string, Partial<Tool>, number, (distance: number) => number]> = [
  ['ball', { type: 'ball_endmill' }, BALL_R, (d) => BALL_R - Math.sqrt(Math.max(0, BALL_R * BALL_R - d * d))],
  ['tapered ball', { type: 'tapered_ball_endmill', ...TAPERED }, profile.outerRadius, (d) => taperedBallSurfaceOffset(profile, d)],
]
for (const [name, tool, radius, offset] of cutters) {
  test(`a ${name} waterline lifts less, with its own cuts unchanged and its links clear of the model`, () => {
    const down = finish(tool, 'stay_down')
    const up = finish(tool, 'full_retract')
    assert.equal(up.filter(isLink).length, 0, 'Full retract must not link')
    assert.ok(lifts(up) > 4 && lifts(down) < lifts(up) / 2, `lifts ${lifts(up)} -> ${lifts(down)}`)
    const own = (moves: ToolpathMove[]): string => JSON.stringify(moves.filter((move) => move.kind === 'cut' && !isLink(move)))
    assert.equal(own(down), own(up))

    const deepest = (moves: ToolpathMove[]): number => {
      let worst = 0
      for (const { from, to } of moves) {
        for (let s = 0; s <= 20; s += 1) {
          const x = from.x + (to.x - from.x) * (s / 20)
          const y = from.y + (to.y - from.y) * (s / 20)
          const z = from.z + (to.z - from.z) * (s / 20)
          // Past the ends of the ridge only part of the cutter is over the model.
          if (y < 0 || y > SPAN_Y) continue
          for (let d = -radius; d <= radius; d += radius / 30) {
            if (x + d >= 0 && x + d <= SPAN_X) worst = Math.max(worst, ridge(x + d) - z - offset(Math.abs(d)))
          }
        }
      }
      return worst
    }
    const links = deepest(down.filter(isLink))
    const cuts = deepest(up.filter((move) => move.kind === 'cut'))
    assert.ok(links <= Math.max(cuts, 0.05), `a link cut ${links.toFixed(3)} mm into the model, the pass itself ${cuts.toFixed(3)}`)
  })
}
