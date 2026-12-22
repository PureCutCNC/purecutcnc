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
 * Unit and differential parity tests for `#1201` circular row chords and `4x4`
 * max-Z block pruning in `safeToolTipZAt` and `smoothToolTipZAt`.
 *
 * Reference functions below are independent copies of `main`'s (`be9ca6fd`)
 * original unpruned scans so no helper shared with `surfacePyramid.ts` can mask
 * a rounding or pruning difference.
 *
 * Run with: npx tsx src/engine/toolpaths/surfacePyramid.test.ts
 * Perf gate: PURECUT_PERF=1 npx tsx src/engine/toolpaths/surfacePyramid.test.ts
 */

import assert from 'node:assert/strict'
import { taperedBallGeometry, taperedBallSurfaceOffset } from '../../taperedBallGeometry'
import { cpuRatio, runPerfGate } from '../../test/cpuRatio'
import { safeToolTipZAt, smoothToolTipZAt, type HeightMap } from './finishSurfaceParallel'
import { getHeightMapTileMax } from './surfacePathCliffs'
import {
  computeCircularRowChords,
  getCachedCircularRowChords,
  getCachedHeightBlockPyramid,
  safeToolTipZAtWithPyramid,
  toPyramidCutterProfile,
  type PyramidHeightGrid,
  type PyramidQueryStats,
} from './surfacePyramid'
import type { NormalizedTool } from './types'

function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function makeTool(type: NormalizedTool['type'], radius: number, vBitAngle: number | null = null): NormalizedTool {
  return {
    id: `test-${type}-${radius}-${vBitAngle ?? 0}`,
    name: `Test ${type}`,
    sourceUnits: 'mm',
    units: 'mm',
    type,
    diameter: radius * 2,
    radius,
    vBitAngle,
    flutes: 2,
    material: 'carbide',
    defaultRpm: 18000,
    defaultFeed: 1000,
    defaultPlungeFeed: 400,
    defaultStepdown: radius,
    defaultStepover: radius * 0.2,
    maxCutDepth: radius * 4,
  }
}

function makeTaperedBallTool(
  shankDiameter: number,
  tipRadius: number,
  taperAngle: number,
  cuttingLength: number,
): NormalizedTool {
  const taperedBall = taperedBallGeometry({
    type: 'tapered_ball_endmill',
    diameter: shankDiameter,
    tipRadius,
    taperAngle,
    cuttingLength,
  })
  assert.ok(taperedBall !== null, `invalid tapered ball fixture: d=${shankDiameter} r=${tipRadius} a=${taperAngle} l=${cuttingLength}`)
  return {
    ...makeTool('tapered_ball_endmill', shankDiameter / 2),
    taperedBall,
    cuttingLength,
  }
}

// ── Independent unpruned copies of `main` (`be9ca6fd`) scans ────────────────

function referenceSafeToolTipZAt(
  x: number,
  y: number,
  heightMap: HeightMap,
  tool: NormalizedTool,
  cellPad = 0,
  shankTracker?: { hit: boolean },
  stats?: { visitedCells: number },
): number {
  const toolRadius = tool.radius
  const pad = cellPad > 0 ? cellPad : 0
  const neighbourRadius = toolRadius + pad
  const neighborCells = Math.ceil(neighbourRadius / heightMap.cellSize)
  const radiusSq = toolRadius * toolRadius
  const isBall = tool.type === 'ball_endmill'
  const taperedBall = tool.type === 'tapered_ball_endmill' ? (tool.taperedBall ?? null) : null
  const checkShank = shankTracker !== undefined
    && taperedBall !== null
    && taperedBall.fluteTopRadius < taperedBall.outerRadius - 1e-12
  const fluteTopSq = taperedBall ? taperedBall.fluteTopRadius * taperedBall.fluteTopRadius : 0
  const vBitHalfAngleDeg = tool.type === 'v_bit' && tool.vBitAngle && tool.vBitAngle > 0
    ? tool.vBitAngle / 2
    : 0
  const cotHalfAngle = vBitHalfAngleDeg > 0
    ? 1 / Math.tan((vBitHalfAngleDeg * Math.PI) / 180)
    : 0

  const col = Math.floor((x - heightMap.originX) / heightMap.cellSize)
  const row = Math.floor((y - heightMap.originY) / heightMap.cellSize)

  let safeZ = Number.NEGATIVE_INFINITY
  let bestFluteZ = Number.NEGATIVE_INFINITY
  let bestShankZ = Number.NEGATIVE_INFINITY
  const minC = Math.max(0, col - neighborCells)
  const maxC = Math.min(heightMap.width - 1, col + neighborCells)
  const minR = Math.max(0, row - neighborCells)
  const maxR = Math.min(heightMap.height - 1, row + neighborCells)

  for (let nr = minR; nr <= maxR; nr += 1) {
    for (let nc = minC; nc <= maxC; nc += 1) {
      if (stats !== undefined) stats.visitedCells += 1
      const idx = nr * heightMap.width + nc
      let cellZ = heightMap.data[idx]
      const cx = heightMap.originX + (nc + 0.5) * heightMap.cellSize
      const cy = heightMap.originY + (nr + 0.5) * heightMap.cellSize
      const dx = cx - x
      const dy = cy - y
      const dSq = dx * dx + dy * dy
      const coverage = heightMap.wallCoverage?.[idx]
      if (pad > 0 && coverage !== undefined && (coverage & 2) !== 0 && dSq > radiusSq) {
        cellZ = heightMap.modelOnly?.[idx] ?? Number.NEGATIVE_INFINITY
      }
      if (!isFinite(cellZ)) continue
      const reachSq = pad > 0 ? Math.max(0, Math.sqrt(dSq) - pad) ** 2 : dSq
      if (reachSq > radiusSq) continue
      let constrained: number
      if (isBall) {
        constrained = cellZ - toolRadius + Math.sqrt(radiusSq - reachSq)
      } else if (taperedBall) {
        constrained = cellZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(reachSq))
        if (checkShank) {
          if (reachSq > fluteTopSq) {
            if (constrained > bestShankZ) bestShankZ = constrained
          } else if (constrained > bestFluteZ) {
            bestFluteZ = constrained
          }
        }
      } else if (cotHalfAngle > 0) {
        constrained = cellZ - Math.sqrt(reachSq) * cotHalfAngle
      } else {
        constrained = cellZ
      }
      if (constrained > safeZ) safeZ = constrained
    }
  }
  if (checkShank && bestShankZ > bestFluteZ + 1e-9) {
    shankTracker.hit = true
  }

  return safeZ
}

function referenceConstrainedTipZ(sampleZ: number, dSq: number, tool: NormalizedTool, cotHalfAngle: number): number {
  const radiusSq = tool.radius * tool.radius
  if (dSq > radiusSq) return Number.NEGATIVE_INFINITY
  if (tool.type === 'ball_endmill') return sampleZ - tool.radius + Math.sqrt(radiusSq - dSq)
  if (tool.type === 'tapered_ball_endmill' && tool.taperedBall) {
    return sampleZ - taperedBallSurfaceOffset(tool.taperedBall, Math.sqrt(dSq))
  }
  return cotHalfAngle > 0 ? sampleZ - Math.sqrt(dSq) * cotHalfAngle : sampleZ
}

function referenceLatticeDipBound(cellSize: number, tool: NormalizedTool): number {
  const h = cellSize * Math.SQRT1_2
  if (tool.type === 'ball_endmill') {
    const radius = tool.radius
    return h >= radius ? radius : radius - Math.sqrt(radius * radius - h * h)
  }
  if (tool.type === 'tapered_ball_endmill' && tool.taperedBall) {
    return taperedBallSurfaceOffset(tool.taperedBall, Math.min(h, tool.taperedBall.outerRadius))
  }
  if (tool.type === 'v_bit' && tool.vBitAngle && tool.vBitAngle > 0) {
    return h / Math.tan((tool.vBitAngle / 2) * Math.PI / 180)
  }
  return 0
}

function referenceSmoothToolTipZAt(
  x: number,
  y: number,
  heightMap: HeightMap,
  tool: NormalizedTool,
  shankTracker?: { hit: boolean },
): number {
  const { width, height, originX, originY, cellSize, data } = heightMap
  const maxRaise = referenceLatticeDipBound(cellSize, tool)
  if (!(maxRaise > 0)) return referenceSafeToolTipZAt(x, y, heightMap, tool, 0, shankTracker)
  const taperedBall = tool.type === 'tapered_ball_endmill' ? (tool.taperedBall ?? null) : null
  const checkShank = shankTracker !== undefined
    && taperedBall !== null
    && taperedBall.fluteTopRadius < taperedBall.outerRadius - 1e-12
  const fluteTopSq = taperedBall ? taperedBall.fluteTopRadius * taperedBall.fluteTopRadius : 0
  const cotHalfAngle = tool.type === 'v_bit' && tool.vBitAngle && tool.vBitAngle > 0
    ? 1 / Math.tan((tool.vBitAngle / 2) * Math.PI / 180)
    : 0

  const reach = Math.ceil(tool.radius / cellSize)
  const col = Math.floor((x - originX) / cellSize)
  const row = Math.floor((y - originY) / cellSize)
  let direct = Number.NEGATIVE_INFINITY
  let bestFluteDirect = Number.NEGATIVE_INFINITY
  let bestShankDirect = Number.NEGATIVE_INFINITY
  let contactCol = -1
  let contactRow = -1
  for (let r = Math.max(0, row - reach); r <= Math.min(height - 1, row + reach); r += 1) {
    for (let c = Math.max(0, col - reach); c <= Math.min(width - 1, col + reach); c += 1) {
      const cellZ = data[r * width + c]
      if (!Number.isFinite(cellZ)) continue
      const dx = originX + (c + 0.5) * cellSize - x
      const dy = originY + (r + 0.5) * cellSize - y
      const dSq = dx * dx + dy * dy
      const z = referenceConstrainedTipZ(cellZ, dSq, tool, cotHalfAngle)
      if (checkShank && Number.isFinite(z)) {
        if (dSq > fluteTopSq) {
          if (z > bestShankDirect) bestShankDirect = z
        } else if (z > bestFluteDirect) {
          bestFluteDirect = z
        }
      }
      if (z > direct) {
        direct = z
        contactCol = c
        contactRow = r
      }
    }
  }
  if (!Number.isFinite(direct)) return direct

  const ceiling = direct + maxRaise
  const step = 1 / 3
  let best = direct
  let bestFluteSub = bestFluteDirect
  let bestShankSub = bestShankDirect
  for (let r = Math.max(0, contactRow - 1); r <= Math.min(height - 1, contactRow + 1); r += 1) {
    for (let c = Math.max(0, contactCol - 1); c <= Math.min(width - 1, contactCol + 1); c += 1) {
      for (let j = -1; j <= 1; j += 1) {
        const gv = r + j * step
        const r0 = Math.floor(gv)
        const fv = gv - r0
        const r1 = fv > 0 ? r0 + 1 : r0
        if (r0 < 0 || r1 >= height) continue
        const dy = originY + (gv + 0.5) * cellSize - y
        for (let i = -1; i <= 1; i += 1) {
          const gu = c + i * step
          const c0 = Math.floor(gu)
          const fu = gu - c0
          const c1 = fu > 0 ? c0 + 1 : c0
          if (c0 < 0 || c1 >= width) continue
          const z00 = data[r0 * width + c0]
          const z10 = data[r0 * width + c1]
          const z01 = data[r1 * width + c0]
          const z11 = data[r1 * width + c1]
          if (!Number.isFinite(z00) || !Number.isFinite(z10) || !Number.isFinite(z01) || !Number.isFinite(z11)) continue
          const dx = originX + (gu + 0.5) * cellSize - x
          const sampleZ = (z00 * (1 - fu) + z10 * fu) * (1 - fv) + (z01 * (1 - fu) + z11 * fu) * fv
          const dSq = dx * dx + dy * dy
          const z = referenceConstrainedTipZ(sampleZ, dSq, tool, cotHalfAngle)
          if (checkShank && Number.isFinite(z)) {
            if (dSq > fluteTopSq) {
              if (z > bestShankSub) bestShankSub = z
            } else if (z > bestFluteSub) {
              bestFluteSub = z
            }
          }
          if (z > best) best = z
        }
      }
    }
  }
  if (shankTracker && checkShank && bestShankSub > bestFluteSub + 1e-9) {
    shankTracker.hit = true
  }
  return best > ceiling ? ceiling : best
}

function makeHeightMap(
  width: number,
  height: number,
  originX: number,
  originY: number,
  cellSize: number,
  data: Float32Array,
  wallCoverage?: Uint8Array,
  modelOnly?: Float32Array,
): HeightMap {
  return { width, height, originX, originY, cellSize, data, wallCoverage, modelOnly } as HeightMap
}

// ── 1. Circular row-chord coverage proof ────────────────────────────────────

{
  const cellSize = 0.07
  for (const radius of [0, 0.03, 0.07, 0.25, 0.5, 1.15, 2.3]) {
    const chords = computeCircularRowChords(radius, cellSize)
    const maxDr = Math.ceil(radius / cellSize)
    assert.equal(chords.length, maxDr + 1)
    assert.equal(getCachedCircularRowChords(radius, cellSize), getCachedCircularRowChords(radius, cellSize))
    for (let u = 0; u <= 4; u += 1) {
      for (let v = 0; v <= 4; v += 1) {
        const qx = (u / 4) * cellSize
        const qy = (v / 4) * cellSize
        for (let nr = -maxDr; nr <= maxDr; nr += 1) {
          const dr = Math.abs(nr)
          for (let nc = -maxDr; nc <= maxDr; nc += 1) {
            const dx = (nc + 0.5) * cellSize - qx
            const dy = (nr + 0.5) * cellSize - qy
            if (dx * dx + dy * dy <= radius * radius) {
              assert.ok(
                Math.abs(nc) <= chords[dr],
                `chord miss: r=${radius} cs=${cellSize} dr=${dr} nc=${nc} chord=${chords[dr]}`,
              )
            }
          }
        }
      }
    }
  }
  console.log('circular row chords: exact coverage verified across all radii and sub-cell offsets')
}

// ── 2. Shared 4x4 tile summary cache reuse ──────────────────────────────────

{
  const width = 19
  const height = 13
  const data = new Float32Array(width * height)
  const rng = createRng(42)
  for (let r = 0; r < height; r += 1) {
    for (let c = 0; c < width; c += 1) {
      data[r * width + c] = r >= 8 && c >= 12 ? Number.NEGATIVE_INFINITY : (rng() - 0.5) * 40
    }
  }
  const hm = makeHeightMap(width, height, -2.5, 1.25, 0.1, data)
  assert.equal(
    getCachedHeightBlockPyramid(hm),
    getHeightMapTileMax(hm),
    'getCachedHeightBlockPyramid must reuse getHeightMapTileMax',
  )
  console.log('4x4 block summary: shared getHeightMapTileMax reuse verified')
}

// ── 3. Random-map brute-force parity (ball, flat, V-bit, tapered ball) ──────

{
  const rng = createRng(20261221)
  const cellSize = 0.08
  const maps: Array<{ label: string; hm: HeightMap }> = []

  // Random white-noise map with voids, zeros, and negative values.
  {
    const w = 64
    const h = 64
    const data = new Float32Array(w * h)
    for (let i = 0; i < data.length; i += 1) {
      const p = rng()
      if (p < 0.12) data[i] = Number.NEGATIVE_INFINITY
      else if (p < 0.18) data[i] = 0
      else data[i] = (rng() - 0.25) * 12
    }
    maps.push({ label: 'random-noise', hm: makeHeightMap(w, h, -1.5, -2.0, cellSize, data) })
  }

  // Tiny-Z map (|cellZ| << radius) to stress ULP slack.
  {
    const w = 48
    const h = 48
    const data = new Float32Array(w * h)
    for (let i = 0; i < data.length; i += 1) {
      data[i] = rng() < 0.05 ? Number.NEGATIVE_INFINITY : rng() * 1e-4
    }
    maps.push({ label: 'tiny-z', hm: makeHeightMap(w, h, 0, 0, cellSize, data) })
  }

  // Flat plateau with vertical cliffs and exact tie cells.
  {
    const w = 60
    const h = 60
    const data = new Float32Array(w * h)
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        if (r === 0 || c === 0 || r === h - 1 || c === w - 1) {
          data[r * w + c] = Number.NEGATIVE_INFINITY
        } else if (r >= 20 && r <= 34 && c >= 22 && c <= 38) {
          data[r * w + c] = 5.0
        } else {
          data[r * w + c] = 1.25
        }
      }
    }
    maps.push({ label: 'cliff-ties', hm: makeHeightMap(w, h, -0.5, 0.25, cellSize, data) })
  }

  // Steep ramp/step map stressing the `ceiling = direct + maxRaise` branch on V-bits and tapered balls.
  {
    const w = 64
    const h = 64
    const data = new Float32Array(w * h)
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        const slope = 0.65 * (c * cellSize) + 0.35 * (r * cellSize)
        const step = c >= 32 ? 8.5 : r >= 36 ? 4.2 : 0
        data[r * w + c] = Math.fround(slope + step + (rng() - 0.5) * 0.05)
      }
    }
    maps.push({ label: 'steep-ceiling', hm: makeHeightMap(w, h, -0.2, 0.4, cellSize, data) })
  }

  // #1095 wallCoverage + modelOnly map for pad > 0 coverage.
  {
    const w = 52
    const h = 52
    const data = new Float32Array(w * h)
    const modelOnly = new Float32Array(w * h)
    const wallCoverage = new Uint8Array(w * h)
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        const idx = r * w + c
        const m = 0.5 + 2 * Math.sin(c * 0.15) * Math.cos(r * 0.15)
        modelOnly[idx] = m
        if (c >= 26 && c <= 32) {
          wallCoverage[idx] = 2
          data[idx] = 6.0
        } else {
          data[idx] = m
        }
      }
    }
    maps.push({ label: 'wall-pad', hm: makeHeightMap(w, h, 0, 0, cellSize, data, wallCoverage, modelOnly) })
  }

  // Relief + noise map with larger reach (reach >= 15) exercised on 4x4 block path.
  {
    const w = 128
    const h = 128
    const data = new Float32Array(w * h)
    for (let r = 0; r < h; r += 1) {
      const y = (r + 0.5) * cellSize
      for (let c = 0; c < w; c += 1) {
        const x = (c + 0.5) * cellSize
        if (x < 0.4 || y < 0.4) {
          data[r * w + c] = Number.NEGATIVE_INFINITY
        } else {
          data[r * w + c] = 1.5
            + 3.5 * Math.exp(-((x - 5.1) ** 2 + (y - 5.1) ** 2) / 9)
            + 0.4 * Math.sin(x * 1.9) * Math.cos(y * 1.7)
            + (rng() - 0.5) * 0.25
        }
      }
    }
    maps.push({ label: 'relief-large', hm: makeHeightMap(w, h, -1.0, -0.5, cellSize, data) })
  }

  const tools: NormalizedTool[] = [
    makeTool('ball_endmill', cellSize * 1.0),
    makeTool('ball_endmill', cellSize * 3.0),
    makeTool('ball_endmill', cellSize * 5.0),
    makeTool('ball_endmill', cellSize * 6.0),
    makeTool('ball_endmill', cellSize * 8.0),
    makeTool('ball_endmill', cellSize * 15.0),
    makeTool('flat_endmill', cellSize * 3.0),
    makeTool('flat_endmill', cellSize * 6.0),
    makeTool('flat_endmill', cellSize * 15.0),
    makeTool('v_bit', cellSize * 3.0, 22.5),
    makeTool('v_bit', cellSize * 5.0, 30),
    makeTool('v_bit', cellSize * 11.0, 37),
    makeTool('v_bit', cellSize * 6.0, 45),
    makeTool('v_bit', cellSize * 6.0, 60),
    makeTool('v_bit', cellSize * 12.0, 82),
    makeTool('v_bit', cellSize * 15.0, 90),
    makeTool('v_bit', cellSize * 28.0, 120),
    // Full-flute wide-shank tapered balls (1/16" tip, 1/4" shank, 5 deg and 3.6 deg).
    makeTaperedBallTool(6.35, 0.79375, 5, 31.75),
    makeTaperedBallTool(cellSize * 24, cellSize * 3, 3.6, 12.0),
    // Short-flute shouldered tapered balls (fluteTopRadius < outerRadius) for shankTracker parity.
    makeTaperedBallTool(cellSize * 10, cellSize * 1.5, 5, cellSize * 3.5),
    makeTaperedBallTool(cellSize * 26, cellSize * 3.0, 5, cellSize * 6.0),
  ]

  let checkedSafe = 0
  let checkedSmooth = 0
  let shankHitsSeen = 0
  let smoothShankHitsSeen = 0
  for (const { label, hm } of maps) {
    const minX = hm.originX - cellSize
    const maxX = hm.originX + (hm.width + 1) * cellSize
    const minY = hm.originY - cellSize
    const maxY = hm.originY + (hm.height + 1) * cellSize
    for (const tool of tools) {
      const isTapered = tool.type === 'tapered_ball_endmill'
      const queries = label === 'relief-large' ? 140 : 200
      for (let i = 0; i < queries; i += 1) {
        let x: number
        let y: number
        if (i < 20) {
          const r = Math.floor(rng() * hm.height)
          const c = Math.floor(rng() * hm.width)
          x = hm.originX + (c + (i % 3 === 0 ? 0.5 : i % 3 === 1 ? 0 : 1)) * cellSize
          y = hm.originY + (r + (i % 2 === 0 ? 0.5 : 0)) * cellSize
        } else {
          x = minX + rng() * (maxX - minX)
          y = minY + rng() * (maxY - minY)
        }

        const safeTrackerActual = isTapered ? { hit: false } : undefined
        const safeTrackerExpected = isTapered ? { hit: false } : undefined
        const safeActual = safeToolTipZAt(x, y, hm, tool, 0, safeTrackerActual)
        const safeExpected = referenceSafeToolTipZAt(x, y, hm, tool, 0, safeTrackerExpected)
        assert.ok(
          Object.is(safeActual, safeExpected),
          `safe parity failed (${label}, ${tool.type}, r=${tool.radius}, a=${tool.vBitAngle}, x=${x}, y=${y}): actual=${safeActual} expected=${safeExpected}`,
        )
        if (isTapered) {
          assert.equal(
            safeTrackerActual!.hit,
            safeTrackerExpected!.hit,
            `safe shankTracker mismatch (${label}, r=${tool.radius}, x=${x}, y=${y})`,
          )
          if (safeTrackerExpected!.hit) shankHitsSeen += 1
        }
        checkedSafe += 1

        if (label === 'wall-pad') {
          const padTrackerActual = isTapered ? { hit: false } : undefined
          const padTrackerExpected = isTapered ? { hit: false } : undefined
          const padActual = safeToolTipZAt(x, y, hm, tool, cellSize, padTrackerActual)
          const padExpected = referenceSafeToolTipZAt(x, y, hm, tool, cellSize, padTrackerExpected)
          assert.ok(
            Object.is(padActual, padExpected),
            `safe pad parity failed (${label}, ${tool.type}, r=${tool.radius}, x=${x}, y=${y}): actual=${padActual} expected=${padExpected}`,
          )
          if (isTapered) {
            assert.equal(
              padTrackerActual!.hit,
              padTrackerExpected!.hit,
              `safe pad shankTracker mismatch (${label}, r=${tool.radius}, x=${x}, y=${y})`,
            )
          }
          checkedSafe += 1
        }

        const smoothTrackerActual = isTapered ? { hit: false } : undefined
        const smoothTrackerExpected = isTapered ? { hit: false } : undefined
        const smoothActual = smoothToolTipZAt(x, y, hm, tool, smoothTrackerActual)
        const smoothExpected = referenceSmoothToolTipZAt(x, y, hm, tool, smoothTrackerExpected)
        assert.ok(
          Object.is(smoothActual, smoothExpected),
          `smooth parity failed (${label}, ${tool.type}, r=${tool.radius}, a=${tool.vBitAngle}, x=${x}, y=${y}): actual=${smoothActual} expected=${smoothExpected}`,
        )
        if (isTapered) {
          assert.equal(
            smoothTrackerActual!.hit,
            smoothTrackerExpected!.hit,
            `smooth shankTracker mismatch (${label}, r=${tool.radius}, x=${x}, y=${y})`,
          )
          if (smoothTrackerExpected!.hit) smoothShankHitsSeen += 1
        }
        checkedSmooth += 1
      }
    }
  }
  assert.ok(shankHitsSeen > 0 && smoothShankHitsSeen > 0, 'short-flute shankTracker cases must actually trigger')
  console.log(
    `random-map brute-force parity: ${checkedSafe} safe + ${checkedSmooth} smooth checks bit-exact (Object.is; shank hits: ${shankHitsSeen} safe / ${smoothShankHitsSeen} smooth)`,
  )
}

// Targeted short-flute edge case: a flute cell sitting within 1e-9 of a shank hit
// must NOT be pruned, and Phase 2 must NOT exit early at `best >= ceiling` before
// checking remaining sub-samples for `shankTracker`.
{
  const cellSize = 0.08
  const w = 64
  const h = 64
  const data = new Float32Array(w * h).fill(0)
  const tool = makeTaperedBallTool(cellSize * 26, cellSize * 3, 5, cellSize * 6)
  const tb = tool.taperedBall!
  const cx = (32 + 0.5) * cellSize
  const cy = (32 + 0.5) * cellSize
  // Shank peak at c = 52 (d = 20 * cellSize > fluteTopRadius).
  const shankD = 20 * cellSize
  const shankOff = taperedBallSurfaceOffset(tb, shankD)
  const shankZ = 10.0
  data[32 * w + 52] = shankZ
  const requiredTipFromShank = shankZ - shankOff
  // Flute cell far in another 4x4 block (c = 16, d = 16 * cellSize < fluteTopRadius)
  // within 5e-10 of cancelling the shank hit!
  const fluteDist = Math.floor(tb.fluteTopRadius / cellSize - 1)
  const fluteD = fluteDist * cellSize
  const fluteOff = taperedBallSurfaceOffset(tb, fluteD)
  for (const delta of [0, -5e-10, -1.5e-9]) {
    data[32 * w + (32 - fluteDist)] = requiredTipFromShank + fluteOff + delta
    const freshHm = makeHeightMap(w, h, 0, 0, cellSize, Float32Array.from(data))
    const actualTracker = { hit: false }
    const expectedTracker = { hit: false }
    const actual = smoothToolTipZAt(cx, cy, freshHm, tool, actualTracker)
    const expected = referenceSmoothToolTipZAt(cx, cy, freshHm, tool, expectedTracker)
    assert.ok(Object.is(actual, expected), `short-flute boundary delta=${delta}: ${actual} vs ${expected}`)
    assert.equal(actualTracker.hit, expectedTracker.hit, `short-flute tracker boundary delta=${delta}`)
  }
  console.log('short-flute shankTracker 1e-9 boundary: bit-exact and tracker-exact')
}

// ── 4. Visited-cell reduction on reach >= 20 relief maps ────────────────────

function buildReliefGrid(width = 160, height = 160, cellSize = 0.08): HeightMap {
  const data = new Float32Array(width * height)
  for (let r = 0; r < height; r += 1) {
    const y = (r + 0.5) * cellSize
    for (let c = 0; c < width; c += 1) {
      const x = (c + 0.5) * cellSize
      data[r * width + c] = Math.fround(
        2 + 5 * Math.exp(-((x - 6.4) ** 2 + (y - 6.4) ** 2) / 14) + 0.5 * Math.sin(x * 1.3) * Math.cos(y * 1.1),
      )
    }
  }
  return makeHeightMap(width, height, 0, 0, cellSize, data)
}

{
  const hm = buildReliefGrid()
  const pyr = getCachedHeightBlockPyramid(hm as PyramidHeightGrid)
  const cutters: Array<{ label: string; tool: NormalizedTool }> = [
    { label: 'ball_r1.6', tool: makeTool('ball_endmill', 1.6) },
    { label: 'flat_r1.6', tool: makeTool('flat_endmill', 1.6) },
    { label: 'vbit_r1.6_60deg', tool: makeTool('v_bit', 1.6, 60) },
    { label: 'tapered_ball_6.35', tool: makeTaperedBallTool(6.35, 0.79375, 5, 31.75) },
  ]
  for (const { label, tool } of cutters) {
    const profile = toPyramidCutterProfile(tool)
    const pyrStats: PyramidQueryStats = { visitedCells: 0, visitedBlocks: 0, prunedBlocks: 0 }
    const bruteStats = { visitedCells: 0 }
    const chords = getCachedCircularRowChords(profile.radius, hm.cellSize)
    for (let r = 44; r < 116; r += 9) {
      for (let c = 44; c < 116; c += 9) {
        const x = (c + 0.5) * hm.cellSize
        const y = (r + 0.5) * hm.cellSize
        const actual = safeToolTipZAtWithPyramid(x, y, hm, pyr, profile, 0, chords, pyrStats)
        const expected = referenceSafeToolTipZAt(x, y, hm, tool, 0, undefined, bruteStats)
        assert.ok(Object.is(actual, expected), `${label} parity mismatch at (${x}, ${y})`)
      }
    }
    const ratio = pyrStats.visitedCells / bruteStats.visitedCells
    assert.ok(ratio < 0.35, `${label} visited-cell ratio ${ratio.toFixed(3)} >= 0.35`)
    console.log(`  ${label}: visited ${(ratio * 100).toFixed(1)}% (${pyrStats.visitedCells}/${bruteStats.visitedCells} cells, ${pyrStats.prunedBlocks} blocks pruned)`)
  }
}

// ── 5. Opt-in cpuRatio perf gate (docs/PERF_ASSERTIONS.md) ──────────────────

{
  const width = 160
  const height = 160
  const cellSize = 0.08
  const cx = (width * 0.5) * cellSize
  const cy = (height * 0.5) * cellSize
  const radius = 2.4 // reach = 30 cells
  const rSq = radius * radius

  const domeData = new Float32Array(width * height)
  const cupData = new Float32Array(width * height)
  const totalCells = width * height
  for (let r = 0; r < height; r += 1) {
    const y = (r + 0.5) * cellSize
    for (let c = 0; c < width; c += 1) {
      const x = (c + 0.5) * cellSize
      const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy)
      domeData[r * width + c] = Math.fround(10 - 0.5 * d2)
      const cup = d2 < rSq ? radius - Math.sqrt(rSq - d2) : radius
      cupData[r * width + c] = Math.fround(10 + cup + 0.05 * ((r * width + c) / totalCells))
    }
  }

  const subjectMap = makeHeightMap(width, height, 0, 0, cellSize, domeData)
  const referenceMap = makeHeightMap(width, height, 0, 0, cellSize, cupData)
  const ballTool = makeTool('ball_endmill', radius)
  const ballProfile = toPyramidCutterProfile(ballTool)
  const chords = getCachedCircularRowChords(radius, cellSize)
  const rng = createRng(1201)
  const queryPts: Array<[number, number]> = Array.from({ length: 100 }, () => [
    6.37 + rng() * 0.06,
    6.37 + rng() * 0.06,
  ])

  const subjectStats: PyramidQueryStats = { visitedCells: 0, visitedBlocks: 0, prunedBlocks: 0 }
  const refStats: PyramidQueryStats = { visitedCells: 0, visitedBlocks: 0, prunedBlocks: 0 }
  const subjectPyr = getCachedHeightBlockPyramid(subjectMap)
  const refPyr = getCachedHeightBlockPyramid(referenceMap)
  for (const [qx, qy] of queryPts) {
    safeToolTipZAtWithPyramid(qx, qy, subjectMap, subjectPyr, ballProfile, 0, chords, subjectStats)
    safeToolTipZAtWithPyramid(qx, qy, referenceMap, refPyr, ballProfile, 0, chords, refStats)
  }
  assert.ok(
    subjectStats.visitedCells < 0.10 * refStats.visitedCells,
    `expected dome visitedCells (${subjectStats.visitedCells}) < 10% of cup (${refStats.visitedCells})`,
  )
  console.log(`  pruning separation: dome ${subjectStats.visitedCells} vs cup ${refStats.visitedCells} visited cells (${(subjectStats.visitedCells / refStats.visitedCells * 100).toFixed(1)}%)`)

  runPerfGate('surfacePyramid #1201 ball dome pruning vs unprunable cup reference', () => {
    let acc = 0
    const query100 = (hm: HeightMap): void => {
      for (const [qx, qy] of queryPts) {
        acc += safeToolTipZAt(qx, qy, hm, ballTool)
      }
    }
    query100(subjectMap)
    query100(referenceMap)
    const result = cpuRatio(
      { run: () => query100(subjectMap) },
      { run: () => query100(referenceMap) },
    )
    assert.ok(Number.isFinite(acc))
    assert.ok(
      result.ratio < 0.40,
      `expected dome/cup cpuRatio < 0.40, got ${result.ratio.toFixed(3)} (subject=${result.subjectMs.toFixed(2)}ms, ref=${result.referenceMs.toFixed(2)}ms)`,
    )
    console.log(`  perf gate: ratio=${result.ratio.toFixed(3)} (subject=${result.subjectMs.toFixed(2)}ms, ref=${result.referenceMs.toFixed(2)}ms)`)
  })
}
