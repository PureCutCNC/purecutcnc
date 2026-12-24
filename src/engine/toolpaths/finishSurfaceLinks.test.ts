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
 * A 3D finish follows the surface to its next cut instead of lifting (issues
 * #1519, #1528).
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceLinks.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taperedBallGeometry, taperedBallSurfaceOffset } from '../../taperedBallGeometry'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import type { MovesBetweenCuts, Operation, PocketPattern, Tool } from '../../types/project'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { unionClipperPathsEvenOdd } from './modelProtection'
import { DEFAULT_CLIPPER_SCALE, toClipperPath } from './geometry'
import { buildSurfaceLink, LIFTED_LINK_SOURCE, liftedLinkMoves, type SurfaceLinkOptions } from './liftedLink'
import { buildEdgeLink } from './rowLink'
import type { ToolpathMove, ToolpathPoint } from './types'

const WALL_X = 5
const options: SurfaceLinkOptions = {
  tipZ: (x) => (x >= WALL_X ? 4 : 0),
  allowed: () => true,
  cellSize: 0.2,
  retainedCheck: null,
  safeZ: 10,
  feed: 600,
  plungeFeed: 60,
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

test('a link goes straight down at plunge feed and through the points it is given', () => {
  const path = buildSurfaceLink(at(7, 4), at(3, 0), options)
  assert.ok(path)
  const moves = liftedLinkMoves(path)
  const straightDown = moves.filter(({ from, to }) => from.x === to.x && to.z < from.z)
  assert.ok(straightDown.length > 0, 'expected a straight descent')
  for (const move of moves) assert.equal(move.kind, straightDown.includes(move) ? 'plunge' : 'cut')

  const corner = { x: 0, y: 3 }
  const around = buildSurfaceLink(at(0, 0), at(3, 0), options, [corner])
  assert.ok(around?.some(({ x, y }) => x === corner.x && y === corner.y), 'expected the link to pass the corner')
  assert.equal(buildSurfaceLink(at(0, 0), at(3, 0), { ...options, tipZ: () => -Infinity }), null, 'no surface')
})

test('a link follows a curved edge of the area and stays out of a hole', () => {
  // Counted from 0.5 so no corner lies on the straight line between the ends.
  const circle = (radius: number): Array<{ x: number; y: number }> => Array.from({ length: 60 }, (_, i) => ({
    x: radius * Math.cos(((i + 0.5) * Math.PI) / 30), y: radius * Math.sin(((i + 0.5) * Math.PI) / 30),
  }))
  const loops = [circle(20), circle(5)]
  const area = unionClipperPathsEvenOdd(loops.map((loop) => toClipperPath(loop, DEFAULT_CLIPPER_SCALE)))
  const link = buildEdgeLink(area, loops, 1.5, 'mm')
  const [from, to] = [loops[1][0], loops[1][12]]
  const way = link(from, to, 12)
  assert.ok(way && way.length > 5, 'expected the way round the hole')
  for (const { x, y } of way) assert.ok(Math.hypot(x, y) > 4.99, 'crossed the hole')
  assert.equal(link(from, to, 3), null, 'longer than allowed')
  assert.equal(link({ x: -6, y: 0 }, { x: 6, y: 0 }, 40), null, 'straight across the hole')
})

test('a link is refused where only a lift will do', () => {
  const from = at(3, 0), to = at(7, 4)
  assert.equal(buildSurfaceLink(from, to, { ...options, allowed: (x) => x < 4 || x > 6 }), null, 'off the model')
  assert.equal(buildSurfaceLink(from, to, { ...options, safeZ: 4 }), null, 'at safe Z')
  assert.equal(buildSurfaceLink(from, to, { ...options, cutCeiling: 3 }), null, 'above the layer')
  assert.equal(buildSurfaceLink(from, to, { ...options, feed: 6 }), null, 'too far')
})

const SPAN_X = 24, SPAN_Y = 16
const ridge = (x: number): number => Math.max(1, 6 - Math.abs(x - SPAN_X / 2) * Math.tan(Math.PI / 6))
type Surface = (x: number, y: number) => number
// Three hills, so the rings of a constant scallop part and end apart.
const hills: Surface = (x, y) => 1 + 6 * Math.max(...[5, 12, 19].map((peak) => Math.exp(-((x - peak) ** 2 + (y - SPAN_Y / 2) ** 2) / 6)))
const TAPERED = { diameter: 3, tipRadius: 0.5, taperAngle: 10, cuttingLength: 10 }

function finish(
  tool: Partial<Tool>, movesBetweenCuts: MovesBetweenCuts, pocketPattern: PocketPattern, surface: Surface = ridge, stepover?: number,
): ToolpathMove[] {
  const { project, operation } = surfaceTestProject(slopeTestMesh(surface, SPAN_X, SPAN_Y, 0.5), 3)
  project.tools[0] = { ...project.tools[0], vBitAngle: null, ...tool }
  // At 10 degrees a row ends more than two stepovers from the next one's start.
  const pass: Operation = {
    ...operation, stepover: stepover ?? operation.stepover, pocketPattern, pocketAngle: 10, stepdown: 0.5, stockToLeaveRadial: 0, stockToLeaveAxial: 0, movesBetweenCuts,
  }
  return generateFinishSurfaceToolpath({ ...project, operations: [pass] }, pass).moves
}

const isLink = (move: ToolpathMove): boolean => move.source === LIFTED_LINK_SOURCE
const own = (moves: ToolpathMove[]): string => JSON.stringify(moves.filter((move) => move.kind === 'cut' && !isLink(move)))
const lifts = (moves: ToolpathMove[]): number => moves.filter((move) => move.kind === 'rapid' && move.to.z > move.from.z).length

const profile = taperedBallGeometry({ type: 'tapered_ball_endmill', ...TAPERED })
assert.ok(profile)
const BALL_R = 1.5
const cutters: Array<[string, Partial<Tool>, number, (distance: number) => number]> = [
  ['ball', { type: 'ball_endmill' }, BALL_R, (d) => BALL_R - Math.sqrt(Math.max(0, BALL_R * BALL_R - d * d))],
  ['tapered ball', { type: 'tapered_ball_endmill', ...TAPERED }, profile.outerRadius, (d) => taperedBallSurfaceOffset(profile, d)],
]
const patterns: PocketPattern[] = ['waterline', 'parallel']
for (const pattern of patterns) for (const [name, tool, radius, offset] of cutters) {
  test(`a ${name} ${pattern} finish lifts less, with its own cuts unchanged and its links clear of the model`, () => {
    const down = finish(tool, 'stay_down', pattern)
    const up = finish(tool, 'full_retract', pattern)
    // Full retract keeps the short links a parallel finish always had.
    if (pattern === 'waterline') assert.equal(up.filter(isLink).length, 0, 'Full retract must not link')
    assert.ok(lifts(up) > 4 && lifts(down) < lifts(up) / 2, `lifts ${lifts(up)} -> ${lifts(down)}`)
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

test('a constant scallop finish lifts less, with its own cuts unchanged and its links clear of the model', () => {
  const down = finish({ type: 'ball_endmill' }, 'stay_down', 'constant_scallop', hills, 0.1)
  const up = finish({ type: 'ball_endmill' }, 'full_retract', 'constant_scallop', hills, 0.1)
  assert.ok(lifts(down) < lifts(up), `lifts ${lifts(up)} -> ${lifts(down)}`)
  assert.equal(own(down), own(up))

  const deepest = (moves: ToolpathMove[]): number => {
    let worst = 0
    for (const { from, to } of moves) {
      const x = (from.x + to.x) / 2, y = (from.y + to.y) / 2, z = (from.z + to.z) / 2
      for (let dx = -BALL_R; dx <= BALL_R; dx += BALL_R / 10) {
        for (let dy = -BALL_R; dy <= BALL_R; dy += BALL_R / 10) {
          const d = Math.hypot(dx, dy)
          if (d > BALL_R || x + dx < 0 || x + dx > SPAN_X || y + dy < 0 || y + dy > SPAN_Y) continue
          worst = Math.max(worst, hills(x + dx, y + dy) - z - (BALL_R - Math.sqrt(BALL_R * BALL_R - d * d)))
        }
      }
    }
    return worst
  }
  const links = deepest(down.filter(isLink))
  const cuts = deepest(up.filter((move) => move.kind === 'cut'))
  assert.ok(links <= Math.max(cuts, 0.05), `a link cut ${links.toFixed(3)} mm into the model, the pass itself ${cuts.toFixed(3)}`)
})
