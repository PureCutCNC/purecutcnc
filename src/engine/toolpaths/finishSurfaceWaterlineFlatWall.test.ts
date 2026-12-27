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
 * Waterline with a flat end mill beside a steep wall.
 *
 * With zero stock to leave, every waterline ring is dropped onto the
 * cutter-location surface, and that surface was read from the height map alone.
 * The map is the model sampled at cell centres, so a wall's top edge that falls
 * between two centres is seen up to a cell late: a ring vertex whose cutter
 * overhangs the wall by less than that reads the floor beside it and is emitted
 * there, with the cutter standing inside the wall. The overcut grows with the
 * cell size, where a coarser map should only ever leave more stock.
 *
 * The fixture is a square mesa with an 84-degree wall, generated at two map
 * cell sizes. Measured before the fix: 45 ring vertices up to 0.176 mm inside
 * the wall on the 0.15 mm map and 33 up to 0.036 mm on the 0.05 mm map; with
 * it, none beyond the allowance on either, and more vertices tangent to the
 * wall than before, so the wall is not being left alone.
 *
 * A ring is tangent to its wall by construction, and rounding can leave one a
 * few microns inside it. The exact drop is made with the radius short by the
 * generator's 0.01 mm length tolerance so that such a ring stays at its level;
 * at the full radius it is lifted onto the wall's top and the wall is left
 * unfinished. The mesa's rings land outside the wall, so that case is checked
 * on the support itself, on a vertical wall.
 *
 * Only ring vertices are judged. This mesa's rings have four vertices and the
 * Z between two of them is interpolated, which is a separate matter from what
 * a vertex is dropped on.
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceWaterlineFlatWall.test.ts
 */

import { generateFinishSurfaceToolpath } from './finishSurface'
import { buildHeightMap, safeToolTipZAt } from './finishSurfaceParallel'
import { buildWaterlineCutterSupport } from './finishSurfaceWaterline'
import { normalizeToolForProject } from './geometry'
import type { NormalizedTool } from './types'
import {
  mesaCentre,
  mesaWaterlineProject,
  resolveMesaOptions,
  type MesaProjectOptions,
} from '../../test/waterlineMesaFixture'

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

/** An 84-degree wall, 6 mm tall, whose top edge lies between cell centres. */
const MESA: MesaProjectOptions = { topHalf: 4.06, wallSlope: 0.1, toolDiameter: 3 }

/** How far inside the wall the cutter may stand: the generator's own 0.01 mm, doubled. */
const LATERAL_ALLOWANCE = 0.02
/** Vertices this far below the top are beside the wall, not on the top. */
const BELOW_TOP = 0.05

interface WallPass {
  cellSize: number
  /** Ring vertices below the top whose cutter stands inside the wall. */
  insideVertices: number
  /** The deepest the cutter stands inside the wall, 0 when it never does. */
  worstOverlap: number
  /** Ring vertices below the top whose cutter touches the wall. */
  tangentVertices: number
}

function measureWall(microStepover: number): WallPass {
  const options: MesaProjectOptions = { ...MESA, microStepover }
  const { project, operation } = mesaWaterlineProject(options)
  project.tools = project.tools.map((tool) => ({ ...tool, type: 'flat_endmill' as const, name: 'flat endmill' }))
  const o = resolveMesaOptions(options)
  const centre = mesaCentre(options)
  const tool = normalizeToolForProject(project.tools[0], project)
  const result = generateFinishSurfaceToolpath(project, operation)
  const spacing = microStepover > 0 ? microStepover : operation.stepover * tool.diameter

  let insideVertices = 0
  let worstOverlap = 0
  let tangentVertices = 0
  for (const move of result.moves) {
    if (move.kind !== 'cut') continue
    const { x, y, z } = move.to
    if (z > o.topZ - BELOW_TOP || z < o.baseZ - 1e-6) continue
    // A flat cutter's end is its lowest point, so what it can touch is the mesa
    // at the cutter's own Z: a square in plan, wider the lower it sits.
    const half = o.topHalf + o.wallSlope * (o.topZ - z)
    const dx = Math.max(Math.abs(x - centre.x) - half, 0)
    const dy = Math.max(Math.abs(y - centre.y) - half, 0)
    const overlap = tool.radius - Math.hypot(dx, dy)
    if (overlap > LATERAL_ALLOWANCE) {
      insideVertices += 1
      if (overlap > worstOverlap) worstOverlap = overlap
    } else if (overlap > -LATERAL_ALLOWANCE) {
      tangentVertices += 1
    }
  }
  return { cellSize: Math.min(tool.radius / 3, spacing / 2), insideVertices, worstOverlap, tangentVertices }
}

function testFlatCutterStaysOutOfSteepWall(): void {
  console.log('Testing a flat end mill is never dropped beside a wall it overhangs...')
  // Automatic spacing gives 0.15 mm cells, 0.1 mm Adaptive spacing 0.05 mm.
  for (const microStepover of [0, 0.1]) {
    const pass = measureWall(microStepover)
    console.log(`  ${pass.cellSize.toFixed(2)} mm cells: ${pass.insideVertices} ring vertices below the top `
      + `with the cutter inside the wall, worst ${pass.worstOverlap.toFixed(3)} mm; `
      + `${pass.tangentVertices} tangent to it`)

    // Not vacuous: the wall has to be cut for the claim below to mean anything.
    // Lifting every ring clear of it would pass the second assertion alone.
    assert(pass.tangentVertices > 0,
      `expected ring vertices with the cutter touching the wall at ${pass.cellSize.toFixed(2)} mm cells, got none`)
    assert(pass.insideVertices === 0,
      `expected no ring vertex below the top with the cutter more than ${LATERAL_ALLOWANCE} mm inside the wall `
      + `at ${pass.cellSize.toFixed(2)} mm cells, got ${pass.insideVertices}, worst ${pass.worstOverlap.toFixed(3)} mm`)
  }
}

/** The generator's length tolerance, in mm. */
const LENGTH_EPSILON = 0.01

const flatTool = (radius: number): NormalizedTool =>
  ({ type: 'flat_endmill', diameter: 2 * radius, radius, vBitAngle: null }) as NormalizedTool

const vBitTool = (radius: number, vBitAngle: number | null): NormalizedTool =>
  ({ type: 'v_bit', diameter: 2 * radius, radius, vBitAngle }) as NormalizedTool

/**
 * A plateau at Z 3 for x < `edge`, a floor at Z 0 beyond it, and a vertical
 * wall between, over 0 <= y <= 4.
 */
function verticalWall(edge: number): { positions: Float32Array; index: Uint32Array } {
  const quads = [
    [[0, 0, 3], [edge, 0, 3], [edge, 4, 3], [0, 4, 3]],
    [[edge, 0, 0], [10, 0, 0], [10, 4, 0], [edge, 4, 0]],
    [[edge, 0, 0], [edge, 4, 0], [edge, 4, 3], [edge, 0, 3]],
  ]
  const positions: number[] = []
  const index: number[] = []
  for (const quad of quads) {
    const offset = positions.length / 3
    for (const corner of quad) positions.push(...corner)
    index.push(offset, offset + 1, offset + 2, offset, offset + 2, offset + 3)
  }
  return { positions: new Float32Array(positions), index: new Uint32Array(index) }
}

function testRingJustInsideItsWallStaysAtItsLevel(): void {
  console.log('Testing a ring rounding left just inside its wall is not lifted onto the wall\'s top...')
  // Cell centres fall at 4.9 and 5.1 and the wall stands at 5.09, so the map
  // reads the floor for a cutter that overhangs the wall by up to 0.09 mm.
  const edge = 5.09
  const mesh = verticalWall(edge)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: 10, minY: 0, maxY: 4 }, 0.2)
  const tool = flatTool(1.5)
  const support = buildWaterlineCutterSupport(mesh, map, tool, LENGTH_EPSILON, true)
  assert(support !== null, 'a flat end mill at zero stock has an exact support')
  const y = 2

  // A few microns inside the wall, as rounding leaves a tangent ring: it stays
  // on the floor. At the full radius it would stand on the plateau, 3 mm up.
  const tangentX = edge + tool.radius - 0.005
  const tangentMapped = safeToolTipZAt(tangentX, y, map, tool)
  assert(Math.abs(tangentMapped) < 1e-9, `the map must read the floor here for the test to mean anything (read ${tangentMapped})`)
  const tangentZ = support.tipZAt(tangentX, y, tangentMapped)
  console.log(`  0.005 mm inside the wall: tip Z ${tangentZ.toFixed(3)}`)
  assert(Math.abs(tangentZ) < 1e-9,
    `expected a cutter 0.005 mm inside the wall to stay on the floor, got tip Z ${tangentZ.toFixed(3)}`)

  // Further inside than the tolerance: the drop still finds the wall.
  const insideX = edge + tool.radius - 0.03
  const insideMapped = safeToolTipZAt(insideX, y, map, tool)
  assert(Math.abs(insideMapped) < 1e-9, `the map must read the floor here for the test to mean anything (read ${insideMapped})`)
  const insideZ = support.tipZAt(insideX, y, insideMapped)
  console.log(`  0.030 mm inside the wall: tip Z ${insideZ.toFixed(3)}`)
  assert(Math.abs(insideZ - 3) < 1e-6,
    `expected a cutter 0.03 mm inside the wall to stand on the plateau, got tip Z ${insideZ.toFixed(3)}`)
}

function testVBitWallAndOverhangSupport(): void {
  console.log('Testing 90-degree V-bit waterline support beside a vertical wall and on -Infinity overhangs...')
  const edge = 5.09
  const mesh = verticalWall(edge)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: 10, minY: 0, maxY: 4 }, 0.2)
  const tool = vBitTool(1.5, 90)
  const support = buildWaterlineCutterSupport(mesh, map, tool, LENGTH_EPSILON, true)
  assert(support !== null, 'a 90-degree V-bit at zero stock has an exact support')
  const y = 2

  // 0.005 mm inside the wall (within lengthEpsilon = 0.01): stays on the floor (Z = 0).
  const tangentX = edge + tool.radius - 0.005
  const tangentMapped = safeToolTipZAt(tangentX, y, map, tool)
  assert(tangentMapped <= 1e-9 && tangentMapped > -0.2,
    `the map must read the floor here without seeing the wall (read ${tangentMapped})`)
  const tangentZ = support.tipZAt(tangentX, y, tangentMapped)
  console.log(`  90-deg V-bit 0.005 mm inside the wall: tip Z ${tangentZ.toFixed(3)}`)
  assert(Math.abs(tangentZ) < 1e-9,
    `expected a 90-deg V-bit 0.005 mm inside the wall to stay on the floor, got tip Z ${tangentZ.toFixed(3)}`)

  // 0.03 mm inside the wall: lifts onto the wall top edge (3 - 1 * 1.47 = 1.53).
  const insideX = edge + tool.radius - 0.03
  const insideMapped = safeToolTipZAt(insideX, y, map, tool)
  assert(insideMapped <= 1e-9 && insideMapped > -0.2,
    `the map must read the floor here without seeing the wall (read ${insideMapped})`)
  const insideZ = support.tipZAt(insideX, y, insideMapped)
  console.log(`  90-deg V-bit 0.030 mm inside the wall: tip Z ${insideZ.toFixed(3)}`)
  assert(Math.abs(insideZ - 1.53) < 1e-6,
    `expected a 90-deg V-bit 0.03 mm inside the wall to lift to 1.53, got tip Z ${insideZ.toFixed(3)}`)

  // -Infinity overhang query (no floor beyond the wall at x = 5.09): map reads -Infinity,
  // exact support still drops onto the wall triangles.
  const wallOnlyQuads = [
    [[0, 0, 3], [edge, 0, 3], [edge, 4, 3], [0, 4, 3]],
    [[edge, 0, 0], [edge, 4, 0], [edge, 4, 3], [edge, 0, 3]],
  ]
  const wallPositions: number[] = []
  const wallIndex: number[] = []
  for (const quad of wallOnlyQuads) {
    const offset = wallPositions.length / 3
    for (const [qx, qy, qz] of quad) {
      wallPositions.push(qx, qy, qz)
    }
    wallIndex.push(offset, offset + 1, offset + 2, offset, offset + 2, offset + 3)
  }
  const wallOnlyMesh = { positions: new Float32Array(wallPositions), index: new Uint32Array(wallIndex) }
  const wallOnlyMap = buildHeightMap(wallOnlyMesh.positions, wallOnlyMesh.index, { minX: 0, maxX: 10, minY: 0, maxY: 4 }, 0.2)
  const overhangVBitSupport = buildWaterlineCutterSupport(wallOnlyMesh, wallOnlyMap, tool, LENGTH_EPSILON, true)
  assert(overhangVBitSupport !== null, 'wall-only V-bit support must be built')
  const overhangMapped = safeToolTipZAt(insideX, y, wallOnlyMap, tool)
  assert(overhangMapped === Number.NEGATIVE_INFINITY, `expected -Infinity from height map on overhang, got ${overhangMapped}`)
  const overhangZ = overhangVBitSupport.tipZAt(insideX, y, overhangMapped)
  console.log(`  90-deg V-bit -Infinity overhang: tip Z ${overhangZ.toFixed(3)}`)
  assert(Math.abs(overhangZ - 1.53) < 1e-6,
    `expected -Infinity overhang query to drop onto wall at 1.53, got ${overhangZ.toFixed(3)}`)
}

function testSupportIsBuiltOnlyWhenRead(): void {
  console.log('Testing the exact support is built only at zero stock and for a cutter it can drop...')
  const mesh = verticalWall(5.09)
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: 10, minY: 0, maxY: 4 }, 0.2)
  assert(buildWaterlineCutterSupport(mesh, map, flatTool(1.5), LENGTH_EPSILON, false) === null,
    'with stock to leave no ring reads the support, so it is not built')
  assert(buildWaterlineCutterSupport(mesh, map, vBitTool(1.5, 90), LENGTH_EPSILON, false) === null,
    'with stock to leave no V-bit ring reads the support, so it is not built')
  assert(buildWaterlineCutterSupport(mesh, map, vBitTool(1.5, 0), LENGTH_EPSILON, true) === null,
    'an invalid V-bit angle gets no support')
  const ball = { ...flatTool(1.5), type: 'ball_endmill' } as NormalizedTool
  assert(buildWaterlineCutterSupport(mesh, map, ball, LENGTH_EPSILON, false) === null,
    'with stock to leave no ball ring reads the support, so it is not built')
  assert(buildWaterlineCutterSupport(mesh, map, ball, LENGTH_EPSILON, true) !== null,
    'a ball at zero stock has an exact support (#1526)')
}

testFlatCutterStaysOutOfSteepWall()
testRingJustInsideItsWallStaysAtItsLevel()
testVBitWallAndOverhangSupport()
testSupportIsBuiltOnlyWhenRead()

console.log('finishSurfaceWaterlineFlatWall tests passed')
