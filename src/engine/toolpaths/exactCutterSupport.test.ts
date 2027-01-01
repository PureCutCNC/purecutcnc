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
 * The cutter dropped exactly on the mesh where the height map can under-read
 * it (issue #1295).
 *
 * Run with: npx tsx src/engine/toolpaths/exactCutterSupport.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildExactCutterSupport } from './exactCutterSupport'
import { buildHeightMap, buildScanlineLinkCheck, safeToolTipZAt, smoothToolTipZAt } from './finishSurfaceParallel'
import type { NormalizedTool } from './types'
import { taperedBallGeometry, taperedBallSurfaceOffset, type TaperedBallProfile } from '../../taperedBallGeometry'

const ball = (radius: number) => ({ type: 'ball_endmill', diameter: 2 * radius, radius, vBitAngle: null }) as NormalizedTool
const flat = (radius: number) => ({ type: 'flat_endmill', diameter: 2 * radius, radius, vBitAngle: null }) as NormalizedTool
const vBit = (radius: number, vBitAngle: number | null) =>
  ({ type: 'v_bit', diameter: 2 * radius, radius, vBitAngle }) as NormalizedTool
const taperedBall = (outerRadius: number, tipRadius: number, taperAngle: number, cuttingLength: number): NormalizedTool => {
  const profile = taperedBallGeometry({ diameter: 2 * outerRadius, tipRadius, taperAngle, cuttingLength })!
  return {
    type: 'tapered_ball_endmill',
    diameter: 2 * outerRadius,
    radius: outerRadius,
    vBitAngle: null,
    cuttingLength,
    taperedBall: profile,
  } as NormalizedTool
}

function taperedBallOracle(
  mesh: { positions: Float32Array; index: Uint32Array },
  x: number,
  y: number,
  profile: TaperedBallProfile,
): number {
  const radiusSq = profile.outerRadius * profile.outerRadius
  const { positions, index } = mesh
  const triCount = Math.floor(index.length / 3)
  let best = Number.NEGATIVE_INFINITY
  const edgeSteps = 4000
  const radialSteps = 240
  const angularSteps = 720
  const offsetAt = (r: number): number =>
    r <= profile.fluteTopRadius ? taperedBallSurfaceOffset(profile, r) : profile.cuttingLength

  for (let t = 0; t < triCount; t += 1) {
    const a = index[t * 3] * 3
    const b = index[t * 3 + 1] * 3
    const c = index[t * 3 + 2] * 3
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2]
    const bx = positions[b], by = positions[b + 1], bz = positions[b + 2]
    const cx = positions[c], cy = positions[c + 1], cz = positions[c + 2]

    const sampleEdge = (px: number, py: number, pz: number, qx: number, qy: number, qz: number): void => {
      for (let i = 0; i <= edgeSteps; i += 1) {
        const s = i / edgeSteps
        const ex = px + (qx - px) * s
        const ey = py + (qy - py) * s
        const ez = pz + (qz - pz) * s
        const dSq = (ex - x) * (ex - x) + (ey - y) * (ey - y)
        if (dSq <= radiusSq) {
          const z = ez - offsetAt(Math.sqrt(dSq))
          if (z > best) best = z
        }
      }
    }
    sampleEdge(ax, ay, az, bx, by, bz)
    sampleEdge(bx, by, bz, cx, cy, cz)
    sampleEdge(cx, cy, cz, ax, ay, az)

    const v0x = bx - ax, v0y = by - ay
    const v1x = cx - ax, v1y = cy - ay
    const det = v0x * v1y - v1x * v0y
    if (Math.abs(det) <= 1e-12) continue
    const samplePoint = (px: number, py: number, r: number): void => {
      const dx = px - ax, dy = py - ay
      const u = (dx * v1y - v1x * dy) / det
      const v = (v0x * dy - dx * v0y) / det
      if (u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9) {
        const pz = az + u * (bz - az) + v * (cz - az)
        const z = pz - offsetAt(r)
        if (z > best) best = z
      }
    }
    samplePoint(x, y, 0)
    for (let ri = 1; ri <= radialSteps; ri += 1) {
      const r = (profile.outerRadius * ri) / radialSteps
      for (let ai = 0; ai < angularSteps; ai += 1) {
        const theta = (2 * Math.PI * ai) / angularSteps
        samplePoint(x + r * Math.cos(theta), y + r * Math.sin(theta), r)
      }
    }
  }
  return best
}

/**
 * Independent brute-force V-bit drop-cutter oracle over a triangle mesh:
 * samples every vertex, densely samples every edge, and samples a polar disk
 * around (x, y) against each triangle's plane (barycentric point-in-triangle).
 */
function vBitOracle(
  mesh: { positions: Float32Array; index: Uint32Array },
  x: number,
  y: number,
  radius: number,
  vBitAngle: number,
): number {
  const invSlope = 1 / Math.tan((vBitAngle * 0.5 * Math.PI) / 180)
  const radiusSq = radius * radius
  const { positions, index } = mesh
  const triCount = Math.floor(index.length / 3)
  let best = Number.NEGATIVE_INFINITY
  const edgeSteps = 4000
  const radialSteps = 240
  const angularSteps = 720

  for (let t = 0; t < triCount; t += 1) {
    const a = index[t * 3] * 3
    const b = index[t * 3 + 1] * 3
    const c = index[t * 3 + 2] * 3
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2]
    const bx = positions[b], by = positions[b + 1], bz = positions[b + 2]
    const cx = positions[c], cy = positions[c + 1], cz = positions[c + 2]

    // Dense edge + vertex samples.
    const sampleEdge = (px: number, py: number, pz: number, qx: number, qy: number, qz: number): void => {
      for (let i = 0; i <= edgeSteps; i += 1) {
        const s = i / edgeSteps
        const ex = px + (qx - px) * s
        const ey = py + (qy - py) * s
        const ez = pz + (qz - pz) * s
        const dSq = (ex - x) * (ex - x) + (ey - y) * (ey - y)
        if (dSq <= radiusSq) {
          const z = ez - invSlope * Math.sqrt(dSq)
          if (z > best) best = z
        }
      }
    }
    sampleEdge(ax, ay, az, bx, by, bz)
    sampleEdge(bx, by, bz, cx, cy, cz)
    sampleEdge(cx, cy, cz, ax, ay, az)

    // Polar disk samples inside the triangle's XY projection.
    const v0x = bx - ax, v0y = by - ay
    const v1x = cx - ax, v1y = cy - ay
    const det = v0x * v1y - v1x * v0y
    if (Math.abs(det) <= 1e-12) continue
    const samplePoint = (px: number, py: number, r: number): void => {
      const dx = px - ax, dy = py - ay
      const u = (dx * v1y - v1x * dy) / det
      const v = (v0x * dy - dx * v0y) / det
      if (u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9) {
        const pz = az + u * (bz - az) + v * (cz - az)
        const z = pz - invSlope * r
        if (z > best) best = z
      }
    }
    samplePoint(x, y, 0)
    for (let ri = 1; ri <= radialSteps; ri += 1) {
      const r = (radius * ri) / radialSteps
      for (let ai = 0; ai < angularSteps; ai += 1) {
        const theta = (2 * Math.PI * ai) / angularSteps
        samplePoint(x + r * Math.cos(theta), y + r * Math.sin(theta), r)
      }
    }
  }
  return best
}

type Corner = [number, number, number]

function quadMesh(quads: Corner[][]): { positions: Float32Array; index: Uint32Array } {
  const positions: number[] = []
  const index: number[] = []
  for (const quad of quads) {
    const offset = positions.length / 3
    for (const corner of quad) positions.push(...corner)
    index.push(offset, offset + 1, offset + 2, offset, offset + 2, offset + 3)
  }
  return { positions: new Float32Array(positions), index: new Uint32Array(index) }
}

/** A plateau at Z 3 for x < `edge` and a floor at Z 0 beyond, with the wall between. */
function plateau(edge: number) {
  return quadMesh([
    [[0, 0, 3], [edge, 0, 3], [edge, 4, 3], [0, 4, 3]],
    [[edge, 0, 0], [10, 0, 0], [10, 4, 0], [edge, 4, 0]],
    [[edge, 0, 0], [edge, 4, 0], [edge, 4, 3], [edge, 0, 3]],
  ])
}

const CELL = 0.2
const BOUNDS = { minX: 0, maxX: 10, minY: 0, maxY: 4 }

test('a wall edge between cell centres is found by the exact drop, for a ball and a flat end mill', () => {
  // Cell centres fall at 4.9 and 5.1; the plateau ends at 5.09, so the map
  // places its edge at 5.0 and a cutter 0.9 from the true edge reads the floor.
  const mesh = plateau(5.09)
  const map = buildHeightMap(mesh.positions, mesh.index, BOUNDS, CELL)
  const x = 5.09 + 0.9
  const y = 2

  const tool = ball(1)
  const mapped = smoothToolTipZAt(x, y, map, tool)
  assert(mapped < 1, `the map must under-read here for the test to mean anything (read ${mapped})`)
  const support = buildExactCutterSupport(mesh, map, tool)
  assert(support, 'a ball has an exact support')
  const exact = 3 - 1 + Math.sqrt(1 - 0.9 * 0.9)
  assert(Math.abs(support.tipZAt(x, y, mapped) - exact) < 1e-6, `ball on the edge: ${support.tipZAt(x, y, mapped)} against ${exact}`)

  const flatSupport = buildExactCutterSupport(mesh, map, flat(1))
  assert(flatSupport, 'a flat end mill has an exact support')
  assert(Math.abs(flatSupport.tipZAt(x, y, smoothToolTipZAt(x, y, map, flat(1))) - 3) < 1e-6, 'a flat end mill over the edge stands on the plateau')
})

test('face, edge and vertex contacts match their closed forms', () => {
  // One triangle, so every query is near the edge of the sampled surface.
  const mesh = { positions: new Float32Array([0, 0, 1, 4, 0, 1, 0, 4, 2]), index: new Uint32Array([0, 1, 2]) }
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: -2, maxX: 6, minY: -2, maxY: 6 }, CELL)
  const support = buildExactCutterSupport(mesh, map, ball(0.5))
  assert(support)

  // Face: the plane z = 1 + y/4, so a ball tangent to it sits R (sec(theta) - 1) above it.
  const slope = 0.25
  const faceExpected = 1 + 1 * slope + 0.5 * (Math.sqrt(1 + slope * slope) - 1)
  assert(Math.abs(support.tipZAt(1, 1, -Infinity) - faceExpected) < 1e-6, 'face contact')

  // Edge: the level edge along y = 0 at Z 1, the axis 0.3 off it in -y.
  const edgeExpected = 1 - 0.5 + Math.sqrt(0.25 - 0.09)
  assert(Math.abs(support.tipZAt(2, -0.3, -Infinity) - edgeExpected) < 1e-6, 'edge contact')

  // Vertex: the top corner (0, 4, 2), the axis 0.3 beyond it in +y.
  const vertexExpected = 2 - 0.5 + Math.sqrt(0.25 - 0.09)
  assert(Math.abs(support.tipZAt(-0.0, 4.3, -Infinity) - vertexExpected) < 1e-6, 'vertex contact')
})

test('away from a cliff the map\'s answer stands unchanged', () => {
  const mesh = quadMesh([[[0, 0, 1], [10, 0, 1], [10, 4, 1], [0, 4, 1]]])
  const map = buildHeightMap(mesh.positions, mesh.index, { minX: -2, maxX: 12, minY: -2, maxY: 6 }, CELL)
  const support = buildExactCutterSupport(mesh, map, ball(0.5))
  assert(support, 'the sheet\'s border is a cliff, so there is a support')
  assert.equal(support.tipZAt(5, 2, 1.234), 1.234, 'the middle of a flat sheet keeps the given answer')
  assert(support.tipZAt(0.1, 2, 0) >= 1 - 1e-9, 'beside the border it drops exactly')
})

test('a cutter it cannot drop exactly gets no support', () => {
  const mesh = plateau(5)
  const map = buildHeightMap(mesh.positions, mesh.index, BOUNDS, CELL)
  assert.equal(buildExactCutterSupport(mesh, map, { type: 'drill', diameter: 2, radius: 1, vBitAngle: null } as NormalizedTool), null)
  assert.equal(buildExactCutterSupport(mesh, map, vBit(1, 0)), null)
  assert.equal(buildExactCutterSupport(mesh, map, vBit(1, 180)), null)
  assert.equal(buildExactCutterSupport(mesh, map, vBit(1, null)), null)
  assert.equal(buildExactCutterSupport(mesh, map, vBit(1, Number.NaN)), null)
})

test('60-degree and 90-degree V-bits match an independent drop-cutter oracle across cliffs, tilted edges, steep faces, and gentle faces (issue #1379)', () => {
  for (const angle of [60, 90]) {
    const invSlope = 1 / Math.tan((angle * 0.5 * Math.PI) / 180)
    const tool = vBit(1, angle)

    // 1. Vertical cliff edge between cell centres: map under-reads, exact drop finds the plateau edge.
    const cliffMesh = plateau(5.09)
    const cliffMap = buildHeightMap(cliffMesh.positions, cliffMesh.index, BOUNDS, CELL)
    const cliffSupport = buildExactCutterSupport(cliffMesh, cliffMap, tool)
    assert(cliffSupport, `${angle}-deg V-bit has an exact support`)
    const cliffX = 5.09 + 0.9
    const cliffMapped = smoothToolTipZAt(cliffX, 2, cliffMap, tool)
    assert(cliffMapped < 0.5, `map must under-read ${angle}-deg V-bit beside wall (read ${cliffMapped})`)
    const cliffGot = cliffSupport.tipZAt(cliffX, 2, cliffMapped)
    const cliffExpected = 3 - invSlope * 0.9
    const cliffOracle = vBitOracle(cliffMesh, cliffX, 2, tool.radius, angle)
    assert(Math.abs(cliffGot - cliffExpected) < 1e-6, `${angle}-deg cliff: got ${cliffGot}, expected ${cliffExpected}`)
    assert(Math.abs(cliffGot - cliffOracle) < 1e-4, `${angle}-deg cliff oracle: got ${cliffGot}, oracle ${cliffOracle}`)

    // 2. Tilted edge with |slope| < invSlope: stationary point u* strictly interior to the edge.
    // Edge from (0, 0, 1) to (4, 0, 3) has slope = 0.5 (< 1 < sqrt(3)); query at (2, -0.5) has across = 0.5.
    const tiltedMesh = {
      positions: new Float32Array([0, 0, 1, 4, 0, 3, 2, 4, 1]),
      index: new Uint32Array([0, 1, 2]),
    }
    const tiltedMap = buildHeightMap(tiltedMesh.positions, tiltedMesh.index, { minX: -2, maxX: 6, minY: -2, maxY: 6 }, CELL)
    const tiltedSupport = buildExactCutterSupport(tiltedMesh, tiltedMap, tool)
    assert(tiltedSupport)
    const tiltedGot = tiltedSupport.tipZAt(2, -0.5, Number.NEGATIVE_INFINITY)
    const tiltedOracle = vBitOracle(tiltedMesh, 2, -0.5, tool.radius, angle)
    const uStar = (0.5 / Math.sqrt(invSlope * invSlope - 0.25)) * 0.5
    const tiltedClosed = 1 + 0.5 * (2 + uStar) - invSlope * Math.sqrt(0.25 + uStar * uStar)
    assert(Math.abs(tiltedGot - tiltedClosed) < 1e-6, `${angle}-deg tilted edge: got ${tiltedGot}, closed ${tiltedClosed}`)
    assert(Math.abs(tiltedGot - tiltedOracle) < 1e-4, `${angle}-deg tilted edge oracle: got ${tiltedGot}, oracle ${tiltedOracle}`)
    assert(tiltedGot >= tiltedOracle - 1e-9, `${angle}-deg tilted edge must never sit below oracle`)

    // 3. Steep face (g = 2.5 > invSlope for both 60-deg and 90-deg): steepest-uphill rim contact.
    const steepTool = vBit(0.5, angle)
    const steepMesh = {
      positions: new Float32Array([-2, -2, -4, 6, -2, -4, 2, 6, 16]),
      index: new Uint32Array([0, 1, 2]),
    }
    const steepMap = buildHeightMap(steepMesh.positions, steepMesh.index, { minX: -3, maxX: 7, minY: -3, maxY: 7 }, CELL)
    const steepSupport = buildExactCutterSupport(steepMesh, steepMap, steepTool)
    assert(steepSupport)
    const steepGot = steepSupport.tipZAt(2, 1, Number.NEGATIVE_INFINITY)
    const steepClosed = 1 + 2.5 * (1 + 0.5) - invSlope * 0.5
    const steepOracle = vBitOracle(steepMesh, 2, 1, steepTool.radius, angle)
    assert(Math.abs(steepGot - steepClosed) < 1e-6, `${angle}-deg steep face: got ${steepGot}, closed ${steepClosed}`)
    assert(Math.abs(steepGot - steepOracle) < 1e-4, `${angle}-deg steep face oracle: got ${steepGot}, oracle ${steepOracle}`)
    assert(steepGot >= steepOracle - 1e-9, `${angle}-deg steep face must never sit below oracle`)

    // 4. Gentle face (g = 0.25 < invSlope): contact at cone apex (r = 0).
    const gentleMesh = {
      positions: new Float32Array([-2, -2, 0.5, 6, -2, 0.5, 2, 6, 2.5]),
      index: new Uint32Array([0, 1, 2]),
    }
    const gentleMap = buildHeightMap(gentleMesh.positions, gentleMesh.index, { minX: -3, maxX: 7, minY: -3, maxY: 7 }, CELL)
    const gentleSupport = buildExactCutterSupport(gentleMesh, gentleMap, steepTool)
    assert(gentleSupport)
    const gentleGot = gentleSupport.tipZAt(2, 1, Number.NEGATIVE_INFINITY)
    const gentleClosed = 1 + 0.25 * 1
    const gentleOracle = vBitOracle(gentleMesh, 2, 1, steepTool.radius, angle)
    assert(Math.abs(gentleGot - gentleClosed) < 1e-6, `${angle}-deg gentle face: got ${gentleGot}, closed ${gentleClosed}`)
    assert(Math.abs(gentleGot - gentleOracle) < 1e-4, `${angle}-deg gentle face oracle: got ${gentleGot}, oracle ${gentleOracle}`)
  }
})

test('outer map borders build support and -Infinity overhangs drop onto the wall for ball, flat, and V-bit (issue #1379)', async () => {
  const { buildLinkCheck } = await import('./finishSurfaceConstantScallop')
  // Full-bbox plateau [0, 10] x [0, 4] at Z = 3: every cell centre is finite (100% finite map),
  // with the wall at x = 10.0 past the last cell centre at x = 9.9.
  const mesh = quadMesh([
    [[0, 0, 3], [10, 0, 3], [10, 4, 3], [0, 4, 3]],
    [[10, 0, 0], [10, 4, 0], [10, 4, 3], [10, 0, 3]],
  ])
  const map = buildHeightMap(mesh.positions, mesh.index, BOUNDS, CELL)
  for (let i = 0; i < map.data.length; i += 1) {
    assert(Number.isFinite(map.data[i]), `every cell must be finite on the full-bbox plateau (cell ${i})`)
  }

  const cases: Array<{ label: string; tool: NormalizedTool; expected: number }> = [
    { label: 'ball', tool: ball(1), expected: 3 - 1 + Math.sqrt(1 - 0.95 * 0.95) },
    { label: 'flat', tool: flat(1), expected: 3 },
    { label: '90-deg V-bit', tool: vBit(1, 90), expected: 3 - 0.95 },
  ]
  for (const { label, tool, expected } of cases) {
    const support = buildExactCutterSupport(mesh, map, tool)
    assert(support, `${label}: outer map borders must produce a non-null exact support`)
    assert.equal(support.tipZAt(5, 2, 1.234), 1.234, `${label}: interior away from outer borders leaves atLeast unchanged`)
    const mapped = safeToolTipZAt(10.95, 2, map, tool)
    assert.equal(mapped, Number.NEGATIVE_INFINITY, `${label}: map misses the wall at (10.95, 2) past the last centre 9.9`)
    const overhang = support.tipZAt(10.95, 2, mapped)
    assert(Math.abs(overhang - expected) < 1e-6, `${label}: overhang at (10.95, 2) got ${overhang}, expected ${expected}`)

    // Straight keep-down link checks must forward -Infinity mapped overhangs through exact support.
    const inside = () => true
    const scanlineCheck = buildScanlineLinkCheck(map, tool, support, inside, null)
    const scallopCheck = buildLinkCheck(map, tool, 0, inside, null, support)
    const lowFrom = { x: 10.95, y: 1.8, z: 1.0 }
    const lowTo = { x: 10.95, y: 2.2, z: 1.0 }
    assert.equal(scanlineCheck(lowFrom, lowTo), false, `${label}: buildScanlineLinkCheck must refuse overhang link at (10.95, 2)`)
    assert.equal(scallopCheck(lowFrom, lowTo), false, `${label}: buildLinkCheck must refuse overhang link at (10.95, 2)`)
    const highFrom = { x: 10.95, y: 1.8, z: expected + 0.1 }
    const highTo = { x: 10.95, y: 2.2, z: expected + 0.1 }
    assert.equal(scanlineCheck(highFrom, highTo), true, `${label}: buildScanlineLinkCheck allows link clear of overhang`)
    assert.equal(scallopCheck(highFrom, highTo), true, `${label}: buildLinkCheck allows link clear of overhang`)
  }
})

test('a keep-down link over a crest is refused straight and follows the surface lifted (issue #1295)', async () => {
  const { buildLinkCheck } = await import('./finishSurfaceConstantScallop')
  const { buildLiftedLink } = await import('./liftedLink')
  // A sphere cap of radius 20 peaking at Z 10 over (10, 10): a 4 mm chord
  // across its top sags 0.1 mm below the surface — less than the half-cell
  // (0.1 mm) cushion the link check used to allow, so it used to pass.
  const size = 20
  const cap = (x: number, y: number): number => 10 - 20 + Math.sqrt(Math.max(0, 400 - (x - 10) ** 2 - (y - 10) ** 2))
  const positions: number[] = []
  const index: number[] = []
  const n = 80
  for (let row = 0; row <= n; row += 1) for (let col = 0; col <= n; col += 1) {
    const x = col * size / n, y = row * size / n
    positions.push(x, y, cap(x, y))
  }
  for (let row = 0; row < n; row += 1) for (let col = 0; col < n; col += 1) {
    const a = row * (n + 1) + col, b = a + 1, d = a + n + 1, c = d + 1
    index.push(a, b, c, a, c, d)
  }
  const map = buildHeightMap(new Float32Array(positions), new Uint32Array(index), { minX: 0, maxX: size, minY: 0, maxY: size }, 0.2)
  const tool = ball(1)
  const at = (x: number, y: number) => ({ x, y, z: smoothToolTipZAt(x, y, map, tool) })
  const from = at(8, 10)
  const to = at(12, 10)
  const sag = smoothToolTipZAt(10, 10, map, tool) - (from.z + to.z) / 2
  assert(sag > 0.05 && sag < 0.1, `the chord must sag below the surface by less than the old cushion (sagged ${sag.toFixed(4)})`)

  const inside = () => true
  const check = buildLinkCheck(map, tool, 0, inside, null, null)
  assert.equal(check(from, to), false, 'a straight link through the crest is refused')

  const lift = buildLiftedLink({
    surfaceTipZ: (x, y) => smoothToolTipZAt(x, y, map, tool),
    spacing: map.cellSize / 2,
    linkInside: inside,
    retainedCheck: null,
    safeZ: 100,
    maxDistance: 50,
  })
  const lifted = lift(from, to)
  assert(lifted, 'the link is lifted over the crest instead')
  let worst = 0
  for (let i = 1; i < lifted.length; i += 1) {
    for (let k = 0; k <= 10; k += 1) {
      const t = k / 10
      const x = lifted[i - 1].x + (lifted[i].x - lifted[i - 1].x) * t
      const y = lifted[i - 1].y + (lifted[i].y - lifted[i - 1].y) * t
      const z = lifted[i - 1].z + (lifted[i].z - lifted[i - 1].z) * t
      worst = Math.max(worst, smoothToolTipZAt(x, y, map, tool) - z)
    }
  }
  assert(worst < 0.005, `the lifted link stays on the surface (dips ${worst.toFixed(4)})`)
})

test('tapered ball endmill matches independent drop-cutter oracle across cliffs, sphere/cone tilted edges, faces, and shank shoulder', async () => {
  const { buildLinkCheck } = await import('./finishSurfaceConstantScallop')
  const tool = taperedBall(2.0, 0.5, 15, 10)
  const profile = tool.taperedBall!

  // 1. Vertical cliff edge between cell centres: cone-flank contact on plateau top.
  const cliffMesh = plateau(5.09)
  const cliffMap = buildHeightMap(cliffMesh.positions, cliffMesh.index, BOUNDS, CELL)
  const cliffSupport = buildExactCutterSupport(cliffMesh, cliffMap, tool)
  assert(cliffSupport, 'tapered ball must build exact support')
  const cliffX = 5.09 + 1.0
  const cliffMapped = smoothToolTipZAt(cliffX, 2, cliffMap, tool)
  assert(cliffMapped < 0.5, `map must under-read tapered ball beside wall (read ${cliffMapped})`)
  const cliffGot = cliffSupport.tipZAt(cliffX, 2, cliffMapped)
  const cliffExpected = 3 - taperedBallSurfaceOffset(profile, 1.0)
  const cliffOracle = taperedBallOracle(cliffMesh, cliffX, 2, profile)
  assert(Math.abs(cliffGot - cliffExpected) < 1e-6, `tapered cliff: got ${cliffGot}, expected ${cliffExpected}`)
  assert(Math.abs(cliffGot - cliffOracle) < 1e-4, `tapered cliff oracle: got ${cliffGot}, oracle ${cliffOracle}`)

  // 2. Tilted edge spanning both sphere and cone regimes.
  const tiltedMesh = {
    positions: new Float32Array([0, 0, 1, 4, 0, 3, 2, 4, 1]),
    index: new Uint32Array([0, 1, 2]),
  }
  const tiltedMap = buildHeightMap(tiltedMesh.positions, tiltedMesh.index, { minX: -2, maxX: 6, minY: -2, maxY: 6 }, CELL)
  const tiltedSupport = buildExactCutterSupport(tiltedMesh, tiltedMap, tool)
  assert(tiltedSupport)
  for (const [qx, qy] of [[2, -0.25], [2, -0.9], [0.2, -0.4]] as const) {
    const got = tiltedSupport.tipZAt(qx, qy, Number.NEGATIVE_INFINITY)
    const oracle = taperedBallOracle(tiltedMesh, qx, qy, profile)
    assert(Math.abs(got - oracle) < 1e-4, `tilted (${qx},${qy}): got ${got}, oracle ${oracle}`)
    assert(got >= oracle - 1e-9, `tilted (${qx},${qy}) must not sit below oracle`)
  }

  // 3. Gentle face (sphere-tangent interior contact) & steep 85-deg face (steeper than 15-deg cone -> rim contact).
  const gentleMesh = {
    positions: new Float32Array([-3, -3, 0.5, 7, -3, 0.5, 2, 7, 3.0]),
    index: new Uint32Array([0, 1, 2]),
  }
  const gentleMap = buildHeightMap(gentleMesh.positions, gentleMesh.index, { minX: -4, maxX: 8, minY: -4, maxY: 8 }, CELL)
  const gentleSupport = buildExactCutterSupport(gentleMesh, gentleMap, tool)
  assert(gentleSupport)
  const gentleGot = gentleSupport.tipZAt(2, 1, Number.NEGATIVE_INFINITY)
  const gentleClosed = 1.5 + 0.5 * (Math.sqrt(1 + 0.25 * 0.25) - 1)
  const gentleOracle = taperedBallOracle(gentleMesh, 2, 1, profile)
  assert(Math.abs(gentleGot - gentleClosed) < 1e-6, `gentle face closed: got ${gentleGot}, expected ${gentleClosed}`)
  assert(Math.abs(gentleGot - gentleOracle) < 1e-4, `gentle face: got ${gentleGot}, oracle ${gentleOracle}`)

  const steepMesh = {
    positions: new Float32Array([-3, -3, -20, 7, -3, -20, 2, 7, 94.3]),
    index: new Uint32Array([0, 1, 2]),
  }
  const steepMap = buildHeightMap(steepMesh.positions, steepMesh.index, { minX: -4, maxX: 8, minY: -4, maxY: 8 }, CELL)
  const steepSupport = buildExactCutterSupport(steepMesh, steepMap, tool)
  assert(steepSupport)
  const steepGot = steepSupport.tipZAt(2, 1, Number.NEGATIVE_INFINITY)
  const steepOracle = taperedBallOracle(steepMesh, 2, 1, profile)
  assert(Math.abs(steepGot - steepOracle) < 1e-4, `steep face: got ${steepGot}, oracle ${steepOracle}`)
  assert(steepGot >= steepOracle - 1e-9, 'steep face must not sit below oracle')

  // 4. Short-flute shank shoulder: cuttingLength = 2 mm (fluteTopRadius < outerRadius = 2 mm),
  //    plateau at Z = 5, query at d = 1.6 > fluteTopRadius lifts to 5 - 2 = 3 and flags shank hit.
  const shortFluteTool = taperedBall(2.0, 0.5, 15, 2.0)
  const shortProfile = shortFluteTool.taperedBall!
  assert(shortProfile.fluteTopRadius < shortProfile.outerRadius)
  const shortMesh = plateau(5.09)
  const shortMap = buildHeightMap(shortMesh.positions, shortMesh.index, BOUNDS, CELL)
  const shortSupport = buildExactCutterSupport(shortMesh, shortMap, shortFluteTool)
  assert(shortSupport)
  const shankX = 5.09 + 1.6
  const shankGot = shortSupport.tipZAt(shankX, 2, Number.NEGATIVE_INFINITY)
  const shankOracle = taperedBallOracle(shortMesh, shankX, 2, shortProfile)
  assert(Math.abs(shankGot - (3 - 2.0)) < 1e-6, `shank shoulder: got ${shankGot}, expected 1.0`)
  assert(Math.abs(shankGot - shankOracle) < 1e-4, `shank oracle: got ${shankGot}, oracle ${shankOracle}`)
  assert.equal(shortSupport.lastTipHitShank?.(), true, 'shank shoulder lift must report lastTipHitShank')

  // 5. Overhang keep-down link checks for tapered ball.
  const fullPlateau = quadMesh([
    [[0, 0, 3], [10, 0, 3], [10, 4, 3], [0, 4, 3]],
    [[10, 0, 0], [10, 4, 0], [10, 4, 3], [10, 0, 3]],
  ])
  const fullMap = buildHeightMap(fullPlateau.positions, fullPlateau.index, BOUNDS, CELL)
  const fullSupport = buildExactCutterSupport(fullPlateau, fullMap, tool)!
  const overhangExpected = 3 - taperedBallSurfaceOffset(profile, 1.95)
  const mappedOverhang = safeToolTipZAt(11.95, 2, fullMap, tool)
  assert.equal(mappedOverhang, Number.NEGATIVE_INFINITY)
  assert(Math.abs(fullSupport.tipZAt(11.95, 2, mappedOverhang) - overhangExpected) < 1e-6)
  const inside = () => true
  const scanlineCheck = buildScanlineLinkCheck(fullMap, tool, fullSupport, inside, null)
  const scallopCheck = buildLinkCheck(fullMap, tool, 0, inside, null, fullSupport)
  assert.equal(scanlineCheck({ x: 11.95, y: 1.8, z: overhangExpected - 0.5 }, { x: 11.95, y: 2.2, z: overhangExpected - 0.5 }), false)
  assert.equal(scallopCheck({ x: 11.95, y: 1.8, z: overhangExpected - 0.5 }, { x: 11.95, y: 2.2, z: overhangExpected - 0.5 }), false)
  assert.equal(scanlineCheck({ x: 11.95, y: 1.8, z: overhangExpected + 0.1 }, { x: 11.95, y: 2.2, z: overhangExpected + 0.1 }), true)
  assert.equal(scallopCheck({ x: 11.95, y: 1.8, z: overhangExpected + 0.1 }, { x: 11.95, y: 2.2, z: overhangExpected + 0.1 }), true)
})

test('the height over a mesh is the highest over its triangles taken one by one (#1599)', () => {
  // Rough ground of small triangles with one wide triangle and a wall across it.
  let state = 7
  const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647
  const size = 16
  const positions: number[] = []
  const index: number[] = []
  for (let row = 0; row <= size; row += 1) {
    for (let col = 0; col <= size; col += 1) positions.push(col * 0.5 + random() * 0.2, row * 0.5 + random() * 0.2, random() * 2)
  }
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const a = row * (size + 1) + col
      index.push(a, a + 1, a + size + 2, a, a + size + 2, a + size + 1)
    }
  }
  const more = positions.length / 3
  positions.push(-4, -4, 0.5, 12, -4, 1.5, 4, 12, 1, 3, 3, 0, 5, 4, 0, 5, 4, 4)
  index.push(more, more + 1, more + 2, more + 3, more + 4, more + 5)
  const mesh = { positions: Float32Array.from(positions), index: Uint32Array.from(index) }
  const heightMap = buildHeightMap(mesh.positions, mesh.index, { minX: -4, minY: -4, maxX: 12, maxY: 12 }, 0.5)

  for (const tool of [ball(1.5), flat(1.5), vBit(1.5, 60), taperedBall(1.5, 0.25, 8, 3), ball(0.2), flat(6)]) {
    const whole = buildExactCutterSupport(mesh, heightMap, tool, true)!
    const single = Array.from({ length: index.length / 3 }, (_, t) => (
      buildExactCutterSupport({ positions: mesh.positions, index: mesh.index.slice(t * 3, t * 3 + 3) }, heightMap, tool, true)!
    ))
    for (let n = 0; n < 200; n += 1) {
      const x = -7 + random() * 22
      const y = -7 + random() * 22
      const expected = Math.max(...single.map((support) => support.tipZAt(x, y, Number.NEGATIVE_INFINITY)))
      const actual = whole.tipZAt(x, y, Number.NEGATIVE_INFINITY)
      assert(actual === expected || Math.abs(actual - expected) < 1e-9, `${tool.type} ${tool.radius} at ${x}, ${y}: ${actual}, not ${expected}`)
    }
  }
})
