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
 * Waterline finish beside an add feature that overlaps the model (issue #1470).
 *
 * One intersecting add used to stop every ordinary ring of the operation from
 * dropping to the surface, so a ball left a slope-sized layer over the whole
 * model. The add may only change the finish where the cutter reaches it, and
 * the cutter body may never enter it.
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceWaterlineIntersectingAdd.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectWithFeatures } from '../../test/projectFixtures'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import { rectProfile, type Operation, type Project, type SketchFeature, type ToolType } from '../../types/project'
import { generateFinishSurfaceToolpath } from './finishSurface'
import type { ToolpathMove } from './types'

const SPAN_X = 24
const SPAN_Y = 16
const R = 1.5
const VBIT_ANGLE = 60
/** The generator's length tolerance: 0.01 mm. */
const LENGTH_EPSILON = 0.01

interface AddBox { x0: number; x1: number; y0: number; y1: number; top: number }

/** A ridge along Y: 30-degree flanks down to a flat foot on either side. */
const ridge = (x: number): number => Math.max(1, 6 - Math.abs(x - SPAN_X / 2) * Math.tan(Math.PI / 6))

/** Overlaps the last millimetre of the model's right edge, like the add on the reported project. */
const EDGE_ADD: AddBox = { x0: SPAN_X - 1, x1: SPAN_X + 3, y0: 2, y1: 14, top: 7 }
/** Stands on the flank, lower than the ridge, so rings pass both beside and above it. */
const FLANK_ADD: AddBox = { x0: 16, x1: 19, y0: -1, y1: 6, top: 4.5 }

function addFeature(box: AddBox): SketchFeature {
  return {
    id: 'overlapping-add',
    name: 'Overlapping add',
    kind: 'rect',
    folderId: null,
    sketch: {
      profile: rectProfile(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: 'add',
    z_top: box.top,
    z_bottom: 0,
    visible: true,
    locked: false,
  }
}

function finishMoves(toolType: ToolType, box: AddBox | null): ToolpathMove[] {
  const { project: base, operation } = surfaceTestProject(slopeTestMesh(ridge, SPAN_X, SPAN_Y, 0.5), 2 * R)
  const project: Project = box ? projectWithFeatures(base, [...base.features, addFeature(box)]) : base
  project.tools[0] = { ...project.tools[0], type: toolType, vBitAngle: toolType === 'v_bit' ? VBIT_ANGLE : null }
  const finish: Operation = {
    ...operation,
    target: { source: 'features', featureIds: [project.features[0].id] },
    pocketPattern: 'waterline',
    stepdown: 0.5,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    waterlineAdaptiveRefinement: true,
    waterlineMicroStepover: 0.5,
  }
  const { moves } = generateFinishSurfaceToolpath({ ...project, operations: [finish] }, finish)
  assert.ok(moves.some((move) => move.kind === 'cut'), 'expected cutting moves')
  return moves
}

function* samplesAlong(move: ToolpathMove, spacing: number): Generator<{ x: number; y: number; z: number }> {
  const dx = move.to.x - move.from.x
  const dy = move.to.y - move.from.y
  const dz = move.to.z - move.from.z
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / spacing))
  for (let i = 0; i <= steps; i += 1) {
    yield { x: move.from.x + dx * i / steps, y: move.from.y + dy * i / steps, z: move.from.z + dz * i / steps }
  }
}

/** Height a ball leaves at (x, y), swept over every cut. */
function sweptBallZ(moves: ToolpathMove[], x: number, y: number): number {
  let lowest = Infinity
  for (const move of moves) {
    if (move.kind !== 'cut') continue
    if (Math.min(move.from.x, move.to.x) > x + R || Math.max(move.from.x, move.to.x) < x - R) continue
    if (Math.min(move.from.y, move.to.y) > y + R || Math.max(move.from.y, move.to.y) < y - R) continue
    for (const p of samplesAlong(move, 0.05)) {
      const distanceSq = (p.x - x) ** 2 + (p.y - y) ** 2
      if (distanceSq <= R * R) lowest = Math.min(lowest, p.z + R - Math.sqrt(R * R - distanceSq))
    }
  }
  return lowest
}

function distanceToBox(box: AddBox, x: number, y: number): number {
  return Math.hypot(Math.max(box.x0 - x, 0, x - box.x1), Math.max(box.y0 - y, 0, y - box.y1))
}

/** Deepest the cutter body goes into the add, over every move including links and plunges. */
function deepestInAdd(moves: ToolpathMove[], box: AddBox, toolType: ToolType): number {
  let deepest = 0
  for (const move of moves) {
    for (const p of samplesAlong(move, 0.02)) {
      const distance = distanceToBox(box, p.x, p.y)
      if (distance >= R) continue
      const clearZ = toolType === 'ball_endmill'
        ? box.top - R + Math.sqrt(R * R - distance * distance)
        : toolType === 'v_bit'
          ? box.top - distance / Math.tan(VBIT_ANGLE * Math.PI / 360)
          : box.top
      // Out by whichever is nearer, sideways or up.
      deepest = Math.max(deepest, Math.min(R - distance, clearZ - p.z))
    }
  }
  return deepest
}

for (const [name, box] of [['at the model edge', EDGE_ADD], ['standing on the slope', FLANK_ADD]] as const) {
  test(`an add ${name} does not change the ball finish away from it`, () => {
    const alone = finishMoves('ball_endmill', null)
    const beside = finishMoves('ball_endmill', box)
    let compared = 0
    let worst = { extra: 0, x: 0, y: 0 }
    for (let x = 3.25; x < SPAN_X - 3; x += 0.75) {
      for (let y = 3.25; y < SPAN_Y - 3; y += 1.5) {
        // Any cutter position that sweeps this point is then out of the add's reach.
        if (distanceToBox(box, x, y) < 2 * R + 0.1) continue
        compared += 1
        const extra = sweptBallZ(beside, x, y) - sweptBallZ(alone, x, y)
        if (extra > worst.extra) worst = { extra, x, y }
      }
    }
    assert.ok(compared > 60, `expected a real sample away from the add, got ${compared}`)
    assert.ok(worst.extra <= 0.02,
      `left ${worst.extra.toFixed(4)} mm more at x=${worst.x}, y=${worst.y} than without the add`)
  })
}

for (const toolType of ['ball_endmill', 'flat_endmill', 'v_bit'] as const) {
  test(`a ${toolType} never enters an overlapping add`, () => {
    for (const box of [EDGE_ADD, FLANK_ADD]) {
      const deepest = deepestInAdd(finishMoves(toolType, box), box, toolType)
      assert.ok(deepest <= LENGTH_EPSILON + 1e-6, `cut ${deepest.toFixed(4)} mm into the add`)
    }
  })

  test(`a ${toolType} still traces the add's wall level by level`, () => {
    const levels = new Set<string>()
    for (const move of finishMoves(toolType, EDGE_ADD)) {
      if (move.kind !== 'cut') continue
      for (const p of samplesAlong(move, 0.25)) {
        if (p.y > EDGE_ADD.y0 + 1 && p.y < EDGE_ADD.y1 - 1 && Math.abs(EDGE_ADD.x0 - p.x - R) <= 2 * LENGTH_EPSILON) {
          levels.add(p.z.toFixed(2))
        }
      }
    }
    assert.ok(levels.size >= 8, `expected the wall finished at many levels, got ${[...levels].join(', ')}`)
  })
}
