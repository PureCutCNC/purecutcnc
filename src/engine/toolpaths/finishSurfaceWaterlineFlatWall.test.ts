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
 * Only ring vertices are judged. This mesa's rings have four vertices and the
 * Z between two of them is interpolated, which is a separate matter from what
 * a vertex is dropped on.
 *
 * Run with: npx tsx src/engine/toolpaths/finishSurfaceWaterlineFlatWall.test.ts
 */

import { generateFinishSurfaceToolpath } from './finishSurface'
import { normalizeToolForProject } from './geometry'
import {
  mesaCentre,
  mesaWaterlineProject,
  resolveMesaOptions,
  type MesaProjectOptions,
} from '../../test/waterlineMesaFixture'

function assert(condition: boolean, message: string): void {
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

testFlatCutterStaysOutOfSteepWall()

console.log('finishSurfaceWaterlineFlatWall tests passed')
