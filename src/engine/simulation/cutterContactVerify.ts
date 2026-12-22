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
 * On-demand Verify cutter-contact & dead-tip rubbing analysis (issue #1481).
 *
 * Runs only when the user invokes Simulation Verify on a flat setup's
 * `finish_surface` operations using a `ball_endmill` or `tapered_ball_endmill`.
 * Measures cutting distance across 9 spherical contact-angle bins (0–10°..80–90°),
 * taper-flank distance on tapered balls, normalized Shannon entropy
 * (`contactSpreadIndex`), climb/conventional/downhill shares, and — when more
 * than 25% of cutting distance rubs below the dead-tip angle (< 12°) — the
 * setup-grid cells where that rubbing happens so Verify can tint them only
 * while the user selects that advice finding.
 */

import {
  taperedBallSurfaceOffset,
  toolDeadTipAngleDeg,
  type TaperedBallProfile,
} from '../../taperedBallGeometry'
import type { ToolpathMove } from '../toolpaths/types'
import { yieldToHostMacrotask, type ModelTargetYieldOptions } from './modelTarget'
import type { SimulationGrid } from './types'

export const VERIFY_TIP_RUBBING_THRESHOLD = 0.25
const CLIMB_DIRECTION_SIN_THRESHOLD = 0.05
const DOWNHILL_SLOPE_EPS = 1e-6
const CONTACT_PYRAMID_ROWS_PER_YIELD = 128
const CONTACT_SAMPLES_PER_YIELD = 2_048
const CONTACT_CLOCK_CHECK_STRIDE = 128
const CONTACT_REGION_CELLS_PER_YIELD = 262_144
const CONTACT_SLICE_MS = 16

export interface VerifyCutterContactTelemetry {
  readonly latitudeBins: readonly [number, number, number, number, number, number, number, number, number]
  readonly taperFlankDistance: number
  readonly totalCutDistance: number
  readonly deadTipDistanceRatio: number
  readonly downhillDistanceRatio: number
  readonly climbDistanceRatio: number
  readonly conventionalDistanceRatio: number
  /** Normalized Shannon entropy (0–100) across the 9 spherical bins (or 10 zones with taper flank). */
  readonly contactSpreadIndex: number
}

export interface VerifyTipRubbingRegion {
  /** Setup-grid cell indices where dead-tip rubbing (< 12°) occurred. */
  readonly cells: Uint32Array
  /** Plan area of marked cells (`cells.length * cellSize²`). */
  readonly area: number
  /** Representative point inside the marked region (setup-local frame). */
  readonly at: { x: number; y: number; z: number }
  /** Outer extent of marked cells (setup-local frame). */
  readonly bounds: { minX: number; minY: number; maxX: number; maxY: number }
  /** Simulated top height span across marked cells. */
  readonly zRange: { min: number; max: number }
}

export interface VerifyCutterContactAnalysis {
  readonly telemetry: VerifyCutterContactTelemetry
  readonly tipRubbing: VerifyTipRubbingRegion | null
}

export interface VerifyCutterContactToolInput {
  readonly type: string
  readonly diameter: number
  readonly radius: number
  readonly cuttingLength?: number
  readonly taperedBall?: TaperedBallProfile | null
}

export interface VerifyCutterContactInput {
  readonly moves: readonly ToolpathMove[]
  readonly tool: VerifyCutterContactToolInput
  readonly grid: Pick<SimulationGrid, 'originX' | 'originY' | 'cellSize' | 'cols' | 'rows' | 'topZ'>
  readonly target: Float32Array
  readonly stockToLeaveAxial?: number
}

export function isVerifyCutterContactTool(tool: { type: string }): boolean {
  return tool.type === 'ball_endmill' || tool.type === 'tapered_ball_endmill'
}

interface TargetPyramid {
  readonly cols: number
  readonly rows: number
  readonly blockMaxZ: Float32Array
}

function buildTargetPyramidRow(
  gridCols: number,
  gridRows: number,
  target: Float32Array,
  pyramid: TargetPyramid,
  by: number,
): void {
  const yStart = by * 4
  const yEnd = Math.min(gridRows, yStart + 4)
  for (let bx = 0; bx < pyramid.cols; bx += 1) {
    const xStart = bx * 4
    const xEnd = Math.min(gridCols, xStart + 4)
    let blockMax = -Infinity
    for (let iy = yStart; iy < yEnd; iy += 1) {
      const rowOffset = iy * gridCols
      for (let ix = xStart; ix < xEnd; ix += 1) {
        const z = target[rowOffset + ix]
        if (Number.isFinite(z) && z > blockMax) blockMax = z
      }
    }
    pyramid.blockMaxZ[by * pyramid.cols + bx] = blockMax
  }
}

function buildTargetPyramid(gridCols: number, gridRows: number, target: Float32Array): TargetPyramid {
  const cols = Math.ceil(gridCols / 4)
  const rows = Math.ceil(gridRows / 4)
  const pyramid: TargetPyramid = { cols, rows, blockMaxZ: new Float32Array(cols * rows) }
  for (let by = 0; by < rows; by += 1) {
    buildTargetPyramidRow(gridCols, gridRows, target, pyramid, by)
  }
  return pyramid
}

function sampleBilinearTarget(
  cols: number,
  rows: number,
  originX: number,
  originY: number,
  cellSize: number,
  target: Float32Array,
  x: number,
  y: number,
): number {
  if (cols <= 0 || rows <= 0) return -Infinity
  const gx = (x - originX) / cellSize - 0.5
  const gy = (y - originY) / cellSize - 0.5
  const x0 = Math.max(0, Math.min(cols - 1, Math.floor(gx)))
  const y0 = Math.max(0, Math.min(rows - 1, Math.floor(gy)))
  const x1 = Math.max(0, Math.min(cols - 1, x0 + 1))
  const y1 = Math.max(0, Math.min(rows - 1, y0 + 1))
  const fx = Math.max(0, Math.min(1, gx - x0))
  const fy = Math.max(0, Math.min(1, gy - y0))

  const w00 = (1 - fx) * (1 - fy)
  const w10 = fx * (1 - fy)
  const w01 = (1 - fx) * fy
  const w11 = fx * fy

  const z00 = target[y0 * cols + x0]
  const z10 = target[y0 * cols + x1]
  const z01 = target[y1 * cols + x0]
  const z11 = target[y1 * cols + x1]

  let sum = 0
  let wSum = 0
  if (Number.isFinite(z00)) { sum += w00 * z00; wSum += w00 }
  if (Number.isFinite(z10)) { sum += w10 * z10; wSum += w10 }
  if (Number.isFinite(z01)) { sum += w01 * z01; wSum += w01 }
  if (Number.isFinite(z11)) { sum += w11 * z11; wSum += w11 }

  return wSum > 1e-12 ? sum / wSum : -Infinity
}

function cutterSurfaceOffset(
  d: number,
  rTip: number,
  rOuter: number,
  tapered: TaperedBallProfile | null,
): number {
  if (tapered) return taperedBallSurfaceOffset(tapered, d)
  const clamped = Math.min(rOuter, Math.max(0, d))
  if (clamped >= rTip) return rTip
  return rTip - Math.sqrt(Math.max(0, rTip * rTip - clamped * clamped))
}

interface ContactSample {
  readonly hasContact: boolean
  readonly bestZReq: number
  readonly angleDeg: number
  readonly isTaperFlank: boolean
  readonly ux: number
  readonly uy: number
  readonly hasDirection: boolean
}

function findContactAt(
  x: number,
  y: number,
  cols: number,
  rows: number,
  originX: number,
  originY: number,
  cellSize: number,
  target: Float32Array,
  pyramid: TargetPyramid,
  rTip: number,
  rOuter: number,
  tapered: TaperedBallProfile | null,
): ContactSample {
  const rSearch = rOuter + 0.5 * cellSize
  const rSearchSq = rSearch * rSearch
  const rOuterSq = rOuter * rOuter

  let bestZReq = -Infinity
  let bestPx = x
  let bestPy = y
  let bestD = 0
  let hasContact = false

  const centerZ = sampleBilinearTarget(cols, rows, originX, originY, cellSize, target, x, y)
  if (Number.isFinite(centerZ)) {
    bestZReq = centerZ
    hasContact = true
  }

  const minIx = Math.max(0, Math.floor((x - rSearch - originX) / cellSize))
  const maxIx = Math.min(cols - 1, Math.floor((x + rSearch - originX) / cellSize))
  const minIy = Math.max(0, Math.floor((y - rSearch - originY) / cellSize))
  const maxIy = Math.min(rows - 1, Math.floor((y + rSearch - originY) / cellSize))

  if (minIx <= maxIx && minIy <= maxIy) {
    const minBx = minIx >> 2
    const maxBx = maxIx >> 2
    const minBy = minIy >> 2
    const maxBy = maxIy >> 2

    for (let by = minBy; by <= maxBy; by += 1) {
      const blockMinY = originY + by * 4 * cellSize
      const blockMaxY = originY + Math.min(rows, (by + 1) * 4) * cellSize
      const dyBlock = y < blockMinY ? blockMinY - y : y > blockMaxY ? y - blockMaxY : 0

      for (let bx = minBx; bx <= maxBx; bx += 1) {
        const blockMax = pyramid.blockMaxZ[by * pyramid.cols + bx]
        if (!Number.isFinite(blockMax)) continue

        const blockMinX = originX + bx * 4 * cellSize
        const blockMaxX = originX + Math.min(cols, (bx + 1) * 4) * cellSize
        const dxBlock = x < blockMinX ? blockMinX - x : x > blockMaxX ? x - blockMaxX : 0
        const dMinSq = dxBlock * dxBlock + dyBlock * dyBlock
        if (dMinSq > rSearchSq) continue

        const dMin = Math.sqrt(dMinSq)
        const minCutterOffset = dMin <= rOuter ? cutterSurfaceOffset(dMin, rTip, rOuter, tapered) : rTip
        if (blockMax - minCutterOffset <= bestZReq) continue

        const iyStart = Math.max(minIy, by * 4)
        const iyEnd = Math.min(maxIy, by * 4 + 3)
        const ixStart = Math.max(minIx, bx * 4)
        const ixEnd = Math.min(maxIx, bx * 4 + 3)

        for (let iy = iyStart; iy <= iyEnd; iy += 1) {
          const cy = originY + (iy + 0.5) * cellSize
          const dy = cy - y
          const rowOffset = iy * cols
          for (let ix = ixStart; ix <= ixEnd; ix += 1) {
            const cx = originX + (ix + 0.5) * cellSize
            const dx = cx - x
            const dSq = dx * dx + dy * dy
            if (dSq > rOuterSq) continue
            const sz = target[rowOffset + ix]
            if (!Number.isFinite(sz)) continue
            const d = Math.sqrt(dSq)
            const zReq = sz - cutterSurfaceOffset(d, rTip, rOuter, tapered)
            if (zReq > bestZReq) {
              bestZReq = zReq
              bestPx = cx
              bestPy = cy
              bestD = d
              hasContact = true
            }
          }
        }
      }
    }
  }

  if (!hasContact) {
    return {
      hasContact: false,
      bestZReq: -Infinity,
      angleDeg: 0,
      isTaperFlank: false,
      ux: 0,
      uy: 0,
      hasDirection: false,
    }
  }

  // Sub-cell bilinear refinement around the winning cell so analytic slopes
  // converge regardless of grid phase while preserving d = 0 on flat regions.
  let span = cellSize
  for (let level = 0; level < 4; level += 1) {
    const step = span
    const seedX = bestPx
    const seedY = bestPy
    for (let ky = -1; ky <= 1; ky += 1) {
      for (let kx = -1; kx <= 1; kx += 1) {
        let qx = seedX + kx * step
        let qy = seedY + ky * step
        let dx = qx - x
        let dy = qy - y
        let d = Math.hypot(dx, dy)
        if (d > rOuter) {
          const scale = rOuter / d
          qx = x + dx * scale
          qy = y + dy * scale
          dx = qx - x
          dy = qy - y
          d = rOuter
        }
        const sz = sampleBilinearTarget(cols, rows, originX, originY, cellSize, target, qx, qy)
        if (!Number.isFinite(sz)) continue
        const zReq = sz - cutterSurfaceOffset(d, rTip, rOuter, tapered)
        if (zReq > bestZReq + 1e-12) {
          bestZReq = zReq
          bestPx = qx
          bestPy = qy
          bestD = d
        }
      }
    }
    span *= 0.4
  }

  // Exact-centre tie break keeps perfectly flat planes at 0°.
  if (Number.isFinite(centerZ) && centerZ >= bestZReq - 1e-12) {
    bestPx = x
    bestPy = y
    bestD = 0
  }

  const isTaperFlank = tapered !== null && bestD > tapered.tanRadius + 1e-5 * tapered.tipRadius
  const angleDeg = isTaperFlank && tapered
    ? Math.max(0, Math.min(90, 90 - tapered.taperAngle))
    : (Math.asin(Math.min(1, bestD / Math.max(1e-9, rTip))) * 180) / Math.PI

  const uxRaw = bestPx - x
  const uyRaw = bestPy - y
  const uLen = Math.hypot(uxRaw, uyRaw)
  const hasDirection = uLen > 1e-6 * Math.max(1, rTip)

  return {
    hasContact: true,
    bestZReq,
    angleDeg,
    isTaperFlank,
    ux: hasDirection ? uxRaw / uLen : 0,
    uy: hasDirection ? uyRaw / uLen : 0,
    hasDirection,
  }
}

function emptyAnalysis(): VerifyCutterContactAnalysis {
  return {
    telemetry: {
      latitudeBins: [0, 0, 0, 0, 0, 0, 0, 0, 0],
      taperFlankDistance: 0,
      totalCutDistance: 0,
      deadTipDistanceRatio: 0,
      downhillDistanceRatio: 0,
      climbDistanceRatio: 0,
      conventionalDistanceRatio: 0,
      contactSpreadIndex: 0,
    },
    tipRubbing: null,
  }
}

interface TipRubbingAccumulator {
  readonly cells: Uint32Array
  out: number
  minCol: number
  maxCol: number
  minRow: number
  maxRow: number
  minZ: number
  maxZ: number
  sumX: number
  sumY: number
}

function createTipRubbingAccumulator(markedCount: number, grid: VerifyCutterContactInput['grid']): TipRubbingAccumulator {
  return {
    cells: new Uint32Array(markedCount),
    out: 0,
    minCol: grid.cols,
    maxCol: -1,
    minRow: grid.rows,
    maxRow: -1,
    minZ: Infinity,
    maxZ: -Infinity,
    sumX: 0,
    sumY: 0,
  }
}

function accumulateTipRubbingSlice(
  acc: TipRubbingAccumulator,
  mask: Uint8Array,
  grid: VerifyCutterContactInput['grid'],
  start: number,
  end: number,
): void {
  const { cols, originX, originY, cellSize, topZ } = grid
  for (let cell = start; cell < end; cell += 1) {
    if (!mask[cell]) continue
    acc.cells[acc.out] = cell
    acc.out += 1
    const col = cell % cols
    const row = (cell - col) / cols
    if (col < acc.minCol) acc.minCol = col
    if (col > acc.maxCol) acc.maxCol = col
    if (row < acc.minRow) acc.minRow = row
    if (row > acc.maxRow) acc.maxRow = row
    const z = topZ[cell]
    if (Number.isFinite(z)) {
      if (z < acc.minZ) acc.minZ = z
      if (z > acc.maxZ) acc.maxZ = z
    }
    acc.sumX += originX + (col + 0.5) * cellSize
    acc.sumY += originY + (row + 0.5) * cellSize
  }
}

function finalizeTipRubbingRegion(
  acc: TipRubbingAccumulator,
  grid: VerifyCutterContactInput['grid'],
): VerifyTipRubbingRegion | null {
  if (acc.out === 0) return null
  const { cols, originX, originY, cellSize, topZ } = grid
  const finalCells = acc.out === acc.cells.length ? acc.cells : acc.cells.subarray(0, acc.out)
  const cx = acc.sumX / acc.out
  const cy = acc.sumY / acc.out
  let bestCell = finalCells[0]
  let bestDistSq = Infinity
  for (let i = 0; i < finalCells.length; i += 1) {
    const cell = finalCells[i]
    const col = cell % cols
    const row = (cell - col) / cols
    const x = originX + (col + 0.5) * cellSize
    const y = originY + (row + 0.5) * cellSize
    const dSq = (x - cx) * (x - cx) + (y - cy) * (y - cy)
    if (dSq < bestDistSq) {
      bestDistSq = dSq
      bestCell = cell
    }
  }
  const repCol = bestCell % cols
  const repRow = (bestCell - repCol) / cols
  const atX = originX + (repCol + 0.5) * cellSize
  const atY = originY + (repRow + 0.5) * cellSize
  const atZ = Number.isFinite(topZ[bestCell]) ? topZ[bestCell] : (Number.isFinite(acc.minZ) ? acc.minZ : 0)

  return {
    cells: finalCells,
    area: finalCells.length * cellSize * cellSize,
    at: { x: atX, y: atY, z: atZ },
    bounds: {
      minX: originX + acc.minCol * cellSize,
      minY: originY + acc.minRow * cellSize,
      maxX: originX + (acc.maxCol + 1) * cellSize,
      maxY: originY + (acc.maxRow + 1) * cellSize,
    },
    zRange: {
      min: Number.isFinite(acc.minZ) ? acc.minZ : atZ,
      max: Number.isFinite(acc.maxZ) ? acc.maxZ : atZ,
    },
  }
}

function buildTipRubbingRegion(
  mask: Uint8Array,
  markedCount: number,
  grid: VerifyCutterContactInput['grid'],
): VerifyTipRubbingRegion | null {
  if (markedCount <= 0) return null
  const acc = createTipRubbingAccumulator(markedCount, grid)
  accumulateTipRubbingSlice(acc, mask, grid, 0, mask.length)
  return finalizeTipRubbingRegion(acc, grid)
}

interface ContactAnalysisState {
  readonly grid: VerifyCutterContactInput['grid']
  readonly target: Float32Array
  readonly pyramid: TargetPyramid
  readonly tapered: TaperedBallProfile | null
  readonly rTip: number
  readonly rOuter: number
  readonly deadTipAngle: number
  readonly airClearance: number
  readonly rDead: number
  readonly rDeadSq: number
  readonly matchTol: number
  readonly sampleStep: number
  readonly bins: [number, number, number, number, number, number, number, number, number]
  readonly deadMask: Uint8Array
  markedCount: number
  taperFlankDistance: number
  totalCutDistance: number
  deadTipDistance: number
  downhillDistance: number
  climbDistance: number
  conventionalDistance: number
}

function createContactAnalysisState(
  input: VerifyCutterContactInput,
  pyramid: TargetPyramid,
): ContactAnalysisState {
  const { tool, grid, target } = input
  const { cols, rows, cellSize } = grid
  const tapered = tool.type === 'tapered_ball_endmill' ? (tool.taperedBall ?? null) : null
  const rTip = Math.max(1e-6, tapered ? tapered.tipRadius : tool.radius)
  const rOuter = Math.max(rTip, tapered ? tapered.outerRadius : tool.radius)
  const deadTipAngle = toolDeadTipAngleDeg(tool)
  const axialAllowance = Math.max(0, input.stockToLeaveAxial ?? 0)
  const rDead = Math.max(0.55 * cellSize, rTip * Math.sin((deadTipAngle * Math.PI) / 180))
  return {
    grid,
    target,
    pyramid,
    tapered,
    rTip,
    rOuter,
    deadTipAngle,
    airClearance: axialAllowance + Math.max(2 * cellSize, 0.5 * rTip),
    rDead,
    rDeadSq: rDead * rDead,
    matchTol: Math.max(0.05 * rTip + 1e-3, 0.75 * cellSize) + axialAllowance,
    sampleStep: Math.max(cellSize, 0.5 * rTip),
    bins: [0, 0, 0, 0, 0, 0, 0, 0, 0],
    deadMask: new Uint8Array(cols * rows),
    markedCount: 0,
    taperFlankDistance: 0,
    totalCutDistance: 0,
    deadTipDistance: 0,
    downhillDistance: 0,
    climbDistance: 0,
    conventionalDistance: 0,
  }
}

function canAnalyzeInput(input: VerifyCutterContactInput): boolean {
  const { cols, rows, cellSize } = input.grid
  return cols > 0 && rows > 0 && cellSize > 0 && input.target.length === cols * rows && input.moves.length > 0
}

function processContactSample(
  state: ContactAnalysisState,
  px: number,
  py: number,
  pz: number,
  vx: number,
  vy: number,
  ds: number,
  isDownhill: boolean,
): void {
  const { cols, rows, originX, originY, cellSize, topZ } = state.grid
  const { rTip, rOuter, tapered, rDead, rDeadSq, matchTol, deadTipAngle, deadMask } = state
  const contact = findContactAt(
    px,
    py,
    cols,
    rows,
    originX,
    originY,
    cellSize,
    state.target,
    state.pyramid,
    rTip,
    rOuter,
    tapered,
  )
  if (!contact.hasContact) return
  // Ignore lateral feed moves traveling well above the part (e.g. G1 retracts/links).
  if (pz > contact.bestZReq + state.airClearance) return

  state.totalCutDistance += ds
  if (isDownhill) state.downhillDistance += ds

  if (contact.isTaperFlank) {
    state.taperFlankDistance += ds
  } else {
    const binIndex = Math.min(8, Math.max(0, Math.floor(contact.angleDeg / 10)))
    state.bins[binIndex] += ds
    if (contact.angleDeg < deadTipAngle) {
      state.deadTipDistance += ds
      const minCol = Math.max(0, Math.floor((px - rDead - originX) / cellSize))
      const maxCol = Math.min(cols - 1, Math.floor((px + rDead - originX) / cellSize))
      const minRow = Math.max(0, Math.floor((py - rDead - originY) / cellSize))
      const maxRow = Math.min(rows - 1, Math.floor((py + rDead - originY) / cellSize))
      let matchedAny = false
      for (let row = minRow; row <= maxRow; row += 1) {
        const cy = originY + (row + 0.5) * cellSize
        const dyCell = cy - py
        const rowOffset = row * cols
        for (let col = minCol; col <= maxCol; col += 1) {
          const cx = originX + (col + 0.5) * cellSize
          const dxCell = cx - px
          const dSq = dxCell * dxCell + dyCell * dyCell
          if (dSq > rDeadSq) continue
          const cell = rowOffset + col
          const zTop = topZ[cell]
          if (!Number.isFinite(zTop)) continue
          const d = Math.sqrt(dSq)
          if (pz + cutterSurfaceOffset(d, rTip, rOuter, tapered) <= zTop + matchTol) {
            matchedAny = true
            if (!deadMask[cell]) {
              deadMask[cell] = 1
              state.markedCount += 1
            }
          }
        }
      }
      if (!matchedAny) {
        const col = Math.max(0, Math.min(cols - 1, Math.floor((px - originX) / cellSize)))
        const row = Math.max(0, Math.min(rows - 1, Math.floor((py - originY) / cellSize)))
        const cell = row * cols + col
        const zTop = topZ[cell]
        if (Number.isFinite(zTop) && pz <= zTop + matchTol + cellSize && !deadMask[cell]) {
          deadMask[cell] = 1
          state.markedCount += 1
        }
      }
    }
  }

  if (contact.hasDirection) {
    // Machine XY is right-handed (X-right, Y-up; CW spindle from +Z):
    // material on left of feed (cross > 0) -> climb; material on right (cross < 0) -> conventional.
    const cross = vx * contact.uy - vy * contact.ux
    if (cross > CLIMB_DIRECTION_SIN_THRESHOLD) {
      state.climbDistance += ds
    } else if (cross < -CLIMB_DIRECTION_SIN_THRESHOLD) {
      state.conventionalDistance += ds
    }
  }
}

function buildTelemetry(state: ContactAnalysisState): VerifyCutterContactTelemetry {
  const { totalCutDistance, bins, taperFlankDistance, tapered } = state
  let contactSpreadIndex = 0
  if (totalCutDistance > 0) {
    const zoneCount = tapered ? 10 : 9
    let entropy = 0
    for (let b = 0; b < 9; b += 1) {
      const p = bins[b] / totalCutDistance
      if (p > 1e-12) entropy -= p * Math.log(p)
    }
    if (tapered) {
      const pTaper = taperFlankDistance / totalCutDistance
      if (pTaper > 1e-12) entropy -= pTaper * Math.log(pTaper)
    }
    contactSpreadIndex = Math.max(0, Math.min(100, (entropy / Math.log(zoneCount)) * 100))
  }
  return {
    latitudeBins: bins,
    taperFlankDistance,
    totalCutDistance,
    deadTipDistanceRatio: totalCutDistance > 0 ? state.deadTipDistance / totalCutDistance : 0,
    downhillDistanceRatio: totalCutDistance > 0 ? state.downhillDistance / totalCutDistance : 0,
    climbDistanceRatio: totalCutDistance > 0 ? state.climbDistance / totalCutDistance : 0,
    conventionalDistanceRatio: totalCutDistance > 0 ? state.conventionalDistance / totalCutDistance : 0,
    contactSpreadIndex,
  }
}

export function analyzeVerifyCutterContact(input: VerifyCutterContactInput): VerifyCutterContactAnalysis {
  if (!canAnalyzeInput(input)) return emptyAnalysis()
  const { cols, rows } = input.grid
  const state = createContactAnalysisState(input, buildTargetPyramid(cols, rows, input.target))
  for (let i = 0; i < input.moves.length; i += 1) {
    const move = input.moves[i]
    if (move.kind === 'rapid' || move.kind === 'plunge') continue
    const dx = move.to.x - move.from.x
    const dy = move.to.y - move.from.y
    const dz = move.to.z - move.from.z
    const xyLen = Math.hypot(dx, dy)
    if (!(xyLen > 1e-9)) continue
    const segLen3D = Math.hypot(xyLen, dz)
    const vx = dx / xyLen
    const vy = dy / xyLen
    const isDownhill = dz < -DOWNHILL_SLOPE_EPS * segLen3D
    const sampleCount = Math.min(64, Math.max(1, Math.ceil(segLen3D / state.sampleStep)))
    const ds = segLen3D / sampleCount
    for (let s = 0; s < sampleCount; s += 1) {
      const t = (s + 0.5) / sampleCount
      processContactSample(state, move.from.x + dx * t, move.from.y + dy * t, move.from.z + dz * t, vx, vy, ds, isDownhill)
    }
  }
  const telemetry = buildTelemetry(state)
  const tipRubbing = telemetry.deadTipDistanceRatio > VERIFY_TIP_RUBBING_THRESHOLD
    ? buildTipRubbingRegion(state.deadMask, state.markedCount, state.grid)
    : null
  return { telemetry, tipRubbing }
}

/** Yielding, cancellable counterpart to {@link analyzeVerifyCutterContact} for Simulation Verify (#1481). */
export async function analyzeVerifyCutterContactChunked(
  input: VerifyCutterContactInput,
  options: ModelTargetYieldOptions = {},
): Promise<VerifyCutterContactAnalysis | null> {
  const yieldNow = options.yieldNow ?? yieldToHostMacrotask
  if (options.signal?.aborted) return null
  await yieldNow()
  if (options.signal?.aborted) return null
  if (!canAnalyzeInput(input)) return emptyAnalysis()

  const { cols, rows } = input.grid
  const pyramid: TargetPyramid = {
    cols: Math.ceil(cols / 4),
    rows: Math.ceil(rows / 4),
    blockMaxZ: new Float32Array(Math.ceil(cols / 4) * Math.ceil(rows / 4)),
  }
  let sliceStart = Date.now()
  let rowsInSlice = 0
  for (let by = 0; by < pyramid.rows; by += 1) {
    buildTargetPyramidRow(cols, rows, input.target, pyramid, by)
    rowsInSlice += 1
    if (rowsInSlice >= CONTACT_PYRAMID_ROWS_PER_YIELD || Date.now() - sliceStart >= CONTACT_SLICE_MS) {
      if (options.signal?.aborted) return null
      await yieldNow()
      if (options.signal?.aborted) return null
      rowsInSlice = 0
      sliceStart = Date.now()
    }
  }

  const state = createContactAnalysisState(input, pyramid)
  let samplesInSlice = 0
  for (let i = 0; i < input.moves.length; i += 1) {
    const move = input.moves[i]
    if (move.kind === 'rapid' || move.kind === 'plunge') continue
    const dx = move.to.x - move.from.x
    const dy = move.to.y - move.from.y
    const dz = move.to.z - move.from.z
    const xyLen = Math.hypot(dx, dy)
    if (!(xyLen > 1e-9)) continue
    const segLen3D = Math.hypot(xyLen, dz)
    const vx = dx / xyLen
    const vy = dy / xyLen
    const isDownhill = dz < -DOWNHILL_SLOPE_EPS * segLen3D
    const sampleCount = Math.min(64, Math.max(1, Math.ceil(segLen3D / state.sampleStep)))
    const ds = segLen3D / sampleCount
    for (let s = 0; s < sampleCount; s += 1) {
      const t = (s + 0.5) / sampleCount
      processContactSample(state, move.from.x + dx * t, move.from.y + dy * t, move.from.z + dz * t, vx, vy, ds, isDownhill)
      samplesInSlice += 1
      if (
        samplesInSlice >= CONTACT_SAMPLES_PER_YIELD
        || ((samplesInSlice & (CONTACT_CLOCK_CHECK_STRIDE - 1)) === 0 && Date.now() - sliceStart >= CONTACT_SLICE_MS)
      ) {
        if (options.signal?.aborted) return null
        await yieldNow()
        if (options.signal?.aborted) return null
        samplesInSlice = 0
        sliceStart = Date.now()
      }
    }
  }

  const telemetry = buildTelemetry(state)
  let tipRubbing: VerifyTipRubbingRegion | null = null
  if (telemetry.deadTipDistanceRatio > VERIFY_TIP_RUBBING_THRESHOLD && state.markedCount > 0) {
    const acc = createTipRubbingAccumulator(state.markedCount, state.grid)
    for (let cell = 0; cell < state.deadMask.length; cell += CONTACT_REGION_CELLS_PER_YIELD) {
      accumulateTipRubbingSlice(acc, state.deadMask, state.grid, cell, Math.min(state.deadMask.length, cell + CONTACT_REGION_CELLS_PER_YIELD))
      if (cell + CONTACT_REGION_CELLS_PER_YIELD < state.deadMask.length) {
        if (options.signal?.aborted) return null
        await yieldNow()
        if (options.signal?.aborted) return null
      }
    }
    tipRubbing = finalizeTipRubbingRegion(acc, state.grid)
  }
  return { telemetry, tipRubbing }
}
