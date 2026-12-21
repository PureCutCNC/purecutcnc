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
 * Simulation, edge-crossing, winner-shader (`vec4 uMoveTools[8]`), tool mesh,
 * model deviation, and GRBL Verify tests for `tapered_ball_endmill`.
 *
 * Run with: npx tsx src/engine/simulation/taperedBallSimulation.test.ts
 */

import { equal, ok } from 'node:assert/strict'
import * as THREE from 'three'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { validateMachineDefinition } from '../gcode/types'
import { verifyExportedOperation } from '../gcode/exportParity'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { activeSetup } from '../../store/helpers/activeFace'
import { syncProjectSetups } from '../../store/helpers/setups'
import {
  taperedBallGeometry,
  taperedBallSurfaceOffset,
  type TaperedBallProfile,
} from '../../taperedBallGeometry'
import { projectWithFeatures } from '../../test/projectFixtures'
import { getOperationSafeZ } from '../toolpaths/geometry'
import { newProject, rectProfile, type Project, type SketchFeature, type Tool } from '../../types/project'
import { runVerification } from '../../app/verify/verifyRun'
import { VERIFY_COMPARISONS } from '../../app/verify/verifyRequest'
import { computeSimulationResult } from '../../app/simulationCompute'
import { buildSimulationSetupInput } from '../../app/simulationSetup'
import type { ToolpathMove, ToolpathResult } from '../toolpaths/types'
import { SweptCutter, cutterProfileCode, decodeCrossingPosition } from './edgeCrossings'
import { compileScalarGlsl } from './glslScalar.testSupport'
import { createSimulationGrid } from './grid'
import { MOVE_TABLE_STRIDE } from './moveTable'
import { expectedScallopHeight, verifyAgainstModel } from './modelDeviation'
import { PlaybackController } from './playback'
import { applyMoveToGrid, replayItemsIntoGrid, simulateOperationHeightfield } from './replay'
import { buildToolMesh, disposeToolMesh } from './toolMesh'
import { cutterSurfaceZ } from './tools'
import type { SimulationGrid } from './types'
import { WINNER_CUT_GLSL, WINNER_NO_CUT, WINNER_SURFACE_GLSL } from './winnerShader'
import { createWinnerShading, moveToolCutLength, moveToolUniform } from './winnerShading'
import { THEME_PALETTES } from '../../theme/palette'

let seed = 1395
function random(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 4294967296
}

const move = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): ToolpathMove => ({
  kind: 'cut',
  from: { x: x0, y: y0, z: z0 },
  to: { x: x1, y: y1, z: z1 },
})

function makeTestGrid(originX: number, originY: number, cellSize: number, cols: number, rows: number, stockTopZ: number, stockBottomZ = 0): SimulationGrid {
  return { originX, originY, cellSize, cols, rows, stockBottomZ, stockTopZ, topZ: new Float32Array(cols * rows).fill(stockTopZ) }
}

function near(actual: number, expected: number, tolerance: number, label: string): void {
  ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`,
  )
}

/** Independent golden-section oracle over the 3D swept chord for `< 0.2 um` verification. */
function goldenSectionMoveCutZ(
  m: ToolpathMove,
  profile: TaperedBallProfile,
  px: number,
  py: number,
  maxT = 1,
): number {
  const dx = m.to.x - m.from.x
  const dy = m.to.y - m.from.y
  const dz = m.to.z - m.from.z
  const lenSq = dx * dx + dy * dy
  const rOuter = profile.outerRadius
  if (lenSq <= 1e-12) {
    const d = Math.hypot(px - m.from.x, py - m.from.y)
    if (d > rOuter + 1e-9) return Infinity
    return Math.min(m.from.z, m.from.z + dz * maxT) + taperedBallSurfaceOffset(profile, d)
  }
  const tProj = Math.max(0, Math.min(maxT, ((px - m.from.x) * dx + (py - m.from.y) * dy) / lenSq))
  const dProj = Math.hypot(px - (m.from.x + dx * tProj), py - (m.from.y + dy * tProj))
  if (dProj > rOuter + 1e-9) return Infinity

  const len = Math.sqrt(lenSq)
  const relX = px - m.from.x
  const relY = py - m.from.y
  const u = (relX * dx + relY * dy) / len
  const c = (relX * dy - relY * dx) / len
  const rSec = Math.sqrt(Math.max(0, rOuter * rOuter - c * c))
  const tLo = Math.max(0, Math.min(maxT, (u - rSec) / len))
  const tHi = Math.max(tLo, Math.min(maxT, (u + rSec) / len))

  const evalAt = (t: number): number => {
    const ex = px - (m.from.x + dx * t)
    const ey = py - (m.from.y + dy * t)
    const d = Math.min(rOuter, Math.hypot(ex, ey))
    return m.from.z + dz * t + taperedBallSurfaceOffset(profile, d)
  }

  // Dense scan + local golden-section refinement around local-minimum candidates
  // so 2-minimum short-flute envelopes and kinks/endpoints cannot fool it.
  const steps = 256
  const sampleTs: number[] = []
  const sampleZs: number[] = []
  let bestT = tLo
  let bestZ = evalAt(tLo)
  sampleTs.push(tLo)
  sampleZs.push(bestZ)
  for (let i = 1; i <= steps; i += 1) {
    const t = tLo + ((tHi - tLo) * i) / steps
    const z = evalAt(t)
    sampleTs.push(t)
    sampleZs.push(z)
    if (z < bestZ) {
      bestZ = z
      bestT = t
    }
  }
  const phi = (Math.sqrt(5) - 1) / 2
  const refineBracket = (lo: number, hi: number): number => {
    let a = Math.max(tLo, lo)
    let b = Math.min(tHi, hi)
    let x1 = b - phi * (b - a)
    let x2 = a + phi * (b - a)
    let f1 = evalAt(x1)
    let f2 = evalAt(x2)
    for (let iter = 0; iter < 24; iter += 1) {
      if (f1 < f2) {
        b = x2
        x2 = x1
        f2 = f1
        x1 = b - phi * (b - a)
        f1 = evalAt(x1)
      } else {
        a = x1
        x1 = x2
        f1 = f2
        x2 = a + phi * (b - a)
        f2 = evalAt(x2)
      }
    }
    return Math.min(f1, f2, evalAt(a), evalAt(b))
  }
  const span = (tHi - tLo) / steps
  bestZ = Math.min(bestZ, refineBracket(bestT - span, bestT + span))
  for (let i = 1; i < sampleZs.length - 1; i += 1) {
    if (sampleZs[i] <= sampleZs[i - 1] && sampleZs[i] <= sampleZs[i + 1]) {
      bestZ = Math.min(bestZ, refineBracket(sampleTs[i - 1]!, sampleTs[i + 1]!))
    }
  }
  return Math.min(bestZ, evalAt(tLo), evalAt(tHi))
}

function testCutterSurfaceZAndTangency(): void {
  const inchProfile = taperedBallGeometry({
    diameter: 0.25,
    tipRadius: 0.03125,
    taperAngle: 5,
    cuttingLength: 1.25,
  })!
  const mmProfile = taperedBallGeometry({
    diameter: 6,
    tipRadius: 0.5,
    taperAngle: 7.5,
    cuttingLength: 28,
  })!
  const steepProfile = taperedBallGeometry({
    diameter: 8,
    tipRadius: 1,
    taperAngle: 25,
    cuttingLength: 20,
  })!

  for (const profile of [inchProfile, mmProfile, steepProfile]) {
    equal(cutterSurfaceZ('tapered_ball_endmill', profile.outerRadius, 10, profile.outerRadius + 0.01, null, profile), null)
    equal(cutterSurfaceZ('tapered_ball_endmill', profile.outerRadius, 10, 0, null), null)
    near(cutterSurfaceZ('tapered_ball_endmill', profile.outerRadius, 10, 0, null, profile)!, 10, 1e-12, 'tip at d=0')

    // C1 tangency in value and derivative at d_tan.
    const dTan = profile.tanRadius
    const eps = 1e-8 * profile.tipRadius
    const zAtTan = cutterSurfaceZ('tapered_ball_endmill', profile.outerRadius, 0, dTan, null, profile)!
    const zSphere = profile.tipRadius - Math.sqrt(profile.tipRadius * profile.tipRadius - dTan * dTan)
    const zCone = profile.apexOffset + profile.cotBeta * dTan
    near(zAtTan, zSphere, 1e-12, 'value at d_tan (sphere)')
    near(zAtTan, zCone, 1e-12, 'value at d_tan (cone)')

    const zLeft = cutterSurfaceZ('tapered_ball_endmill', profile.outerRadius, 0, dTan - eps, null, profile)!
    const zRight = cutterSurfaceZ('tapered_ball_endmill', profile.outerRadius, 0, dTan + eps, null, profile)!
    const leftSlope = (zAtTan - zLeft) / eps
    const rightSlope = (zRight - zAtTan) / eps
    near(leftSlope, profile.cotBeta, 1e-3, 'left slope at d_tan')
    near(rightSlope, profile.cotBeta, 1e-6, 'right slope at d_tan')

    // Sample points along the whole radius.
    for (let i = 0; i <= 20; i += 1) {
      const d = (profile.outerRadius * i) / 20
      const z = cutterSurfaceZ('tapered_ball_endmill', profile.outerRadius, 5, d, null, profile)!
      near(z, 5 + taperedBallSurfaceOffset(profile, d), 1e-12, `cutterSurfaceZ at d=${d}`)
    }
  }
  console.log('cutterSurfaceZ & C1 tangency: PASSED')
}

function testReplayKernelAndSubdivision(): void {
  const profile = taperedBallGeometry({
    diameter: 6,
    tipRadius: 0.75,
    taperAngle: 15,
    cuttingLength: 24,
  })!

  // Moves covering horizontal, stationary, gentle sloped (sphere + cone), and steep sloped (|m| >= cot(beta)).
  const cotB = profile.cotBeta // ~3.732
  const testMoves: ToolpathMove[] = [
    move(5, 5, 18, 25, 12, 18), // horizontal
    move(10, 15, 20, 10, 15, 12), // plunge
    move(4, 20, 16, 28, 26, 12), // gentle descending (sphere & cone stationary zones)
    move(28, 8, 12, 6, 26, 18), // gentle ascending
    move(14, 4, 18, 18, 8, 2), // steep descending: |m| > cot(15)
    move(20, 22, 4, 23, 25, 22), // steep ascending: |m| > cot(15)
  ]

  for (const m of testMoves) {
    const singleGrid = makeTestGrid(0, 0, 0.5, 64, 64, 25)
    applyMoveToGrid(singleGrid, m, profile.outerRadius, 'tapered_ball_endmill', null, m, 1, undefined, undefined, profile)
    equal(singleGrid.profiledCutterReplay, undefined, 'tapered_ball_endmill must keep profiledCutterReplay false/undefined')

    // Compare every cell against the 3D golden-section oracle.
    let cutCells = 0
    for (let row = 0; row < singleGrid.rows; row += 1) {
      const py = singleGrid.originY + (row + 0.5) * singleGrid.cellSize
      for (let col = 0; col < singleGrid.cols; col += 1) {
        const px = singleGrid.originX + (col + 0.5) * singleGrid.cellSize
        const oracleZ = Math.max(0, Math.min(25, goldenSectionMoveCutZ(m, profile, px, py)))
        const simZ = singleGrid.topZ[row * singleGrid.cols + col]
        near(simZ, Math.fround(oracleZ), 1e-4, `cell (${col},${row})`)
        if (simZ < 25) cutCells += 1
      }
    }
    ok(cutCells > 20, 'move must cut cells')

    // Verify subdivision invariance across 7 and 53 pieces.
    for (const parts of [7, 53]) {
      const subGrid = makeTestGrid(0, 0, 0.5, 64, 64, 25)
      for (let i = 0; i < parts; i += 1) {
        const t0 = i / parts
        const t1 = (i + 1) / parts
        const piece: ToolpathMove = {
          kind: 'cut',
          from: {
            x: m.from.x + (m.to.x - m.from.x) * t0,
            y: m.from.y + (m.to.y - m.from.y) * t0,
            z: m.from.z + (m.to.z - m.from.z) * t0,
          },
          to: {
            x: m.from.x + (m.to.x - m.from.x) * t1,
            y: m.from.y + (m.to.y - m.from.y) * t1,
            z: m.from.z + (m.to.z - m.from.z) * t1,
          },
        }
        applyMoveToGrid(subGrid, piece, profile.outerRadius, 'tapered_ball_endmill', null, piece, 1, undefined, undefined, profile)
      }
      let diffs = 0
      for (let idx = 0; idx < singleGrid.topZ.length; idx += 1) {
        if (Math.abs(singleGrid.topZ[idx] - subGrid.topZ[idx]) > 1e-5) diffs += 1
      }
      equal(diffs, 0, `subdivision (${parts}) must match unsplit sloped move (${cotB.toFixed(2)})`)
    }
  }
  console.log('replay kernel & subdivision invariance: PASSED')
}

function testEdgeCrossingsAndSweptCutter(): void {
  equal(cutterProfileCode('tapered_ball_endmill'), 5, 'cutterProfileCode must be 5')

  const profile = taperedBallGeometry({
    diameter: 6,
    tipRadius: 0.75,
    taperAngle: 12,
    cuttingLength: 24,
  })!

  const cutter = new SweptCutter()
  const slopedMove = move(4, 5, 12, 22, 11, 6)
  const dx = slopedMove.to.x - slopedMove.from.x
  const dy = slopedMove.to.y - slopedMove.from.y
  const dz = slopedMove.to.z - slopedMove.from.z
  const lenSq = dx * dx + dy * dy
  cutter.set(
    slopedMove.from.x, slopedMove.from.y, slopedMove.from.z, dx, dy, dz,
    1 / lenSq, false, Math.min(slopedMove.from.z, slopedMove.to.z),
    (profile.outerRadius + 1e-9) ** 2, profile.outerRadius, 5, 0, 0, undefined, profile,
  )

  // Verify cutAt matches golden-section oracle and exitFraction hits level accurately.
  for (let i = 0; i < 30; i += 1) {
    const px = 2 + random() * 22
    const py = 2 + random() * 12
    const cut = cutter.cutAt(px, py)
    const oracle = goldenSectionMoveCutZ(slopedMove, profile, px, py)
    if (oracle === Infinity) {
      equal(cut, Infinity, 'outside reach returns Infinity')
      continue
    }
    near(cut, oracle, 1e-6, `SweptCutter.cutAt (${px.toFixed(2)}, ${py.toFixed(2)})`)
    if (cut < 11) {
      // Step outward perpendicular to the move until outside, verify exitFraction hits level.
      const len = Math.sqrt(lenSq)
      const nx = px + (-dy / len) * 3.5
      const ny = py + (dx / len) * 3.5
      const level = cut + 1.2
      if (cutter.cutAt(nx, ny) > level) {
        const frac = cutter.exitFraction(px, py, nx, ny, level)
        const ex = px + (nx - px) * frac
        const ey = py + (ny - py) * frac
        const atExit = cutter.cutAt(ex, ey)
        if (atExit < Infinity) {
          near(atExit, level, 2e-2, 'sloped exitFraction matches level')
        }
      }
    }
  }

  // Horizontal exitFraction closed-form check.
  cutter.set(5, 10, 4, 20, 0, 0, 1 / 400, false, 4, (profile.outerRadius + 1e-9) ** 2, profile.outerRadius, 5, 0, 0, undefined, profile)
  for (const level of [4.2, 6.0, 9.0, 20.0]) {
    const frac = cutter.exitFraction(15, 10, 15, 14, level)
    const ey = 10 + 4 * frac
    const cutAtExit = cutter.cutAt(15, ey)
    if (level <= 4 + taperedBallSurfaceOffset(profile, profile.outerRadius)) {
      near(cutAtExit, level, 1e-6, `horizontal exitFraction level=${level}`)
    } else {
      near(ey - 10, profile.outerRadius, 1e-6, 'above cutter top exits at R_shank')
    }
  }

  // Static replay populates edgeCrossings on a tapered-ball cut.
  const project = newProject('tb-crossings', 'mm')
  const grid = createSimulationGrid(project, { targetLongAxisCells: 120 })
  replayItemsIntoGrid(grid, [{
    operationId: 'op1',
    operationName: 'tb',
    toolRef: 't1',
    toolType: 'tapered_ball_endmill',
    toolRadius: profile.outerRadius,
    vBitAngle: null,
    taperedBall: profile,
    toolpath: { operationId: 'op1', moves: [move(10, 20, 5, 30, 20, 5)], warnings: [], bounds: null },
  }])
  let crossingCount = 0
  for (let i = 0; i < grid.edgeCrossings!.length; i += 4) {
    if (grid.edgeCrossings![i] !== 0) {
      const pos = decodeCrossingPosition(grid.edgeCrossings![i])
      ok(pos >= 0 && pos <= 1, 'decoded crossing position in [0, 1]')
      crossingCount += 1
    }
    if (grid.edgeCrossings![i + 2] !== 0) crossingCount += 1
  }
  ok(crossingCount > 0, 'tapered ball replay must record wall edge crossings')
  console.log('edgeCrossings & SweptCutter: PASSED')
}

function testVec4ShaderParityAndWinnerShading(): void {
  ok(WINNER_SURFACE_GLSL.includes('uniform vec4 uMoveTools[8];'), 'WINNER_SURFACE_GLSL must widen uMoveTools to vec4')
  ok(!WINNER_SURFACE_GLSL.includes('uniform vec3 uMoveTools'), 'WINNER_SURFACE_GLSL must not retain vec3 uMoveTools')
  ok(WINNER_SURFACE_GLSL.includes('uniform float uMoveToolCutLengths[8];'), 'WINNER_SURFACE_GLSL must carry uMoveToolCutLengths')

  const glsl = compileScalarGlsl(WINNER_CUT_GLSL)
  const winnerCutZ = glsl.winnerCutZ as (...args: Array<number | boolean>) => number
  const winnerCutSlope = glsl.winnerCutSlope as (...args: Array<number | boolean>) => number

  const profiles = [
    taperedBallGeometry({ diameter: 6, tipRadius: 0.75, taperAngle: 5, cuttingLength: 28 })!,
    taperedBallGeometry({ diameter: 8, tipRadius: 1.0, taperAngle: 18, cuttingLength: 20 })!,
    taperedBallGeometry({ diameter: 0.25, tipRadius: 0.03125, taperAngle: 5, cuttingLength: 1.25 })!,
  ]

  let checked = 0
  for (const profile of profiles) {
    const scale = profile.outerRadius / 3
    for (let n = 0; n < 250; n += 1) {
      const m = move(
        random() * 10 * scale,
        random() * 10 * scale,
        (2 + random() * 6) * scale,
        random() * 10 * scale,
        random() * 10 * scale,
        (2 + random() * 6) * scale,
      )
      if (n % 7 === 0) {
        m.to.x = m.from.x
        m.to.y = m.from.y
      }
      if (n % 5 === 0) {
        // Force steep |dz/L| > cot(beta) cases
        m.to.z = m.from.z + (n % 2 === 0 ? 1 : -1) * 15 * scale
      }
      const px = random() * 10 * scale
      const py = random() * 10 * scale
      for (const maxT of [1, 0.45]) {
        const truncated: ToolpathMove = {
          kind: 'cut',
          from: { ...m.from },
          to: {
            x: m.from.x + (m.to.x - m.from.x) * maxT,
            y: m.from.y + (m.to.y - m.from.y) * maxT,
            z: m.from.z + (m.to.z - m.from.z) * maxT,
          },
        }
        const stockTop = Math.fround(100 * scale)
        const cell = makeTestGrid(px - 0.5, py - 0.5, 1, 1, 1, stockTop)
        applyMoveToGrid(cell, truncated, profile.outerRadius, 'tapered_ball_endmill', null, truncated, 1, undefined, undefined, profile)
        const toolEntry = {
          toolType: 'tapered_ball_endmill' as const,
          toolRadius: profile.outerRadius,
          vBitAngle: null,
          taperedBall: profile,
        }
        const tool = moveToolUniform(toolEntry)
        const cutLength = moveToolCutLength(toolEntry)
        ok(tool instanceof THREE.Vector4, 'moveToolUniform returns Vector4')
        equal(tool.x, 5)
        equal(tool.y, profile.outerRadius)
        near(tool.z, profile.cotBeta, 1e-12, 'uMoveTools.z = cot(beta)')
        near(tool.w, profile.tipRadius, 1e-12, 'uMoveTools.w = r_tip')
        near(cutLength, profile.cuttingLength, 1e-12, 'uMoveToolCutLengths = cuttingLength')

        const shader = winnerCutZ(
          m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
          tool.x, tool.y, tool.z, tool.w, cutLength, px, py, 0, maxT,
        )
        const kernel = cell.topZ[0] === stockTop ? WINNER_NO_CUT : cell.topZ[0]
        if (shader >= WINNER_NO_CUT) {
          ok(
            kernel >= WINNER_NO_CUT || kernel >= stockTop - 1e-6,
            `shader misses a cut kernel makes: kernel=${kernel}, stockTop=${stockTop}`,
          )
          continue
        }
        near(shader, Math.min(kernel, stockTop), 1e-4, `shader vs kernel (maxT=${maxT})`)

        const e = 1e-5 * scale
        for (const alongX of [true, false]) {
          const slope = winnerCutSlope(
            m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
            tool.x, tool.y, tool.z, tool.w, cutLength, px, py, 0, maxT, alongX,
          )
          const ahead = winnerCutZ(
            m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
            tool.x, tool.y, tool.z, tool.w, cutLength, px + (alongX ? e : 0), py + (alongX ? 0 : e), 0, maxT,
          )
          const behind = winnerCutZ(
            m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
            tool.x, tool.y, tool.z, tool.w, cutLength, px - (alongX ? e : 0), py - (alongX ? 0 : e), 0, maxT,
          )
          if (ahead >= WINNER_NO_CUT || behind >= WINNER_NO_CUT) continue
          const numeric = (ahead - behind) / (2 * e)
          if (Math.abs((ahead - shader) / e - (shader - behind) / e) > 1e-2 * Math.max(1, Math.abs(numeric))) continue
          near(slope, numeric, 1e-3 * Math.max(1, Math.abs(numeric)), `winnerCutSlope (maxT=${maxT}, alongX=${alongX})`)
        }
        checked += 1
      }
    }
  }
  ok(checked > 400, `checked enough interior tapered ball points (${checked})`)

  // WinnerShading creation succeeds on tapered ball block grid (profiledCutterReplay stays false).
  const project = newProject('tb-winners', 'mm')
  const grid = createSimulationGrid(project, { targetLongAxisCells: 120 })
  const tb = profiles[0]
  const rasterMoves: ToolpathMove[] = []
  for (let k = 0; k < 20; k += 1) {
    const x = grid.originX + 4 + k * 0.8
    rasterMoves.push(move(x, grid.originY + 2, 12, x, grid.originY + 28, 6))
  }
  replayItemsIntoGrid(grid, [{
    operationId: 'finish',
    operationName: 'finish',
    toolRef: 'tb',
    toolType: 'tapered_ball_endmill',
    toolRadius: tb.outerRadius,
    vBitAngle: null,
    taperedBall: tb,
    toolpath: { operationId: 'finish', moves: rasterMoves, warnings: [], bounds: null },
  }])
  equal(grid.profiledCutterReplay, undefined)
  const shading = createWinnerShading(grid)
  ok(shading !== null, 'createWinnerShading must be active for tapered_ball_endmill')
  const toolUniforms = shading.uniforms.uMoveTools.value as THREE.Vector4[]
  equal(toolUniforms.length, 8)
  ok(toolUniforms[0] instanceof THREE.Vector4)
  equal(toolUniforms[0].x, 5)
  equal(toolUniforms[0].y, tb.outerRadius)
  near(toolUniforms[0].z, tb.cotBeta, 1e-12, 'shading uniform cotBeta')
  near(toolUniforms[0].w, tb.tipRadius, 1e-12, 'shading uniform tipRadius')
  equal(toolUniforms[1].w, 0, 'unused slots keep .w === 0')
  const cutLengthUniforms = shading.uniforms.uMoveToolCutLengths.value as number[]
  equal(cutLengthUniforms.length, 8)
  near(cutLengthUniforms[0], tb.cuttingLength, 1e-12, 'shading uniform cuttingLength')
  equal(cutLengthUniforms[1], 0, 'unused cut-length slots stay 0')
  ok(grid.moveTable!.data[3] === 0 && grid.moveTable!.count === rasterMoves.length)
  void MOVE_TABLE_STRIDE
  shading.dispose()
  console.log('vec4 uMoveTools[8] & GLSL parity: PASSED')
}

function testToolMesh(): void {
  const profile = taperedBallGeometry({
    diameter: 6,
    tipRadius: 0.75,
    taperAngle: 5,
    cuttingLength: 28,
  })!
  const group = buildToolMesh({
    toolType: 'tapered_ball_endmill',
    toolRadius: profile.outerRadius,
    vBitAngle: null,
    taperedBall: profile,
    cutLength: 28,
    shankLength: 12,
    threePalette: THEME_PALETTES.dark.three,
  })
  // Spherical tip + tapered frustum + upper flute (if any) + shank >= 3 meshes.
  ok(group.children.length >= 3, `expected >= 3 meshes in tapered ball toolMesh, got ${group.children.length}`)
  const box = new THREE.Box3().setFromObject(group)
  near(box.min.y, 0, 1e-3, 'toolMesh tip sits at y=0')
  near(box.max.y, 40, 1e-3, 'toolMesh top sits at cutLength + shankLength')
  near(box.max.x, profile.outerRadius * 1.05, 1e-2, 'toolMesh shank radius matches')
  disposeToolMesh(group)
  console.log('toolMesh tapered_ball_endmill: PASSED')
}

async function testModelDeviationAndGrblVerify(): Promise<void> {
  const tbTool: Tool = {
    id: 'tb-quarter-inch',
    name: '1/16" 5deg Tapered Ball',
    units: 'inch',
    type: 'tapered_ball_endmill',
    diameter: 0.25,
    tipRadius: 0.03125,
    taperAngle: 5,
    cuttingLength: 1.25,
    vBitAngle: null,
    flutes: 2,
    material: 'carbide',
    defaultRpm: 18000,
    defaultFeed: 60,
    defaultPlungeFeed: 20,
    defaultStepdown: 0.05,
    defaultStepover: 0.15,
    maxCutDepth: 1.25,
  }
  const profile = taperedBallGeometry(tbTool)!

  // expectedScallopHeight uses tipRadius, not outerRadius.
  const scallop = expectedScallopHeight(
    { kind: 'finish_surface', stepover: 0.2, finishScallopHeight: undefined },
    { toolType: 'tapered_ball_endmill', toolRadius: profile.outerRadius, taperedBall: profile },
  )
  // Stepover 0.2 * (2 * 0.03125) = 0.0125 -> cusp = r - sqrt(r^2 - (s/2)^2)
  const expectedCusp = 0.03125 - Math.sqrt(0.03125 ** 2 - 0.00625 ** 2)
  near(scallop, expectedCusp, 1e-9, 'expectedScallopHeight uses tipRadius')

  // Build an inch project with a 4x4x1 block and a 2x2x0.25 recessed pocket model.
  const base = newProject('tb-verify', 'inch')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, 4, 4), thickness: 1 }
  const makeFeature = (
    id: string,
    op: SketchFeature['operation'],
    profile: ReturnType<typeof rectProfile>,
    zTop: number,
    zBottom: number,
  ): SketchFeature => ({
    id, name: id, kind: 'rect', folderId: null,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    operation: op, z_top: zTop, z_bottom: zBottom, authoringFace: 'top', visible: true, locked: false,
  })
  const baseProject = projectWithFeatures(base, [
    makeFeature('base', 'add', rectProfile(0, 0, 4, 4), 1, 0),
    makeFeature('pocket', 'subtract', rectProfile(1, 1, 2, 2), 1, 0.75),
  ])
  const baseWithTool: Project = {
    ...baseProject,
    tools: [tbTool],
  }
  const finishOp = defaultOperationForTarget(baseWithTool, 'finish_surface', 'finish', { source: 'stock' }, 0)
  finishOp.setupId = baseWithTool.activeSetupId
  finishOp.toolRef = tbTool.id
  finishOp.feed = tbTool.defaultFeed
  finishOp.plungeFeed = tbTool.defaultPlungeFeed
  finishOp.rpm = tbTool.defaultRpm
  finishOp.stepover = 0.2
  finishOp.showToolpath = true
  finishOp.enabled = true
  const project = syncProjectSetups({
    ...baseWithTool,
    operations: [finishOp],
  })

  // Generate clean interior raster passes inside [1 + R_shank, 3 - R_shank] at Z = 0.75.
  // Tip at Z = 0.75 never touches the vertical wall since x in [1.2, 2.8] leaves >= 0.2 > R_shank=0.125 clearance.
  const safeZ = getOperationSafeZ(project)
  const moves: ToolpathMove[] = [
    { kind: 'rapid', from: { x: 0, y: 0, z: safeZ }, to: { x: 1.2, y: 1.2, z: safeZ } },
    { kind: 'rapid', from: { x: 1.2, y: 1.2, z: safeZ }, to: { x: 1.2, y: 1.2, z: 1.05 } },
    { kind: 'plunge', from: { x: 1.2, y: 1.2, z: 1.05 }, to: { x: 1.2, y: 1.2, z: 0.75 } },
  ]
  const step = 0.05
  let forward = true
  for (let x = 1.2; x <= 2.8 + 1e-6; x += step) {
    const y0 = forward ? 1.2 : 2.8
    const y1 = forward ? 2.8 : 1.2
    moves.push(move(x, y0, 0.75, x, y1, 0.75))
    if (x + step <= 2.8 + 1e-6) {
      moves.push(move(x, y1, 0.75, x + step, y1, 0.75))
    }
    forward = !forward
  }
  moves.push({ kind: 'rapid', from: { x: 2.8, y: forward ? 1.2 : 2.8, z: 0.75 }, to: { x: 2.8, y: forward ? 1.2 : 2.8, z: safeZ } })
  const toolpath: ToolpathResult = {
    operationId: finishOp.id,
    moves,
    warnings: [],
    bounds: { minX: 1.2, minY: 1.2, minZ: 0.75, maxX: 2.8, maxY: 2.8, maxZ: 1.25 },
  }

  // Verify simulation replay item resolves taperedBall via simulateOperationHeightfield.
  const sim = simulateOperationHeightfield(project, finishOp, toolpath, { targetLongAxisCells: 160 })
  equal(sim.grid.profiledCutterReplay, undefined)
  ok(sim.stats.removedCellCount > 100, 'tapered ball replay removed stock cells')

  // Verify modelDeviation classifies floor ok and zero gouges.
  const modelCheck = await verifyAgainstModel({
    project,
    items: [{
      operationId: finishOp.id,
      operationName: finishOp.name,
      toolRef: tbTool.id,
      toolType: 'tapered_ball_endmill',
      toolRadius: profile.outerRadius,
      vBitAngle: null,
      taperedBall: profile,
      toolpath,
    }],
    setup: activeSetup(project),
    detailCells: 160,
  })
  equal(modelCheck.status, 'verified')
  equal(modelCheck.summary.gougeCells, 0, 'clean raster must not gouge model')

  // Verify GRBL post + Verify runVerification across all three comparisons (#1363).
  const grbl = validateMachineDefinition(structuredClone(BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!))
  const parity = verifyExportedOperation({ project, operation: finishOp, toolpath, definition: grbl })
  equal(parity.motion.status, 'verified', JSON.stringify(parity.motion.reasons))
  equal(parity.parity.verdict, 'verified', JSON.stringify(parity.parity))

  const paths = new Map([[finishOp.id, toolpath]])
  for (const comparison of VERIFY_COMPARISONS) {
    const verification = await runVerification({
      request: {
        project,
        setupId: project.activeSetupId,
        comparison,
        uptoOperationId: finishOp.id,
        detailCells: 160,
      },
      setup: activeSetup(project),
      operations: [finishOp],
      toolpaths: paths,
      definition: grbl,
    }, { yieldNow: async () => {} })
    ok(verification !== null && verification.status === 'verified', `${comparison}: expected verified`)
    equal(verification.display?.grid.profiledCutterReplay, undefined)
    const [report] = verification.operations
    if (comparison === 'internalExported') {
      equal(verification.stockComparison, 'compared', 'GRBL internalExported must run paired stock check')
      equal(report.verdict, 'verified', 'GRBL tapered ball stock must match internal replay')
      equal(report.findings.length, 0)
    } else {
      ok(report.findings.every(({ kind }) => kind !== 'gouge'), `${comparison}: no gouge findings`)
    }
  }

  // Verify simulationCompute (visible + selected) and PlaybackController wire taperedBall into winners & grid.
  const setupInput = buildSimulationSetupInput(project, activeSetup(project), paths)
  const visibleSim = computeSimulationResult({
    setupInput,
    project,
    simulationMode: 'visible',
    simulationDetailCells: 160,
    selectedInSetup: finishOp,
    paths,
  })
  equal(visibleSim.stats.removedCellCount, sim.stats.removedCellCount, 'visible computeSimulationResult matches selected replay')
  equal(visibleSim.grid.moveTable?.tools[0]?.taperedBall?.tipRadius, profile.tipRadius, 'visible moveTable records taperedBall')

  const baseGrid = createSimulationGrid(project, { targetLongAxisCells: 160 })
  const playback = new PlaybackController(
    baseGrid,
    toolpath.moves,
    { toolType: 'tapered_ball_endmill', toolRadius: profile.outerRadius, vBitAngle: null, taperedBall: profile },
  )
  ok(playback.seekToFraction(1), 'playback seekToFraction(1) cuts grid')
  equal(playback.liveGrid.profiledCutterReplay, undefined, 'playback keeps profiledCutterReplay unset')
  equal(playback.liveGrid.moveTable?.tools[0]?.taperedBall?.tipRadius, profile.tipRadius, 'playback moveTable records taperedBall')
  let maxDiff = 0
  for (let idx = 0; idx < sim.grid.topZ.length; idx += 1) {
    const d = Math.abs(sim.grid.topZ[idx] - playback.liveGrid.topZ[idx])
    if (d > maxDiff) maxDiff = d
  }
  ok(maxDiff <= 1e-5, `playback finished grid matches batch replay (maxDiff=${maxDiff})`)
  console.log('modelDeviation & GRBL Verify (#1363): PASSED')
}

async function testShortFluteShankShoulderInTallStock(): Promise<void> {
  // Zabooma review #2: 6.35 mm shank, R0.79375 tip, 5° taper, 4 mm cutting length,
  // level cut at tip Z = 0 through 35 mm tall stock.
  const profile = taperedBallGeometry({
    diameter: 6.35,
    tipRadius: 0.79375,
    taperAngle: 5,
    cuttingLength: 4,
  })!
  ok(profile.fluteTopRadius < profile.outerRadius, 'short flute must terminate inside shank radius')

  const glsl = compileScalarGlsl(WINNER_CUT_GLSL)
  const winnerCutZ = glsl.winnerCutZ as (...args: Array<number | boolean>) => number
  const winnerCutSlope = glsl.winnerCutSlope as (...args: Array<number | boolean>) => number
  const toolEntry = {
    toolType: 'tapered_ball_endmill' as const,
    toolRadius: profile.outerRadius,
    vBitAngle: null,
    taperedBall: profile,
  }
  const uTool = moveToolUniform(toolEntry)
  const uCutLength = moveToolCutLength(toolEntry)
  const cutter = new SweptCutter()
  const levelMove = move(5, 10, 0, 25, 10, 0)
  cutter.set(
    levelMove.from.x, levelMove.from.y, levelMove.from.z,
    levelMove.to.x - levelMove.from.x, levelMove.to.y - levelMove.from.y, levelMove.to.z - levelMove.from.z,
    1 / ((levelMove.to.x - levelMove.from.x) ** 2), false, 0,
    profile.outerRadius * profile.outerRadius, profile.outerRadius,
    cutterProfileCode('tapered_ball_endmill'), 0, 0, undefined, profile,
  )

  for (const [d, expected, tol] of [
    [1.0, 3.12, 0.01],
    [1.5, 4.0, 1e-5],
    [2.0, 4.0, 1e-5],
    [3.0, 4.0, 1e-5],
  ] as const) {
    const px = 15
    const py = 10 + d
    const cell = makeTestGrid(px - 0.5, py - 0.5, 1, 1, 1, 35, 0)
    applyMoveToGrid(cell, levelMove, profile.outerRadius, 'tapered_ball_endmill', null, levelMove, 1, undefined, undefined, profile)
    const kernelZ = cell.topZ[0]
    const cutAtZ = cutter.cutAt(px, py)
    const shaderZ = winnerCutZ(
      levelMove.from.x, levelMove.from.y, levelMove.from.z,
      levelMove.to.x, levelMove.to.y, levelMove.to.z,
      uTool.x, uTool.y, uTool.z, uTool.w, uCutLength, px, py, 0, 1,
    )
    near(kernelZ, expected, tol, `short-flute kernel at d=${d}mm`)
    near(cutAtZ, expected, tol, `short-flute SweptCutter.cutAt at d=${d}mm`)
    near(shaderZ, expected, tol, `short-flute winnerCutZ at d=${d}mm`)
  }

  // exitFraction at level = 10 mm (> cuttingLength = 4 mm) must exit at outerRadius = 3.175 mm.
  const exitFrac = cutter.exitFraction(15, 10, 15, 20, 10)
  near(exitFrac * 10, profile.outerRadius, 1e-5, 'short-flute exitFraction above cuttingLength exits at outerRadius')

  // All 6 move shapes in 35 mm stock against golden-section oracle + subdivision invariance + slope check.
  const testMoves: ToolpathMove[] = [
    move(5, 5, 10, 25, 12, 10), // horizontal
    move(10, 15, 20, 10, 15, 4), // plunge
    move(4, 20, 16, 28, 26, 10), // gentle descending
    move(28, 8, 10, 6, 26, 16), // gentle ascending
    move(14, 4, 24, 18, 8, 2), // steep descending (|m| > cot(5°))
    move(20, 22, 2, 23, 25, 24), // steep ascending (|m| > cot(5°))
  ]
  for (const m of testMoves) {
    const grid = makeTestGrid(0, 0, 0.5, 64, 64, 35, 0)
    applyMoveToGrid(grid, m, profile.outerRadius, 'tapered_ball_endmill', null, m, 1, undefined, undefined, profile)
    const mvDx = m.to.x - m.from.x
    const mvDy = m.to.y - m.from.y
    const mvDz = m.to.z - m.from.z
    const lenSq = mvDx * mvDx + mvDy * mvDy
    const stationary = lenSq <= 1e-12
    const mvCutter = new SweptCutter()
    mvCutter.set(
      m.from.x, m.from.y, m.from.z, mvDx, mvDy, mvDz,
      stationary ? 0 : 1 / lenSq, stationary, Math.min(m.from.z, m.to.z),
      profile.outerRadius * profile.outerRadius, profile.outerRadius,
      cutterProfileCode('tapered_ball_endmill'), 0, 0, undefined, profile,
    )
    for (let row = 0; row < grid.rows; row += 1) {
      const py = grid.originY + (row + 0.5) * grid.cellSize
      for (let col = 0; col < grid.cols; col += 1) {
        const px = grid.originX + (col + 0.5) * grid.cellSize
        const oracleZ = Math.max(0, Math.min(35, goldenSectionMoveCutZ(m, profile, px, py)))
        const simZ = grid.topZ[row * grid.cols + col]
        near(simZ, Math.fround(oracleZ), 1e-4, `short-flute kernel (${col},${row})`)
        const cZ = Math.max(0, Math.min(35, mvCutter.cutAt(px, py)))
        near(cZ, oracleZ, 1e-4, `short-flute SweptCutter (${col},${row})`)
        const sZ = Math.min(35, winnerCutZ(
          m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
          uTool.x, uTool.y, uTool.z, uTool.w, uCutLength, px, py, 0, 1,
        ))
        if (sZ < 35) {
          near(sZ, oracleZ, 1e-4, `short-flute winnerCutZ (${col},${row})`)
          const e = 1e-5
          for (const alongX of [true, false]) {
            const ahead = winnerCutZ(
              m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
              uTool.x, uTool.y, uTool.z, uTool.w, uCutLength, px + (alongX ? e : 0), py + (alongX ? 0 : e), 0, 1,
            )
            const behind = winnerCutZ(
              m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
              uTool.x, uTool.y, uTool.z, uTool.w, uCutLength, px - (alongX ? e : 0), py - (alongX ? 0 : e), 0, 1,
            )
            if (ahead >= WINNER_NO_CUT || behind >= WINNER_NO_CUT) continue
            const numeric = (ahead - behind) / (2 * e)
            // Skip measure-zero creases (fluteTopRadius shoulder, flute/shank transition, endpoints).
            if (Math.abs((ahead - sZ) / e - (sZ - behind) / e) > 1e-2 * Math.max(1, Math.abs(numeric))) continue
            const slope = winnerCutSlope(
              m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
              uTool.x, uTool.y, uTool.z, uTool.w, uCutLength, px, py, 0, 1, alongX,
            )
            near(slope, numeric, 1e-3 * Math.max(1, Math.abs(numeric)), `short-flute winnerCutSlope (${col},${row})`)
          }
        }
      }
    }
    // Subdivision invariance (7 pieces)
    const subGrid = makeTestGrid(0, 0, 0.5, 64, 64, 35, 0)
    for (let i = 0; i < 7; i += 1) {
      const t0 = i / 7
      const t1 = (i + 1) / 7
      const part = move(
        m.from.x + mvDx * t0, m.from.y + mvDy * t0, m.from.z + mvDz * t0,
        m.from.x + mvDx * t1, m.from.y + mvDy * t1, m.from.z + mvDz * t1,
      )
      applyMoveToGrid(subGrid, part, profile.outerRadius, 'tapered_ball_endmill', null, part, 1, undefined, undefined, profile)
    }
    for (let idx = 0; idx < grid.topZ.length; idx += 1) {
      near(subGrid.topZ[idx], grid.topZ[idx], 1e-4, `short-flute subdivision cell ${idx}`)
    }
  }

  // verifyAgainstModel: 10 mm deep pocket with 4 mm cuttingLength.
  // An unlifted pass at Z = 0 within 2.0 mm < outerRadius (3.175 mm) of the 10 mm wall
  // cuts the wall down to Z = 4 mm and must be flagged as a shank gouge; a pass lifted to Z = 6 mm stays clear.
  const shortTool: Tool = {
    id: 'tb-short-shank',
    name: 'Short-flute Tapered Ball',
    units: 'mm',
    type: 'tapered_ball_endmill',
    diameter: 6.35,
    tipRadius: 0.79375,
    taperAngle: 5,
    cuttingLength: 4,
    vBitAngle: null,
    flutes: 2,
    material: 'carbide',
    defaultRpm: 18000,
    defaultFeed: 1000,
    defaultPlungeFeed: 300,
    defaultStepdown: 1,
    defaultStepover: 0.25,
    maxCutDepth: 4,
  }
  const base = newProject('tb-short-shank-verify', 'mm')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, 20, 20), thickness: 10 }
  const makeRect = (id: string, op: SketchFeature['operation'], x: number, y: number, w: number, h: number, zTop: number, zBottom: number): SketchFeature => ({
    id, name: id, kind: 'rect', folderId: null,
    sketch: { profile: rectProfile(x, y, w, h), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    operation: op, z_top: zTop, z_bottom: zBottom, authoringFace: 'top', visible: true, locked: false,
  })
  const proj = syncProjectSetups({
    ...projectWithFeatures(base, [
      makeRect('base', 'add', 0, 0, 20, 20, 10, 0),
      makeRect('pocket', 'subtract', 4, 4, 12, 12, 10, 0),
    ]),
    tools: [shortTool],
  })
  const itemBase = {
    operationId: 'op-shank',
    operationName: 'op-shank',
    toolRef: shortTool.id,
    toolType: 'tapered_ball_endmill' as const,
    toolRadius: profile.outerRadius,
    vBitAngle: null,
    taperedBall: profile,
  }
  const gougePath: ToolpathResult = {
    operationId: 'op-shank',
    moves: [move(6.0, 6.0, 0, 6.0, 14.0, 0)], // 2.0 mm from x=4 wall (< outerRadius=3.175)
    warnings: [],
    bounds: null,
  }
  const gougeCheck = await verifyAgainstModel({
    project: proj,
    items: [{ ...itemBase, toolpath: gougePath }],
    setup: activeSetup(proj),
    detailCells: 160,
  })
  equal(gougeCheck.status, 'verified')
  ok(gougeCheck.summary.gougeCells > 0, 'unlifted short-flute pass near 10 mm wall must report shank gouge')

  const liftedPath: ToolpathResult = {
    operationId: 'op-shank',
    moves: [move(6.0, 6.0, 6.0, 6.0, 14.0, 6.0)], // tip at Z=6 -> shoulder at Z=10 clears 10 mm wall
    warnings: [],
    bounds: null,
  }
  const liftedCheck = await verifyAgainstModel({
    project: proj,
    items: [{ ...itemBase, toolpath: liftedPath }],
    setup: activeSetup(proj),
    detailCells: 160,
  })
  equal(liftedCheck.status, 'verified')
  equal(liftedCheck.summary.gougeCells, 0, 'lifted short-flute pass at Z=6 must report zero gouge cells')
  console.log('short-flute shank shoulder in tall stock: PASSED')
}

async function main(): Promise<void> {
  testCutterSurfaceZAndTangency()
  testReplayKernelAndSubdivision()
  testEdgeCrossingsAndSweptCutter()
  testVec4ShaderParityAndWinnerShading()
  testToolMesh()
  await testShortFluteShankShoulderInTallStock()
  await testModelDeviationAndGrblVerify()
  console.log('All tapered ball simulation tests PASSED.')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
