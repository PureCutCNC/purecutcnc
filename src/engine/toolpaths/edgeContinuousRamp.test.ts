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
 * Edge routes cut as one continuous ramp (issue #1612).
 *
 * The cutter goes round the closed cut path, down by the stepdown per lap, and
 * ends with one flat lap at full depth. Each route is measured against the same
 * route cut in normal levels: same slot, same floor.
 *
 * Run with: npx tsx src/engine/toolpaths/edgeContinuousRamp.test.ts
 */

import {
  circleProfile,
  defaultTool,
  newProject,
  polygonProfile,
  rectProfile,
  type Clamp,
  type Operation,
  type Point,
  type Project,
  type SketchFeature,
  type SketchProfile,
  type Tab,
} from '../../types/project'
import { projectWithFeatures } from '../../test/projectFixtures'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { parseGcodeMotion } from '../gcode/gcodeMotionParser'
import { runPostProcessor } from '../gcode/postprocessor'
import { simulateOperationHeightfield } from '../simulation/replay'
import { generateEdgeRouteToolpath } from './edge'
import { resolvedEntryStrategy, supportsContinuousRamp } from './entry'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import type { ToolpathMove, ToolpathResult } from './types'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('Assertion failed: ' + message)
}

const near = (a: number, b: number, within = 1e-6): boolean => Math.abs(a - b) <= within

// ── Fixtures, in mm with a 6 mm cutter unless a test says otherwise ──

type Side = 'edge_route_inside' | 'edge_route_outside'
const SIDES: Side[] = ['edge_route_inside', 'edge_route_outside']

function feature(
  id: string, profile: SketchProfile, operation: SketchFeature['operation'], top = 7, bottom = 0,
): SketchFeature {
  return {
    id, name: id, kind: 'polygon', folderId: null,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    operation, z_top: top, z_bottom: bottom, visible: true, locked: false,
  }
}

function board(features: SketchFeature[], extra: Partial<Project> = {}, units: 'mm' | 'inch' = 'mm'): Project {
  const base = newProject('continuous-ramp', units)
  const k = units === 'mm' ? 1 : 1 / 25
  return {
    ...projectWithFeatures({
      ...base,
      stock: { ...base.stock, profile: rectProfile(0, 0, 200 * k, 120 * k), thickness: 7 * k },
      tools: [{ ...defaultTool(units, 1), id: 't1', name: 't1', type: 'flat_endmill', diameter: 6 * k }],
    }, features),
    ...extra,
  }
}

function route(kind: Side, featureIds: string[], overrides: Partial<Operation> = {}): Operation {
  return {
    id: 'op1', name: 'route', kind, pass: 'rough', enabled: true,
    showToolpath: true, debugToolpath: false, target: { source: 'features', featureIds },
    toolRef: 't1', stepdown: 2, stepover: 0.4, feed: 800, plungeFeed: 20, rpm: 18000,
    pocketPattern: 'offset', pocketAngle: 0, stockToLeaveRadial: 0, stockToLeaveAxial: 0,
    finishWalls: false, finishFloor: false, carveDepth: 1, maxCarveDepth: 1,
    cutDirection: 'climb', machiningOrder: 'level_first', edgeStrategy: 'contour',
    entryStrategy: 'continuous_ramp', entryRampAngle: 5,
    ...overrides,
  } as Operation
}

const role = (kind: Side): SketchFeature['operation'] => kind === 'edge_route_inside' ? 'subtract' : 'add'
const SQUARE = rectProfile(20, 20, 40, 40)
const ROUND = circleProfile(40, 40, 20)

// ── Measurement ──────────────────────────────────────────────────────

const length = ({ from, to }: ToolpathMove): number => Math.hypot(to.x - from.x, to.y - from.y)
const flatCut = (move: ToolpathMove): boolean => move.kind === 'cut' && Math.abs(move.from.z - move.to.z) <= 1e-9
const slopedCut = (move: ToolpathMove): boolean => move.kind === 'cut' && move.to.z < move.from.z - 1e-9 && length(move) > 1e-9
const warned = (result: ToolpathResult, code: string): boolean => result.warnings.some((warning) => warning.code === code)
const INTERRUPTED = 'edgeContinuousRampInterrupted'

function produced(project: Project, operation: Operation): ToolpathResult {
  const envelope = computeOperationToolpath({ ...project, operations: [operation] }, operation)
  assert(envelope, 'the operation is generated')
  return envelope.result
}

interface Ramp { top: number; bottom: number; sloped: ToolpathMove[]; flat: ToolpathMove[] }

/** Each unbroken run of sloped laps with the flat cuts straight after it. */
function ramps(moves: ToolpathMove[]): Ramp[] {
  const found: Ramp[] = []
  for (let index = 0; index < moves.length; index += 1) {
    if (!slopedCut(moves[index])) continue
    const start = index
    while (index < moves.length && slopedCut(moves[index])) index += 1
    const sloped = moves.slice(start, index)
    const flatStart = index
    while (index < moves.length && flatCut(moves[index])) index += 1
    found.push({ top: sloped[0].from.z, bottom: sloped[sloped.length - 1].to.z, sloped, flat: moves.slice(flatStart, index) })
  }
  return found
}

function distanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSquared = dx * dx + dy * dy
  const t = lengthSquared > 0
    ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared))
    : 0
  return Math.hypot(point.x - a.x - dx * t, point.y - a.y - dy * t)
}

/** How far any fed move strays from the path the same route cuts in levels. */
function offSlot(moves: ToolpathMove[], levels: ToolpathMove[]): number {
  const path = levels.filter(flatCut)
  let worst = 0
  for (const { from, to } of moves.filter((move) => move.kind !== 'rapid')) {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const point = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
      worst = Math.max(worst, Math.min(...path.map((move) => distanceToSegment(point, move.from, move.to))))
    }
  }
  return worst
}

/** The promises that hold on every route: the angle, and the downward speed of every fed move below the top. */
function assertGentle(label: string, moves: ToolpathMove[], operation: Operation): void {
  for (const move of moves) {
    const fall = move.from.z - move.to.z
    if (move.kind === 'rapid' || move.kind === 'plunge' || fall <= 1e-9) continue
    const speed = operation.feed * (move.feedScale ?? 1) * fall / Math.hypot(length(move), fall)
    assert(speed <= operation.plungeFeed * (1 + 1e-6), `${label}: down no faster than the plunge feed (got ${speed})`)
    if (!slopedCut(move)) continue
    const angle = (Math.atan2(fall, length(move)) * 180) / Math.PI
    assert(angle <= (operation.entryRampAngle ?? 5) + 1e-5, `${label}: no steeper than the ramp angle (got ${angle})`)
  }
}

interface Expected { top: number; bottom: number; lap: number; perLap: number }

/** One ramp, lap by lap, with its flat lap. */
function assertRamp(label: string, ramp: Ramp, { top, bottom, lap, perLap }: Expected): void {
  assert(near(ramp.top, top) && ramp.bottom === bottom, `${label}: from ${top} to exactly ${bottom} (got ${ramp.top} to ${ramp.bottom})`)
  let travel = 0
  for (const move of ramp.sloped) {
    travel += length(move)
    const expected = Math.max(bottom, top - travel * perLap / lap)
    assert(near(move.to.z, expected, 1e-5), `${label}: ${perLap} down per lap (${move.to.z} instead of ${expected})`)
  }
  const flat = ramp.flat
  assert(flat.every((move) => move.from.z === bottom && move.to.z === bottom), `${label}: the last lap is flat at full depth`)
  assert(near(flat.reduce((sum, move) => sum + length(move), 0), lap, 1e-5), `${label}: the last lap is complete, once`)
  const end = flat[flat.length - 1].to
  assert(near(end.x, flat[0].from.x) && near(end.y, flat[0].from.y), `${label}: the last lap closes`)
}

/** Length of the path one level cuts. */
function lapOf(levels: ToolpathMove[], z: number): number {
  return levels.filter((move) => flatCut(move) && near(move.to.z, z)).reduce((sum, move) => sum + length(move), 0)
}

// ── Shapes, sides, units ─────────────────────────────────────────────

function testShapes(): void {
  for (const kind of SIDES) {
    for (const [shape, profile] of [['square', SQUARE], ['round', ROUND]] as const) {
      for (const cutDirection of ['conventional', 'climb'] as const) {
        const label = `${kind} ${shape} ${cutDirection}`
        const project = board([feature('a', profile, role(kind))])
        const operation = route(kind, ['a'], { cutDirection })
        const levels = generateEdgeRouteToolpath(project, { ...operation, entryStrategy: 'plunge' }).moves
        // 7 deep at 2 per lap: the last part lap is why the flat lap starts mid path.
        for (const result of [generateEdgeRouteToolpath(project, operation), produced(project, operation)]) {
          const found = ramps(result.moves)
          assert(found.length === 1, `${label}: one unbroken ramp`)
          assertRamp(label, found[0], { top: 7, bottom: 0, lap: lapOf(levels, 0), perLap: 2 })
          assert(offSlot(result.moves, levels) < 1e-5, `${label}: the cutter stays in the slot the levels cut`)
          assertGentle(label, result.moves, operation)
          assert(result.warnings.length === 0, `${label}: nothing to warn about`)
        }
        // Same way round as the levels, so climb stays climb.
        const area = (moves: ToolpathMove[]): number => moves.reduce((sum, { from, to }) => sum + from.x * to.y - to.x * from.y, 0)
        const bottomLevel = levels.filter((move) => flatCut(move) && move.to.z === 0)
        assert(Math.sign(area(ramps(generateEdgeRouteToolpath(project, operation).moves)[0].flat)) === Math.sign(area(bottomLevel)),
          `${label}: the cut direction is kept`)
      }
    }
  }
}

function testInchProject(): void {
  for (const kind of SIDES) {
    const project = board([feature('a', rectProfile(1, 1, 2, 2), role(kind), 0.28)], {}, 'inch')
    const operation = route(kind, ['a'], { stepdown: 0.08, feed: 60, plungeFeed: 2 })
    const levels = generateEdgeRouteToolpath(project, { ...operation, entryStrategy: 'plunge' }).moves
    const { moves } = produced(project, operation)
    assertRamp(`${kind} inch`, ramps(moves)[0], { top: 0.28, bottom: 0, lap: lapOf(levels, 0), perLap: 0.08 })
    assert(offSlot(moves, levels) < 1e-5, `${kind} inch: the cutter stays in the slot`)
    assertGentle(`${kind} inch`, moves, operation)
  }
}

function testStockToLeave(): void {
  const project = board([feature('a', SQUARE, 'add')])
  const operation = route('edge_route_outside', ['a'], { stockToLeaveAxial: 0.5, stockToLeaveRadial: 0.3 })
  const levels = generateEdgeRouteToolpath(project, { ...operation, entryStrategy: 'plunge' }).moves
  const { moves } = produced(project, operation)
  assertRamp('stock to leave', ramps(moves)[0], { top: 7, bottom: 0.5, lap: lapOf(levels, 0.5), perLap: 2 })
  assert(offSlot(moves, levels) < 1e-5, 'the radial stock is left too')
}

function testShortPath(): void {
  // The path round an 8 mm hole is 8 mm long: 2 mm per lap would be 14 degrees.
  const project = board([feature('a', rectProfile(20, 20, 8, 8), 'subtract')])
  const operation = route('edge_route_inside', ['a'])
  const result = produced(project, operation)
  assertRamp('short path', ramps(result.moves)[0], { top: 7, bottom: 0, lap: 8, perLap: 8 * Math.tan(5 * Math.PI / 180) })
  assertGentle('short path', result.moves, operation)
  assert(result.warnings.length === 0, 'less depth per lap needs no warning')

  // A hole the size of the cutter would take thousands of laps, so it does not.
  const tiny = board([feature('a', rectProfile(20, 20, 6.01, 6.01), 'subtract')])
  const fallback = produced(tiny, route('edge_route_inside', ['a'], { entryRampAngle: 0.1 }))
  assert(ramps(fallback.moves).length === 0 && warned(fallback, 'entryStrategyFallback'), 'too many laps are reported, not cut')
  assert(fallback.moves.some((move) => flatCut(move) && move.to.z === 0), 'and the hole is still cut in levels')
}

// ── Several shapes and depths ────────────────────────────────────────

function testSeveralShapes(): void {
  for (const kind of SIDES) {
    for (const machiningOrder of ['level_first', 'feature_first'] as const) {
      const label = `${kind} ${machiningOrder}`
      const project = board([
        feature('a', rectProfile(20, 20, 30, 30), role(kind)),
        feature('b', circleProfile(150, 40, 15), role(kind)),
        feature('c', rectProfile(80, 70, 30, 25), role(kind)),
      ])
      const { moves } = generateEdgeRouteToolpath(project, route(kind, ['a', 'b', 'c'], { machiningOrder }))
      const found = ramps(moves)
      assert(found.length === 3, `${label}: one ramp for each shape`)
      for (const ramp of found) assert(ramp.top === 7 && ramp.bottom === 0, `${label}: each shape is finished before the next`)
      // Between shapes the tool lifts all the way.
      const highest = Math.max(...moves.map((move) => move.from.z))
      for (const move of moves.filter((candidate) => candidate.kind === 'rapid' && length(candidate) > 1e-9)) {
        assert(move.from.z === highest && move.to.z === highest, `${label}: travel is at the safe height`)
      }
    }
  }
}

function testMixedDepths(): void {
  // Outside: both parts down to 3, then only the deep one goes on from there.
  const outside = board([
    feature('deep', rectProfile(20, 20, 30, 30), 'add'),
    feature('shallow', rectProfile(100, 20, 30, 30), 'add', 7, 3),
  ])
  const depths = (result: ToolpathResult): string => ramps(result.moves).map(({ top, bottom }) => `${top}-${bottom}`).join(' ')
  const outsideResult = generateEdgeRouteToolpath(outside, route('edge_route_outside', ['deep', 'shallow']))
  assert(depths(outsideResult) === '7-3 7-3 3-0', `outside keeps the depth groups (got ${depths(outsideResult)})`)
  const last = ramps(outsideResult.moves)[2]
  assert(last.flat.every((move) => move.to.x < 60), 'and only the deep part is cut further')

  // Inside, openings of different depths are separate bands.
  const inside = board([
    feature('deep', rectProfile(20, 20, 30, 30), 'subtract'),
    feature('shallow', rectProfile(100, 20, 30, 30), 'subtract', 7, 3),
  ])
  const insideRoute = route('edge_route_inside', ['deep', 'shallow'])
  const insideResult = generateEdgeRouteToolpath(inside, insideRoute)
  const bottoms = (x: (value: number) => boolean): number => Math.min(...insideResult.moves.filter((move) => flatCut(move) && x(move.to.x)).map((move) => move.to.z))
  assert(bottoms((x) => x < 60) === 0 && bottoms((x) => x > 90) === 3, 'inside, each opening ends at its own depth')
  assert(ramps(insideResult.moves).every((ramp) => ramp.flat.length >= 4), 'with a flat lap at the end of every ramp')
}

// ── Tabs ─────────────────────────────────────────────────────────────

/** How far the cutter reaches into the tab anywhere below its top. */
function tabBite(moves: ToolpathMove[], tab: Tab, radius: number): number {
  let worst = 0
  for (const { from, to } of moves) {
    for (let step = 0; step <= 60; step += 1) {
      const t = step / 60
      const x = from.x + (to.x - from.x) * t
      const y = from.y + (to.y - from.y) * t
      if (from.z + (to.z - from.z) * t >= tab.z_top - 1e-9) continue
      worst = Math.max(worst, radius - Math.hypot(Math.max(tab.x - x, 0, x - tab.x - tab.w), Math.max(tab.y - y, 0, y - tab.y - tab.h)))
    }
  }
  return worst
}

function testTabs(): void {
  for (const kind of SIDES) {
    for (const [shape, profile] of [['square', SQUARE], ['round', ROUND]] as const) {
      const bare = board([feature('a', profile, role(kind))])
      const operation = route(kind, ['a'])
      const place = (x: number, y: number, tabShape: Tab['shape'], id: string): Tab => (
        { id, name: id, x: x - 2, y: y - 4, w: 4, h: 8, z_top: 3, z_bottom: 0, visible: true, shape: tabShape }
      )
      const start = ramps(generateEdgeRouteToolpath(bare, operation).moves)[0].sloped[0].from
      for (const tabShape of ['rect', 'smooth'] as const) {
        const label = `${kind} ${shape} ${tabShape} tab`
        // One across the wall, one right where the ramp starts.
        const tabs = [place(40, 20, tabShape, 'wall'), place(start.x, start.y, tabShape, 'start')]
        const without = produced(bare, operation).moves
        const result = produced({ ...bare, tabs }, operation)
        for (const tab of tabs) {
          assert(tabBite(without, tab, 3) > 2, `${label}: without it the cutter runs through this place`)
          // Rectangular footprints are exact; a smooth one dips where the tab itself does.
          if (tabShape === 'rect') assert(tabBite(result.moves, tab, 3) <= 1e-3, `${label}: ${tab.name} is intact`)
        }
        assert(result.moves.some((move) => slopedCut(move) && move.to.z > 3), `${label}: the laps above it still slope`)
        assert(result.moves.some((move) => flatCut(move) && move.to.z === 0), `${label}: the rest reaches full depth`)
        // Smooth tabs give the flat lap a steeper side than the ramp, so only the speed is promised there.
        assertGentle(label, tabShape === 'rect' ? result.moves : result.moves.map((move) => (
          slopedCut(move) ? { ...move, kind: 'lead_in' as const } : move
        )), operation)
      }
    }
  }
}

/** A smooth tab ends up with the shape it has when the route is cut in levels. */
function testSmoothTabKeepsItsShape(): void {
  const tab: Tab = { id: 'tab', name: 'tab', x: 36, y: 12, w: 8, h: 8, z_top: 3, z_bottom: 0, visible: true, shape: 'smooth' }
  const project = board([feature('a', SQUARE, 'add')], { tabs: [tab] })
  const heights = (entryStrategy: Operation['entryStrategy']): number[] => {
    const operation = route('edge_route_outside', ['a'], { entryStrategy })
    const { grid } = simulateOperationHeightfield(project, operation, produced(project, operation), { targetLongAxisCells: 800 })
    const row = Math.floor((17 - grid.originY) / grid.cellSize)
    return Array.from({ length: 81 }, (_, index) => (
      grid.topZ[row * grid.cols + Math.floor((32 + index * 0.2 - grid.originX) / grid.cellSize)]
    ))
  }
  const levels = heights('ramp')
  const continuous = heights('continuous_ramp')
  assert(Math.max(...levels) > 1.5, 'the tab stands in the slot')
  assert(continuous.every((z, index) => near(z, levels[index], 1e-3)), 'with the shape it has after normal levels')
}

// ── Loops that are interrupted ───────────────────────────────────────

/** Loop `a` is interrupted and cut in levels exactly as with Ramp; loop `b` still ramps. */
function assertOnlyInterruptedLoopUsesLevels(label: string, project: Project, kind: Side, extraIds: string[] = []): void {
  const result = generateEdgeRouteToolpath(project, route(kind, ['a', 'b', ...extraIds]))
  const found = ramps(result.moves)
  assert(warned(result, INTERRUPTED), `${label}: it is reported`)
  assert(found.length === 1 && found[0].flat.every((move) => move.to.x > 90), `${label}: the whole loop still ramps`)
  const left = (moves: ToolpathMove[]): string => JSON.stringify([...new Set(
    moves.filter((move) => flatCut(move) && move.to.x < 90).map((move) => Number(move.to.z.toFixed(6))),
  )].sort())
  const asRamp = generateEdgeRouteToolpath(project, route(kind, ['a', 'b', ...extraIds], { entryStrategy: 'ramp' }))
  assert(left(result.moves) === '[0,1,3,5]' && left(asRamp.moves) === left(result.moves), `${label}: the other is cut level by level (got ${left(result.moves)})`)

  // With no whole loop there is nothing new at all: it is the Ramp toolpath.
  const alone = (entryStrategy: Operation['entryStrategy']): string => (
    JSON.stringify(generateEdgeRouteToolpath(project, route(kind, ['a', ...extraIds], { entryStrategy })).moves)
  )
  assert(alone('continuous_ramp') === alone('ramp'), `${label}: it is cut exactly as with Ramp`)
}

function testInterruptedLoops(): void {
  const clamp = (x: number, y: number, height: number): Clamp => (
    { id: 'c', name: 'c', type: 'step_clamp', x, y, w: 10, h: 12, height, visible: true }
  )
  for (const kind of SIDES) {
    const pair = [feature('a', SQUARE, role(kind)), feature('b', rectProfile(110, 20, 40, 40), role(kind))]
    assertOnlyInterruptedLoopUsesLevels(`${kind} clamp`, board(pair, { clamps: [clamp(35, 12, 20)] }), kind)
    const mask = { ...feature('mask', rectProfile(30, 0, 20, 30), 'region'), regionMaskMode: 'exclude' } as SketchFeature
    assertOnlyInterruptedLoopUsesLevels(`${kind} region`, board([...pair, mask]), kind, ['mask'])

    const keep = { ...feature('mask', rectProfile(100, 0, 80, 110), 'region'), regionMaskMode: 'include' } as SketchFeature
    const inside = generateEdgeRouteToolpath(board([...pair, keep]), route(kind, ['a', 'b', 'mask']))
    assert(!warned(inside, INTERRUPTED) && ramps(inside.moves).length === 1, `${kind}: a region round a whole loop does not interrupt it`)
    assert(inside.moves.every((move) => move.to.x > 90), `${kind}: and a loop outside it is not cut`)
  }

  const neighbour = feature('n', rectProfile(62, 30, 10, 10), 'add')
  const parts = [feature('a', SQUARE, 'add'), feature('b', rectProfile(110, 20, 40, 40), 'add')]
  const project = board([...parts, neighbour])
  assertOnlyInterruptedLoopUsesLevels('nearby part', project, 'edge_route_outside')

  // In the way only near the bottom is still in the way.
  const low = generateEdgeRouteToolpath(board([...parts, { ...neighbour, z_top: 2 }]), route('edge_route_outside', ['a']))
  assert(warned(low, INTERRUPTED) && ramps(low.moves).length === 0, 'a low part interrupts the loop for its whole depth')
}

// ── What else it is combined with ────────────────────────────────────

function testLeadIsLeftOut(): void {
  for (const kind of SIDES) {
    const project = board([feature('a', SQUARE, role(kind))])
    const plain = generateEdgeRouteToolpath(project, route(kind, ['a']))
    const led = generateEdgeRouteToolpath(project, route(kind, ['a'], { xyLeadStrategy: 'arc' }))
    assert(JSON.stringify(led.moves) === JSON.stringify(plain.moves), `${kind}: the lead arc is left out`)
    assert(warned(led, 'xyLeadNoViablePath') && !warned(plain, 'xyLeadNoViablePath'), `${kind}: and only then reported`)
  }
}

function testWhereItIsNotOffered(): void {
  for (const kind of SIDES) {
    const project = board([feature('a', SQUARE, role(kind))])
    const same = (operation: Operation, entryStrategy: Operation['entryStrategy']): boolean => (
      JSON.stringify(produced(project, operation)) === JSON.stringify(produced(project, { ...operation, entryStrategy }))
    )
    const finish = route(kind, ['a'], { pass: 'finish', xyLeadStrategy: 'arc' })
    assert(!supportsContinuousRamp(finish) && resolvedEntryStrategy(finish) === 'ramp', `${kind}: a finish pass reads it as Ramp`)
    assert(same(finish, 'ramp'), `${kind}: and cuts it as Ramp`)
    const trochoidal = route(kind, ['a'], { edgeStrategy: 'trochoidal', trochoidalCutWidth: 9, trochoidalAdvance: 0.2 })
    assert(!supportsContinuousRamp(trochoidal) && resolvedEntryStrategy(trochoidal) === 'helix', `${kind}: a trochoidal route reads it as Helix`)
    assert(produced(project, trochoidal).moves.length > 0 && same(trochoidal, 'helix'), `${kind}: and cuts it as Helix`)
    const pocket = { ...route(kind, ['a']), kind: 'pocket' } as Operation
    assert(!supportsContinuousRamp(pocket) && resolvedEntryStrategy(pocket) === 'ramp', 'other operations read it as Ramp')
  }
}

function testRestMachining(): void {
  // The 10 mm cutter cannot enter the 7 mm arm, which the 3 mm Rest pass routes.
  const opening = polygonProfile([
    { x: 20, y: 20 }, { x: 60, y: 20 }, { x: 60, y: 36 }, { x: 100, y: 36 },
    { x: 100, y: 43 }, { x: 60, y: 43 }, { x: 60, y: 60 }, { x: 20, y: 60 },
  ])
  const base = board([feature('a', opening, 'subtract')])
  const tools = [10, 3].map((diameter, index) => ({ ...base.tools[0], id: `t${index + 1}`, name: `t${index + 1}`, diameter }))
  const rest = (rootEntry: Operation['entryStrategy'], entry: Operation['entryStrategy']): ToolpathResult => {
    const root = route('edge_route_inside', ['a'], { id: 'root', entryStrategy: rootEntry })
    const pass = route('edge_route_inside', ['a'], {
      id: 'rest', toolRef: 't2', chainLink: { role: 'rest', rootId: 'root' }, entryStrategy: entry,
    })
    const result = computeOperationToolpath({ ...base, tools, operations: [root, pass] }, pass)?.result
    assert(result, 'the Rest pass is generated')
    return result
  }
  assert(JSON.stringify(rest('ramp', 'continuous_ramp')) === JSON.stringify(rest('ramp', 'ramp')), 'a Rest pass cuts it as Ramp')
  // The continuous ramp leaves the same slot, so it leaves the same rest.
  const flats = (result: ToolpathResult, z: number): number => result.moves
    .filter((move) => flatCut(move) && near(move.to.z, z)).reduce((sum, move) => sum + length(move), 0)
  const after = rest('continuous_ramp', 'ramp')
  assert(after.moves.some((move) => flatCut(move) && move.to.x > 95), 'a Rest pass after it still reaches the arm')
  assert(near(flats(after, 0), flats(rest('ramp', 'ramp'), 0), 0.05), 'and finds the same rest at full depth')
}

// ── Simulation ───────────────────────────────────────────────────────

function testSimulatedFloor(): void {
  for (const kind of SIDES) {
    for (const [shape, profile] of [['square', SQUARE], ['round', ROUND]] as const) {
      const project = board([feature('a', profile, role(kind), 7, 1)])
      const cut = (entryStrategy: Operation['entryStrategy']) => {
        const operation = route(kind, ['a'], { entryStrategy })
        return simulateOperationHeightfield(project, operation, produced(project, operation), { targetLongAxisCells: 800 }).grid
      }
      const continuous = cut('continuous_ramp')
      const levels = cut('plunge')
      const heights = new Set(continuous.topZ)
      assert(heights.size === 2 && heights.has(1) && heights.has(7), `${kind} ${shape}: a level floor in untouched stock (got ${[...heights].slice(0, 5)})`)
      const different = continuous.topZ.reduce((count, z, index) => count + (z === levels.topZ[index] ? 0 : 1), 0)
      const floor = levels.topZ.reduce((count, z) => count + (z === 1 ? 1 : 0), 0)
      assert(floor > 1000 && different <= floor * 0.001, `${kind} ${shape}: the same slot as normal levels (${different} of ${floor} cells differ)`)
    }
  }
}

// ── Exported program ─────────────────────────────────────────────────

function testExportedPrograms(): void {
  const definition = BUNDLED_DEFINITIONS.find((machine) => machine.id === 'grbl')
  assert(definition, 'the GRBL definition is bundled')
  for (const kind of SIDES) {
    const project = board([feature('a', ROUND, role(kind))])
    const operation = route(kind, ['a'])
    const { gcode, warnings } = runPostProcessor({
      project, definition,
      operations: [{ operation, tool: normalizeToolForProject(project.tools[0], project), toolpath: produced(project, operation) }],
      options: { emitToolChanges: false, emitCoolant: false },
    })
    assert(warnings.length === 0, `${kind}: the program exports without warnings`)
    const parsed = parseGcodeMotion(gcode, 'ij', ';', '')
    assert(parsed.status === 'verified', `${kind}: the program parses: ${parsed.warnings.join(', ')}`)

    const radius = kind === 'edge_route_inside' ? 17 : 23
    const lap = 2 * Math.PI * radius
    const cuts = parsed.moves.filter((move) => move.kind !== 'rapid')
    const bottom = Math.min(...cuts.map((move) => move.to.z))
    const xs = cuts.flatMap((move) => [move.from.x, move.to.x])
    const ys = cuts.flatMap((move) => [move.from.y, move.to.y])
    const center = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }
    const sloped = cuts.filter((move) => move.to.z < move.from.z && Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y) > 0)
    assert(sloped.every((move) => move.kind === 'linear'), `${kind}: the sloped laps are straight moves`)
    for (const move of sloped) {
      const run = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
      const fall = move.from.z - move.to.z
      for (const point of [move.from, move.to]) {
        assert(near(Math.hypot(point.x - center.x, point.y - center.y), radius, 0.02), `${kind}: every posted point is on the cut path`)
      }
      assert((move.feed ?? Infinity) * fall / Math.hypot(run, fall) <= 20 * 1.02, `${kind}: the posted feed stays within the plunge feed`)
    }
    // 7 mm at 2 mm per lap.
    const travel = sloped.reduce((sum, move) => sum + Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y), 0)
    assert(near(travel, 3.5 * lap, lap * 0.01), `${kind}: three and a half sloped laps (got ${travel / lap})`)
    const flat = cuts.filter((move) => move.from.z === bottom && move.to.z === bottom)
    assert(flat.some((move) => move.kind === 'arc'), `${kind}: the flat lap still uses arcs`)
    assert(near(flat[0].from.x, flat[flat.length - 1].to.x, 1e-3) && near(flat[0].from.y, flat[flat.length - 1].to.y, 1e-3),
      `${kind}: the flat lap closes`)
  }
}

testShapes()
testInchProject()
testStockToLeave()
testShortPath()
testSeveralShapes()
testMixedDepths()
testTabs()
testSmoothTabKeepsItsShape()
testInterruptedLoops()
testLeadIsLeftOut()
testWhereItIsNotOffered()
testRestMachining()
testSimulatedFloor()
testExportedPrograms()
console.log('Continuous ramp on edge routes (#1612): PASSED')
