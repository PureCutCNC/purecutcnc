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
 * Parity tests for the optimized applyMoveToGrid cut kernel.
 *
 * The kernel inlines the point-to-segment distance and the cutter profile for
 * speed; these tests replay the same moves through a straightforward reference
 * implementation built on cutterSurfaceZ and require identical grids.
 *
 * Run with: npx tsx src/engine/simulation/replay.test.ts
 */

import { newProject, type ToolType } from '../../types/project'
import { createSimulationGrid } from './grid'
import { PlaybackController } from './playback'
import { applyMoveToGrid, replayItemsIntoGrid } from './replay'
import { cutterSurfaceZ } from './tools'
import type { SimulationGrid, SimulationReplayItem } from './types'
import type { ToolpathMove, ToolpathResult } from '../toolpaths/types'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function makeGrid(cols = 60, rows = 50): SimulationGrid {
  return {
    cols,
    rows,
    cellSize: 0.5,
    originX: -3,
    originY: -2,
    stockTopZ: 0,
    stockBottomZ: -6,
    topZ: new Float32Array(cols * rows).fill(0),
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/** The pre-optimization cell loop, kept as the behavioral reference. */
function referenceApplyMove(
  grid: SimulationGrid,
  move: ToolpathMove,
  toolRadius: number,
  toolType: ToolType,
  vBitAngle: number | null,
): void {
  const minX = Math.min(move.from.x, move.to.x) - toolRadius
  const maxX = Math.max(move.from.x, move.to.x) + toolRadius
  const minY = Math.min(move.from.y, move.to.y) - toolRadius
  const maxY = Math.max(move.from.y, move.to.y) + toolRadius

  const colStart = clamp(Math.floor((minX - grid.originX) / grid.cellSize), 0, grid.cols - 1)
  const colEnd = clamp(Math.floor((maxX - grid.originX) / grid.cellSize), 0, grid.cols - 1)
  const rowStart = clamp(Math.floor((minY - grid.originY) / grid.cellSize), 0, grid.rows - 1)
  const rowEnd = clamp(Math.floor((maxY - grid.originY) / grid.cellSize), 0, grid.rows - 1)

  const dx = move.to.x - move.from.x
  const dy = move.to.y - move.from.y
  const dz = move.to.z - move.from.z
  const lengthSq = dx * dx + dy * dy
  const xyStationary = lengthSq <= 1e-12
  const isSloped = !xyStationary && toolType !== 'plasma' && Math.abs(dz) > 1e-12
  const segLength = isSloped ? Math.sqrt(lengthSq) : 0
  const invSegLength = isSloped ? 1 / segLength : 0
  const slopeM = isSloped ? dz * invSegLength : 0
  const vBitIncluded = Math.max(1, Math.min(179, vBitAngle ?? 60))
  const vBitTan = Math.tan((vBitIncluded * Math.PI) / 360)
  const vBitInvSlope = toolType === 'v_bit' && vBitTan > 1e-9 ? 1 / vBitTan : 0

  for (let row = rowStart; row <= rowEnd; row += 1) {
    const y = grid.originY + (row + 0.5) * grid.cellSize
    for (let col = colStart; col <= colEnd; col += 1) {
      const x = grid.originX + (col + 0.5) * grid.cellSize

      let distance: number
      let t: number
      if (xyStationary) {
        distance = Math.hypot(x - move.from.x, y - move.from.y)
        t = 0
      } else {
        t = clamp(((x - move.from.x) * dx + (y - move.from.y) * dy) / lengthSq, 0, 1)
        distance = Math.hypot(x - (move.from.x + dx * t), y - (move.from.y + dy * t))
      }

      if (distance > toolRadius + 1e-9) continue

      let evalT = t
      let evalDistance = distance
      if (isSloped) {
        const relX = x - move.from.x
        const relY = y - move.from.y
        const u = (relX * dx + relY * dy) * invSegLength
        const crossPerp = (relX * dy - relY * dx) * invSegLength
        const dPerp = Math.abs(crossPerp)
        const rSec = Math.sqrt(Math.max(0, toolRadius * toolRadius - crossPerp * crossPerp))
        const tLo = clamp((u - rSec) * invSegLength, 0, 1)
        const tHi = clamp((u + rSec) * invSegLength, tLo, 1)
        if (toolType === 'ball_endmill') {
          const sStar = (slopeM / Math.sqrt(1 + slopeM * slopeM)) * rSec
          evalT = clamp((u - sStar) * invSegLength, tLo, tHi)
        } else if (toolType === 'v_bit') {
          if (Math.abs(slopeM) >= vBitInvSlope) {
            evalT = dz > 0 ? tLo : tHi
          } else {
            const sStar = clamp((slopeM / Math.sqrt(vBitInvSlope * vBitInvSlope - slopeM * slopeM)) * dPerp, -rSec, rSec)
            evalT = clamp((u - sStar) * invSegLength, tLo, tHi)
          }
        } else {
          evalT = dz > 0 ? tLo : tHi
        }
        evalDistance = Math.min(toolRadius, Math.hypot(relX - dx * evalT, relY - dy * evalT))
      }

      const toolCenterZ = xyStationary
        ? Math.min(move.from.z, move.to.z)
        : move.from.z + dz * evalT
      const cutZ = cutterSurfaceZ(toolType, toolRadius, toolCenterZ, evalDistance, vBitAngle)
      if (cutZ === null) continue

      const idx = row * grid.cols + col
      const nextZ = Math.max(grid.stockBottomZ, cutZ)
      if (nextZ < grid.topZ[idx] - 1e-9) {
        grid.topZ[idx] = nextZ
      }
    }
  }
}

function maxGridDelta(a: SimulationGrid, b: SimulationGrid): number {
  let max = 0
  for (let i = 0; i < a.topZ.length; i += 1) {
    max = Math.max(max, Math.abs(a.topZ[i] - b.topZ[i]))
  }
  return max
}

const TEST_MOVES: ToolpathMove[] = [
  // Diagonal ramp cut crossing cell rows at an angle.
  { kind: 'cut', from: { x: -1, y: -1, z: -0.5 }, to: { x: 18, y: 14, z: -2.5 } },
  // Axis-aligned cut.
  { kind: 'cut', from: { x: 2, y: 6, z: -1 }, to: { x: 20, y: 6, z: -1 } },
  // Stationary plunge (zero XY length, Z-only).
  { kind: 'plunge', from: { x: 10, y: 10, z: 0 }, to: { x: 10, y: 10, z: -3 } },
  // Short lead-in arc segment.
  { kind: 'lead_in', from: { x: 4.2, y: 3.1, z: -1.2 }, to: { x: 4.9, y: 3.7, z: -1.2 } },
  // Cut deeper than the stock bottom (exercises the bottom clamp).
  { kind: 'cut', from: { x: 6, y: 2, z: -8 }, to: { x: 12, y: 2, z: -8 } },
]

function testKernelMatchesReferenceProfile(toolType: ToolType, toolRadius: number, vBitAngle: number | null): void {
  console.log(`Testing optimized kernel parity for ${toolType}...`)
  const optimized = makeGrid()
  const reference = makeGrid()

  for (const move of TEST_MOVES) {
    applyMoveToGrid(optimized, move, toolRadius, toolType, vBitAngle)
    referenceApplyMove(reference, move, toolRadius, toolType, vBitAngle)
  }

  const delta = maxGridDelta(optimized, reference)
  assert(delta <= 1e-6, `${toolType} kernel must match the cutterSurfaceZ reference (max delta ${delta})`)

  // Sanity: the moves actually removed material, so the test isn't vacuous.
  let removed = 0
  for (let i = 0; i < optimized.topZ.length; i += 1) {
    if (optimized.topZ[i] < -1e-9) removed += 1
  }
  assert(removed > 50, `expected a meaningful number of cut cells, got ${removed}`)
  console.log(`optimized kernel parity for ${toolType}: PASSED`)
}

function testDirtyRegionCoversChangedCells(): void {
  console.log('Testing dirty region exactly bounds the changed cells...')
  const grid = makeGrid()
  const before = new Float32Array(grid.topZ)
  const move: ToolpathMove = { kind: 'cut', from: { x: 3, y: 4, z: -1 }, to: { x: 9, y: 8, z: -1 } }
  const result = applyMoveToGrid(grid, move, 1.5, 'flat_endmill', null)

  assert(result.changedCount > 0 && result.dirtyRegion !== null, 'cut should change cells and report a region')
  const region = result.dirtyRegion!
  let changedInside = 0
  for (let row = 0; row < grid.rows; row += 1) {
    for (let col = 0; col < grid.cols; col += 1) {
      const changed = grid.topZ[row * grid.cols + col] !== before[row * grid.cols + col]
      const inside = col >= region.colMin && col <= region.colMax && row >= region.rowMin && row <= region.rowMax
      if (changed) {
        assert(inside, `changed cell (${col}, ${row}) must be inside the dirty region`)
        changedInside += 1
      }
    }
  }
  assert(changedInside === result.changedCount, 'changedCount should equal the number of modified cells')
  console.log('dirty region bounds changed cells: PASSED')
}

/**
 * A physically consistent round bar unrolled: one period across, with the
 * surface at the frame radius `period / 2π` (issue #1016 C2-F8). The old
 * fixture put the surface at 0 with a -6 bottom, which is a negative radius and
 * meaningless once the kernel resolves the cutter's true solid.
 */
function makeWrappedGrid(): SimulationGrid {
  const cols = 60
  const rows = 40
  const cellSize = 0.5
  const period = 20
  const radius = period / (2 * Math.PI)
  return {
    cols,
    rows,
    cellSize,
    originX: -3,
    originY: -10,
    stockTopZ: radius,
    stockBottomZ: 0,
    wrap: { axis: 'y', period },
    topZ: new Float32Array(cols * rows).fill(radius),
  }
}

function shiftAcross(move: ToolpathMove, shift: number): ToolpathMove {
  return {
    ...move,
    from: { ...move.from, y: move.from.y + shift },
    to: { ...move.to, y: move.to.y + shift },
  }
}

/**
 * F8 replaced the old flat-sheet parity for wrapped grids (the kernel now
 * resolves the cutter's true solid, so its values move on purpose). The seam
 * contract that parity protected is checked directly instead: replaying a path
 * one full period across must cut exactly the same material, because the sheet
 * is periodic. The flat kernel's own parity above is unchanged.
 */
function testWrappedRoundSeamIsAPureTranslation(): void {
  console.log('Testing a wrapped round grid cuts the same material one period across...')
  const period = 20
  const low = -10
  // Each move keeps a constant across coordinate, so the base cutter and its
  // seam copy touch disjoint cells and the comparison cannot depend on the
  // order the kernel applies them in.
  const atAcross = (across: number, z: number): ToolpathMove => ({
    kind: 'cut',
    from: { x: 4, y: across, z },
    to: { x: 16, y: across, z },
  })
  // A cutter just inside one seam and its copy one period across land on
  // opposite edges and touch disjoint cells, so the comparison is exact.
  const seamMoves: ToolpathMove[] = [
    atAcross(low + 0.4, 1.2), // just inside the low seam
    atAcross(low - 0.4, 1.2), // just outside it
  ]
  for (const [toolType, toolRadius, vBitAngle] of [
    ['flat_endmill', 1.5, null],
    ['ball_endmill', 2, null],
    ['v_bit', 3, 60],
  ] as [ToolType, number, number | null][]) {
    for (const move of seamMoves) {
      const original = makeWrappedGrid()
      const shifted = makeWrappedGrid()
      const before = new Float32Array(original.topZ)
      applyMoveToGrid(original, move, toolRadius, toolType, vBitAngle)
      applyMoveToGrid(shifted, shiftAcross(move, period), toolRadius, toolType, vBitAngle)
      const delta = maxGridDelta(original, shifted)
      assert(delta === 0, `${toolType} y=${move.from.y}: a seam copy must be a pure translation (max ${delta})`)
      let cut = 0
      for (let i = 0; i < before.length; i += 1) if (original.topZ[i] < before[i] - 1e-9) cut += 1
      assert(cut > 0, `${toolType} y=${move.from.y}: the seam fixture must cut`)
    }
  }
  console.log('wrapped round seam translation: PASSED')
}

function testRoundAndFlatGridsGainNoSquareKeys(): void {
  console.log('Testing a round/flat grid gains no square keys and reports no baseline...')
  const grid = makeWrappedGrid()
  applyMoveToGrid(grid, { kind: 'cut', from: { x: 2, y: 0, z: -1 }, to: { x: 12, y: 6, z: -1 } }, 2, 'flat_endmill', null)
  assert(!('squareBar' in grid), 'a round grid must not gain a squareBar key')
  assert(!('initialTopZ' in grid), 'a round grid must not gain an initialTopZ key')
  const keys = Object.keys(grid).sort()
  const expected = ['cellSize', 'cols', 'originX', 'originY', 'rows', 'stockBottomZ', 'stockTopZ', 'topZ', 'wrap'].sort()
  assert(keys.length === expected.length && keys.every((key, i) => key === expected[i]), `round grid keys drifted: ${keys.join(',')}`)

  const flat = makeGrid()
  applyMoveToGrid(flat, { kind: 'cut', from: { x: 2, y: 3, z: -1 }, to: { x: 12, y: 6, z: -1 } }, 2, 'flat_endmill', null)
  const flatKeys = Object.keys(flat).sort()
  const expectedFlat = ['cellSize', 'cols', 'originX', 'originY', 'rows', 'stockBottomZ', 'stockTopZ', 'topZ'].sort()
  assert(
    flatKeys.length === expectedFlat.length && flatKeys.every((key, i) => key === expectedFlat[i]),
    `flat grid keys drifted: ${flatKeys.join(',')}`,
  )
  console.log('round/flat grids gain no square keys: PASSED')
}

/**
 * Dense physical swept-solid oracle: stamps `poses + 1` discrete cutter poses
 * along `move` directly through `cutterSurfaceZ`, independent of the closed-form
 * envelope equations.
 */
function stampPhysicalSweptOracle(
  grid: SimulationGrid,
  move: ToolpathMove,
  toolRadius: number,
  toolType: ToolType,
  vBitAngle: number | null,
  poses: number,
): void {
  const dx = move.to.x - move.from.x
  const dy = move.to.y - move.from.y
  const dz = move.to.z - move.from.z
  for (let k = 0; k <= poses; k += 1) {
    const t = k / poses
    const cx = move.from.x + dx * t
    const cy = move.from.y + dy * t
    const cz = move.from.z + dz * t
    const colStart = clamp(Math.floor((cx - toolRadius - grid.originX) / grid.cellSize), 0, grid.cols - 1)
    const colEnd = clamp(Math.floor((cx + toolRadius - grid.originX) / grid.cellSize), 0, grid.cols - 1)
    const rowStart = clamp(Math.floor((cy - toolRadius - grid.originY) / grid.cellSize), 0, grid.rows - 1)
    const rowEnd = clamp(Math.floor((cy + toolRadius - grid.originY) / grid.cellSize), 0, grid.rows - 1)
    for (let row = rowStart; row <= rowEnd; row += 1) {
      const y = grid.originY + (row + 0.5) * grid.cellSize
      const rowBase = row * grid.cols
      for (let col = colStart; col <= colEnd; col += 1) {
        const x = grid.originX + (col + 0.5) * grid.cellSize
        const cutZ = cutterSurfaceZ(toolType, toolRadius, cz, Math.hypot(x - cx, y - cy), vBitAngle)
        if (cutZ === null) continue
        const nextZ = Math.max(grid.stockBottomZ, cutZ)
        const idx = rowBase + col
        if (nextZ < grid.topZ[idx]) grid.topZ[idx] = nextZ
      }
    }
  }
}

function testSlopedSweptEnvelopeMatchesPhysicalOracle(): void {
  console.log('Testing sloped 3D swept envelope against 2,000-pose physical oracle...')
  const poses = 2000
  const toolRadius = 2
  const xyLength = 4
  const heading = (27 * Math.PI) / 180
  const ux = Math.cos(heading)
  const uy = Math.sin(heading)
  const cases: Array<[ToolType, number | null]> = [
    ['flat_endmill', null],
    ['ball_endmill', null],
    ['v_bit', 60],
    ['v_bit', 90],
  ]

  for (const [toolType, vBitAngle] of cases) {
    for (const angleDeg of [15, 45, 70]) {
      const rise = xyLength * Math.tan((angleDeg * Math.PI) / 180)
      for (const direction of [1, -1]) {
        const z0 = direction > 0 ? -rise - 1 : -1
        const z1 = direction > 0 ? -1 : -rise - 1
        const move: ToolpathMove = {
          kind: 'cut',
          from: { x: 4, y: 4, z: z0 },
          to: { x: 4 + xyLength * ux, y: 4 + xyLength * uy, z: z1 },
        }
        const makeOracleGrid = (): SimulationGrid => ({
          cols: 44,
          rows: 44,
          cellSize: 0.3,
          originX: 0,
          originY: 0,
          stockTopZ: 5,
          stockBottomZ: -30,
          topZ: new Float32Array(44 * 44).fill(5),
        })
        const kernel = makeOracleGrid()
        const oracle = makeOracleGrid()
        applyMoveToGrid(kernel, move, toolRadius, toolType, vBitAngle)
        stampPhysicalSweptOracle(oracle, move, toolRadius, toolType, vBitAngle, poses)

        // Discrete uniform poses lag the continuous minimum on C0 features
        // (flat rims, V-bit tip/truncation) by at most one pose step; the smooth
        // ball envelope matches within 1e-4, and the kernel must never sit above
        // any discrete physical pose.
        const rimStepBound = Math.abs(z1 - z0) / poses
        const vBitTipStepBound = toolType === 'v_bit'
          ? (1 / Math.tan(((vBitAngle ?? 60) * Math.PI) / 360)) * (xyLength / (2 * poses))
          : 0
        const upperTolerance = toolType === 'ball_endmill'
          ? 1e-4
          : Math.max(1e-4, rimStepBound + vBitTipStepBound + 1e-4)
        let cutCells = 0
        let worstLag = 0
        let worstOver = 0
        for (let i = 0; i < kernel.topZ.length; i += 1) {
          if (kernel.topZ[i] < 5 - 1e-6) cutCells += 1
          const over = kernel.topZ[i] - oracle.topZ[i]
          const lag = oracle.topZ[i] - kernel.topZ[i]
          if (over > worstOver) worstOver = over
          if (lag > worstLag) worstLag = lag
        }
        assert(cutCells > 40, `${toolType} ${angleDeg}°: expected cut cells, got ${cutCells}`)
        assert(
          worstOver <= 1e-4,
          `${toolType}(${vBitAngle ?? '-'}) ${angleDeg}° dir=${direction}: kernel sat above physical pose by ${worstOver}`,
        )
        assert(
          worstLag <= upperTolerance,
          `${toolType}(${vBitAngle ?? '-'}) ${angleDeg}° dir=${direction}: oracle lag ${worstLag} exceeded ${upperTolerance}`,
        )
      }
    }
  }
  console.log('sloped 3D swept envelope physical oracle: PASSED')
}

function testSlopedPlaybackSubdivisionParity(): void {
  console.log('Testing PlaybackController subdivision parity on sloped 3D toolpaths...')
  const project = newProject('sloped-playback', 'mm')
  const base = createSimulationGrid(project, { targetLongAxisCells: 120 })
  const x0 = base.originX + 6
  const y0 = base.originY + 8
  const top = base.stockTopZ
  const moves: ToolpathMove[] = [
    { kind: 'cut', from: { x: x0, y: y0, z: top - 0.5 }, to: { x: x0 + 18, y: y0 + 9, z: top - 6.5 } },
    { kind: 'cut', from: { x: x0 + 18, y: y0 + 9, z: top - 6.5 }, to: { x: x0 + 28, y: y0 + 20, z: top - 1.5 } },
    { kind: 'cut', from: { x: x0 + 28, y: y0 + 20, z: top - 1.5 }, to: { x: x0 + 8, y: y0 + 24, z: top - 5.0 } },
  ]

  for (const [toolType, toolRadius, vBitAngle] of [
    ['flat_endmill', 2, null],
    ['ball_endmill', 2.5, null],
    ['v_bit', 3, 60],
  ] as Array<[SimulationReplayItem['toolType'], number, number | null]>) {
    const batch = createSimulationGrid(project, { targetLongAxisCells: 120 })
    const item: SimulationReplayItem = {
      operationId: toolType,
      operationName: toolType,
      toolRef: toolType,
      toolType,
      toolRadius,
      vBitAngle,
      toolpath: { moves } as unknown as ToolpathResult,
    }
    replayItemsIntoGrid(batch, [item])

    const tool = { toolType, toolRadius, vBitAngle }
    const direct = new PlaybackController(base, moves, tool)
    direct.seekToFraction(1)
    assert(direct.isFinished(), `${toolType}: direct seek to 1 must finish`)
    const directDelta = maxGridDelta(direct.liveGrid, batch)
    assert(directDelta <= 1e-5, `${toolType}: direct playback must match batch (max delta ${directDelta})`)

    for (const steps of [7, 53, 197]) {
      const stepped = new PlaybackController(base, moves, tool)
      for (let i = 0; i < steps + 4 && !stepped.isFinished(); i += 1) {
        stepped.advance(stepped.totalPathLength / steps)
      }
      assert(stepped.isFinished(), `${toolType} steps=${steps}: playback must finish`)
      const delta = maxGridDelta(stepped.liveGrid, batch)
      assert(delta <= 1e-5, `${toolType} steps=${steps}: subdivided sloped playback must match batch (max delta ${delta})`)
      assert(
        stepped.liveGrid.winners!.every((w, i) => w === direct.liveGrid.winners![i]),
        `${toolType} steps=${steps}: winners must match direct seekToFraction(1)`,
      )
      stepped.seekToFraction(0.35)
      stepped.seekToFraction(1)
      const reseekDelta = maxGridDelta(stepped.liveGrid, batch)
      assert(reseekDelta <= 1e-5, `${toolType} steps=${steps}: backward seek + finish must match batch (max delta ${reseekDelta})`)
      assert(
        stepped.liveGrid.winners!.every((w, i) => w === direct.liveGrid.winners![i]),
        `${toolType} steps=${steps}: winners after backward seek must match direct seek`,
      )
      stepped.reset()
      assert(maxGridDelta(stepped.liveGrid, base) === 0, `${toolType} steps=${steps}: reset restores base heights`)
    }
  }
  console.log('sloped playback subdivision parity: PASSED')
}

try {
  testKernelMatchesReferenceProfile('flat_endmill', 1.5, null)
  testKernelMatchesReferenceProfile('ball_endmill', 2, null)
  testKernelMatchesReferenceProfile('v_bit', 3, 60)
  testKernelMatchesReferenceProfile('v_bit', 3, 90)
  testKernelMatchesReferenceProfile('drill', 1.25, null)
  testDirtyRegionCoversChangedCells()
  testWrappedRoundSeamIsAPureTranslation()
  testRoundAndFlatGridsGainNoSquareKeys()
  testSlopedSweptEnvelopeMatchesPhysicalOracle()
  testSlopedPlaybackSubdivisionParity()
  console.log('\nAll replay kernel tests PASSED.')
} catch (e) {
  console.error(e)
  throw e
}
