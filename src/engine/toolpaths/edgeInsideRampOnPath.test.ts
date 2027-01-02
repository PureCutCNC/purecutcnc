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
 * An INSIDE edge route's rough ramp runs along its own cut path (issue #990).
 *
 * Outside routes got this in #1084. An inside route kept the short straight
 * ramp across the opening, which cuts a groove through the piece in the middle.
 * A rough ramp now descends on the path its level is about to cut, so nothing
 * is cut beside that slot. A finish ramp keeps its old place off the wall.
 *
 * The measure throughout is the cutter centre against the cut moves of the
 * level each entry feeds. On that centreline the cutter stays in the slot the
 * level cuts anyway; anything beside it is extra material removed.
 *
 * Run with: npx tsx src/engine/toolpaths/edgeInsideRampOnPath.test.ts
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
import { generateEdgeRouteToolpath } from './edge'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import type { ToolpathMove, ToolpathResult } from './types'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('Assertion failed: ' + message)
}

const ON_PATH = 1e-6

// ── Fixtures, in mm with a 6 mm cutter unless a test says otherwise ──

function feature(
  id: string,
  profile: SketchProfile,
  operation: SketchFeature['operation'] = 'subtract',
  depth = 6,
): SketchFeature {
  return {
    id, name: id, kind: 'polygon', folderId: null,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    operation, z_top: depth, z_bottom: 0, visible: true, locked: false,
  }
}

function board(
  features: SketchFeature[],
  extra: Partial<Project> = {},
  units: 'mm' | 'inch' = 'mm',
  diameter = 6,
  thickness = 6,
): Project {
  const base = newProject('inside-ramp', units)
  const size = units === 'mm' ? 200 : 8
  return {
    ...projectWithFeatures({
      ...base,
      stock: { ...base.stock, profile: rectProfile(0, 0, size, size), thickness },
      tools: [{ ...defaultTool(units, 1), id: 't1', name: 't1', type: 'flat_endmill', diameter }],
    }, features),
    ...extra,
  }
}

function insideRough(featureIds: string[], overrides: Partial<Operation> = {}): Operation {
  return {
    id: 'op1', name: 'inside rough', kind: 'edge_route_inside', pass: 'rough', enabled: true,
    showToolpath: true, debugToolpath: false, target: { source: 'features', featureIds },
    toolRef: 't1', stepdown: 2, stepover: 0.4, feed: 800, plungeFeed: 300, rpm: 18000,
    pocketPattern: 'offset', pocketAngle: 0, stockToLeaveRadial: 0, stockToLeaveAxial: 0,
    finishWalls: false, finishFloor: false, carveDepth: 1, maxCarveDepth: 1,
    cutDirection: 'conventional', machiningOrder: 'level_first', edgeStrategy: 'contour',
    entryStrategy: 'ramp', entryRampAngle: 5,
    ...overrides,
  } as Operation
}

const SQUARE = rectProfile(20, 20, 40, 40)

// ── Measurement ──────────────────────────────────────────────────────

function distanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSquared = dx * dx + dy * dy
  const ratio = lengthSquared > 0
    ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared))
    : 0
  return Math.hypot(point.x - a.x - dx * ratio, point.y - a.y - dy * ratio)
}

function samples(move: ToolpathMove, count = 12): { x: number; y: number; z: number }[] {
  return Array.from({ length: count + 1 }, (_, index) => {
    const t = index / count
    return {
      x: move.from.x + (move.to.x - move.from.x) * t,
      y: move.from.y + (move.to.y - move.from.y) * t,
      z: move.from.z + (move.to.z - move.from.z) * t,
    }
  })
}

const flatCut = (move: ToolpathMove): boolean => move.kind === 'cut' && Math.abs(move.from.z - move.to.z) <= 1e-9

interface Entry { moves: ToolpathMove[]; z: number; cut: ToolpathMove }

/** Each run of `lead_in` moves, with the first cut it feeds. */
function entries(moves: ToolpathMove[]): Entry[] {
  const found: Entry[] = []
  for (let index = 0; index < moves.length; index += 1) {
    if (moves[index].kind !== 'lead_in') continue
    let end = index
    while (moves[end]?.kind === 'lead_in') end += 1
    assert(moves[end]?.kind === 'cut', 'an entry feeds a cut')
    found.push({ moves: moves.slice(index, end), z: moves[end].to.z, cut: moves[end] })
    index = end
  }
  return found
}

function entryOffPath(moves: ToolpathMove[]): number {
  let worst = 0
  for (const entry of entries(moves)) {
    const path = moves.filter((move) => flatCut(move) && Math.abs(move.to.z - entry.z) <= 1e-9)
    for (const point of entry.moves.flatMap((move) => samples(move))) {
      worst = Math.max(worst, Math.min(...path.map((move) => distanceToSegment(point, move.from, move.to))))
    }
  }
  return worst
}

const warned = (result: ToolpathResult, code: string): boolean => result.warnings.some((warning) => warning.code === code)

const plungesIntoCut = (moves: ToolpathMove[]): number => moves.filter((move, index) => (
  move.kind === 'plunge' && move.to.z < move.from.z - 1e-9 && moves[index + 1]?.kind === 'cut'
)).length

const levelsCut = (moves: ToolpathMove[]): number[] => (
  [...new Set(moves.filter(flatCut).map((move) => Number(move.to.z.toFixed(6))))].sort((a, b) => b - a)
)

function produced(project: Project, operation: Operation): ToolpathResult {
  const envelope = computeOperationToolpath({ ...project, operations: [operation] }, operation)
  assert(envelope, 'the operation is generated')
  return envelope.result
}

/** Every entry is a ramp on its own level's cut path, both as generated and in the final toolpath. */
function assertRampsOnPath(label: string, project: Project, operation: Operation, entryCount: number): ToolpathResult {
  const raw = generateEdgeRouteToolpath(project, operation)
  const final = produced(project, operation)
  for (const [stage, result] of [['generated', raw], ['final', final]] as const) {
    const found = entries(result.moves)
    assert(found.length === entryCount, `${label} ${stage}: ${entryCount} ramped entries (got ${found.length})`)
    for (const entry of found) {
      assert(entry.moves.some((move) => move.to.z < move.from.z - 1e-9), `${label} ${stage}: the entry descends`)
      const end = entry.moves[entry.moves.length - 1].to
      assert(Math.hypot(end.x - entry.cut.from.x, end.y - entry.cut.from.y) <= 1e-9,
        `${label} ${stage}: the entry ends where its cut starts`)
    }
    const off = entryOffPath(result.moves)
    assert(off <= ON_PATH, `${label} ${stage}: the ramp stays on the cut path (off by ${off})`)
    assert(plungesIntoCut(result.moves) === 0, `${label} ${stage}: nothing plunges into the cut`)
    assert(!warned(result, 'entryStrategyFallback'), `${label} ${stage}: no fallback`)
  }
  return final
}

// ── Openings ─────────────────────────────────────────────────────────

function testSquareAndRoundOpenings(): void {
  for (const [shape, profile] of [['square', SQUARE], ['round', circleProfile(40, 40, 20)]] as const) {
    for (const cutDirection of ['conventional', 'climb'] as const) {
      const result = assertRampsOnPath(
        `${shape} mm ${cutDirection}`, board([feature('a', profile)]), insideRough(['a'], { cutDirection }), 3,
      )
      assert(JSON.stringify(levelsCut(result.moves)) === '[4,2,0]', `${shape}: every level is cut`)
    }
  }
  for (const [shape, profile] of [['square', rectProfile(1, 1, 2, 2)], ['round', circleProfile(2, 2, 1)]] as const) {
    assertRampsOnPath(
      `${shape} inch`,
      board([feature('a', profile, 'subtract', 0.25)], {}, 'inch', 0.25, 0.25),
      insideRough(['a'], { stepdown: 0.1, feed: 60, plungeFeed: 20 }), 3,
    )
  }
}

function testStrokesKeepTheOutsideRules(): void {
  const result = generateEdgeRouteToolpath(board([feature('a', SQUARE)]), insideRough(['a'], { entryRampAngle: 8 }))
  for (const entry of entries(result.moves)) {
    let travel = 0
    let longest = 0
    let last: Point | null = null
    for (const move of entry.moves.filter((candidate) => candidate.to.z < candidate.from.z - 1e-9)) {
      const dx = move.to.x - move.from.x
      const dy = move.to.y - move.from.y
      const length = Math.hypot(dx, dy)
      const angle = Math.atan2(move.from.z - move.to.z, length) * 180 / Math.PI
      assert(Math.abs(angle - 8) < 1e-6, `the ramp keeps the chosen angle (got ${angle})`)
      if (last && last.x * dx + last.y * dy < 0) travel = 0
      travel += length
      longest = Math.max(longest, travel)
      last = { x: dx, y: dy }
    }
    assert(Math.abs(longest - 18) < 1e-6, `a full stroke is three tool diameters (got ${longest})`)
  }
}

function testSeveralOpenings(): void {
  // Listed out of cutting order and of different shapes, so a ramp given the
  // wrong loop's path could not start on it.
  const project = board([
    feature('a', circleProfile(150, 40, 15)),
    feature('b', rectProfile(20, 20, 30, 30)),
    feature('c', rectProfile(80, 100, 50, 25)),
  ])
  for (const machiningOrder of ['level_first', 'feature_first'] as const) {
    assertRampsOnPath(`three openings ${machiningOrder}`, project, insideRough(['a', 'b', 'c'], { machiningOrder }), 9)
  }
}

// ── Tabs ─────────────────────────────────────────────────────────────

/** How far the cutter reaches into the tab anywhere below its top. */
function tabBite(moves: ToolpathMove[], tab: Tab, radius: number): number {
  let worst = 0
  for (const move of moves) {
    for (const point of samples(move, 60)) {
      if (point.z >= tab.z_top - 1e-9) continue
      const distance = Math.hypot(
        Math.max(tab.x - point.x, 0, point.x - tab.x - tab.w),
        Math.max(tab.y - point.y, 0, point.y - tab.y - tab.h),
      )
      worst = Math.max(worst, radius - distance)
    }
  }
  return worst
}

function testTabsStayIntact(): void {
  const open = generateEdgeRouteToolpath(board([feature('a', SQUARE)]), insideRough(['a']))
  const start = open.moves.find(flatCut)!
  const heading = Math.atan2(start.to.y - start.from.y, start.to.x - start.from.x)
  const at = (along: number): Tab => ({
    id: 'tab', name: 'tab', w: 4, h: 4,
    x: start.from.x + Math.cos(heading) * along - 2, y: start.from.y + Math.sin(heading) * along - 2,
    z_top: 3, z_bottom: 0, visible: true, shape: 'rect',
  })
  const operation = insideRough(['a'])
  assert(tabBite(open.moves, at(10), 3) > 2, 'without tabs the cutter runs through this place')

  const near = board([feature('a', SQUARE)], { tabs: [at(10)] })
  const routed = generateEdgeRouteToolpath(near, operation)
  assert(!warned(routed, 'entryStrategyFallback'), 'a tab ahead of the start leaves the other way round the loop')
  assert(entryOffPath(routed.moves) <= ON_PATH, 'and the ramp is still on the path')
  const nearResult = produced(near, operation)
  assert(tabBite(nearResult.moves, at(10), 3) <= 1e-3, 'the tab near the start is intact in the final toolpath')
  assert(nearResult.moves.some((move) => move.to.z === 3), 'and the cut really passes over it')

  // On the start itself there is no clear path below the tab top, so those
  // levels fall back, and the tab pass lifts that plunge onto the tab.
  const on = board([feature('a', SQUARE)], { tabs: [at(0)] })
  const onResult = produced(on, operation)
  assert(warned(onResult, 'entryStrategyFallback'), 'a tab on the start is reported')
  assert(tabBite(onResult.moves, at(0), 3) <= 1e-3, 'the tab on the start is intact too')
}

// ── Paths cut short ──────────────────────────────────────────────────

/** No wall is square to the axes, so a cut end point is not a round number that would sit on the wall anyway. */
const SLANTED = polygonProfile([{ x: 30, y: 21 }, { x: 97, y: 34 }, { x: 88, y: 83 }, { x: 23, y: 67 }])

function testRegionSplitsThePath(): void {
  // The ramp starts on the cut end point, which has to count as on the edge of
  // the allowed area. Many positions, so that is not luck with one of them.
  for (let step = 0; step < 12; step += 1) {
    const x = 45 + step * 1.37
    for (const mode of ['include', 'exclude'] as const) {
      const mask = { ...feature('mask', rectProfile(x, 0, 22, 120), 'region'), regionMaskMode: mode } as SketchFeature
      const project = board([feature('a', SLANTED), mask])
      const result = assertRampsOnPath(`region ${mode} at ${x}`, project, insideRough(['a', 'mask']), 6)
      assert(result.moves.some((move) => flatCut(move) && Math.abs(move.from.x - x) < 1e-3),
        'the region really cuts the path short')
    }
  }
}

function testClampSplitsThePath(): void {
  // Two clamps across opposite walls leave two open pieces at every level.
  const clamp = (id: string, x: number, y: number): Clamp => (
    { id, name: id, type: 'step_clamp', x, y, w: 9, h: 20, height: 10, visible: true }
  )
  const project = board([feature('a', SLANTED)], { clamps: [clamp('c1', 55, 15), clamp('c2', 52, 65)] })
  const result = assertRampsOnPath('clamps', project, insideRough(['a']), 6)
  assert(warned(result, 'clampBlockedCut'), 'the clamps really cut the path short')
}

// ── Rest machining ───────────────────────────────────────────────────

function testRestMachining(): void {
  // The 10 mm cutter cannot enter the 7 mm arm, which the 3 mm Rest pass routes.
  const opening = polygonProfile([
    { x: 20, y: 20 }, { x: 60, y: 20 }, { x: 60, y: 36 }, { x: 100, y: 36 },
    { x: 100, y: 43 }, { x: 60, y: 43 }, { x: 60, y: 60 }, { x: 20, y: 60 },
  ])
  const base = board([feature('a', opening)])
  const tools = [10, 3].map((diameter, index) => ({ ...base.tools[0], id: `t${index + 1}`, name: `t${index + 1}`, diameter }))
  const root = insideRough(['a'], { id: 'root' })
  const rest = insideRough(['a'], { id: 'rest', toolRef: 't2', chainLink: { role: 'rest', rootId: 'root' } })
  const project = { ...base, tools, operations: [root, rest] }
  const result = computeOperationToolpath(project, rest)?.result
  assert(result, 'the Rest pass is generated')
  assert(result.moves.some((move) => flatCut(move) && move.to.x > 95), 'the Rest pass reaches the arm')
  assert(entries(result.moves).length >= 3, 'the Rest pass ramps in')
  assert(entryOffPath(result.moves) <= ON_PATH, 'every Rest ramp stays on its own piece of the path')
}

// ── No room, and what must not change ────────────────────────────────

function testTooSmallToRamp(): void {
  // The path round a 7 mm hole is 4 mm long, under one tool diameter.
  const result = generateEdgeRouteToolpath(board([feature('a', rectProfile(20, 20, 7, 7))]), insideRough(['a']))
  assert(warned(result, 'entryStrategyFallback'), 'a hole too small to ramp is reported')
  assert(entries(result.moves).length === 0 && plungesIntoCut(result.moves) === 3, 'and every level plunges')

  // 8 mm of path is enough: each stroke goes once round the loop.
  assertRampsOnPath('small hole', board([feature('a', rectProfile(20, 20, 8, 8))]), insideRough(['a']), 3)
}

function testTheLeadIsLeftOut(): void {
  const project = board([feature('a', SQUARE)])
  const plain = generateEdgeRouteToolpath(project, insideRough(['a']))
  const led = generateEdgeRouteToolpath(project, insideRough(['a'], { xyLeadStrategy: 'arc' }))
  assert(JSON.stringify(led.moves) === JSON.stringify(plain.moves), 'the lead arc is left out of a rough ramp')
  assert(warned(led, 'xyLeadNoViablePath') && !warned(plain, 'xyLeadNoViablePath'), 'and only then reported')
}

function testFinishAndHelixKeepTheirEntry(): void {
  const project = board([feature('a', SQUARE)])
  const finish = insideRough(['a'], { pass: 'finish', xyLeadStrategy: 'arc' })
  const finished = generateEdgeRouteToolpath(project, finish)
  const descent = finished.moves.filter((move) => move.kind === 'lead_in' && move.to.z < move.from.z - 1e-9)
  const offWall = Math.min(...descent.flatMap((move) => samples(move)).map((point) => Math.min(
    point.x - 23, 57 - point.x, point.y - 23, 57 - point.y,
  )))
  // Its 0.6 mm margin runs along a diagonal here, so 0.42 mm from either wall.
  assert(offWall > 0.4, `a finish ramp stays off the wall path (closest ${offWall})`)
  assert(!warned(finished, 'xyLeadNoViablePath'), 'and keeps its lead')

  // A slot this narrow has no room for a helix, which then falls back to the
  // straight ramp it always had, not to one along the path.
  const slot = board([feature('a', rectProfile(20, 20, 16, 7.5))])
  const helix = generateEdgeRouteToolpath(slot, insideRough(['a'], { entryStrategy: 'helix' }))
  assert(helix.warnings.some(({ code, params }) => code === 'entryStrategyFallback' && params?.fallback === 'ramp'),
    'the helix falls back to a ramp')
  assert(entryOffPath(helix.moves) > 0.05, `and that ramp is not on the path (off by ${entryOffPath(helix.moves)})`)
  const open = generateEdgeRouteToolpath(project, insideRough(['a'], { entryStrategy: 'helix' }))
  assert(entryOffPath(open.moves) > 1, 'a helix still bores beside the path')
}

// ── Exported program ─────────────────────────────────────────────────

function testExportedRamp(): void {
  const project = board([feature('a', rectProfile(1, 1, 2, 2), 'subtract', 0.25)], {}, 'inch', 0.25, 0.25)
  const operation = insideRough(['a'], { stepdown: 0.1, feed: 60, plungeFeed: 20 })
  const definition = BUNDLED_DEFINITIONS.find((machine) => machine.id === 'grbl')
  assert(definition, 'the GRBL definition is bundled')
  const { gcode, warnings } = runPostProcessor({
    project, definition,
    operations: [{ operation, tool: normalizeToolForProject(project.tools[0], project), toolpath: produced(project, operation) }],
    options: { emitToolChanges: false, emitCoolant: false },
  })
  assert(warnings.length === 0, 'the program exports without warnings')
  const parsed = parseGcodeMotion(gcode, 'ij', ';', '')
  assert(parsed.status === 'verified', `the program parses: ${parsed.warnings.join(', ')}`)

  const cuts = parsed.moves.filter((move) => move.kind !== 'rapid')
  const level = cuts.filter((move) => move.from.z === move.to.z)
  const xs = level.flatMap((move) => [move.from.x, move.to.x])
  const ys = level.flatMap((move) => [move.from.y, move.to.y])
  const [left, right, low, high] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  assert(Math.abs(right - left - 1.75) < 1e-3 && Math.abs(high - low - 1.75) < 1e-3, 'the posted square is the cut path')
  const ramp = cuts.filter((move) => move.to.z < move.from.z && Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y) > 0)
  assert(ramp.length >= 3, `the program ramps down (got ${ramp.length} lines)`)
  for (const point of ramp.flatMap((move) => [move.from, move.to])) {
    const offSquare = Math.min(
      Math.abs(point.x - left), Math.abs(point.x - right), Math.abs(point.y - low), Math.abs(point.y - high),
    )
    assert(offSquare < 1e-3, `every posted ramp line is on the cut path (off by ${offSquare})`)
  }
}

testSquareAndRoundOpenings()
testStrokesKeepTheOutsideRules()
testSeveralOpenings()
testTabsStayIntact()
testRegionSplitsThePath()
testClampSplitsThePath()
testRestMachining()
testTooSmallToRamp()
testTheLeadIsLeftOut()
testFinishAndHelixKeepTheirEntry()
testExportedRamp()
console.log('Inside rough ramps follow the cut path (#990): PASSED')
