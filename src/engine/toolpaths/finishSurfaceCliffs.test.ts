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
import { taperedBallGeometry } from '../../taperedBallGeometry'
import { buildExactCutterSupport } from './exactCutterSupport'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { buildHeightMap, queryHeightMapTopZ, smoothToolTipZAt } from './finishSurfaceParallel'
import { buildHeightMapCliffOracle, fastSafeToolTipZAt, refineSurfacePathAtCliffs } from './surfacePathCliffs'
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
import type { NormalizedTool, ToolpathMove, ToolpathPoint } from './types'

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

// 6a. Differential parity of buildHeightMapCliffOracle + ExactCutterSupport.canExceedOnSegment
{
  const domeMesh = slopeTestMesh((x, y) => {
    const r = Math.hypot(x - 20, y - 20)
    if (r >= 16) return 2
    if (Math.abs(x - 26) < 0.6 && Math.abs(y - 20) < 4) return 7.5
    return 2 + 4 * Math.cos((r / 16) * (Math.PI / 2))
  }, 40, 40, 0.25)
  const hm = buildHeightMap(domeMesh.positions, domeMesh.index, { minX: 0, maxX: 40, minY: 0, maxY: 40 }, 0.25)
  const tools: NormalizedTool[] = [
    { type: 'ball_endmill', diameter: 4, radius: 2, vBitAngle: null } as NormalizedTool,
    { type: 'flat_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool,
    { type: 'v_bit', diameter: 3, radius: 1.5, vBitAngle: 60 } as NormalizedTool,
  ]

  let totalPlainProbes = 0
  let totalOracleProbes = 0
  let waterlinePlainProbes = 0
  let waterlineOracleProbes = 0
  for (const tool of tools) {
    const support = buildExactCutterSupport(domeMesh, hm, tool)
    if (support) {
      assert(typeof support.canExceedOnSegment === 'function', 'ExactCutterSupport missing canExceedOnSegment')
      assert(
        !support.canExceedOnSegment(1, 1, 5, 1, 2.5),
        `${tool.type}: canExceedOnSegment should reject flat corner far from cliff/ridge`,
      )
      assert(
        support.canExceedOnSegment(24, 20, 28, 20, 6.0),
        `${tool.type}: canExceedOnSegment should detect tall ridge segment`,
      )
    }

    const basePointZ = (x: number, y: number): number => {
      const mapped = smoothToolTipZAt(x, y, hm, tool)
      const tip = support && Number.isFinite(mapped) ? support.tipZAt(x, y, mapped) : mapped
      return Math.max(queryHeightMapTopZ(hm, x, y) ?? Number.NEGATIVE_INFINITY, tip)
    }
    const oracle = buildHeightMapCliffOracle({
      heightMap: hm,
      tool,
      axialLeave: 0,
      smooth: true,
      includeRawTopZ: true,
      support,
      endpointsDominateTipZ: true,
    })

    const waterlinePointZ = (x: number, y: number): number => {
      const mapped = fastSafeToolTipZAt(x, y, hm, tool)
      const tip = support && Number.isFinite(mapped) ? support.tipZAt(x, y, mapped) : mapped
      return Number.isFinite(tip) ? Math.max(2, tip) : 4
    }
    const waterlineOracle = buildHeightMapCliffOracle({
      heightMap: hm,
      tool,
      axialLeave: 0,
      smooth: false,
      includeRawTopZ: false,
      support,
      requireFiniteContactAlongChord: true,
      constantFloorMax: 2,
      endpointsDominateTipZ: true,
    })

    // Build open scanlines and a closed ring crossing flat floor, dome flank, and the narrow z = 7.5 ridge.
    const paths: Array<{ points: ToolpathPoint[]; wlPoints: ToolpathPoint[]; closed: boolean }> = []
    for (const y of [2, 10, 18, 20, 22, 34]) {
      const pts: ToolpathPoint[] = []
      const wlPts: ToolpathPoint[] = []
      for (let x = 2; x <= 38; x += 1.5) {
        pts.push({ x, y, z: basePointZ(x, y) })
        wlPts.push({ x, y, z: waterlinePointZ(x, y) })
      }
      paths.push({ points: pts, wlPoints: wlPts, closed: false })
    }
    const ringCoords: Array<[number, number]> = [[3, 3], [37, 3], [26, 14], [26, 26], [3, 37]]
    paths.push({
      points: ringCoords.map(([x, y]) => ({ x, y, z: basePointZ(x, y) })),
      wlPoints: ringCoords.map(([x, y]) => ({ x, y, z: waterlinePointZ(x, y) })),
      closed: true,
    })

    for (const { points, wlPoints, closed } of paths) {
      const plain = refineSurfacePathAtCliffs(
        points,
        (x, y) => {
          totalPlainProbes += 1
          return basePointZ(x, y)
        },
        hm.cellSize,
        closed,
      )
      const fast = refineSurfacePathAtCliffs(
        points,
        (x, y) => {
          totalOracleProbes += 1
          return basePointZ(x, y)
        },
        hm.cellSize,
        closed,
        oracle,
      )
      assert(
        fast.length === plain.length,
        `${tool.type} parallel oracle point-count mismatch: ${fast.length} vs ${plain.length}`,
      )
      for (let i = 0; i < plain.length; i += 1) {
        assert(
          Math.abs(fast[i].x - plain[i].x) <= 1e-12
          && Math.abs(fast[i].y - plain[i].y) <= 1e-12
          && Math.abs(fast[i].z - plain[i].z) <= 1e-12,
          `${tool.type} parallel oracle vertex[${i}] mismatch`,
        )
      }

      const wlPlain = refineSurfacePathAtCliffs(
        wlPoints,
        (x, y) => {
          waterlinePlainProbes += 1
          return waterlinePointZ(x, y)
        },
        hm.cellSize,
        closed,
      )
      const wlFast = refineSurfacePathAtCliffs(
        wlPoints,
        (x, y) => {
          waterlineOracleProbes += 1
          return waterlinePointZ(x, y)
        },
        hm.cellSize,
        closed,
        waterlineOracle,
        4,
      )
      assert(
        wlFast.length === wlPlain.length,
        `${tool.type} waterline oracle point-count mismatch: ${wlFast.length} vs ${wlPlain.length}`,
      )
      for (let i = 0; i < wlPlain.length; i += 1) {
        assert(
          Math.abs(wlFast[i].x - wlPlain[i].x) <= 1e-12
          && Math.abs(wlFast[i].y - wlPlain[i].y) <= 1e-12
          && Math.abs(wlFast[i].z - wlPlain[i].z) <= 1e-12,
          `${tool.type} waterline oracle vertex[${i}] mismatch`,
        )
      }
    }
  }
  assert(
    totalOracleProbes * 2 < totalPlainProbes && waterlineOracleProbes * 5 < waterlinePlainProbes,
    `cliff oracle did not prune probes effectively (parallel ${totalOracleProbes}/${totalPlainProbes}, waterline ${waterlineOracleProbes}/${waterlinePlainProbes})`,
  )
  console.log(
    `  ✓ cliff oracle differential parity (parallel & waterline, ball/flat/V-bit + exact support): exact match `
    + `(parallel ${totalPlainProbes} -> ${totalOracleProbes}, waterline ${waterlinePlainProbes} -> ${waterlineOracleProbes} probes)`,
  )
}

// 6b. Bit-exact parity of fastSafeToolTipZAt across small and wide (> 7 cell) footprints
{
  const width = 48
  const height = 48
  const cellSize = 0.25
  const data = new Float64Array(width * height)
  for (let r = 0; r < height; r += 1) {
    for (let c = 0; c < width; c += 1) {
      if (r > 36 && c > 36) {
        data[r * width + c] = Number.NEGATIVE_INFINITY
      } else {
        data[r * width + c] = 3 + 2.5 * Math.sin(c * 0.21) * Math.cos(r * 0.17) + (c === 22 && r === 24 ? 4 : 0)
      }
    }
  }
  const hm = { data, width, height, originX: -2, originY: 1, cellSize }
  const refUnpaddedTipZ = (x: number, y: number, tool: NormalizedTool): number => {
    const reach = Math.ceil(tool.radius / cellSize)
    const radiusSq = tool.radius * tool.radius
    const isBall = tool.type === 'ball_endmill'
    const cot = tool.type === 'v_bit' && tool.vBitAngle
      ? 1 / Math.tan(((tool.vBitAngle / 2) * Math.PI) / 180)
      : 0
    const col = Math.floor((x - hm.originX) / cellSize)
    const row = Math.floor((y - hm.originY) / cellSize)
    let best = Number.NEGATIVE_INFINITY
    for (let nr = Math.max(0, row - reach); nr <= Math.min(height - 1, row + reach); nr += 1) {
      for (let nc = Math.max(0, col - reach); nc <= Math.min(width - 1, col + reach); nc += 1) {
        const cz = data[nr * width + nc]
        if (!Number.isFinite(cz)) continue
        const dx = hm.originX + (nc + 0.5) * cellSize - x
        const dy = hm.originY + (nr + 0.5) * cellSize - y
        const dSq = dx * dx + dy * dy
        if (dSq > radiusSq) continue
        const z = isBall
          ? cz - tool.radius + Math.sqrt(radiusSq - dSq)
          : cot > 0
            ? cz - Math.sqrt(dSq) * cot
            : cz
        if (z > best) best = z
      }
    }
    return best
  }

  const tools: NormalizedTool[] = [
    { type: 'ball_endmill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool,     // reach = 4 (< 7)
    { type: 'ball_endmill', diameter: 5, radius: 2.5, vBitAngle: null } as NormalizedTool,   // reach = 10 (>= 7, 4x4 pyramid)
    { type: 'flat_endmill', diameter: 4.5, radius: 2.25, vBitAngle: null } as NormalizedTool, // reach = 9 (>= 7)
    { type: 'v_bit', diameter: 5, radius: 2.5, vBitAngle: 60 } as NormalizedTool,             // reach = 10 (>= 7)
  ]
  for (const tool of tools) {
    for (let xi = -4; xi <= 12; xi += 0.73) {
      for (let yi = -1; yi <= 15; yi += 0.89) {
        const fast = fastSafeToolTipZAt(xi, yi, hm, tool)
        const ref = refUnpaddedTipZ(xi, yi, tool)
        assert(
          Object.is(fast, ref),
          `fastSafeToolTipZAt(${xi.toFixed(2)}, ${yi.toFixed(2)}, ${tool.type} r=${tool.radius}) = ${fast} !== ${ref}`,
        )
      }
    }
  }
  console.log('  ✓ fastSafeToolTipZAt bit-exact parity across <7 and >=7 cell footprints (ball/flat/V-bit + voids)')
}

// 6c. Tapered-ball cliff oracle detects narrow 15mm tower (never skipped as flat cylinder with directTipIsExact)
{
  const taperedBall = taperedBallGeometry({
    type: 'tapered_ball_endmill',
    diameter: 6.35,
    tipRadius: 0.79375,
    taperAngle: 5,
    cuttingLength: 12.7,
  })
  assert(taperedBall !== null, 'expected valid tapered ball geometry')
  const taperedTool: NormalizedTool = {
    type: 'tapered_ball_endmill',
    diameter: 6.35,
    radius: 3.175,
    taperedBall,
    cuttingLength: 12.7,
    vBitAngle: null,
  } as NormalizedTool

  const towerSurface: Surface = (x, y) => (
    x >= 19.5 && x <= 20.5 && y >= 19.5 && y <= 20.5 ? 15.0 : 3.0
  )
  const towerMesh = slopeTestMesh(towerSurface, 40, 40, 0.25)
  const hm = buildHeightMap(towerMesh.positions, towerMesh.index, { minX: 0, maxX: 40, minY: 0, maxY: 40 }, 0.25)
  const support = buildExactCutterSupport(towerMesh, hm, taperedTool)

  const waterlineZ = (x: number, y: number): number => fastSafeToolTipZAt(x, y, hm, taperedTool)
  const waterlineOracle = buildHeightMapCliffOracle({
    heightMap: hm,
    tool: taperedTool,
    axialLeave: 0,
    smooth: false,
    includeRawTopZ: false,
    support: null,
    endpointsDominateTipZ: true,
  })
  const chord: ToolpathPoint[] = [
    { x: 10.125, y: 20.125, z: waterlineZ(10.125, 20.125) },
    { x: 30.125, y: 20.125, z: waterlineZ(30.125, 20.125) },
  ]
  const wlPlain = refineSurfacePathAtCliffs(chord, waterlineZ, hm.cellSize, false)
  const wlFast = refineSurfacePathAtCliffs(chord, waterlineZ, hm.cellSize, false, waterlineOracle)
  const maxWlZ = Math.max(...wlFast.map((p) => p.z))
  assert(wlFast.length > 2, `tapered-ball oracle skipped 15mm cliff tower (length=${wlFast.length})`)
  assert(Math.abs(maxWlZ - 15.0) <= 1e-6, `tapered-ball oracle expected maxZ=15.0, got ${maxWlZ}`)
  assert(
    wlFast.length === wlPlain.length,
    `tapered-ball waterline oracle point-count mismatch: ${wlFast.length} vs ${wlPlain.length}`,
  )
  for (let i = 0; i < wlPlain.length; i += 1) {
    assert(
      Math.abs(wlFast[i].x - wlPlain[i].x) <= 1e-12
      && Math.abs(wlFast[i].y - wlPlain[i].y) <= 1e-12
      && Math.abs(wlFast[i].z - wlPlain[i].z) <= 1e-12,
      `tapered-ball waterline oracle vertex[${i}] mismatch`,
    )
  }

  const parallelZ = (x: number, y: number): number => {
    const mapped = smoothToolTipZAt(x, y, hm, taperedTool)
    const tip = support && Number.isFinite(mapped) ? support.tipZAt(x, y, mapped) : mapped
    return Math.max(queryHeightMapTopZ(hm, x, y) ?? Number.NEGATIVE_INFINITY, tip)
  }
  const parallelOracle = buildHeightMapCliffOracle({
    heightMap: hm,
    tool: taperedTool,
    axialLeave: 0,
    smooth: true,
    includeRawTopZ: true,
    support,
    endpointsDominateTipZ: true,
  })
  const pPlain = refineSurfacePathAtCliffs(chord, parallelZ, hm.cellSize, false)
  const pFast = refineSurfacePathAtCliffs(chord, parallelZ, hm.cellSize, false, parallelOracle)
  const maxPZ = Math.max(...pFast.map((p) => p.z))
  assert(Math.abs(maxPZ - 15.0) <= 1e-6, `tapered-ball parallel oracle expected maxZ=15.0, got ${maxPZ}`)
  assert(
    pFast.length === pPlain.length,
    `tapered-ball parallel oracle point-count mismatch: ${pFast.length} vs ${pPlain.length}`,
  )
  for (let i = 0; i < pPlain.length; i += 1) {
    assert(
      Math.abs(pFast[i].x - pPlain[i].x) <= 1e-12
      && Math.abs(pFast[i].y - pPlain[i].y) <= 1e-12
      && Math.abs(pFast[i].z - pPlain[i].z) <= 1e-12,
      `tapered-ball parallel oracle vertex[${i}] mismatch`,
    )
  }
  console.log(`  ✓ tapered-ball cliff oracle detects 15mm cliff tower (maxZ=${maxWlZ.toFixed(1)}, parity ${wlFast.length}/${pFast.length} pts)`)
}
