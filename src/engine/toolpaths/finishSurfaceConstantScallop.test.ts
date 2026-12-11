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
 * The constant-scallop finish strategy through `generateFinishSurfaceToolpath`
 * (issue #705, phase 2 of #697).
 *
 * The claim the strategy exists to make is **geometric and not a move count**:
 * passes are level sets of a geodesic distance field measured on the
 * cutter-location surface, so their separation stays at the requested spacing
 * *along the surface* however the surface tilts. Parallel finishing spaces its
 * passes in XY, so on a plane at slope theta its 3D separation is
 * `spacing / cos(theta)` — 1.41x at 45 degrees — and the scallop between passes
 * grows with the square of that. The inclined-plane test below measures exactly
 * those two numbers on the emitted stream and requires the second one, which is
 * what keeps the comparison from going vacuous if the fixture ever flattens.
 *
 * Every assertion here was mutation-verified, and each mutation failed exactly
 * the one test it should:
 *   - `relaxFrom`'s true 3D edge weight reduced to the XY step: 30-degree
 *     separation becomes 1.1547 — the strategy degenerates into parallel's
 *     `spacing / cos(theta)` exactly, which is the whole defect it exists to
 *     avoid, and the separation test fails.
 *   - the level-0 domain boundary pass dropped from `planContours`: the
 *     silhouette-seed test fails and interior separation is unchanged, which is
 *     why the two are separate claims.
 *   - `applyDirection` made to ignore `cutDirection`: the winding test fails.
 *   - the resolution guard relaxed to `cellSize > spacing * 1000`: the refused
 *     case does not emit coarse passes, it **runs the node heap out of memory**
 *     at 4 GB after 62 s. The guard is what keeps a 0.0008 mm spacing over a
 *     0.038 mm grid from being attempted at all.
 *   - `Math.max(surfaceZ + axialLeave, floor)` reduced to `Math.max(surfaceZ,
 *     floor)`: the stock-to-leave test fails.
 *
 * The keep-down linking of issue #716 is verified the same way:
 *   - `LINK_REACH_IN_SPACINGS` set to 0, which is the pre-#716 behaviour: the
 *     linking test fails with "only 0 at-depth links".
 *   - `presentToCutter` made to return every contour untouched: the winding
 *     test fails. It no longer trips the linking test, because on a fixture this
 *     small the travel ordering compensates — but the rotation is still doing
 *     most of the work on real geometry, and that is measured rather than
 *     asserted: without it `Oldman-splash-final.camj` goes from 9.3 % of its run
 *     not cutting to 27.1 %, and the guitar top from 0.1 % to 1.0 %.
 *   - `buildLinkCheck` made to approve everything: the domain test fails with
 *     "a cut move crosses the excluded band". **Both halves have to be disabled
 *     to see it** — the domain test and the Z test each independently refuse
 *     that link, so mutating either one alone leaves the other holding.
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceConstantScallop.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { computeOperationToolpath } from './generateOperation'
import { buildLinkCheck } from './finishSurfaceConstantScallop'
import { buildHeightMap, safeToolTipZAt, smoothToolTipZAt } from './finishSurfaceParallel'
import { mixedSlopeHeight, slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import { getOperationSafeZ } from './geometry'
import type { Operation, Project, Tab } from '../../types/project'
import type { NormalizedTool, ToolpathMove } from './types'
import { spacingToScallopHeight } from './scallopHeight'
import { LIFTED_LINK_SOURCE } from './liftedLink'

const DEG = Math.PI / 180
const TOOL_DIAMETER = 4
const TOOL_RADIUS = TOOL_DIAMETER / 2
const STEPOVER = 0.25
const SPACING = STEPOVER * TOOL_DIAMETER

/** A plane rising in +Y at a fixed slope, so pass separation has a closed form. */
const ramp = (degrees: number) => (_x: number, y: number): number => 2 + y * Math.tan(degrees * DEG)
const dome = (x: number, y: number): number => {
  const dx = (x - 30) / 30, dy = (y - 12) / 12
  return 2 + 8 * Math.max(0, 1 - dx * dx - dy * dy)
}

function fixture(surface: (x: number, y: number) => number, width = 60, height = 40) {
  return surfaceTestProject(slopeTestMesh(surface, width, height, 1), TOOL_DIAMETER)
}

function generate(project: Project, operation: Operation, patch: Partial<Operation> = {}) {
  const op: Operation = { ...operation, pocketPattern: 'constant_scallop', stepover: STEPOVER, ...patch }
  return generateFinishSurfaceToolpath({ ...project, operations: [op] }, op)
}

const cutMoves = (moves: ToolpathMove[]): ToolpathMove[] => moves.filter((move) => move.kind === 'cut')
const cutPoints = (moves: ToolpathMove[]) => cutMoves(moves).flatMap((move) => [move.from, move.to])

/**
 * Median 3D separation between adjacent passes in a strip away from the ends.
 * On a plane rising in Y every pass runs at constant Y, so the gap between
 * consecutive distinct Y values, taken through the slope, is the separation the
 * cutter actually leaves between passes.
 */
function passSeparation3D(moves: ToolpathMove[], degrees: number, xLow: number, xHigh: number): number {
  const rows = new Set<number>()
  for (const point of cutPoints(moves)) {
    if (point.x >= xLow && point.x <= xHigh) rows.add(Math.round(point.y * 1e6) / 1e6)
  }
  const sorted = [...rows].sort((left, right) => left - right)
  const gaps: number[] = []
  for (let index = 1; index < sorted.length; index += 1) {
    const gap = sorted[index] - sorted[index - 1]
    if (gap > 1e-6) gaps.push(gap)
  }
  assert(gaps.length > 4, 'the strip must contain several passes for a median to mean anything')
  gaps.sort((left, right) => left - right)
  return gaps[Math.floor(gaps.length / 2)] * Math.hypot(1, Math.tan(degrees * DEG))
}

test('pass separation follows the surface, where parallel spacing stretches with slope', () => {
  for (const degrees of [0, 30, 45]) {
    const surface = ramp(degrees)
    const { project, operation } = fixture(surface)
    const scallop = passSeparation3D(generate(project, operation).moves, degrees, 25, 35)
    assert(
      Math.abs(scallop - SPACING) <= SPACING * 0.05,
      `constant scallop at ${degrees} degrees separated passes by ${scallop.toFixed(4)}, not ${SPACING}`,
    )
    const parallel = passSeparation3D(
      generate(project, operation, { pocketPattern: 'parallel', pocketAngle: 0 }).moves,
      degrees,
      25,
      35,
    )
    const stretch = 1 / Math.cos(degrees * DEG)
    assert(
      Math.abs(parallel - SPACING * stretch) <= SPACING * 0.05,
      `parallel at ${degrees} degrees separated passes by ${parallel.toFixed(4)}, not ${(SPACING * stretch).toFixed(4)}`,
    )
    // Anti-vacuity: at 45 degrees the two strategies must actually differ, or
    // the first assertion above proves nothing about the fixture.
    if (degrees === 45) assert(parallel >= SPACING * 1.3, 'the 45-degree fixture no longer discriminates')
  }
})

test('scallop height drives emitted parallel and constant-scallop pass spacing', () => {
  const { project, operation } = fixture(ramp(0))
  const scallopHeight = spacingToScallopHeight(TOOL_RADIUS, SPACING)
  assert.notEqual(scallopHeight, null)
  for (const pocketPattern of ['parallel', 'constant_scallop'] as const) {
    const result = generate(project, operation, {
      pocketPattern,
      finishScallopHeight: scallopHeight as number,
      stepover: 0.45,
    })
    const separation = passSeparation3D(result.moves, 0, 25, 35)
    assert(
      Math.abs(separation - SPACING) <= SPACING * 0.05,
      `${pocketPattern} separated passes by ${separation.toFixed(4)}, not ${SPACING}`,
    )
  }
})

test('constant scallop preserves legacy motion and ignores unused stepdown', () => {
  const { project, operation } = fixture(ramp(30), 20, 15)
  const original = structuredClone(operation)
  const legacy = generate(project, operation, { finishScallopHeight: undefined })
  assert(legacy.moves.length > 0)
  assert.deepEqual(generate(project, operation, { finishScallopHeight: 0 }), legacy)
  assert.deepEqual(operation, original, 'generating a legacy operation must not persist a derived height')
  for (const finishScallopHeight of [undefined, 0.02]) {
    const baseline = generate(project, operation, { finishScallopHeight })
    for (const stepdown of [0, -1, Number.NaN, 100]) {
      assert.deepEqual(generate(project, operation, { finishScallopHeight, stepdown }), baseline)
    }
  }
})

test('a scallop height at the ball radius refuses without emitting non-finite motion', () => {
  const { project, operation } = fixture(ramp(0))
  const result = generate(project, operation, { finishScallopHeight: TOOL_RADIUS })
  assert.equal(result.moves.length, 0)
  assert(result.warnings.some((warning) => warning.code === 'finishScallopHeightOutOfRange'))
  assert(result.moves.every((move) => [move.from.x, move.from.y, move.from.z, move.to.x, move.to.y, move.to.z].every(Number.isFinite)))
})

test('waterline coarse levels use scallop spacing projected through the steep threshold', () => {
  const { project, operation } = fixture(ramp(30))
  const scallopHeight = spacingToScallopHeight(TOOL_RADIUS, SPACING)
  assert.notEqual(scallopHeight, null)
  const result = generate(project, operation, {
    pocketPattern: 'waterline',
    finishScallopHeight: scallopHeight as number,
    finishSlopeMin: 30,
    finishSlopeMax: 90,
    stepdown: 1.3,
    waterlineAdaptiveRefinement: false,
    waterlineMicroStepover: 0.2,
  })
  const levels = [...new Set(result.stepLevels.map((level) => Math.round(level * 1e6) / 1e6))]
    .sort((left, right) => right - left)
  const gaps = levels.slice(1)
    .map((level, index) => levels[index] - level)
    .filter((gap) => gap > 0.1)
    .sort((left, right) => left - right)
  assert(gaps.length > 10, 'the waterline fixture must emit enough coarse levels to measure')
  const medianGap = gaps[Math.floor(gaps.length / 2)]
  const expectedGap = SPACING * Math.sin(30 * DEG)
  assert(
    Math.abs(medianGap - expectedGap) <= 0.05,
    `waterline coarse levels are ${medianGap.toFixed(4)} apart, not ${expectedGap.toFixed(4)}`,
  )
})

test('the cutter stays on the cutter-location surface it is lifted onto', () => {
  // A ball of radius r tangent to a plane at slope theta sits with its tip
  // `r * (sec(theta) - 1)` above the plane; anything below that is a gouge.
  // Measured in the interior, because at the model rim the plane simply ends
  // and the extrapolated ideal no longer describes the mesh.
  const degrees = 45
  const surface = ramp(degrees)
  const idealTip = (x: number, y: number): number =>
    surface(x, y) + TOOL_RADIUS * (Math.hypot(1, Math.tan(degrees * DEG)) - 1)
  const { project, operation } = fixture(surface)
  let worst = 0
  let interior = 0
  for (const point of cutPoints(generate(project, operation).moves)) {
    if (point.x <= 6 || point.x >= 54 || point.y <= 6 || point.y >= 34) continue
    interior += 1
    worst = Math.max(worst, idealTip(point.x, point.y) - point.z)
  }
  assert(interior > 1000, 'the interior sample is too small to mean anything')
  // A tenth of the pass spacing: the surface error has to stay small against
  // the scallop the pass is designed to leave. Measured 0.041 mm here, against
  // 0.037 mm for parallel on the same plane and the same tool.
  assert(worst <= SPACING * 0.1, `cut points sit ${worst.toFixed(4)} below the ball-tangent surface`)
})

test('the silhouette itself is machined as the seed pass', () => {
  const { project, operation } = fixture(ramp(30))
  const points = cutPoints(generate(project, operation).moves)
  for (const [label, hit] of [
    ['x=0 edge', points.some((point) => point.x <= 0.01)],
    ['x=60 edge', points.some((point) => point.x >= 59.99)],
    ['y=0 edge', points.some((point) => point.y <= 0.01)],
    ['y=40 edge', points.some((point) => point.y >= 39.99)],
  ] as const) {
    assert(hit, `the level-0 boundary pass never reached the ${label}`)
  }
})

test('flat, domed and mixed-slope surfaces all generate, and repeat exactly', () => {
  for (const [label, surface] of [
    ['flat', () => 5],
    ['dome', dome],
    ['ramp', ramp(30)],
  ] as const) {
    const { project, operation } = fixture(surface as (x: number, y: number) => number)
    const first = generate(project, operation)
    assert(cutMoves(first.moves).length > 100, `${label} produced no meaningful cutting motion`)
    assert.deepEqual(first.warnings, [], `${label} warned unexpectedly`)
    const second = generate(project, operation)
    assert.deepEqual(second.moves, first.moves, `${label} is not deterministic`)
  }
})

test('climb and conventional wind the same contours in opposite directions', () => {
  const { project, operation } = fixture(dome)
  // Contour edges only. Since #716 the cut stream also carries keep-down links
  // between contours, and a link joins different endpoints under each direction
  // so it contributes signed area that cannot cancel. Length separates the two
  // cleanly and without a magic number: a contour edge is at most one densify
  // step, which is the height-map cell size, which is at most the pass spacing —
  // while a link may reach twelve spacings.
  // A link raised over the surface (#1295) is short pieces, so it is told
  // apart by its source instead.
  const signedArea = (moves: ToolpathMove[]): number => cutMoves(moves)
    .filter((move) => move.source !== LIFTED_LINK_SOURCE && Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y) <= SPACING)
    .reduce((total, move) => total + (move.from.x * move.to.y - move.to.x * move.from.y) / 2, 0)
  const conventional = signedArea(generate(project, operation, { cutDirection: 'conventional' }).moves)
  const climb = signedArea(generate(project, operation, { cutDirection: 'climb' }).moves)
  assert(Math.abs(conventional) > 1, 'the fixture emits no enclosed contours to wind')
  // Not an exact cancellation, and it should not be asserted as one: domain
  // fragment splitting sees the points in the order the direction produced, so
  // the two runs can differ by a fragment boundary. Measured residual is 0.04 %.
  // The bound sits 2.5x above that and 200x below the failure it guards, since
  // ignoring `cutDirection` makes the sums identical rather than opposite and
  // misses by 200 %.
  assert(
    Math.abs(conventional + climb) <= Math.abs(conventional) * 1e-3,
    `winding did not reverse: ${conventional.toFixed(3)} against ${climb.toFixed(3)}`,
  )
})

test('axial stock to leave raises every cut by exactly what was asked for', () => {
  const { project, operation } = fixture(dome)
  const leave = 0.5
  const base = cutPoints(generate(project, operation, { stockToLeaveAxial: 0 }).moves)
  const raised = cutPoints(generate(project, operation, { stockToLeaveAxial: leave }).moves)
  assert.equal(raised.length, base.length, 'leaving stock changed which passes are emitted')
  for (let index = 0; index < base.length; index += 1) {
    // The leave is folded into the cutter-location surface before the distance
    // field runs, so it cancels out of every edge weight to within a couple of
    // ulps rather than exactly; the passes are the same passes, one leave up.
    assert(Math.abs(raised[index].x - base[index].x) <= 1e-9, `cut ${index} moved in X`)
    assert(Math.abs(raised[index].y - base[index].y) <= 1e-9, `cut ${index} moved in Y`)
    assert(
      Math.abs(raised[index].z - base[index].z - leave) <= 1e-9,
      `cut ${index} rose by ${(raised[index].z - base[index].z).toFixed(6)}, not ${leave}`,
    )
  }
})

test('a spacing the bounded grid cannot represent refuses instead of cutting coarsely', () => {
  const { project, operation } = fixture(dome)
  const ordinary = generate(project, operation)
  assert(cutMoves(ordinary.moves).length > 100, 'the accepted case must still generate')
  assert(
    !ordinary.warnings.some((warning) => warning.code === 'constantScallopResolutionTooCoarse'),
    'an ordinary mesh must fit inside the cell ceiling',
  )
  // 0.0008 mm of spacing over a 60 x 40 mm model needs 2.25e9 cells; the height
  // map caps at 1e6, which lands on a 0.038 mm grid it cannot represent.
  const refused = generate(project, operation, { stepover: 0.0002 })
  assert.equal(cutMoves(refused.moves).length, 0, 'a refused operation must emit no partial cutting')
  assert(
    refused.warnings.some((warning) => warning.code === 'constantScallopResolutionTooCoarse'),
    'the refusal must be visible without Debug toolpath',
  )
})

test('an unusable stepover is rejected the way the other 3D strategies reject one', () => {
  const { project, operation } = fixture(dome)
  for (const stepover of [0, -0.25, Number.NaN]) {
    const result = generate(project, operation, { stepover })
    assert.equal(result.moves.length, 0, `stepover ${stepover} generated motion`)
    assert(
      result.warnings.some((warning) => warning.code === 'stepoverRatioRange'),
      `stepover ${stepover} was not explained`,
    )
  }
})

test('contours are linked at depth instead of retracting, and no link cuts into the surface', () => {
  // Issue #716. Before it, `emitContours` passed `maxLinkDistance: 0` and
  // retracted to safe Z after every contour: this fixture emitted 21 passes and
  // took 21 full retracts. The fix needs all three parts — a link budget, then
  // turning each closed loop to start nearest the cutter (a level set has no
  // natural start, and `joinSegments` had been leaving it wherever the first
  // marching-squares segment fell), and ordering the *lifted pieces* by travel.
  // With the budget alone this fixture still retracted 21 times because the
  // loops began on the far side; with the rotation as well it took 8.
  const { project, operation } = fixture(dome)
  const moves = generate(project, operation).moves
  const safeZ = getOperationSafeZ(project)

  let retracts = 0
  let links = 0
  let worstDip = 0
  let previous: ToolpathMove | null = null
  for (const move of moves) {
    const before = previous
    previous = move
    if (move.kind !== 'cut') {
      if (move.to.z >= safeZ - 1e-9 && move.to.z > move.from.z) retracts += 1
      continue
    }
    const length = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    // A contour edge is at most one densify step, so anything longer is a link;
    // a link raised over the surface (#1295) is a run of tagged pieces.
    if (move.source === LIFTED_LINK_SOURCE) {
      if (before?.source !== LIFTED_LINK_SOURCE) links += 1
    } else if (length > SPACING) links += 1
    // Sample along the whole move — a link that cut into the dome shows up here
    // and nowhere else, because it spans ground no contour passes over.
    const steps = Math.max(1, Math.ceil(length / 0.2))
    for (let step = 0; step <= steps; step += 1) {
      const t = step / steps
      const x = move.from.x + (move.to.x - move.from.x) * t
      const y = move.from.y + (move.to.y - move.from.y) * t
      const z = move.from.z + (move.to.z - move.from.z) * t
      if (x < 6 || x > 54 || y < 6 || y > 34) continue
      worstDip = Math.max(worstDip, dome(x, y) - z)
    }
  }

  assert(links >= 10, `only ${links} at-depth links; the cutter is still lifting between contours`)
  assert(retracts <= 6, `${retracts} retract cycles, against 3 measured and 21 before #716`)
  // A tenth of the pass spacing, the same bound the surface test uses. Measured
  // 0.0274 mm here, which is grid discretisation and not a link cutting in.
  assert(worstDip <= SPACING * 0.1, `a cut move dips ${worstDip.toFixed(4)} into the surface`)
})

test('a wall edge between the map\'s cell centres is not cut into (issue #1295)', () => {
  // A plateau at Z 6 ending at x = 20.18 above a floor at Z 2. The finish's map
  // has 0.4 mm cells centred at 19.8 and 20.2, so it ends the plateau at 20.0
  // and a ball beside the wall would drop as if the edge stood 0.18 mm further
  // off. Measured as the ball's overlap with the solid in 3D, since a vertical
  // depth beside a wall reads the wall's height, not the overlap.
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
  const moves = generate(project, operation).moves
  // How far the ball, tip at (x, z), reaches into the plateau or the floor.
  const overlap = (x: number, tipZ: number): number => {
    const centreZ = tipZ + TOOL_RADIUS
    const dx = Math.max(0, x - edge)
    const dz = Math.max(0, centreZ - 6)
    const inside = dx === 0 && dz === 0
    const toPlateau = inside ? -Math.min(edge - x, 6 - centreZ) : Math.hypot(dx, dz)
    return Math.max(TOOL_RADIUS - toPlateau, 2 - tipZ)
  }
  let worst = 0
  let near = 0
  for (const move of cutMoves(moves)) {
    const length = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    const steps = Math.max(1, Math.ceil(length / 0.01))
    for (let step = 0; step <= steps; step += 1) {
      const t = step / steps
      const x = move.from.x + (move.to.x - move.from.x) * t
      const y = move.from.y + (move.to.y - move.from.y) * t
      if (y < TOOL_RADIUS || y > 20 - TOOL_RADIUS || x < TOOL_RADIUS || x > 40 - TOOL_RADIUS) continue
      if (Math.abs(x - edge) < TOOL_RADIUS) near += 1
      worst = Math.max(worst, overlap(x, move.from.z + (move.to.z - move.from.z) * t))
    }
  }
  assert(near > 0, 'the finish passes beside the wall')
  // Within the cliff refinement's own quarter-cell tolerance (0.1 mm here):
  // measured 0.059 mm, against 0.40 mm with the map's drop alone.
  assert(worst <= 0.1, `the ball overlaps the plateau by ${worst.toFixed(4)} mm`)
})

test('a link the budget would allow is still refused when it leaves the machinable domain', () => {
  // The link budget alone is not a safety property, and the existing slope test
  // does not prove the check works: there the two domain pieces are 19.5 mm
  // apart while the budget is 12 spacings = 12 mm, so distance refuses first and
  // `buildLinkCheck` is never consulted. Doubling the stepover puts the budget
  // at 24 mm — wider than the gap — so the only thing that can stop the cutter
  // driving straight across the excluded 45-degree band at depth is the domain
  // half of the link check.
  const { project, operation } = surfaceTestProject(slopeTestMesh(mixedSlopeHeight), TOOL_DIAMETER)
  const filtered: Operation = {
    ...operation,
    pocketPattern: 'constant_scallop',
    stepover: 0.5,
    finishSlopeMin: 0,
    finishSlopeMax: 30,
  }
  const result = generateFinishSurfaceToolpath({ ...project, operations: [filtered] }, filtered)
  const safeZ = getOperationSafeZ(project)
  // The budget is `spacing * LINK_REACH_IN_SPACINGS`, and at this stepover that
  // is 0.5 * 4 * 12 = 24 mm against an excluded band 19.5 mm wide.
  const linkBudget = 0.5 * TOOL_DIAMETER * 12
  assert(linkBudget > 19.5, 'the budget must exceed the excluded band, or the test proves nothing')

  const crossings = result.moves.filter(
    (move) => Math.min(move.from.x, move.to.x) < 20 && Math.max(move.from.x, move.to.x) > 39.5,
  )
  assert(crossings.length > 0, 'the two shallow bands must require travel between them')
  for (const move of crossings) {
    assert.equal(move.kind, 'rapid', `a ${move.kind} move crosses the excluded band`)
    assert.equal(move.from.z, safeZ)
    assert.equal(move.to.z, safeZ)
  }
})

function padBoxQuads(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Array<Array<[number, number, number]>> {
  return [
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    [[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
    [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]],
    [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]],
    [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
  ]
}

function padMesh(quads: Array<Array<[number, number, number]>>): { positions: Float32Array; index: Uint32Array } {
  const positions: number[] = []
  const index: number[] = []
  for (const quad of quads) {
    const offset = positions.length / 3
    for (const corner of quad) positions.push(...corner)
    index.push(offset, offset + 1, offset + 2, offset, offset + 2, offset + 3)
  }
  return { positions: new Float32Array(positions), index: new Uint32Array(index) }
}

test('constant-scallop straight-link check samples sub-half-cell links at midpoint and uses smoothToolTipZAt (#1377)', () => {
  // Sub-half-cell (0.4 * cellSize) midpoint rejection and length === 0 preservation.
  const ridgeCell = 0.5
  const peakX = 9.75
  const ridgeMesh = slopeTestMesh((x) => 10 - 2 * Math.abs(x - peakX), 20, 20, 0.25)
  const ridgeMap = buildHeightMap(ridgeMesh.positions, ridgeMesh.index, { minX: 0, maxX: 20, minY: 0, maxY: 20 }, ridgeCell)
  const tool = { type: 'ball_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool
  const halfLen = 0.2 * ridgeCell
  const from = { x: peakX - halfLen, y: 9.75, z: smoothToolTipZAt(peakX - halfLen, 9.75, ridgeMap, tool) }
  const to = { x: peakX + halfLen, y: 9.75, z: smoothToolTipZAt(peakX + halfLen, 9.75, ridgeMap, tool) }
  const midSmooth = smoothToolTipZAt(peakX, 9.75, ridgeMap, tool)
  assert((from.z + to.z) / 2 < midSmooth)
  const ridgeCheck = buildLinkCheck(ridgeMap, tool, 0, () => true, null, null)
  assert.equal(ridgeCheck(from, to), false, '0.4 * cellSize chord dipping at midpoint must be refused')
  assert.equal(ridgeCheck(from, from), true, 'zero-length link must remain allowed')
  assert.equal(ridgeCheck({ ...from, z: midSmooth }, { ...to, z: midSmooth }), true)

  // Cell-edge ripple: safeToolTipZAt < chordZ < smoothToolTipZAt must be refused.
  const flatCell = 0.4
  const flatMesh = slopeTestMesh(() => 2, 20, 20, 1)
  const flatMap = buildHeightMap(flatMesh.positions, flatMesh.index, { minX: 0, maxX: 20, minY: 0, maxY: 20 }, flatCell)
  const sampleXs = [9.8, 10.0, 10.2]
  const maxSafe = Math.max(...sampleXs.map((x) => safeToolTipZAt(x, 10.0, flatMap, tool)))
  const minSmooth = Math.min(...sampleXs.map((x) => smoothToolTipZAt(x, 10.0, flatMap, tool)))
  assert(maxSafe < minSmooth)
  const chordZ = (maxSafe + minSmooth) / 2
  const flatCheck = buildLinkCheck(flatMap, tool, 0, () => true, null, null)
  assert.equal(flatCheck({ x: 9.6, y: 10.0, z: chordZ }, { x: 10.4, y: 10.0, z: chordZ }), false)
  assert.equal(flatCheck({ x: 9.6, y: 10.0, z: 2.0 }, { x: 10.4, y: 10.0, z: 2.0 }), true)
})

test('constant-scallop sloped 3D link across an off-mesh gap honours holding tabs in both direct and full operation pipelines (#1354, #1377)', () => {
  const padsMesh = padMesh([
    ...padBoxQuads(0, 12, 0, 2.8, 0, 1.0),
    ...padBoxQuads(0, 12, 7.7, 10.5, 0, 1.2),
  ])
  const { project, operation } = surfaceTestProject(padsMesh, 2)
  const op: Operation = {
    ...operation,
    pocketPattern: 'constant_scallop',
    stepover: 0.5,
    stockToLeaveAxial: 0,
  }
  const tab: Tab = {
    id: 'tab-gap',
    name: 'Gap Tab',
    x: 0,
    y: 5.0,
    w: 12,
    h: 0.5,
    z_top: 5,
    z_bottom: 0,
    visible: true,
  }
  const gapCrossings = (moves: ToolpathMove[]): ToolpathMove[] =>
    moves.filter((m) => Math.min(m.from.y, m.to.y) < 4.2 && Math.max(m.from.y, m.to.y) > 6.3)

  // Anti-vacuity: without the tab, a sloped 3D cut move crosses the off-mesh gap.
  const noTabProject: Project = {
    ...project,
    stock: { ...project.stock, thickness: 6 },
    tabs: [],
    operations: [op],
  }
  const noTabMoves = generateFinishSurfaceToolpath(noTabProject, op).moves
  const noTabCuts = gapCrossings(noTabMoves).filter((m) => m.kind === 'cut')
  assert(
    noTabCuts.some((m) => Math.abs(m.to.z - m.from.z) > 0.1),
    'control without tab must emit a sloped 3D cut link across the off-mesh gap',
  )

  // Verify the gap midpoint really is off-mesh (mapped === -Infinity).
  const checkMap = buildHeightMap(padsMesh.positions, padsMesh.index, { minX: 0, maxX: 12, minY: 0, maxY: 10.5 }, 0.2)
  const checkTool = { type: 'ball_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool
  assert.equal(smoothToolTipZAt(6, 5.25, checkMap, checkTool), Number.NEGATIVE_INFINITY)

  // With the tab: both direct generation and computeOperationToolpath must clear it.
  const tabProject: Project = { ...noTabProject, tabs: [tab] }
  const safeZ = getOperationSafeZ(tabProject)
  for (const [label, moves] of [
    ['generateFinishSurfaceToolpath', generateFinishSurfaceToolpath(tabProject, op).moves],
    ['computeOperationToolpath', computeOperationToolpath(tabProject, op)!.result.moves],
  ] as const) {
    const crossings = gapCrossings(moves)
    assert(crossings.length > 0, `${label}: must traverse between the two pads`)
    for (const move of crossings) {
      assert.equal(move.kind, 'rapid', `${label}: cut move crossed tab at z=${move.from.z}->${move.to.z}`)
      assert.equal(move.from.z, safeZ, `${label}: crossing must stay at safeZ`)
      assert.equal(move.to.z, safeZ, `${label}: crossing must stay at safeZ`)
    }
  }
})
