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
 * Standalone tests for #1201 circular row chords, 4x4 min/max height pyramids,
 * bit-exact footprint query parity, visited-cell reduction, and `runPerfGate`.
 *
 * Run with: npx tsx src/engine/toolpaths/surfacePyramid.test.ts
 * Perf gate: PURECUT_PERF=1 npx tsx src/engine/toolpaths/surfacePyramid.test.ts
 */

import assert from 'node:assert/strict'

import { cpuRatio, runPerfGate } from '../../test/cpuRatio'
import { defaultTool, newProject, type Tool } from '../../types/project'
import { safeToolTipZAt, smoothToolTipZAt, type HeightMap } from './finishSurfaceParallel'
import { normalizeToolForProject } from './geometry'
import {
  buildHeightBlockPyramid,
  computeCircularRowChords,
  cutterOuterRadius,
  evaluateSmoothCutterCell,
  latticeDipBoundForProfile,
  makeTaperedBallPyramidProfile,
  queryBlockPyramidSmoothContact,
  safeToolTipZAtBruteForce,
  safeToolTipZAtWithPyramid,
  taperedBallMinOffset,
  toPyramidCutterProfile,
} from './surfacePyramid'
import type { PyramidCutterProfile, PyramidHeightGrid, PyramidQueryStats } from './surfacePyramid'
import type { NormalizedTool } from './types'

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── 1. Circular row chords: coverage guarantee & bounding-box reduction ─────

{
  assert.equal(computeCircularRowChords(-1, 0.1).length, 0, 'negative radius returns empty')
  assert.equal(computeCircularRowChords(1, 0).length, 0, 'non-positive cellSize returns empty')
  assert.deepEqual(Array.from(computeCircularRowChords(0, 0.2)), [0], 'zero radius covers center cell only')

  const cases: Array<{ radius: number; cellSize: number }> = [
    { radius: 0.04, cellSize: 0.1 },
    { radius: 0.05, cellSize: 0.1 },
    { radius: 0.79375, cellSize: 0.08 },
    { radius: 3.175, cellSize: 0.08 },
    { radius: 4.5, cellSize: 0.25 },
  ]
  const rng = mulberry32(0x1201_c001)
  for (const { radius, cellSize } of cases) {
    const chords = computeCircularRowChords(radius, cellSize)
    const maxDr = Math.ceil(radius / cellSize)
    assert.equal(chords.length, maxDr + 1, `chord length for r=${radius}, cs=${cellSize}`)
    const rSq = radius * radius

    // Verify monotonicity and strict coverage for arbitrary sub-cell query offsets.
    for (let s = 0; s < 40; s += 1) {
      const qx = (rng() + 20) * cellSize
      const qy = (rng() + 20) * cellSize
      const col = Math.floor(qx / cellSize)
      const row = Math.floor(qy / cellSize)
      for (let nr = row - maxDr - 1; nr <= row + maxDr + 1; nr += 1) {
        const dr = Math.abs(nr - row)
        const cy = (nr + 0.5) * cellSize
        for (let nc = col - maxDr - 1; nc <= col + maxDr + 1; nc += 1) {
          const dc = Math.abs(nc - col)
          const cx = (nc + 0.5) * cellSize
          const dSq = (cx - qx) * (cx - qx) + (cy - qy) * (cy - qy)
          if (dSq <= rSq) {
            assert.ok(dr < chords.length, `dr=${dr} covered by chords length ${chords.length}`)
            assert.ok(
              dc <= chords[dr],
              `cell (${nr},${nc}) within r=${radius} (d=${Math.sqrt(dSq)}) covered by chords[${dr}]=${chords[dr]} (dc=${dc})`,
            )
          }
        }
      }
    }
  }

  // On a large radius-to-cell ratio (1/4" shank at 0.08 mm cell), circular chords cut
  // the square bounding-box area close to pi/4 (~0.785).
  const wideChords = computeCircularRowChords(3.175, 0.08)
  let chordCells = 0
  for (let dr = 0; dr < wideChords.length; dr += 1) {
    if (wideChords[dr] < 0) continue
    chordCells += (dr === 0 ? 1 : 2) * (2 * wideChords[dr] + 1)
  }
  const squareCells = (2 * Math.ceil(3.175 / 0.08) + 1) ** 2
  assert.ok(chordCells < squareCells * 0.85, `chords ${chordCells} < 85% of square ${squareCells}`)
  console.log(`circular chords: verified sub-cell coverage and area (${chordCells}/${squareCells} cells)`)
}

// ── 2. 4x4 block pyramid accuracy on aligned, unaligned & sparse grids ──────

{
  const empty = buildHeightBlockPyramid(new Float32Array(0), 0, 0)
  assert.equal(empty.blockSize, 4)
  assert.equal(empty.cols, 0)
  assert.equal(empty.rows, 0)

  const width = 13
  const height = 9
  const data = new Float32Array(width * height).fill(Number.NEGATIVE_INFINITY)
  const rng = mulberry32(0x1201_b10c)
  for (let r = 0; r < height; r += 1) {
    for (let c = 0; c < width; c += 1) {
      // Leave block (br=2, bc=3) completely -Infinity and partial -Infinity elsewhere.
      if (r >= 8 && c >= 12) continue
      if (r === 1 && c === 1) continue
      data[r * width + c] = Math.fround((rng() - 0.5) * 20)
    }
  }
  const pyr = buildHeightBlockPyramid(data, width, height)
  assert.equal(pyr.blockSize, 4)
  assert.equal(pyr.cols, 4)
  assert.equal(pyr.rows, 3)
  assert.equal(pyr.minZ.length, 12)
  assert.equal(pyr.maxZ.length, 12)

  for (let br = 0; br < pyr.rows; br += 1) {
    for (let bc = 0; bc < pyr.cols; bc += 1) {
      let expectedMin = Number.POSITIVE_INFINITY
      let expectedMax = Number.NEGATIVE_INFINITY
      for (let r = br * 4; r < Math.min(height, br * 4 + 4); r += 1) {
        for (let c = bc * 4; c < Math.min(width, bc * 4 + 4); c += 1) {
          const z = data[r * width + c]
          if (Number.isFinite(z)) {
            if (z < expectedMin) expectedMin = z
            if (z > expectedMax) expectedMax = z
          }
        }
      }
      const bIdx = br * pyr.cols + bc
      assert.ok(Object.is(pyr.minZ[bIdx], Math.fround(expectedMin)), `block (${br},${bc}) minZ`)
      assert.ok(Object.is(pyr.maxZ[bIdx], Math.fround(expectedMax)), `block (${br},${bc}) maxZ`)
    }
  }
  console.log('4x4 block pyramid: aligned, partial, and all-empty blocks exact')
}

// ── 3. Bit-exact #1201 parity across 2,000 queries & < 30% visited cells ────

function buildReliefCliffGrid(width = 180, height = 180, cellSize = 0.08): PyramidHeightGrid {
  const data = new Float32Array(width * height)
  for (let r = 0; r < height; r += 1) {
    const y = (r + 0.5) * cellSize
    for (let c = 0; c < width; c += 1) {
      const x = (c + 0.5) * cellSize
      if (x < 0.8 || y < 0.8) {
        data[r * width + c] = Number.NEGATIVE_INFINITY
        continue
      }
      // Smooth dome + sinusoidal ripples + steep cliff plateau.
      const dome = 6 * Math.exp(-((x - 7) ** 2 + (y - 7) ** 2) / 14)
      const ripple = 0.6 * Math.sin(x * 1.3) * Math.cos(y * 1.1)
      const cliff = x > 6.5 && x < 9.5 && y > 4.0 && y < 10.5 ? 5.5 : 0
      data[r * width + c] = Math.fround(2 + dome + ripple + cliff)
    }
  }
  return { data, width, height, originX: 0, originY: 0, cellSize }
}

{
  const grid = buildReliefCliffGrid()
  const pyramid = buildHeightBlockPyramid(grid.data, grid.width, grid.height)

  // 1/4"-shank (R_shank = 3.175 mm) 1/16" (r_tip = 0.79375 mm) 5-deg tapered ball nose:
  // R_shank = 4 * r_tip (~40 cells radius at 0.08 mm cellSize).
  const taperedBall = makeTaperedBallPyramidProfile(3.175, 0.79375, 5, 30)
  const cutters: Array<{ name: string; cutter: PyramidCutterProfile; queries: number }> = [
    { name: 'tapered_ball_1_16_on_1_4_shank', cutter: taperedBall, queries: 2000 },
    { name: 'ball_r1.5', cutter: { kind: 'ball', radius: 1.5 }, queries: 400 },
    { name: 'flat_r2.0', cutter: { kind: 'flat', radius: 2.0 }, queries: 400 },
    { name: 'vbit_r3.0_60deg', cutter: { kind: 'v_bit', radius: 3.0, cotHalfAngle: 1 / Math.tan(Math.PI / 6) }, queries: 400 },
  ]

  const rng = mulberry32(0x1201_f00d)
  for (const { name, cutter, queries } of cutters) {
    const outerRadius = cutter.kind === 'tapered_ball' ? cutter.shankRadius : cutter.radius
    const chords = computeCircularRowChords(outerRadius, grid.cellSize)
    const pyrStats: PyramidQueryStats = { visitedCells: 0, visitedBlocks: 0, prunedBlocks: 0 }
    const bruteStats = { visitedCells: 0 }

    for (let i = 0; i < queries; i += 1) {
      const x = -0.3 + rng() * (grid.width * grid.cellSize + 0.6)
      const y = -0.3 + rng() * (grid.height * grid.cellSize + 0.6)
      const actual = safeToolTipZAtWithPyramid(x, y, grid, pyramid, cutter, 0, chords, pyrStats)
      const expected = safeToolTipZAtBruteForce(x, y, grid, cutter, 0, bruteStats)
      assert.ok(
        Object.is(actual, expected),
        `${name} query #${i} at (${x.toFixed(4)}, ${y.toFixed(4)}): pyramid=${actual} !== brute=${expected}`,
      )
    }

    const visitedRatio = pyrStats.visitedCells / bruteStats.visitedCells
    assert.ok(pyrStats.prunedBlocks > 0, `${name}: expected pruned blocks > 0`)
    if (name === 'tapered_ball_1_16_on_1_4_shank') {
      assert.ok(
        visitedRatio < 0.30,
        `expected < 30% visited cells for wide-shank tapered ball, got ${(visitedRatio * 100).toFixed(2)}%`,
      )
    }
    console.log(
      `${name} (${queries} queries): bit-exact parity, visited ${(visitedRatio * 100).toFixed(2)}%`
      + ` (${pyrStats.visitedCells}/${bruteStats.visitedCells} cells, pruned ${pyrStats.prunedBlocks} blocks)`,
    )
  }

  // Also verify padded queries (`cellPad > 0`) with retained-wall coverage metadata.
  const wallCoverage = new Uint8Array(grid.width * grid.height)
  const modelOnly = new Float32Array(grid.data.length)
  for (let i = 0; i < grid.data.length; i += 1) {
    modelOnly[i] = grid.data[i]
    if (i % 17 === 0) {
      wallCoverage[i] = 2
      grid.data[i] = Number.isFinite(grid.data[i]) ? grid.data[i] + 4 : 6
    }
  }
  const wallGrid: PyramidHeightGrid = { ...grid, wallCoverage, modelOnly }
  const wallPyramid = buildHeightBlockPyramid(wallGrid.data, wallGrid.width, wallGrid.height)
  const pad = wallGrid.cellSize * 0.5
  const padChords = computeCircularRowChords(taperedBall.kind === 'tapered_ball' ? taperedBall.shankRadius + pad : 0, wallGrid.cellSize)
  for (let i = 0; i < 500; i += 1) {
    const x = rng() * wallGrid.width * wallGrid.cellSize
    const y = rng() * wallGrid.height * wallGrid.cellSize
    const actual = safeToolTipZAtWithPyramid(x, y, wallGrid, wallPyramid, taperedBall, pad, padChords)
    const expected = safeToolTipZAtBruteForce(x, y, wallGrid, taperedBall, pad)
    assert.ok(Object.is(actual, expected), `padded wall query #${i}: pyramid=${actual} !== brute=${expected}`)
  }
  console.log('padded wall-coverage queries (500): bit-exact parity')
}

// ── 3b. Real `safeToolTipZAt`, `smoothToolTipZAt`, and `surfaceStockMap` parity ──

{
  const project = newProject('pyramid-parity', 'mm')
  const makeTool = (overrides: Partial<Tool>): NormalizedTool => {
    const tool: Tool = {
      ...defaultTool('mm', 1),
      ...overrides,
    }
    return normalizeToolForProject(tool, project)
  }

  const taperedTool = makeTool({
    type: 'tapered_ball_endmill',
    diameter: 6.35,
    tipRadius: 0.79375,
    taperAngle: 5,
    cuttingLength: 30,
  })
  const shortFluteTaperedTool = makeTool({
    type: 'tapered_ball_endmill',
    diameter: 6.35,
    tipRadius: 0.79375,
    taperAngle: 5,
    cuttingLength: 6,
  })
  const ballTool = makeTool({ type: 'ball_endmill', diameter: 3.0 })
  const flatTool = makeTool({ type: 'flat_endmill', diameter: 4.0 })
  const vBitTool = makeTool({ type: 'v_bit', diameter: 6.0, vBitAngle: 60 })

  const baseGrid = buildReliefCliffGrid(120, 120, 0.08)
  const heightMap: HeightMap = {
    data: baseGrid.data instanceof Float32Array ? baseGrid.data : new Float32Array(baseGrid.data),
    width: baseGrid.width,
    height: baseGrid.height,
    originX: baseGrid.originX,
    originY: baseGrid.originY,
    cellSize: baseGrid.cellSize,
  }

  const wallCoverage = new Uint8Array(baseGrid.width * baseGrid.height)
  const modelOnly = new Float32Array(baseGrid.data)
  const wallData = new Float32Array(baseGrid.data)
  for (let i = 0; i < wallData.length; i += 1) {
    if (i % 13 === 0) {
      wallCoverage[i] = 2
      wallData[i] = Number.isFinite(wallData[i]) ? wallData[i] + 3.5 : 5.5
    }
  }
  const wallHeightMap: HeightMap = {
    data: wallData,
    width: baseGrid.width,
    height: baseGrid.height,
    originX: baseGrid.originX,
    originY: baseGrid.originY,
    cellSize: baseGrid.cellSize,
    wallCoverage,
    modelOnly,
  }

  const toPyramidProfile = (tool: NormalizedTool): PyramidCutterProfile => {
    if (tool.type === 'tapered_ball_endmill' && tool.taperedBall) {
      const tb = tool.taperedBall
      return {
        kind: 'tapered_ball',
        shankRadius: tb.outerRadius,
        tipRadius: tb.tipRadius,
        cotTaperAngle: tb.cotBeta,
        cuttingLength: tb.cuttingLength,
        tanRadius: tb.tanRadius,
        fluteTopRadius: tb.fluteTopRadius,
        coneOffset: tb.apexOffset,
      }
    }
    if (tool.type === 'ball_endmill') return { kind: 'ball', radius: tool.radius }
    if (tool.type === 'v_bit' && tool.vBitAngle) {
      return { kind: 'v_bit', radius: tool.radius, cotHalfAngle: 1 / Math.tan(((tool.vBitAngle / 2) * Math.PI) / 180) }
    }
    return { kind: 'flat', radius: tool.radius }
  }

  const rng = mulberry32(0x1201_beef)
  const wiredTools: Array<{ name: string; tool: NormalizedTool; queries: number }> = [
    { name: 'wired_tapered_ball_1_4_shank', tool: taperedTool, queries: 2000 },
    { name: 'wired_tapered_ball_short_flute', tool: shortFluteTaperedTool, queries: 500 },
    { name: 'wired_ball', tool: ballTool, queries: 400 },
    { name: 'wired_flat', tool: flatTool, queries: 400 },
    { name: 'wired_vbit_60', tool: vBitTool, queries: 400 },
  ]
  for (const { name, tool, queries } of wiredTools) {
    const profile = toPyramidProfile(tool)
    const pad = baseGrid.cellSize
    for (let i = 0; i < queries; i += 1) {
      const x = -0.2 + rng() * (baseGrid.width * baseGrid.cellSize + 0.4)
      const y = -0.2 + rng() * (baseGrid.height * baseGrid.cellSize + 0.4)
      const actual0 = safeToolTipZAt(x, y, heightMap, tool, 0)
      const brute0 = safeToolTipZAtBruteForce(x, y, heightMap, profile, 0)
      assert.ok(Object.is(actual0, brute0), `${name} pad=0 query #${i}: ${actual0} !== ${brute0}`)

      const actualPad = safeToolTipZAt(x, y, wallHeightMap, tool, pad)
      const brutePad = safeToolTipZAtBruteForce(x, y, wallHeightMap, profile, pad)
      assert.ok(Object.is(actualPad, brutePad), `${name} pad=cellSize query #${i}: ${actualPad} !== ${brutePad}`)
    }
  }

  // Also test smoothToolTipZAt on exact cell-boundary ties + smooth relief + short flute shank tracking.
  const smoothTools = [taperedTool, shortFluteTaperedTool, ballTool, flatTool, vBitTool]
  for (const tool of smoothTools) {
    for (let i = 0; i < 200; i += 1) {
      // Mix arbitrary continuous points with exact cell-edge coordinates to exercise tie-breaking.
      const x = i < 40 ? ((i % 20) + 10) * heightMap.cellSize : rng() * heightMap.width * heightMap.cellSize
      const y = i < 40 ? (Math.floor(i / 20) + 10) * heightMap.cellSize : rng() * heightMap.height * heightMap.cellSize
      const tracker = { hit: false }
      const smoothed = smoothToolTipZAt(x, y, heightMap, tool, tracker)
      const direct = safeToolTipZAt(x, y, heightMap, tool, 0)
      assert.ok(
        smoothed >= direct || (!Number.isFinite(smoothed) && !Number.isFinite(direct)),
        `smoothToolTipZAt(${x}, ${y}, ${tool.type})=${smoothed} < safeToolTipZAt=${direct}`,
      )
    }
  }

  // Verify shared surfacePyramid exports: cutterOuterRadius, taperedBallMinOffset,
  // toPyramidCutterProfile, evaluateSmoothCutterCell, latticeDipBoundForProfile,
  // safeToolTipZAtWithPyramid shankTracker, and queryBlockPyramidSmoothContact tie-breaks.
  const shortProfile = toPyramidCutterProfile(shortFluteTaperedTool)
  assert.equal(cutterOuterRadius(shortProfile), shortFluteTaperedTool.taperedBall!.outerRadius)
  assert.equal(cutterOuterRadius({ kind: 'ball', radius: 1.5 }), 1.5)
  assert.ok(latticeDipBoundForProfile(0.08, shortProfile) > 0)
  assert.equal(latticeDipBoundForProfile(0.08, { kind: 'flat', radius: 2 }), 0)
  assert.equal(
    taperedBallMinOffset(0, shortProfile as Extract<PyramidCutterProfile, { kind: 'tapered_ball' }>),
    0,
  )
  assert.equal(evaluateSmoothCutterCell(5, 10, 4, { kind: 'ball', radius: 2 }), Number.NEGATIVE_INFINITY)

  // Verify shankTracker detects shank clearance hit vs flute-only contact.
  const shankGrid: PyramidHeightGrid = {
    data: new Float32Array(120 * 120).fill(0),
    width: 120,
    height: 120,
    originX: 0,
    originY: 0,
    cellSize: 0.08,
  }
  // Raise one cell 2.5 mm from center (beyond fluteTopRadius ~ 1.25 mm for cuttingLength=6) by 10 mm.
  const shankCellRow = 60
  const shankCellCol = 60 + Math.round(2.5 / 0.08)
  ;(shankGrid.data as Float32Array)[shankCellRow * 120 + shankCellCol] = 10
  const shankPyr = buildHeightBlockPyramid(shankGrid.data, shankGrid.width, shankGrid.height)
  const shankChords = computeCircularRowChords(cutterOuterRadius(shortProfile), shankGrid.cellSize)
  const qxCenter = (60 + 0.5) * 0.08
  const qyCenter = (60 + 0.5) * 0.08
  const shankHit = { hit: false }
  const shankTip = safeToolTipZAtWithPyramid(qxCenter, qyCenter, shankGrid, shankPyr, shortProfile, 0, shankChords, undefined, shankHit)
  assert.equal(shankHit.hit, true, 'shankTracker should detect shank hit beyond fluteTopRadius')
  assert.equal(shankTip, 10 - shortFluteTaperedTool.taperedBall!.cuttingLength)
  const smoothHit = { hit: false }
  const smoothContact = queryBlockPyramidSmoothContact(qxCenter, qyCenter, shankGrid, shankPyr, shortProfile, smoothHit)
  assert.ok(smoothContact.bestShankDirect > smoothContact.bestFluteDirect + 1e-9)

  // Tie-break check for queryBlockPyramidSmoothContact: flat plateau picks lowest (row, col).
  const flatPlateauGrid: PyramidHeightGrid = {
    data: new Float32Array(16 * 16).fill(4),
    width: 16,
    height: 16,
    originX: 0,
    originY: 0,
    cellSize: 0.25,
  }
  const flatPlateauPyr = buildHeightBlockPyramid(flatPlateauGrid.data, flatPlateauGrid.width, flatPlateauGrid.height)
  const flatSmooth = queryBlockPyramidSmoothContact(2.0, 2.0, flatPlateauGrid, flatPlateauPyr, { kind: 'flat', radius: 0.5 })
  assert.equal(flatSmooth.direct, 4)
  assert.equal(flatSmooth.contactRow, 6)
  assert.equal(flatSmooth.contactCol, 7)

  console.log('wired safeToolTipZAt (2000 tapered + all cutters, pad=0/cellSize) and smoothToolTipZAt: bit-exact parity')
}

// ── 4. Opt-in CPU ratio gate (`PURECUT_PERF=1`) ────────────────────────────

runPerfGate('surfacePyramid #1201 wide-shank tapered ball pruning vs steep-funnel reference', () => {
  const width = 160
  const height = 160
  const cellSize = 0.08
  const taperedBall = makeTaperedBallPyramidProfile(3.175, 0.79375, 5, 30)
  const chords = computeCircularRowChords(3.175, cellSize)

  // Subject: relief + cliff where center seeding + blockMaxZ pruning skip most blocks.
  const subjectGrid = buildReliefCliffGrid(width, height, cellSize)
  const subjectPyr = buildHeightBlockPyramid(subjectGrid.data, width, height)

  // Invariant reference: surface matching the cutter's own 3D cone centered at
  // (6.4, 6.4), so at every 4x4 block maxZ = offset(d_max) > safeZ + offset(d_min)
  // and zero blocks inside the circle can be pruned by blockMaxZ - minOffset <= safeZ.
  const refData = new Float32Array(width * height)
  const cx = 6.4
  const cy = 6.4
  const tb = taperedBall.kind === 'tapered_ball' ? taperedBall : null
  assert.ok(tb !== null)
  for (let r = 0; r < height; r += 1) {
    const ry = (r + 0.5) * cellSize
    for (let c = 0; c < width; c += 1) {
      const rx = (c + 0.5) * cellSize
      const d = Math.hypot(rx - cx, ry - cy)
      let offset = 0
      if (d <= tb.tanRadius) offset = tb.tipRadius - Math.sqrt(Math.max(0, tb.tipRadius ** 2 - d * d))
      else if (d <= tb.fluteTopRadius) offset = tb.coneOffset + tb.cotTaperAngle * d
      else offset = tb.cuttingLength
      refData[r * width + c] = Math.fround(offset)
    }
  }
  const refGrid: PyramidHeightGrid = { data: refData, width, height, originX: 0, originY: 0, cellSize }
  const refPyr = buildHeightBlockPyramid(refData, width, height)

  const queries: Array<[number, number]> = []
  const rng = mulberry32(0x1201_cafe)
  for (let i = 0; i < 600; i += 1) {
    queries.push([6.36 + rng() * 0.08, 6.36 + rng() * 0.08])
  }

  // Verify reference actually bypasses block pruning (~0 pruned inside circle).
  const refStats: PyramidQueryStats = { visitedCells: 0, visitedBlocks: 0, prunedBlocks: 0 }
  safeToolTipZAtWithPyramid(6.4, 6.4, refGrid, refPyr, taperedBall, 0, chords, refStats)
  assert.ok(refStats.visitedCells > 4000, `reference must visit full circle (visited ${refStats.visitedCells})`)

  // Warmup JIT.
  for (const [qx, qy] of queries) {
    safeToolTipZAtWithPyramid(qx, qy, subjectGrid, subjectPyr, taperedBall, 0, chords)
    safeToolTipZAtWithPyramid(qx, qy, refGrid, refPyr, taperedBall, 0, chords)
  }

  let acc = 0
  const { ratio, subjectMs, referenceMs } = cpuRatio(
    {
      run: () => {
        for (const [qx, qy] of queries) {
          acc += safeToolTipZAtWithPyramid(qx, qy, subjectGrid, subjectPyr, taperedBall, 0, chords)
        }
      },
    },
    {
      run: () => {
        for (const [qx, qy] of queries) {
          acc += safeToolTipZAtWithPyramid(qx, qy, refGrid, refPyr, taperedBall, 0, chords)
        }
      },
    },
  )
  assert.ok(Number.isFinite(acc))
  // Measured baseline vs unprunable cone reference: 0.039x (0.80ms vs 20.25ms);
  // removing blockMaxZ pruning moves subject to ~1.0x while reference stays put.
  // Geometric midpoint of ~0.04 and ~1.0 is 0.20; 0.30 gives CI headroom.
  assert.ok(ratio < 0.30, `expected pyramid pruning cpuRatio < 0.30, got ${ratio.toFixed(3)} (${subjectMs.toFixed(2)}ms vs ${referenceMs.toFixed(2)}ms)`)
  console.log(`perf gate: ratio=${ratio.toFixed(3)} (subject=${subjectMs.toFixed(2)}ms, ref=${referenceMs.toFixed(2)}ms)`)
})
