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

/// <reference types="node" />

/**
 * Analytic unit tests for on-demand Verify cutter-contact and dead-tip rubbing
 * analysis (issue #1481).
 *
 * Run with: npx tsx src/engine/simulation/cutterContactVerify.test.ts
 */

import assert from 'node:assert/strict'
import { DEFAULT_DEAD_TIP_ANGLE_DEG, taperedBallGeometry, toolDeadTipAngleDeg } from '../../taperedBallGeometry'
import type { ToolpathMove } from '../toolpaths/types'
import { analyzeVerifyCutterContact, isVerifyCutterContactTool, VERIFY_TIP_RUBBING_THRESHOLD } from './cutterContactVerify'

function makeFlatTarget(cols: number, rows: number, z: number): Float32Array {
  return new Float32Array(cols * rows).fill(z)
}

function makeConeTarget(cols: number, rows: number, originX: number, originY: number, cellSize: number, cx: number, cy: number, topZ: number): Float32Array {
  const out = new Float32Array(cols * rows)
  for (let row = 0; row < rows; row += 1) {
    const y = originY + (row + 0.5) * cellSize
    for (let col = 0; col < cols; col += 1) {
      const x = originX + (col + 0.5) * cellSize
      out[row * cols + col] = Math.max(0, topZ - Math.hypot(x - cx, y - cy))
    }
  }
  return out
}

function makeSteepWallTarget(cols: number, rows: number, originX: number, cellSize: number, wallX: number, wallHeight: number): Float32Array {
  const out = new Float32Array(cols * rows)
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const x = originX + (col + 0.5) * cellSize
      out[row * cols + col] = x >= wallX ? wallHeight : 0
    }
  }
  return out
}

function run(): void {
  // 1. Threshold contract
  assert.equal(DEFAULT_DEAD_TIP_ANGLE_DEG, 12)
  assert.equal(toolDeadTipAngleDeg({ type: 'ball_endmill' }), 12)
  assert.equal(toolDeadTipAngleDeg({ type: 'tapered_ball_endmill' }), 12)
  assert.equal(isVerifyCutterContactTool({ type: 'ball_endmill' }), true)
  assert.equal(isVerifyCutterContactTool({ type: 'tapered_ball_endmill' }), true)
  assert.equal(isVerifyCutterContactTool({ type: 'flat_endmill' }), false)

  // 2. Flat plane: 100% in 0-10° bin, deadTipDistanceRatio === 1.0, tipRubbing region populated
  {
    const cols = 40
    const rows = 40
    const cellSize = 0.5
    const target = makeFlatTarget(cols, rows, 5)
    const topZ = new Float32Array(target)
    const moves: ToolpathMove[] = [
      { kind: 'cut', from: { x: 4, y: 10, z: 5 }, to: { x: 16, y: 10, z: 5 } },
      // High G1 air link well above the surface must be ignored
      { kind: 'cut', from: { x: 4, y: 10, z: 20 }, to: { x: 16, y: 10, z: 20 } },
      { kind: 'rapid', from: { x: 16, y: 10, z: 20 }, to: { x: 4, y: 12, z: 20 } },
      { kind: 'plunge', from: { x: 4, y: 12, z: 20 }, to: { x: 4, y: 12, z: 5 } },
    ]
    const result = analyzeVerifyCutterContact({
      moves,
      tool: { type: 'ball_endmill', diameter: 6, radius: 3 },
      grid: { originX: 0, originY: 0, cellSize, cols, rows, topZ },
      target,
    })
    assert.ok(Math.abs(result.telemetry.totalCutDistance - 12) < 1e-6, 'air G1, rapid, and plunge excluded')
    assert.equal(result.telemetry.deadTipDistanceRatio, 1)
    assert.equal(result.telemetry.latitudeBins[0], result.telemetry.totalCutDistance)
    assert.equal(result.telemetry.contactSpreadIndex, 0)
    assert.ok(result.tipRubbing !== null, 'flat plane triggers tipRubbing')
    assert.ok(result.tipRubbing.cells.length > 0, 'tipRubbing marks cells')
    assert.ok(result.tipRubbing.area > 0, 'tipRubbing has positive area')
    assert.ok(result.tipRubbing.bounds.minX <= result.tipRubbing.at.x && result.tipRubbing.at.x <= result.tipRubbing.bounds.maxX)
    assert.ok(result.tipRubbing.bounds.minY <= result.tipRubbing.at.y && result.tipRubbing.at.y <= result.tipRubbing.bounds.maxY)
  }

  // 3. 45° cone flank: 100% in 40-50° bin, no tipRubbing, downhill & climb/conventional tracked
  {
    const cols = 80
    const rows = 80
    const cellSize = 0.5
    const r = 3
    const cx = 20
    const cy = 20
    const topZ = 18
    const target = makeConeTarget(cols, rows, 0, 0, cellSize, cx, cy, topZ)
    const offset = r * (Math.SQRT2 - 1)
    const moves: ToolpathMove[] = []
    const steps = 64
    for (let i = 0; i < steps; i += 1) {
      const a0 = (i / steps) * Math.PI * 2
      const a1 = ((i + 1) / steps) * Math.PI * 2
      const rad = 10
      moves.push({
        kind: 'cut',
        from: { x: cx + rad * Math.cos(a0), y: cy + rad * Math.sin(a0), z: topZ - rad + offset },
        to: { x: cx + rad * Math.cos(a1), y: cy + rad * Math.sin(a1), z: topZ - rad + offset },
      })
    }
    // Add one downhill radial segment from radius 7 to 13
    moves.push({
      kind: 'cut',
      from: { x: cx + 7, y: cy, z: topZ - 7 + offset },
      to: { x: cx + 13, y: cy, z: topZ - 13 + offset },
    })
    const result = analyzeVerifyCutterContact({
      moves,
      tool: { type: 'ball_endmill', diameter: 6, radius: r },
      grid: { originX: 0, originY: 0, cellSize, cols, rows, topZ: new Float32Array(target) },
      target,
    })
    const share40to50 = result.telemetry.latitudeBins[4] / result.telemetry.totalCutDistance
    assert.ok(share40to50 > 0.99, `expected ~100% in 40-50° bin, got ${(share40to50 * 100).toFixed(2)}%`)
    assert.ok(result.telemetry.deadTipDistanceRatio < VERIFY_TIP_RUBBING_THRESHOLD)
    assert.equal(result.tipRubbing, null)
    assert.ok(result.telemetry.climbDistanceRatio > 0.5 || result.telemetry.conventionalDistanceRatio > 0.5)
    assert.ok(result.telemetry.downhillDistanceRatio > 0)
  }

  // 4. 1/16" 5° tapered ball on steep wall + flat floor -> taperFlankDistance > 0 & contactSpreadIndex > 0
  {
    const cols = 80
    const rows = 40
    const cellSize = 0.25
    const target = makeSteepWallTarget(cols, rows, 0, cellSize, 10, 12)
    const profile = taperedBallGeometry({
      type: 'tapered_ball_endmill',
      diameter: 6.35,
      tipRadius: 0.79375,
      taperAngle: 5,
      cuttingLength: 25.4,
    })
    assert.ok(profile, 'valid tapered ball profile')
    const moves: ToolpathMove[] = [
      // Flat floor pass (tip contact)
      { kind: 'cut', from: { x: 2, y: 5, z: 0 }, to: { x: 6, y: 5, z: 0 } },
      // Steep vertical wall hug (taper flank contact)
      { kind: 'cut', from: { x: 10 - profile.tanRadius * 1.4, y: 2, z: 1 }, to: { x: 10 - profile.tanRadius * 1.4, y: 8, z: 1 } },
    ]
    const result = analyzeVerifyCutterContact({
      moves,
      tool: { type: 'tapered_ball_endmill', diameter: 6.35, radius: 3.175, taperedBall: profile },
      grid: { originX: 0, originY: 0, cellSize, cols, rows, topZ: new Float32Array(target) },
      target,
    })
    assert.ok(result.telemetry.taperFlankDistance > 0, `expected taperFlankDistance > 0, got ${result.telemetry.taperFlankDistance}`)
    assert.ok(result.telemetry.contactSpreadIndex > 0, `expected contactSpreadIndex > 0, got ${result.telemetry.contactSpreadIndex}`)
  }

  console.log('cutterContactVerify tests passed')
}

run()
