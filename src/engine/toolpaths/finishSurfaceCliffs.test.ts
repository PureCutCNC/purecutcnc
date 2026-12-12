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
 * 3D finish passes across a cliff (issue #938).
 *
 * A surface-following pass places each vertex on the cutter-location surface,
 * and the straight move between two of them cut across a cliff they straddle:
 * on a guitar top, parallel cut 0.2" and waterline 0.45" into a cavity's edge.
 * A link between passes did the same.
 *
 * - A step, 3 high for x < 20 and 8 beyond: every parallel scanline at 0
 *   degrees crosses it, up and down in turn, and at 90 degrees the links do.
 * - A cone with a cavity cut into its side: a waterline ring on the cone runs
 *   across the cavity, and its projected Z drops in, the guitar top's case.
 * - Two touching models of different heights finished together, the case
 *   issue #934 had to set apart.
 *
 * Constant scallop is not here. Its passes follow the geodesic distance from
 * the domain edge, so they run along a cliff rather than across it, and it
 * measured the same with the refinement and without: about 0.07 mm, a ball
 * beside a wall's top edge at the part boundary, which is height-map
 * resolution and not this issue. It takes the refinement all the same.
 *
 * Every assertion is on the cutter body against the true surface: how far the
 * underside of the flat endmill sits below the surface anywhere under it. The height map locates a wall to within one of its cells,
 * so the footprint is pulled in by a cell and a half before it is measured;
 * the cliff moves cut far past that.
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceCliffs.test.ts
 */

import { serializeImportedMesh } from '../importedMesh'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { checkHeightMapSegment, refineSurfacePathAtCliffs } from './surfacePathCliffs'
import { buildExactCutterSupport } from './exactCutterSupport'
import { buildHeightMap, queryHeightMapTopZ, safeToolTipZAt, smoothToolTipZAt, type HeightMap } from './finishSurfaceParallel'
import { normalizeToolForProject } from './geometry'
import { buildExpandedTabFootprints, tabTopZAtPoint } from './modelProtection'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { projectWithFeatures } from '../../test/projectFixtures'
import { slopeTestMesh, surfaceTestProject } from '../../test/surfaceSlopeFixtures'
import {
  defaultTool,
  newProject,
  rectProfile,
  type Operation,
  type PersistedImportedMesh,
  type Project,
  type SketchFeature,
  type Tab,
  type Tool,
} from '../../types/project'
import type { ToolpathMove, ToolpathPoint } from './types'

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error('Assertion failed: ' + message)
}

const TOOL_DIAMETER = 2
const R = TOOL_DIAMETER / 2
const STEPOVER = 0.25
/** The finish's height-map cell: `min(R / 3, stepover distance / 2)`. */
const CELL = Math.min(R / 3, STEPOVER * TOOL_DIAMETER / 2)
/** How far under the true surface the cutter may sit, for float and facet noise. */
const DEPTH_TOLERANCE = 0.05

type Strategy = 'parallel' | 'waterline'
type Surface = (x: number, y: number) => number

/** A heightfield exists over its 40 x 40 square only; nothing stands past it. */
const within = (surface: Surface): Surface => (x, y) =>
  (x >= 0 && x <= 40 && y >= 0 && y <= 40 ? surface(x, y) : Number.NEGATIVE_INFINITY)
const step = within((x) => (x < 20 ? 3 : 8))
const cone: Surface = (x, y) => 8 - 0.15 * Math.hypot(x - 20, y - 20)
const coneWithCavity = within((x, y) => (x > 22 && x < 30 && y > 14 && y < 26 ? 2 : cone(x, y)))

function finishOperation(project: Project, strategy: Strategy, ids: string[], pocketAngle: number): Operation {
  return {
    ...defaultOperationForTarget(project, 'finish_surface', 'finish', { source: 'features', featureIds: ids }, 0),
    stepdown: 1,
    stepover: STEPOVER,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    pocketPattern: strategy,
    pocketAngle,
  }
}

function finishHeightfield(surface: Surface, strategy: Strategy, pocketAngle = 0): ToolpathMove[] {
  const { project } = surfaceTestProject(slopeTestMesh(surface, 40, 40, 0.25), TOOL_DIAMETER)
  project.tools[0] = { ...project.tools[0], type: 'flat_endmill' }
  const operation = finishOperation(project, strategy, [project.features[0].id], pocketAngle)
  return generateFinishSurfaceToolpath({ ...project, operations: [operation] }, operation).moves
}

// ── Two touching models ──────────────────────────────────────────────

interface Box { x0: number; y0: number; x1: number; y1: number; bottom: number; top: number }

const LOW: Box = { x0: 0, y0: 0, x1: 20, y1: 10, bottom: 0, top: 3 }
const TALL: Box = { x0: 0, y0: 10, x1: 20, y1: 14, bottom: 2, top: 8 }

function boxMesh({ x0, y0, x1, y1, bottom, top }: Box): PersistedImportedMesh {
  return serializeImportedMesh({
    positions: new Float32Array([
      x0, y0, bottom, x1, y0, bottom, x1, y1, bottom, x0, y1, bottom,
      x0, y0, top, x1, y0, top, x1, y1, top, x0, y1, top,
    ]),
    index: new Uint32Array([0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3, 7, 4, 3, 4, 0]),
    bounds: { minX: x0, maxX: x1, minY: y0, maxY: y1, minZ: bottom, maxZ: top },
  }, 'stl')
}

function boxModel(id: string, box: Box): SketchFeature {
  return {
    id, name: id, kind: 'stl', folderId: null,
    stl: {
      format: 'stl', meshAssetId: `mesh-${id}`, scale: 1, axisSwap: 'none',
      silhouettePaths: [[{ x: box.x0, y: box.y0 }, { x: box.x1, y: box.y0 }, { x: box.x1, y: box.y1 }, { x: box.x0, y: box.y1 }]],
    },
    sketch: {
      profile: rectProfile(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0),
      origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [],
    },
    operation: 'model', z_top: box.top, z_bottom: box.bottom, visible: true, locked: false,
  }
}

function finishPair(strategy: Strategy): ToolpathMove[] {
  const tool: Tool = {
    ...defaultTool('mm', 1), id: 't1', name: 't1', type: 'flat_endmill',
    diameter: TOOL_DIAMETER, defaultStepdown: 1, defaultStepover: STEPOVER, maxCutDepth: 20,
  }
  const project = projectWithFeatures({
    ...newProject('finish-cliffs-pair', 'mm'),
    tools: [tool],
    modelAssets: { 'mesh-low': boxMesh(LOW), 'mesh-tall': boxMesh(TALL) },
  }, [boxModel('low', LOW), boxModel('tall', TALL)])
  project.stock.thickness = 10
  const operation = finishOperation(project, strategy, ['low', 'tall'], 0)
  return generateFinishSurfaceToolpath({ ...project, operations: [operation] }, operation).moves
}

const pairSurface: Surface = (x, y) => [LOW, TALL]
  .filter((box) => x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1)
  .reduce((top, box) => Math.max(top, box.top), Number.NEGATIVE_INFINITY)

// ── The measure ──────────────────────────────────────────────────────

/** How far the cutter body sits below `surface` anywhere under its footprint. */
function deepestCut(moves: ToolpathMove[], surface: Surface): { depth: number; where: string } {
  const footprint = R - CELL * 1.5
  const probes: Array<[number, number]> = [[0, 0]]
  for (const radius of [footprint / 2, footprint]) {
    for (let k = 0; k < 24; k += 1) probes.push([radius * Math.cos(k * Math.PI / 12), radius * Math.sin(k * Math.PI / 12)])
  }
  let worst = { depth: 0, where: 'nowhere' }
  for (const move of moves) {
    if (move.kind === 'rapid') continue
    const steps = Math.max(1, Math.ceil(Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y) / 0.05))
    for (let s = 0; s <= steps; s += 1) {
      const x = move.from.x + (move.to.x - move.from.x) * s / steps
      const y = move.from.y + (move.to.y - move.from.y) * s / steps
      const z = move.from.z + (move.to.z - move.from.z) * s / steps
      for (const [dx, dy] of probes) {
        const ground = surface(x + dx, y + dy)
        if (!Number.isFinite(ground)) continue
        if (ground - z > worst.depth) {
          worst = { depth: ground - z, where: `(${x.toFixed(2)}, ${y.toFixed(2)}, z ${z.toFixed(2)})` }
        }
      }
    }
  }
  return worst
}

function check(label: string, moves: ToolpathMove[], surface: Surface): void {
  assert(moves.some((move) => move.kind === 'cut'), `${label}: no cut emitted`)
  const cut = deepestCut(moves, surface)
  assert(cut.depth <= DEPTH_TOLERANCE, `${label}: the cutter went ${cut.depth.toFixed(3)} mm under the surface at ${cut.where}`)
  console.log(`  ✓ ${label}: never under the surface (deepest ${cut.depth.toFixed(4)} mm)`)
}

// ── The cases ────────────────────────────────────────────────────────

for (const pocketAngle of [0, 90]) {
  check(`parallel at ${pocketAngle} degrees over a step`, finishHeightfield(step, 'parallel', pocketAngle), step)
}
check('waterline over a step', finishHeightfield(step, 'waterline'), step)

check('waterline on a cone with a cavity in its side', finishHeightfield(coneWithCavity, 'waterline'), coneWithCavity)
check('parallel on a cone with a cavity in its side', finishHeightfield(coneWithCavity, 'parallel'), coneWithCavity)

for (const strategy of ['parallel', 'waterline'] as const) {
  check(`${strategy} on two touching models`, finishPair(strategy), pairSurface)
}

// ── Equal-Z level chords longer than a cell (issue #1375) ────────────

function maxDipBelowRequired(
  points: ToolpathPoint[],
  requiredZ: (x: number, y: number) => number,
  closed: boolean,
  probeSpacing = 0.02,
): { dip: number; where: string } {
  let worst = { dip: 0, where: 'nowhere' }
  const count = closed ? points.length : points.length - 1
  for (let i = 0; i < count; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    const steps = Math.max(1, Math.ceil(len / probeSpacing))
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps
      const x = a.x + (b.x - a.x) * t
      const y = a.y + (b.y - a.y) * t
      const z = a.z + (b.z - a.z) * t
      const req = requiredZ(x, y)
      if (Number.isFinite(req) && req - z > worst.dip) {
        worst = { dip: req - z, where: `(${x.toFixed(3)}, ${y.toFixed(3)}, z ${z.toFixed(3)}, req ${req.toFixed(3)})` }
      }
    }
  }
  return worst
}

// 1. Direct open level-chord obstacle
{
  const cellSize = 0.25
  const input: ToolpathPoint[] = [{ x: 0, y: 0, z: 3 }, { x: 20, y: 0, z: 3 }]
  const requiredZ = (x: number): number => (x >= 8 && x <= 12 ? 8 : 3)
  const refined = refineSurfacePathAtCliffs(input, requiredZ, cellSize, false)
  assert(refined.length > 2, 'open level chord over obstacle was not subdivided')
  assert(
    refined.some((p) => p.x >= 8 && p.x <= 12 && Math.abs(p.z - 8) <= 1e-9),
    'open level chord did not lift onto z = 8 plateau',
  )
  const { dip, where } = maxDipBelowRequired(refined, requiredZ, false, 0.02)
  assert(dip <= cellSize / 4, `open level chord dipped ${dip.toFixed(4)} mm below requiredZ at ${where}`)
  console.log(`  ✓ direct open level-chord obstacle: lifted to z = 8 (worst dip ${dip.toFixed(4)} mm, ${refined.length} pts)`)
}

// 2. Direct closed-ring seam-edge obstacle
{
  const cellSize = 0.25
  const ring: ToolpathPoint[] = [
    { x: 0, y: 0, z: 3 },
    { x: 10, y: 10, z: 3 },
    { x: 20, y: 0, z: 3 },
  ]
  const requiredZ = (x: number, y: number): number => (Math.abs(y) < 1 && x >= 8 && x <= 12 ? 8 : 3)
  const refined = refineSurfacePathAtCliffs(ring, requiredZ, cellSize, true)
  assert(refined.length > ring.length, 'closed-ring seam edge over obstacle was not subdivided')
  const first = refined[0]
  const last = refined[refined.length - 1]
  assert(
    Math.hypot(last.x - first.x, last.y - first.y) > 1e-6,
    'closed-ring refinement left a duplicate closing vertex (out.pop() broken)',
  )
  assert(
    refined.some((p) => Math.abs(p.y) < 1e-6 && p.x >= 8 && p.x <= 12 && Math.abs(p.z - 8) <= 1e-9),
    'closed-ring closing edge did not lift onto z = 8 plateau',
  )
  const { dip, where } = maxDipBelowRequired(refined, requiredZ, true, 0.02)
  assert(dip <= cellSize / 4, `closed-ring seam edge dipped ${dip.toFixed(4)} mm below requiredZ at ${where}`)
  console.log(`  ✓ direct closed-ring seam-edge obstacle: lifted cleanly, no duplicate close (worst dip ${dip.toFixed(4)} mm, ${refined.length} pts)`)
}

// 3. Flat-floor zero-bloat & 1-cell ULP fast-skip
{
  const flatChord: ToolpathPoint[] = [{ x: 0, y: 0, z: 3 }, { x: 20, y: 0, z: 3 }]
  const flatResult = refineSurfacePathAtCliffs(flatChord, () => 3, 0.25, false)
  assert(flatResult === flatChord && flatResult.length === 2, 'flat floor mutated or bloated an unchanged level chord')

  const ulpCell = 1 / 3
  const oneCellUlp: ToolpathPoint[] = [
    { x: 0, y: 0, z: 3 },
    { x: ulpCell + 1e-13, y: 0, z: 3 },
  ]
  let probes = 0
  const ulpResult = refineSurfacePathAtCliffs(oneCellUlp, () => {
    probes += 1
    return 8
  }, ulpCell, false)
  assert(probes === 0, `1-cell ULP-overshot level segment invoked requiredZ ${probes} times (expected 0)`)
  assert(ulpResult === oneCellUlp, '1-cell ULP-overshot level segment did not return the input array')
  console.log('  ✓ flat-floor zero-bloat & 1-cell ULP fast-skip: exact reference preserved, 0 probes')
}

// 4. End-to-end Waterline split-cavity ridge
{
  const coneWithSplitCavity = within((x, y) => {
    if (x > 22 && x < 30 && ((y > 13 && y < 18.5) || (y > 21.5 && y < 27))) return 2
    if (x > 22 && x < 30 && y >= 18.5 && y <= 21.5) return Math.min(6, cone(x, y))
    return cone(x, y)
  })
  check('waterline on a cone with a split cavity and central ridge', finishHeightfield(coneWithSplitCavity, 'waterline'), coneWithSplitCavity)

  // Flat-sided pyramid: its projected cap rings simplify into a single 11.46 mm
  // equal-Z chord at z = 2 spanning both cavities across the z = 6 central ridge
  // (4.000 mm gouge without the #1375 fix).
  const pyramid: Surface = (x, y) => 8 - 0.15 * Math.max(Math.abs(x - 20), Math.abs(y - 20))
  const pyramidWithSplitCavity = within((x, y) => {
    if (x > 22 && x < 30 && ((y > 13 && y < 18.5) || (y > 21.5 && y < 27))) return 2
    if (x > 22 && x < 30 && y >= 18.5 && y <= 21.5) return Math.min(6, pyramid(x, y))
    return pyramid(x, y)
  })
  check('waterline on a pyramid with a split cavity and central ridge', finishHeightfield(pyramidWithSplitCavity, 'waterline'), pyramidWithSplitCavity)
}

// 5a. End-to-end Parallel 60° V-bit equal-Z straddle over a symmetric sharp ridge
{
  const vDiam = 4
  const vRadius = vDiam / 2
  const vStepover = 0.25
  const vCell = Math.min(vRadius / 3, vStepover * vDiam / 2) // 0.5 mm; topSurfaceSampleDistance = 1.0 mm = 2 * vCell
  // Scan samples land on integer x (..., 19, 20, ...); peak at x = 19.5 sits
  // symmetrically halfway between them so adjacent scan points share the exact same Z.
  const sharpRidge = within((x) => Math.max(3, 8 - Math.abs(x - 19.5) * 20))
  const { project } = surfaceTestProject(slopeTestMesh(sharpRidge, 40, 40, 0.25), vDiam)
  project.tools[0] = { ...project.tools[0], type: 'v_bit', vBitAngle: 60 }
  const operation: Operation = {
    ...defaultOperationForTarget(project, 'finish_surface', 'finish', { source: 'features', featureIds: [project.features[0].id] }, 0),
    stepdown: 1,
    stepover: vStepover,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    pocketPattern: 'parallel',
    pocketAngle: 0,
  }
  const moves = generateFinishSurfaceToolpath({ ...project, operations: [operation] }, operation).moves
  assert(moves.some((m) => m.kind === 'cut'), '60° V-bit parallel over symmetric ridge: no cut emitted')
  const cotHalfAngle = 1 / Math.tan(30 * Math.PI / 180)
  let worst = { depth: 0, where: 'nowhere' }
  for (const move of moves) {
    if (move.kind !== 'cut') continue
    const len = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    const steps = Math.max(1, Math.ceil(len / 0.05))
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps
      const x = move.from.x + (move.to.x - move.from.x) * t
      const y = move.from.y + (move.to.y - move.from.y) * t
      const z = move.from.z + (move.to.z - move.from.z) * t
      const ground = sharpRidge(x, y)
      if (Number.isFinite(ground) && ground - z > worst.depth) {
        worst = { depth: ground - z, where: `(${x.toFixed(2)}, ${y.toFixed(2)}, z ${z.toFixed(2)})` }
      }
      const dx = Math.abs(x - 19.5)
      if (dx <= vRadius - vCell) {
        const dip = 8 - (z + dx * cotHalfAngle)
        if (dip > worst.depth) {
          worst = { depth: dip, where: `cone@19.5 from (${x.toFixed(2)}, ${y.toFixed(2)}, z ${z.toFixed(2)})` }
        }
      }
    }
  }
  assert(
    worst.depth <= DEPTH_TOLERANCE,
    `parallel 60° V-bit over symmetric ridge gouged ${worst.depth.toFixed(3)} mm at ${worst.where}`,
  )
  console.log(`  ✓ parallel 60° V-bit over symmetric sharp ridge: never under the surface (deepest ${worst.depth.toFixed(4)} mm)`)
}

// 5b. End-to-end angled Parallel clipping an expanded holding-tab corner over a ~1.49 * cellSize equal-Z chord
{
  const flatFloor = within(() => 3)
  const { project } = surfaceTestProject(slopeTestMesh(flatFloor, 40, 40, 1), TOOL_DIAMETER)
  project.tools[0] = { ...project.tools[0], type: 'flat_endmill' }
  const tab: Tab = {
    id: 'tab-corner',
    name: 'Tab',
    x: 18,
    y: 18,
    w: 4,
    h: 4,
    z_top: 7,
    z_bottom: 0,
    visible: true,
  }
  const withTab: Project = { ...project, tabs: [tab] }
  // stepover = 0.35 gives cellSize = R / 3 = 1/3 and topSurfaceSampleDistance = 0.5 = 1.5 * cellSize
  // (actual angled scanline chords ~1.49 * cellSize).
  const operation: Operation = {
    ...defaultOperationForTarget(withTab, 'finish_surface', 'finish', { source: 'features', featureIds: [withTab.features[0].id] }, 0),
    stepdown: 1,
    stepover: 0.35,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    pocketPattern: 'parallel',
    pocketAngle: 45,
  }
  const moves = generateFinishSurfaceToolpath({ ...withTab, operations: [operation] }, operation).moves
  check('angled parallel over flat floor with holding tab', moves, flatFloor)

  const footprints = buildExpandedTabFootprints(withTab, R)
  let checkedInsideTab = 0
  for (const move of moves) {
    if (move.kind !== 'cut' || move.source === 'lifted-link') continue
    const mid = {
      x: (move.from.x + move.to.x) / 2,
      y: (move.from.y + move.to.y) / 2,
      z: (move.from.z + move.to.z) / 2,
    }
    for (const sample of [move.from, mid, move.to]) {
      if (tabTopZAtPoint(footprints, sample) !== null) {
        checkedInsideTab += 1
        assert(
          sample.z >= tab.z_top - 1e-6,
          `angled parallel cut inside expanded tab footprint at (${sample.x.toFixed(3)}, ${sample.y.toFixed(3)}, z ${sample.z.toFixed(3)}) below ${tab.z_top}`,
        )
      }
    }
  }
  assert(checkedInsideTab > 0, 'angled parallel tab-corner test had no cut samples inside the expanded tab footprint')
  console.log(`  ✓ angled parallel holding-tab corner: 0 cuts below z = ${tab.z_top} across ${checkedInsideTab} tab-footprint samples`)
}

// 6. Direct checkHeightMapSegment parity & flat-floor fast-skip
{
  const cellSize = 0.25
  const width = 80
  const height = 40
  const flatData = new Float32Array(width * height).fill(3)
  const flatMap: HeightMap = { data: flatData, width, height, originX: 0, originY: 0, cellSize }
  const ridgeData = new Float32Array(flatData)
  for (let r = 10; r < 30; r += 1) {
    for (let c = 36; c < 44; c += 1) ridgeData[r * width + c] = 8
  }
  const ridgeMap: HeightMap = { data: ridgeData, width, height, originX: 0, originY: 0, cellSize }
  const chord: ToolpathPoint[] = [{ x: 2, y: 5, z: 3 }, { x: 18, y: 5, z: 3 }]

  const unitProject = newProject('cliff-oracle-parity', 'mm')
  for (const spec of [
    { label: 'ball_endmill', type: 'ball_endmill' as const, vBitAngle: undefined },
    { label: 'flat_endmill', type: 'flat_endmill' as const, vBitAngle: undefined },
    { label: 'v_bit 60°', type: 'v_bit' as const, vBitAngle: 60 },
    { label: 'v_bit 90°', type: 'v_bit' as const, vBitAngle: 90 },
  ]) {
    const tool = normalizeToolForProject(
      { ...defaultTool('mm'), type: spec.type, diameter: 2, ...(spec.vBitAngle ? { vBitAngle: spec.vBitAngle } : {}) },
      unitProject,
    )
    let flatProbes = 0
    const flatRefined = refineSurfacePathAtCliffs(
      chord,
      () => {
        flatProbes += 1
        return 3
      },
      cellSize,
      false,
      (a, b, tol, spacing) => checkHeightMapSegment(flatMap, a, b, tool, tol, spacing, 0, false, true),
    )
    assert(flatProbes === 0 && flatRefined === chord, `flat ${spec.label} invoked fallback probe ${flatProbes} times`)

    const req = (x: number, y: number): number => safeToolTipZAt(x, y, ridgeMap, tool)
    const baselineRefined = refineSurfacePathAtCliffs(chord, req, cellSize, false)
    const accelRefined = refineSurfacePathAtCliffs(
      chord,
      req,
      cellSize,
      false,
      (a, b, tol, spacing) => checkHeightMapSegment(ridgeMap, a, b, tool, tol, spacing, 0, false, true),
    )
    assert(
      accelRefined.length === baselineRefined.length && accelRefined.length > 2,
      `${spec.label} checkHeightMapSegment point count mismatch: ${accelRefined.length} vs ${baselineRefined.length}`,
    )
    for (let i = 0; i < baselineRefined.length; i += 1) {
      assert(
        accelRefined[i].x === baselineRefined[i].x
        && accelRefined[i].y === baselineRefined[i].y
        && accelRefined[i].z === baselineRefined[i].z,
        `${spec.label} checkHeightMapSegment vertex ${i} diverged from unaccelerated baseline`,
      )
    }
  }
  console.log('  ✓ checkHeightMapSegment parity: 0 probes on flat floor, bit-exact lift on ball, flat, and V-bit ridge')
}

// 7. V-bit local-slope cone-dominance bound: 0-probe skip on gentle sloped relief + differential parity over ridge/cliff
{
  const unitProject = newProject('vbit-slope-parity', 'mm')
  const gentleSlope = (x: number, y: number): number => 10 + 6 * Math.exp(-(((x - 20) / 14) ** 2 + ((y - 20) / 14) ** 2))
  const gentleMesh = slopeTestMesh(gentleSlope, 40, 40, 0.8)
  const gentleMap = buildHeightMap(gentleMesh.positions, gentleMesh.index, { minX: 0, maxX: 40, minY: 0, maxY: 40 }, 0.4)
  const v60 = normalizeToolForProject({ ...defaultTool('mm'), type: 'v_bit', diameter: 4, vBitAngle: 60 }, unitProject)
  const v90 = normalizeToolForProject({ ...defaultTool('mm'), type: 'v_bit', diameter: 4, vBitAngle: 90 }, unitProject)
  const smoothPts: ToolpathPoint[] = []
  for (let x = 8; x <= 32; x += 0.8) {
    const z = Math.max(queryHeightMapTopZ(gentleMap, x, 20) ?? Number.NEGATIVE_INFINITY, smoothToolTipZAt(x, 20, gentleMap, v60))
    smoothPts.push({ x, y: 20, z })
  }
  let smoothProbes = 0
  const smoothOut = refineSurfacePathAtCliffs(
    smoothPts,
    (x, y) => {
      smoothProbes += 1
      return Math.max(queryHeightMapTopZ(gentleMap, x, y) ?? Number.NEGATIVE_INFINITY, smoothToolTipZAt(x, y, gentleMap, v60))
    },
    gentleMap.cellSize,
    false,
    (a, b, tol, sp) => checkHeightMapSegment(gentleMap, a, b, v60, tol, sp, 0, true, false),
  )
  assert(smoothProbes === 0 && smoothOut === smoothPts, `60° V-bit gentle slope invoked ${smoothProbes} probes`)

  const mixed = (x: number, y: number): number => {
    const base = 10 + 10 * Math.exp(-(((x - 24) / 18) ** 2 + ((y - 24) / 18) ** 2))
    const ridge = Math.abs(x - 24) < 2 && Math.abs(y - 24) < 10 ? 7 * (1 - Math.abs(x - 24) / 2) : 0
    const step = x > 34 && y > 16 && y < 32 ? 6 : 0
    return base + ridge + step
  }
  const mixedMesh = slopeTestMesh(mixed, 48, 48, 0.8)
  const mixedMap = buildHeightMap(mixedMesh.positions, mixedMesh.index, { minX: 0, maxX: 48, minY: 0, maxY: 48 }, 0.4)
  for (const tool of [v60, v90]) {
    const support = buildExactCutterSupport(mixedMesh, mixedMap, tool)
    for (const includeSmooth of [false, true]) {
      const req = (x: number, y: number): number => {
        if (includeSmooth) {
          const mapped = smoothToolTipZAt(x, y, mixedMap, tool)
          const tip = support ? support.tipZAt(x, y, mapped) : mapped
          return Math.max(queryHeightMapTopZ(mixedMap, x, y) ?? Number.NEGATIVE_INFINITY, tip)
        }
        const mapped = safeToolTipZAt(x, y, mixedMap, tool)
        return support ? support.tipZAt(x, y, mapped) : mapped
      }
      for (const row of [12, 24, 36]) {
        const pts: ToolpathPoint[] = []
        for (let x = 4; x <= 44; x += 0.8) pts.push({ x, y: row, z: req(x, row) })
        const base = refineSurfacePathAtCliffs(pts, req, mixedMap.cellSize, false)
        const accel = refineSurfacePathAtCliffs(
          pts, req, mixedMap.cellSize, false,
          (a, b, tol, sp) => checkHeightMapSegment(mixedMap, a, b, tool, tol, sp, 0, includeSmooth, !includeSmooth, support),
        )
        assert(
          accel.length === base.length && base.every((p, i) => p.x === accel[i].x && p.y === accel[i].y && Math.abs(p.z - accel[i].z) <= 1e-12),
          `V-bit ${tool.vBitAngle}° (smooth=${includeSmooth}, y=${row}) diverged from baseline (${accel.length} vs ${base.length})`,
        )
      }
    }
  }
  console.log('  ✓ V-bit cone-dominance bound: 0 probes on gentle Parallel slope, exact parity across 60°/90° ridge + cliff')
}

// 8. Waterline mesh-safety pruning with intersecting add + adaptive bands, plus allowEndpointBoost=false
{
  // When endpoints are NOT guaranteed >= safeToolTipZAt (e.g. near-mesh-boundary
  // Waterline vertices), allowEndpointBoost=false must not skip a ball chord that
  // dips below an elevated cell.
  const unitProject = newProject('allow-endpoint-boost', 'mm')
  const ball = normalizeToolForProject({ ...defaultTool('mm'), type: 'ball_endmill', diameter: 4 }, unitProject)
  const flatStep: HeightMap = {
    originX: 0, originY: 0, cellSize: 0.25, width: 40, height: 40,
    data: new Float32Array(40 * 40).fill(5),
  }
  const a: ToolpathPoint = { x: 4, y: 5, z: 4.5 }
  const b: ToolpathPoint = { x: 5, y: 5, z: 4.5 }
  assert(
    checkHeightMapSegment(flatStep, a, b, ball, 0.1, 0.125, 0, false, false, null, undefined, false) === 'fallback',
    'allowEndpointBoost=false must not falsely clear a ball chord sitting below the heightmap',
  )

  const { project: baseProject } = surfaceTestProject(slopeTestMesh(coneWithCavity, 40, 40, 0.25), TOOL_DIAMETER)
  const addFeature: SketchFeature = {
    id: 'intersecting-add',
    name: 'Intersecting Add',
    kind: 'rect',
    folderId: null,
    sketch: {
      profile: rectProfile(2, 2, 10, 10),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: 'add',
    z_top: 10,
    z_bottom: 0,
    visible: true,
    locked: false,
  }
  const project = projectWithFeatures(baseProject, [...baseProject.features, addFeature])
  project.tools[0] = { ...project.tools[0], type: 'ball_endmill' }
  const operation: Operation = {
    ...finishOperation(project, 'waterline', [project.features[0].id], 0),
    waterlineAdaptiveRefinement: true,
    waterlineMicroStepover: 0.5,
  }
  const moves = generateFinishSurfaceToolpath({ ...project, operations: [operation] }, operation).moves
  const hasProjectedBand = moves.some((m) => m.kind === 'cut' && m.source === 'projectedBand')
  assert(hasProjectedBand, 'intersecting-add adaptive Waterline should emit projectedBand moves')
  // Check ball cutter tip stays above coneWithCavity across both coarse and projectedBand moves.
  let worstUnder = 0
  for (const m of moves) {
    if (m.kind !== 'cut') continue
    const steps = Math.max(1, Math.ceil(Math.hypot(m.to.x - m.from.x, m.to.y - m.from.y) / 0.1))
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps
      const x = m.from.x + (m.to.x - m.from.x) * t
      const y = m.from.y + (m.to.y - m.from.y) * t
      const z = m.from.z + (m.to.z - m.from.z) * t
      const ground = coneWithCavity(x, y)
      if (Number.isFinite(ground) && ground - z > worstUnder) worstUnder = ground - z
    }
  }
  assert(
    worstUnder <= DEPTH_TOLERANCE,
    `intersecting-add Waterline ball tip went ${worstUnder.toFixed(4)} mm below surface`,
  )
  console.log(`  ✓ Waterline intersecting-add mesh-safety pruning: projectedBand + coarse safe (worst under ${worstUnder.toFixed(4)} mm)`)
}
