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
import { taperedBallGeometry, taperedBallReach, taperedBallSurfaceOffset, type TaperedBallProfile } from '../../taperedBallGeometry'
import { projectWithFeatures } from '../../test/projectFixtures'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import { rectProfile, type Operation, type Project, type SketchFeature, type ToolType } from '../../types/project'
import { generateFinishSurfaceToolpath } from './finishSurface'
import type { ToolpathMove } from './types'
import type { ToolpathWarning } from './warningCodes'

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

interface TaperedBallConfig {
  diameter: number
  tipRadius: number
  taperAngle: number
  cuttingLength: number
}

const LONG_FLUTE_TOOL: TaperedBallConfig = { diameter: 3.0, tipRadius: 0.5, taperAngle: 10, cuttingLength: 10 }
const SHORT_FLUTE_TOOL: TaperedBallConfig = { diameter: 3.0, tipRadius: 0.4, taperAngle: 5, cuttingLength: 3.0 }
const WIDE_SHANK_TOOL: TaperedBallConfig = { diameter: 4.0, tipRadius: 0.4, taperAngle: 5, cuttingLength: 12 }

function taperedProfileFor(tool: TaperedBallConfig): TaperedBallProfile {
  const profile = taperedBallGeometry({ type: 'tapered_ball_endmill', ...tool })
  assert.ok(profile, 'expected valid tapered ball profile')
  return profile
}

function finishTaperedBall(
  toolOverrides: TaperedBallConfig,
  box: AddBox | null,
  opOverrides?: Partial<Operation>,
): { moves: ToolpathMove[]; warnings: ToolpathWarning[] } {
  const { project: base, operation } = surfaceTestProject(slopeTestMesh(ridge, SPAN_X, SPAN_Y, 0.5), toolOverrides.diameter)
  const project: Project = box ? projectWithFeatures(base, [...base.features, addFeature(box)]) : base
  project.tools[0] = {
    ...project.tools[0],
    type: 'tapered_ball_endmill',
    vBitAngle: null,
    cornerRadius: undefined,
    ...toolOverrides,
  }
  const finish: Operation = {
    ...operation,
    target: { source: 'features', featureIds: [project.features[0].id] },
    pocketPattern: 'waterline',
    stepdown: 0.5,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    waterlineAdaptiveRefinement: true,
    waterlineMicroStepover: 0.5,
    ...opOverrides,
  }
  const { moves, warnings } = generateFinishSurfaceToolpath({ ...project, operations: [finish] }, finish)
  assert.ok(moves.some((move) => move.kind === 'cut'), 'expected cutting moves')
  return { moves, warnings }
}

/** Deepest the tapered-ball cutter body goes into the add, over every move including links and plunges. */
function deepestInAddTapered(moves: ToolpathMove[], box: AddBox, profile: TaperedBallProfile): number {
  let deepest = 0
  for (const move of moves) {
    for (const p of samplesAlong(move, 0.02)) {
      const distance = distanceToBox(box, p.x, p.y)
      if (distance >= profile.outerRadius || p.z >= box.top) continue
      const clearZ = box.top - taperedBallSurfaceOffset(profile, distance)
      const lateral = Math.max(0, taperedBallReach(profile, box.top - p.z) - distance)
      // Out by whichever is nearer, sideways or up.
      deepest = Math.max(deepest, Math.min(lateral, clearZ - p.z))
    }
  }
  return deepest
}

/** Height a tapered ball leaves at (x, y), swept over every cut. */
function sweptTaperedBallZ(moves: ToolpathMove[], profile: TaperedBallProfile, x: number, y: number): number {
  let lowest = Infinity
  const outerR = profile.outerRadius
  for (const move of moves) {
    if (move.kind !== 'cut') continue
    if (Math.min(move.from.x, move.to.x) > x + outerR || Math.max(move.from.x, move.to.x) < x - outerR) continue
    if (Math.min(move.from.y, move.to.y) > y + outerR || Math.max(move.from.y, move.to.y) < y - outerR) continue
    for (const p of samplesAlong(move, 0.05)) {
      const distance = Math.hypot(p.x - x, p.y - y)
      if (distance <= outerR) lowest = Math.min(lowest, p.z + taperedBallSurfaceOffset(profile, distance))
    }
  }
  return lowest
}

for (const [label, tool, expectsShankWarningOnEdge] of [
  ['long-flute', LONG_FLUTE_TOOL, false],
  ['short-flute', SHORT_FLUTE_TOOL, true],
] as const) {
  test(`a ${label} tapered_ball_endmill never enters an overlapping add`, () => {
    const profile = taperedProfileFor(tool)
    for (const box of [EDGE_ADD, FLANK_ADD]) {
      const { moves, warnings } = finishTaperedBall(tool, box)
      const deepest = deepestInAddTapered(moves, box, profile)
      assert.ok(deepest <= LENGTH_EPSILON + 1e-6, `cut ${deepest.toFixed(4)} mm into the add`)
      if (box === EDGE_ADD) {
        assert.equal(
          warnings.some((w) => w.code === 'taperedBallShankClearance'),
          expectsShankWarningOnEdge,
          `unexpected taperedBallShankClearance warning state for ${label} on EDGE_ADD`,
        )
      }
    }
  })
}

for (const [name, box] of [['at the model edge', EDGE_ADD], ['standing on the slope', FLANK_ADD]] as const) {
  test(`a tapered_ball_endmill finishes beside and away from an add ${name}`, () => {
    const profile = taperedProfileFor(WIDE_SHANK_TOOL)
    const { moves: alone } = finishTaperedBall(WIDE_SHANK_TOOL, null)
    const { moves: beside } = finishTaperedBall(WIDE_SHANK_TOOL, box)

    let closeCompared = 0
    let worstClose = { extra: 0, overModel: 0, x: 0, y: 0 }
    for (let x = 3.25; x <= SPAN_X - 0.5; x += 0.25) {
      for (let y = 1.5; y <= SPAN_Y - 1.5; y += 1.0) {
        const distance = distanceToBox(box, x, y)
        const minClear = taperedBallReach(profile, Math.max(0, box.top - ridge(x))) + profile.tipRadius + 0.15
        if (distance >= profile.outerRadius - 0.1 || distance < minClear) continue
        closeCompared += 1
        const besideZ = sweptTaperedBallZ(beside, profile, x, y)
        const aloneZ = sweptTaperedBallZ(alone, profile, x, y)
        const extra = besideZ - aloneZ
        const overModel = besideZ - ridge(x)
        if (extra > worstClose.extra) worstClose = { extra, overModel, x, y }
        assert.ok(
          aloneZ - ridge(x) <= 0.2,
          `expected baseline alone run to finish model at x=${x}, y=${y}, left ${(aloneZ - ridge(x)).toFixed(4)} mm`,
        )
        assert.ok(
          extra <= 0.04,
          `beside add left ${extra.toFixed(4)} mm more than without the add at x=${x}, y=${y} (alone=${aloneZ.toFixed(4)}, beside=${besideZ.toFixed(4)})`,
        )
      }
    }
    assert.ok(closeCompared > 0, 'expected sample points inside outerRadius and outside cone reach')
    assert.ok(
      worstClose.extra <= 0.04,
      `beside add left ${worstClose.extra.toFixed(4)} mm more than without the add at x=${worstClose.x}, y=${worstClose.y}`,
    )

    // A link may clean a spot in one run and not in the other, so only the pass's own cuts compare.
    const own = (moves: ToolpathMove[]): ToolpathMove[] => moves.filter((move) => move.source !== 'lifted-link')
    let awayCompared = 0
    let worstAway = { extra: 0, x: 0, y: 0 }
    for (let x = 3.25; x < SPAN_X - 3; x += 0.75) {
      for (let y = 3.25; y < SPAN_Y - 3; y += 1.5) {
        if (distanceToBox(box, x, y) < 2 * profile.outerRadius + 0.1) continue
        awayCompared += 1
        const extra = sweptTaperedBallZ(own(beside), profile, x, y) - sweptTaperedBallZ(own(alone), profile, x, y)
        if (extra > worstAway.extra) worstAway = { extra, x, y }
      }
    }
    assert.ok(awayCompared > 40, `expected a real sample away from the add, got ${awayCompared}`)
    assert.ok(
      worstAway.extra <= 0.025,
      `away from add left ${worstAway.extra.toFixed(4)} mm more at x=${worstAway.x}, y=${worstAway.y} than without the add`,
    )
  })
}

test("a tapered_ball_endmill still traces EDGE_ADD's wall level by level along the tapered flank", () => {
  const profile = taperedProfileFor(LONG_FLUTE_TOOL)
  const levels = new Set<string>()
  let upperNarrowLevel = false
  const { moves } = finishTaperedBall(LONG_FLUTE_TOOL, EDGE_ADD)
  for (const move of moves) {
    if (move.kind !== 'cut') continue
    for (const p of samplesAlong(move, 0.25)) {
      if (p.y <= EDGE_ADD.y0 + 1 || p.y >= EDGE_ADD.y1 - 1 || p.z >= EDGE_ADD.top - 0.1) continue
      const dx = EDGE_ADD.x0 - p.x
      if (Math.abs(dx - taperedBallReach(profile, EDGE_ADD.top - p.z)) <= 0.06) {
        levels.add(p.z.toFixed(2))
        if (p.z > 4.5 && dx < profile.outerRadius - 0.2) upperNarrowLevel = true
      }
    }
  }
  assert.ok(upperNarrowLevel, 'expected upper wall levels to trace inside outerRadius')
  assert.ok(levels.size >= 8, `expected the wall finished at many levels, got ${[...levels].join(', ')}`)
})
