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
 * A waterline finish with a ball end mill stays out of the model (issue #1526):
 * on a slope, beside a steep wall, and where a ring's link leaves the model's rim.
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceWaterlineBallContact.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { normalizeProject } from '../../store/projectStore'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { mesaCentre, mesaWaterlineProject, resolveMesaOptions, type MesaProjectOptions } from '../../test/waterlineMesaFixture'
import { buildExactCutterSupport } from './exactCutterSupport'
import { resolveFinishModelSurface } from './finishModelSurface'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { buildHeightMap, computeXYBounds } from './finishSurfaceParallel'
import { normalizeToolForProject } from './geometry'
import type { ToolpathMove } from './types'

const SAMPLES = 20
const along = ({ from, to }: ToolpathMove, t: number): { x: number; y: number; z: number } => ({
  x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, z: from.z + (to.z - from.z) * t,
})

/** Distance from (u, w) to the segment (u0, w0)-(u1, w1). */
function segmentDistance(u: number, w: number, u0: number, w0: number, u1: number, w1: number): number {
  const du = u1 - u0, dw = w1 - w0
  const t = Math.max(0, Math.min(1, ((u - u0) * du + (w - w0) * dw) / (du * du + dw * dw)))
  return Math.hypot(u - u0 - du * t, w - w0 - dw * t)
}

/** How far the ball stands inside the mesa at worst, at a move's ends and along it, and how often it touches the wall. */
function mesaPass(options: MesaProjectOptions): { atEnds: number; along: number; touching: number } {
  const { project, operation } = mesaWaterlineProject(options)
  const o = resolveMesaOptions(options)
  const centre = mesaCentre(options)
  const { radius } = normalizeToolForProject(project.tools[0], project)
  const foot = o.topHalf + o.wallSlope * (o.topZ - o.baseZ)
  let atEnds = 0, between = 0, touching = 0
  for (const move of generateFinishSurfaceToolpath(project, operation).moves) {
    if (move.kind !== 'cut') continue
    for (let s = 0; s <= SAMPLES; s += 1) {
      const p = along(move, s / SAMPLES)
      const dx = Math.abs(p.x - centre.x), dy = Math.abs(p.y - centre.y)
      // Clear of the mesa's corners the nearest wall is a plane, and this is its section.
      if (Math.min(dx, dy) > o.topHalf) continue
      const u = Math.max(dx, dy), w = p.z + radius
      const wall = segmentDistance(u, w, o.topHalf, o.topZ, foot, o.baseZ)
      const top = segmentDistance(u, w, 0, o.topZ, o.topHalf, o.topZ)
      const inside = radius - Math.min(wall, top)
      between = Math.max(between, inside)
      if (s === 0 || s === SAMPLES) atEnds = Math.max(atEnds, inside)
      if (Math.abs(radius - wall) < 0.01) touching += 1
    }
  }
  return { atEnds, along: between, touching }
}

// The top edge at 4.06 lies between height-map cell centres. Read from the grid
// alone, the ends stood 0.022 mm inside the slope and 0.091 mm inside the wall.
const CELL = 0.15
for (const [name, wallSlope] of [['45-degree slope', 1], ['84-degree wall', 0.1]] as const) {
  test(`a ball stays out of a ${name} and still finishes it`, () => {
    const { atEnds, along: whole, touching } = mesaPass({ topHalf: 4.06, wallSlope, toolDiameter: 3 })
    console.log(`  ${name}: ${atEnds.toFixed(4)} mm inside at a move's ends, ${whole.toFixed(4)} along it, ${touching} samples touching`)
    assert.ok(touching > 100, `expected the ball to touch the wall, got ${touching} samples`)
    assert.ok(atEnds <= 0.01, `expected at most 0.01 mm inside at a move's ends, got ${atEnds.toFixed(4)}`)
    // Between them a straight move may dip a quarter cell before it is split.
    assert.ok(whole <= CELL / 4, `expected at most a quarter cell inside, got ${whole.toFixed(4)}`)
  })
}

test('a short link between rings does not cut through the rim of a cone', () => {
  const file = new URL('../test-fixtures/issue-401-cone-finish.camj', import.meta.url)
  const project = normalizeProject(JSON.parse(readFileSync(file, 'utf8')))
  const operation = project.operations.find(({ id }) => id === 'op0927')
  assert.ok(operation && operation.target.source === 'features')
  const { featureIds } = operation.target
  const surface = resolveFinishModelSurface(project, resolvedProjectFeatures(project).filter(({ id }) => featureIds.includes(id)))
  const record = project.tools.find(({ id }) => id === operation.toolRef)
  assert.ok(surface && record)
  const tool = normalizeToolForProject(record, project)
  const { positions, index } = surface.mesh
  const map = buildHeightMap(positions, index, computeXYBounds(positions), tool.radius / 6)
  // Short by 0.01 mm, as the generator's own drop is, so a tangent ring is not lifted.
  const support = buildExactCutterSupport(surface.mesh, map, { ...tool, radius: tool.radius - 0.01 / 25.4 }, true)
  assert.ok(support)
  for (const movesBetweenCuts of ['stay_down', 'full_retract'] as const) {
    let deepest = 0
    for (const move of generateFinishSurfaceToolpath(project, { ...operation, movesBetweenCuts }).moves) {
      if (move.kind !== 'cut') continue
      for (let s = 0; s <= SAMPLES; s += 1) {
        const p = along(move, s / SAMPLES)
        deepest = Math.max(deepest, support.tipZAt(p.x, p.y, Number.NEGATIVE_INFINITY) - p.z)
      }
    }
    console.log(`  ${movesBetweenCuts}: ${(deepest * 25.4).toFixed(3)} mm below the contact`)
    assert.ok(deepest <= 0.01, `${movesBetweenCuts}: a cut ran ${deepest.toFixed(4)} in below the contact`)
  }
})
