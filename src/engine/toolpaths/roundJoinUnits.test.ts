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
 * A rounded corner is held to 0.01 mm in inch projects too (issue #1227).
 *
 * A round join is drawn as chords lying inside the true arc, so the cutter body
 * enters the part by the chords' depth. The cap on that depth was a bare 0.01
 * in project units — 0.01 in, not 0.01 mm, in an inch project — and an outside
 * Edge Route finish cut 0.0166 to 0.1269 mm into a rectangle's corners as the
 * tool grew from 1/8 to 1 in. The same job in mm was 0.010 mm for every tool.
 *
 * Run with: npx tsx src/engine/toolpaths/roundJoinUnits.test.ts
 */

import type { Operation, OperationKind, Point, SketchFeature } from '../../types/project'
import { defaultTool, newProject, rectProfile } from '../../types/project'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { projectWithFeatures } from '../../test/projectFixtures'
import { convertLength, type Units } from '../../utils/units'
import { generateEdgeRouteToolpath } from './edge'
import { DEFAULT_CLIPPER_SCALE, roundJoinArcTolerance } from './geometry'
import { generatePocketToolpath } from './pocket'
import type { ToolpathMove } from './types'

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

type Box = { x: number; y: number; w: number; h: number }

/** The solid every case must keep the cutter out of, in inches. */
const PART: Box = { x: 6, y: 6, w: 4, h: 3 }
const POCKET: Box = { x: 0, y: 0, w: 16, h: 15 }
const TOOLS_IN = [0.125, 0.25, 0.5, 1]

function rectFeature(id: string, box: Box, operation: 'add' | 'subtract', units: Units): SketchFeature {
  const size = (value: number): number => convertLength(value, 'inch', units)
  return {
    id,
    name: id,
    kind: 'rect',
    folderId: null,
    sketch: {
      profile: rectProfile(size(box.x), size(box.y), size(box.w), size(box.h)),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation,
    z_top: size(0.25),
    z_bottom: 0,
    visible: true,
    locked: false,
  }
}

function pointToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSq = dx * dx + dy * dy
  const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq)) : 0
  return Math.hypot(point.x - a.x - t * dx, point.y - a.y - t * dy)
}

/** Exact distance from a move to a box it does not cross. */
function moveToBox(move: ToolpathMove, box: Box): number {
  const right = box.x + box.w
  const top = box.y + box.h
  const endToBox = (point: Point): number => Math.hypot(
    Math.max(box.x - point.x, 0, point.x - right),
    Math.max(box.y - point.y, 0, point.y - top),
  )
  const corners = [{ x: box.x, y: box.y }, { x: right, y: box.y }, { x: right, y: top }, { x: box.x, y: top }]
  return Math.min(
    endToBox(move.from),
    endToBox(move.to),
    ...corners.map((corner) => pointToSegment(corner, move.from, move.to)),
  )
}

/** How far the cutter body enters the part, in mm. */
function gougeMm(kind: OperationKind, units: Units, diameterIn: number): number {
  const diameter = convertLength(diameterIn, 'inch', units)
  const tool = { ...defaultTool(units, 1), id: 't1', diameter }
  const part = rectFeature('part', PART, 'add', units)
  const features = kind === 'pocket' ? [rectFeature('pocket', POCKET, 'subtract', units), part] : [part]
  const project = projectWithFeatures({ ...newProject('round join units', units), tools: [tool] }, features)
  const operation: Operation = {
    ...defaultOperationForTarget(project, kind, 'finish', {
      source: 'features',
      featureIds: [kind === 'pocket' ? 'pocket' : 'part'],
    }, 0, { tool, toolRef: tool.id }),
    roundOutsideCorners: true,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: true,
    finishFloor: false,
  }
  const result = kind === 'pocket'
    ? generatePocketToolpath(project, operation)
    : generateEdgeRouteToolpath(project, operation)
  const size = (value: number): number => convertLength(value, 'inch', units)
  const box = { x: size(PART.x), y: size(PART.y), w: size(PART.w), h: size(PART.h) }
  const clearances = result.moves.filter((move) => move.kind !== 'rapid').map((move) => moveToBox(move, box))
  const closest = clearances.reduce((least, value) => Math.min(least, value), Infinity)
  // The pass really follows the part, so the measurement is not vacuous.
  assert(Math.abs(closest - diameter / 2) < diameter * 0.02,
    `${kind} ${units} ${diameterIn} in: the closest cut must run along the part, got ${closest}`)
  return convertLength(diameter / 2 - closest, units, 'mm')
}

// ── The shared rule ────────────────────────────────────────────────────────

const toleranceMm = (deltaMm: number, units: Units): number => convertLength(
  roundJoinArcTolerance(convertLength(deltaMm, 'mm', units) * DEFAULT_CLIPPER_SCALE, units) / DEFAULT_CLIPPER_SCALE,
  units,
  'mm',
)
for (const units of ['mm', 'inch'] as const) {
  assert(Math.abs(toleranceMm(12.7, units) - 0.01) < 1e-9, `a large ${units} offset is capped at 0.01 mm`)
  assert(Math.abs(toleranceMm(-12.7, units) - 0.01) < 1e-9, `a large inward ${units} offset is capped at 0.01 mm`)
  assert(Math.abs(toleranceMm(0.5, units) - 0.005) < 1e-9, `a small ${units} offset keeps the 1% bound`)
  assert(roundJoinArcTolerance(1, units) === 1, `a tiny ${units} offset keeps the one-unit floor`)
}
console.log('  ✓ the cap is 0.01 mm in both unit systems')

// ── The cutter body ────────────────────────────────────────────────────────

for (const kind of ['edge_route_outside', 'pocket'] as const) {
  for (const units of ['mm', 'inch'] as const) {
    // Path vertices land on Clipper's integer grid, one unit of which is
    // 0.00254 mm in an inch project.
    const rounding = convertLength(Math.SQRT2 / DEFAULT_CLIPPER_SCALE, units, 'mm')
    const gouges = TOOLS_IN.map((diameter) => gougeMm(kind, units, diameter))
    gouges.forEach((gouge, index) => assert(gouge <= 0.01 + rounding,
      `${kind}: a ${TOOLS_IN[index]} in cutter entered the part by ${gouge.toFixed(4)} mm in a ${units} project`))
    console.log(`  ✓ ${kind} ${units}: ${gouges.map((gouge) => gouge.toFixed(4)).join(', ')} mm`)
  }
}

console.log('roundJoinUnits: all checks passed')
