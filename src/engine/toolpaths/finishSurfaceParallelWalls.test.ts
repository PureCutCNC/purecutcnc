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
 * The parallel 3D finish stays out of a wall whose edge falls between the
 * height map's cell centres, and its links stay on the surface over a crest
 * (issue #1301).
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceParallelWalls.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { computeOperationToolpath } from './generateOperation'
import { getOperationSafeZ } from './geometry'
import { buildHeightMap, buildScanlineLinkCheck, safeToolTipZAt, smoothToolTipZAt } from './finishSurfaceParallel'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import type { Operation, Project, Tab } from '../../types/project'
import type { NormalizedTool, ToolpathMove } from './types'

const TOOL_DIAMETER = 4
const TOOL_RADIUS = TOOL_DIAMETER / 2

function generate(project: Project, operation: Operation): ToolpathMove[] {
  const op: Operation = { ...operation, pocketPattern: 'parallel', stepover: 0.25, pocketAngle: 0 }
  return generateFinishSurfaceToolpath({ ...project, operations: [op] }, op).moves
}

/** Each cut move sampled every `step`, as (x, y, tip Z). */
function samples(moves: ToolpathMove[], step: number): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = []
  for (const move of moves) {
    if (move.kind !== 'cut') continue
    const length = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    const steps = Math.max(1, Math.ceil(length / step))
    for (let k = 0; k <= steps; k += 1) {
      const t = k / steps
      out.push([
        move.from.x + (move.to.x - move.from.x) * t,
        move.from.y + (move.to.y - move.from.y) * t,
        move.from.z + (move.to.z - move.from.z) * t,
      ])
    }
  }
  return out
}

test('a wall edge between the map\'s cell centres is not cut into', () => {
  // A plateau at Z 6 ending at x = 20.18 above a floor at Z 2. The parallel
  // finish samples its map at a third of the radius, 0.667 mm, so the edge
  // falls between centres; measured as the ball's overlap with the solid in
  // 3D, since a vertical depth beside a wall reads the wall's height.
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
  const overlap = (x: number, tipZ: number): number => {
    const centreZ = tipZ + TOOL_RADIUS
    const dx = Math.max(0, x - edge)
    const dz = Math.max(0, centreZ - 6)
    const toPlateau = dx === 0 && dz === 0 ? -Math.min(edge - x, 6 - centreZ) : Math.hypot(dx, dz)
    return Math.max(TOOL_RADIUS - toPlateau, 2 - tipZ)
  }
  let worst = 0
  let near = 0
  for (const [x, y, z] of samples(generate(project, operation), 0.01)) {
    if (y < TOOL_RADIUS || y > 20 - TOOL_RADIUS || x < TOOL_RADIUS || x > 40 - TOOL_RADIUS) continue
    if (Math.abs(x - edge) < TOOL_RADIUS) near += 1
    worst = Math.max(worst, overlap(x, z))
  }
  assert(near > 0, 'the finish passes beside the wall')
  // Within the cliff refinement's quarter-cell tolerance (0.167 mm here).
  assert(worst <= 0.167, `the ball overlaps the plateau by ${worst.toFixed(4)} mm`)
})

test('a link over a crest is refused even where it sags less than the old cushion', () => {
  // A sphere cap of radius 20 peaking at Z 10: a 4 mm chord across its top
  // sags about 0.1 mm below the surface, inside the half-cell (0.1 mm)
  // cushion the scanline link check used to allow.
  const size = 20
  const cap = (x: number, y: number): number => 10 - 20 + Math.sqrt(Math.max(0, 400 - (x - 10) ** 2 - (y - 10) ** 2))
  const mesh = slopeTestMesh(cap, size, size, 0.25)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: size, minY: 0, maxY: size }, 0.2)
  const tool = { type: 'ball_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool
  const at = (x: number, y: number) => ({ x, y, z: smoothToolTipZAt(x, y, map, tool) })
  const from = at(8, 10)
  const to = at(12, 10)
  const sag = smoothToolTipZAt(10, 10, map, tool) - (from.z + to.z) / 2
  assert(sag > 0.05 && sag < 0.1, `the chord must sag by less than the old cushion (sagged ${sag.toFixed(4)})`)
  const check = buildScanlineLinkCheck(map, tool, null, () => true, null)
  assert.equal(check(from, to), false, 'a straight link through the crest is refused')
  // Under smoothToolTipZAt (#1377), even a 0.4 mm chord on the convex sphere
  // cap sags ~0.00095 mm below the surface (previously masked by safeToolTipZAt's
  // 0.0045 mm cell-edge dip); verify that a chord clearing the crest is allowed.
  assert.equal(check({ ...from, z: 10.01 }, { ...to, z: 10.01 }), true, 'a straight link clearing the crest is allowed')
})

function boxQuads(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Array<Array<[number, number, number]>> {
  return [
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    [[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
    [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]],
    [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]],
    [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
  ]
}

function meshFromQuads(quads: Array<Array<[number, number, number]>>): { positions: Float32Array; index: Uint32Array } {
  const positions: number[] = []
  const index: number[] = []
  for (const quad of quads) {
    const offset = positions.length / 3
    for (const corner of quad) positions.push(...corner)
    index.push(offset, offset + 1, offset + 2, offset, offset + 2, offset + 3)
  }
  return { positions: new Float32Array(positions), index: new Uint32Array(index) }
}

test('parallel straight-link check enforces axialLeave (#1377)', () => {
  const mesh = slopeTestMesh(() => 2, 20, 20, 1)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: 20, minY: 0, maxY: 20 }, 0.4)
  const tool = { type: 'ball_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool
  const axialLeave = 0.5
  const withLeave = buildScanlineLinkCheck(map, tool, null, () => true, null, axialLeave)
  const defaultLeave = buildScanlineLinkCheck(map, tool, null, () => true, null)

  // required = 2.0, required + axialLeave = 2.5
  assert.equal(
    withLeave({ x: 4, y: 10, z: 2.3 }, { x: 8, y: 10, z: 2.3 }),
    false,
    'a chord between required and required + axialLeave is refused',
  )
  assert.equal(
    withLeave({ x: 4, y: 10, z: 2.5 }, { x: 8, y: 10, z: 2.5 }),
    true,
    'a chord at required + axialLeave is allowed',
  )
  assert.equal(
    defaultLeave({ x: 4, y: 10, z: 2.3 }, { x: 8, y: 10, z: 2.3 }),
    true,
    '5-arg callers keep axialLeave = 0 default',
  )
})

test('parallel retracts to safe Z over a ridge when required + axialLeave reaches safeZ (#1377)', () => {
  // End-to-end: a ridge at Z = 10 between scanlines y = 7 and y = 9 with
  // axialLeave = 1.2 and safeZ = 11. At y = 7 and y = 9, required = 9.6 so
  // endpoints sit at Z = 10.8 (< safeZ). At the ridge midpoint y = 8,
  // required + axialLeave = 11.2 >= safeZ so buildLiftedLink returns null, and
  // chordZ (10.8) > required (10.0) would fool a check that omits axialLeave.
  const ridgeMesh = meshFromQuads([
    ...boxQuads(0, 16, 0, 16, 0, 2),
    ...boxQuads(0, 16, 7.8, 8.2, 2, 10),
  ])
  const { project, operation } = surfaceTestProject(ridgeMesh, 2)
  const op: Operation = {
    ...operation,
    pocketPattern: 'parallel',
    stepover: 1.0,
    pocketAngle: 0,
    stockToLeaveAxial: 1.2,
  }
  const proj: Project = {
    ...project,
    meta: { ...project.meta, operationClearanceZ: 1.0 },
    stock: { ...project.stock, thickness: 10 },
    operations: [op],
  }
  const safeZ = getOperationSafeZ(proj)
  const result = generateFinishSurfaceToolpath(proj, op)
  const crossings = result.moves.filter((m) => Math.min(m.from.y, m.to.y) < 7.5 && Math.max(m.from.y, m.to.y) > 8.5)
  assert(crossings.length > 0, 'the parallel pass must transition across the ridge')
  for (const move of crossings) {
    assert.equal(move.kind, 'rapid', `expected rapid at safeZ over ridge, got ${move.kind} at z=${move.from.z}->${move.to.z}`)
    assert.equal(move.from.z, safeZ)
    assert.equal(move.to.z, safeZ)
  }
})

test('parallel straight-link check samples sub-half-cell links at midpoint while length === 0 stays true (#1377)', () => {
  const cellSize = 0.5
  const peakX = 9.75 // cell centre on [0, 20] with cellSize = 0.5
  const mesh = slopeTestMesh((x) => 10 - 2 * Math.abs(x - peakX), 20, 20, 0.25)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: 20, minY: 0, maxY: 20 }, cellSize)
  const tool = { type: 'ball_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool
  const halfLen = 0.2 * cellSize // link length = 0.4 * cellSize <= cellSize / 2
  const from = { x: peakX - halfLen, y: 9.75, z: smoothToolTipZAt(peakX - halfLen, 9.75, map, tool) }
  const to = { x: peakX + halfLen, y: 9.75, z: smoothToolTipZAt(peakX + halfLen, 9.75, map, tool) }
  const midSmooth = smoothToolTipZAt(peakX, 9.75, map, tool)
  assert((from.z + to.z) / 2 < midSmooth, 'chord midpoint must dip below the ridge peak')

  const check = buildScanlineLinkCheck(map, tool, null, () => true, null)
  assert.equal(check(from, to), false, 'a 0.4 * cellSize chord dipping at its midpoint is refused')
  assert.equal(check(from, from), true, 'a zero-length link remains allowed')
  assert.equal(check({ ...from, z: midSmooth }, { ...to, z: midSmooth }), true, 'a 0.4 * cellSize chord at peak Z is allowed')
})

test('parallel straight-link check uses smoothToolTipZAt so cell-edge ripple cannot mask a dip (#1377)', () => {
  const cellSize = 0.4
  const mesh = slopeTestMesh(() => 2, 20, 20, 1)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: 20, minY: 0, maxY: 20 }, cellSize)
  const tool = { type: 'ball_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool
  // y = 10.0 lies on a horizontal cell edge (centres at 9.8 and 10.2).
  // Link (9.6, 10.0) -> (10.4, 10.0) samples x = 9.8, 10.0, 10.2.
  const sampleXs = [9.8, 10.0, 10.2]
  const maxSafe = Math.max(...sampleXs.map((x) => safeToolTipZAt(x, 10.0, map, tool)))
  const minSmooth = Math.min(...sampleXs.map((x) => smoothToolTipZAt(x, 10.0, map, tool)))
  assert(maxSafe < minSmooth, `expected safeToolTipZAt (${maxSafe}) < smoothToolTipZAt (${minSmooth}) along cell edge`)
  const chordZ = (maxSafe + minSmooth) / 2

  const check = buildScanlineLinkCheck(map, tool, null, () => true, null)
  assert.equal(
    check({ x: 9.6, y: 10.0, z: chordZ }, { x: 10.4, y: 10.0, z: chordZ }),
    false,
    'a link between safeToolTipZAt and smoothToolTipZAt along a cell edge is refused',
  )
  assert.equal(
    check({ x: 9.6, y: 10.0, z: 2.0 }, { x: 10.4, y: 10.0, z: 2.0 }),
    true,
    'a link at the true plane height is allowed',
  )
})

test('parallel sloped 3D link across an off-mesh gap honours holding tabs in both direct and full operation pipelines (#1354, #1377)', () => {
  // Two Y-separated unequal-Z pads (z = 1.0 vs z = 1.2) bridged by an off-mesh
  // gap (mapped === -Infinity at y = 5.25). Without a tab, parallel emits a
  // sloped 3D cut link (z = 1.0 -> 1.2) that bypasses applyTabsToEdgeRoute's
  // planar-cut filter. With a tab (z_top = 5) in the gap, minCutZAtPoint must
  // force a retract to safeZ.
  const padsMesh = meshFromQuads([
    ...boxQuads(0, 12, 0, 3.85, 0, 1.0),
    ...boxQuads(0, 12, 6.74, 10.5, 0, 1.2),
  ])
  const { project, operation } = surfaceTestProject(padsMesh, 2)
  const op: Operation = {
    ...operation,
    pocketPattern: 'parallel',
    stepover: 0.75,
    pocketAngle: 0,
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
    moves.filter((m) => Math.min(m.from.y, m.to.y) < 4.5 && Math.max(m.from.y, m.to.y) > 6.0)

  // Anti-vacuity: without the tab, a sloped 3D cut move crosses the gap.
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
  const checkMap = buildHeightMap(padsMesh.positions, padsMesh.index, { minX: 0, maxX: 12, minY: 0, maxY: 10.5 }, 1 / 3)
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
