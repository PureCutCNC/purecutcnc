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
 * Standalone #1201 circular-chord row spans and 4x4 min/max mip-pyramid
 * acceleration for height-map footprint queries (`safeToolTipZAt` and
 * `surfaceStockMap`).
 *
 * All pruning bounds are strictly conservative (with 1e-11 ULP slack), so
 * surviving-cell evaluation produces bit-exact results identical to the
 * unpruned brute-force bounding-box scan while visiting only a small fraction
 * of cells on wide-shank tapered-ball footprints.
 */

import type { NormalizedTool } from './types'

export interface BlockSummaryPyramid {
  readonly blockSize: 4
  readonly cols: number
  readonly rows: number
  readonly minZ: Float32Array
  readonly maxZ: Float32Array
}

export interface PyramidHeightGrid {
  readonly data: Float32Array | Float64Array
  readonly width: number
  readonly height: number
  readonly originX: number
  readonly originY: number
  readonly cellSize: number
  readonly wallCoverage?: Uint8Array
  readonly modelOnly?: Float32Array
}

export type PyramidCutterProfile =
  | { readonly kind: 'flat'; readonly radius: number }
  | { readonly kind: 'ball'; readonly radius: number }
  | { readonly kind: 'v_bit'; readonly radius: number; readonly cotHalfAngle: number }
  | {
      readonly kind: 'tapered_ball'
      readonly shankRadius: number
      readonly tipRadius: number
      readonly cotTaperAngle: number
      readonly cuttingLength: number
      readonly tanRadius: number
      readonly fluteTopRadius: number
      readonly coneOffset: number
    }

export interface PyramidQueryStats {
  visitedCells: number
  visitedBlocks: number
  prunedBlocks: number
}

export interface SmoothContactResult {
  direct: number
  contactCol: number
  contactRow: number
  bestFluteDirect: number
  bestShankDirect: number
}

const toolProfileCache = new WeakMap<NormalizedTool, PyramidCutterProfile>()

/**
 * Convert a {@link NormalizedTool} to a cached {@link PyramidCutterProfile}.
 */
export function toPyramidCutterProfile(tool: NormalizedTool): PyramidCutterProfile {
  const cached = toolProfileCache.get(tool)
  if (cached !== undefined) return cached
  let profile: PyramidCutterProfile
  if (tool.type === 'tapered_ball_endmill' && tool.taperedBall) {
    const tb = tool.taperedBall
    profile = {
      kind: 'tapered_ball',
      shankRadius: tb.outerRadius,
      tipRadius: tb.tipRadius,
      cotTaperAngle: tb.cotBeta,
      cuttingLength: tb.cuttingLength,
      tanRadius: tb.tanRadius,
      fluteTopRadius: tb.fluteTopRadius,
      coneOffset: tb.apexOffset,
    }
  } else if (tool.type === 'ball_endmill') {
    profile = { kind: 'ball', radius: tool.radius }
  } else if (tool.type === 'v_bit' && tool.vBitAngle && tool.vBitAngle > 0) {
    profile = {
      kind: 'v_bit',
      radius: tool.radius,
      cotHalfAngle: 1 / Math.tan(((tool.vBitAngle / 2) * Math.PI) / 180),
    }
  } else {
    profile = { kind: 'flat', radius: tool.radius }
  }
  toolProfileCache.set(tool, profile)
  return profile
}

/**
 * Build a C1-continuous tapered-ball cutter profile for pyramid tip queries.
 * Angles are measured as side taper half-angle from vertical (degrees).
 */
export function makeTaperedBallPyramidProfile(
  shankRadius: number,
  tipRadius: number,
  taperAngleDeg: number,
  cuttingLength: number,
): PyramidCutterProfile {
  const betaRad = (taperAngleDeg * Math.PI) / 180
  const sinB = Math.sin(betaRad)
  const cosB = Math.cos(betaRad)
  const tanB = Math.tan(betaRad)
  const cotTaperAngle = cosB / sinB
  const tanRadius = tipRadius * cosB
  const hTan = tipRadius * (1 - sinB)
  const coneOffset = tipRadius * (1 - 1 / sinB)
  const fluteTopRadius = Math.min(shankRadius, tanRadius + Math.max(0, cuttingLength - hTan) * tanB)
  return {
    kind: 'tapered_ball',
    shankRadius,
    tipRadius,
    cotTaperAngle,
    cuttingLength,
    tanRadius,
    fluteTopRadius,
    coneOffset,
  }
}

/**
 * Precompute integer column-offset half-chords indexed by integer row offset
 * `dr = |nr - row|`.
 *
 * For any continuous query `(x, y)` inside cell `(row, col)`, any cell center
 * `(nr, nc)` within Euclidean distance `radius` satisfies `|nc - col| <= chords[dr]`
 * (or `chords[dr] === -1` when no column in row `nr` can intersect the circle).
 */
export function computeCircularRowChords(radius: number, cellSize: number): Int32Array {
  if (!Number.isFinite(radius) || !Number.isFinite(cellSize) || radius < 0 || cellSize <= 0) {
    return new Int32Array(0)
  }
  const maxDr = Math.ceil(radius / cellSize)
  const chords = new Int32Array(maxDr + 1)
  const rSq = radius * radius
  const eps = 1e-9
  for (let dr = 0; dr <= maxDr; dr += 1) {
    const dyMin = dr === 0 ? 0 : Math.max(0, (dr - 0.5) * cellSize)
    if (dyMin > radius + eps * cellSize) {
      chords[dr] = -1
      continue
    }
    const dxMax = Math.sqrt(Math.max(0, rSq - dyMin * dyMin))
    chords[dr] = Math.floor(dxMax / cellSize + 0.5 + eps)
  }
  return chords
}

const cachedRowChords = new Map<string, Int32Array>()

/**
 * Cached wrapper around {@link computeCircularRowChords} for hot per-query
 * callers (`safeToolTipZAt`, `smoothToolTipZAt`, `surfaceStockMap`).
 */
export function getCachedCircularRowChords(radius: number, cellSize: number): Int32Array {
  if (!Number.isFinite(radius) || !Number.isFinite(cellSize) || radius < 0 || cellSize <= 0) {
    return new Int32Array(0)
  }
  const key = `${radius}|${cellSize}`
  const existing = cachedRowChords.get(key)
  if (existing !== undefined) return existing
  const built = computeCircularRowChords(radius, cellSize)
  if (cachedRowChords.size >= 64) {
    cachedRowChords.clear()
  }
  cachedRowChords.set(key, built)
  return built
}

const heightBlockPyramidCache = new WeakMap<object, BlockSummaryPyramid>()

/**
 * Cached 4x4 min/max block summary pyramid keyed on `grid` (e.g. `HeightMap`),
 * preserving exact results for immutable height maps without per-query rebuilds.
 */
export function getCachedHeightBlockPyramid(grid: {
  readonly data: Float32Array | Float64Array
  readonly width: number
  readonly height: number
}): BlockSummaryPyramid {
  const cached = heightBlockPyramidCache.get(grid)
  if (cached !== undefined) return cached
  const built = buildHeightBlockPyramid(grid.data, grid.width, grid.height)
  heightBlockPyramidCache.set(grid, built)
  return built
}

/**
 * Build a 4x4 block min/max summary pyramid over `data` (`width x height`).
 * Non-finite cells (`-Infinity` outside model) are ignored; empty blocks
 * store `minZ = +Infinity` and `maxZ = -Infinity`.
 */
export function buildHeightBlockPyramid(
  data: Float32Array | Float64Array,
  width: number,
  height: number,
): BlockSummaryPyramid {
  if (width <= 0 || height <= 0) {
    return {
      blockSize: 4,
      cols: 0,
      rows: 0,
      minZ: new Float32Array(0),
      maxZ: new Float32Array(0),
    }
  }
  const cols = (width + 3) >> 2
  const rows = (height + 3) >> 2
  const len = cols * rows
  const minZ = new Float32Array(len)
  const maxZ = new Float32Array(len)

  for (let br = 0; br < rows; br += 1) {
    const r0 = br << 2
    const r1 = r0 + 4 < height ? r0 + 4 : height
    const bRowOff = br * cols
    for (let bc = 0; bc < cols; bc += 1) {
      const c0 = bc << 2
      const c1 = c0 + 4 < width ? c0 + 4 : width
      let bMin = Number.POSITIVE_INFINITY
      let bMax = Number.NEGATIVE_INFINITY
      if (c1 - c0 === 4) {
        for (let r = r0; r < r1; r += 1) {
          const rowOff = r * width + c0
          const z0 = data[rowOff]
          const z1 = data[rowOff + 1]
          const z2 = data[rowOff + 2]
          const z3 = data[rowOff + 3]
          if (Number.isFinite(z0)) {
            if (z0 < bMin) bMin = z0
            if (z0 > bMax) bMax = z0
          }
          if (Number.isFinite(z1)) {
            if (z1 < bMin) bMin = z1
            if (z1 > bMax) bMax = z1
          }
          if (Number.isFinite(z2)) {
            if (z2 < bMin) bMin = z2
            if (z2 > bMax) bMax = z2
          }
          if (Number.isFinite(z3)) {
            if (z3 < bMin) bMin = z3
            if (z3 > bMax) bMax = z3
          }
        }
      } else {
        for (let r = r0; r < r1; r += 1) {
          const rowOff = r * width
          for (let c = c0; c < c1; c += 1) {
            const z = data[rowOff + c]
            if (Number.isFinite(z)) {
              if (z < bMin) bMin = z
              if (z > bMax) bMax = z
            }
          }
        }
      }
      minZ[bRowOff + bc] = bMin
      maxZ[bRowOff + bc] = bMax
    }
  }

  return { blockSize: 4, cols, rows, minZ, maxZ }
}

export function cutterOuterRadius(cutter: PyramidCutterProfile): number {
  return cutter.kind === 'tapered_ball' ? cutter.shankRadius : cutter.radius
}

function evaluateCutterTipFromReachSq(
  cellZ: number,
  reachSq: number,
  cutter: PyramidCutterProfile,
): number {
  switch (cutter.kind) {
    case 'flat':
      return cellZ
    case 'ball':
      return cellZ - cutter.radius + Math.sqrt(Math.max(0, cutter.radius * cutter.radius - reachSq))
    case 'v_bit':
      return cellZ - Math.sqrt(reachSq) * cutter.cotHalfAngle
    case 'tapered_ball':
      return cellZ - taperedBallMinOffset(Math.sqrt(reachSq), cutter)
  }
}

export function taperedBallMinOffset(
  reach: number,
  cutter: Extract<PyramidCutterProfile, { kind: 'tapered_ball' }>,
): number {
  if (reach <= cutter.tanRadius) {
    return cutter.tipRadius - Math.sqrt(Math.max(0, cutter.tipRadius * cutter.tipRadius - reach * reach))
  }
  if (reach <= cutter.fluteTopRadius) {
    return Math.min(cutter.cuttingLength, cutter.coneOffset + cutter.cotTaperAngle * reach)
  }
  return cutter.cuttingLength
}

/**
 * Evaluate a single cell's tip constraint at squared lateral distance `dSq <= outerRadiusSq`.
 */
export function evaluateSmoothCutterCell(
  cellZ: number,
  dSq: number,
  outerRadiusSq: number,
  cutter: PyramidCutterProfile,
): number {
  if (dSq > outerRadiusSq) return Number.NEGATIVE_INFINITY
  switch (cutter.kind) {
    case 'flat':
      return cellZ
    case 'ball':
      return cellZ - cutter.radius + Math.sqrt(outerRadiusSq - dSq)
    case 'v_bit':
      return cutter.cotHalfAngle > 0 ? cellZ - Math.sqrt(dSq) * cutter.cotHalfAngle : cellZ
    case 'tapered_ball':
      return cellZ - taperedBallMinOffset(Math.sqrt(dSq), cutter)
  }
}

/**
 * Maximum lattice dip between cell centres at `cellSize` for a given cutter profile.
 */
export function latticeDipBoundForProfile(cellSize: number, cutter: PyramidCutterProfile): number {
  const h = cellSize * Math.SQRT1_2
  switch (cutter.kind) {
    case 'ball':
      return h >= cutter.radius ? cutter.radius : cutter.radius - Math.sqrt(cutter.radius * cutter.radius - h * h)
    case 'tapered_ball':
      return taperedBallMinOffset(Math.min(h, cutter.shankRadius), cutter)
    case 'v_bit':
      return cutter.cotHalfAngle > 0 ? h * cutter.cotHalfAngle : 0
    case 'flat':
      return 0
  }
}

function evaluateCellContribution(
  nr: number,
  nc: number,
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  cutter: PyramidCutterProfile,
  outerRadiusSq: number,
  pad: number,
  safeZ: number,
): number {
  const idx = nr * grid.width + nc
  let cellZ = grid.data[idx]
  const cx = grid.originX + (nc + 0.5) * grid.cellSize
  const cy = grid.originY + (nr + 0.5) * grid.cellSize
  const dx = cx - x
  const dy = cy - y
  const dSq = dx * dx + dy * dy
  const coverage = grid.wallCoverage?.[idx]
  if (pad > 0 && coverage !== undefined && (coverage & 2) !== 0 && dSq > outerRadiusSq) {
    cellZ = grid.modelOnly?.[idx] ?? Number.NEGATIVE_INFINITY
  }
  if (!Number.isFinite(cellZ)) return safeZ
  if (cutter.kind === 'tapered_ball') {
    const d = pad > 0 ? Math.max(0, Math.sqrt(dSq) - pad) : Math.sqrt(dSq)
    if (d > cutter.shankRadius) return safeZ
    const constrained = cellZ - taperedBallMinOffset(d, cutter)
    return constrained > safeZ ? constrained : safeZ
  }
  const reachSq = pad > 0 ? Math.pow(Math.max(0, Math.sqrt(dSq) - pad), 2) : dSq
  if (reachSq > outerRadiusSq) return safeZ
  const constrained = evaluateCutterTipFromReachSq(cellZ, reachSq, cutter)
  return constrained > safeZ ? constrained : safeZ
}

/**
 * Unpruned brute-force bounding-box reference query for bit-exact differential
 * verification of `#1201` pyramid pruning.
 */
export function safeToolTipZAtBruteForce(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  cutter: PyramidCutterProfile,
  cellPad = 0,
  stats?: { visitedCells: number },
): number {
  const outerRadius = cutterOuterRadius(cutter)
  const pad = cellPad > 0 ? cellPad : 0
  const neighbourRadius = outerRadius + pad
  const neighborCells = Math.ceil(neighbourRadius / grid.cellSize)
  const outerRadiusSq = outerRadius * outerRadius
  const col = Math.floor((x - grid.originX) / grid.cellSize)
  const row = Math.floor((y - grid.originY) / grid.cellSize)
  const minC = Math.max(0, col - neighborCells)
  const maxC = Math.min(grid.width - 1, col + neighborCells)
  const minR = Math.max(0, row - neighborCells)
  const maxR = Math.min(grid.height - 1, row + neighborCells)
  if (minC > maxC || minR > maxR) return Number.NEGATIVE_INFINITY

  let safeZ = Number.NEGATIVE_INFINITY
  for (let nr = minR; nr <= maxR; nr += 1) {
    for (let nc = minC; nc <= maxC; nc += 1) {
      if (stats !== undefined) stats.visitedCells += 1
      safeZ = evaluateCellContribution(nr, nc, x, y, grid, cutter, outerRadiusSq, pad, safeZ)
    }
  }
  return safeZ
}

/**
 * Query the minimum safe tool-tip Z at `(x, y)` using `#1201` circular row
 * chords and 4x4 `maxZ` block pruning. Returns a bit-exact result matching
 * `safeToolTipZAtBruteForce`.
 */
export function safeToolTipZAtWithPyramid(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  pyramid: BlockSummaryPyramid,
  cutter: PyramidCutterProfile,
  cellPad = 0,
  chords?: Int32Array,
  stats?: PyramidQueryStats,
  shankTracker?: { hit: boolean },
): number {
  const { width, height, originX, originY, cellSize } = grid
  const outerRadius = cutterOuterRadius(cutter)
  const pad = cellPad > 0 ? cellPad : 0
  const neighbourRadius = outerRadius + pad
  const neighborCells = Math.ceil(neighbourRadius / cellSize)
  const outerRadiusSq = outerRadius * outerRadius
  const col = Math.floor((x - originX) / cellSize)
  const row = Math.floor((y - originY) / cellSize)
  const minC = col - neighborCells > 0 ? col - neighborCells : 0
  const maxC = col + neighborCells < width - 1 ? col + neighborCells : width - 1
  const minR = row - neighborCells > 0 ? row - neighborCells : 0
  const maxR = row + neighborCells < height - 1 ? row + neighborCells : height - 1
  if (minC > maxC || minR > maxR) return Number.NEGATIVE_INFINITY

  const rowChords = chords ?? getCachedCircularRowChords(neighbourRadius, cellSize)
  const checkShank = cutter.kind === 'tapered_ball' && cutter.fluteTopRadius < cutter.shankRadius - 1e-12
  const trackShank = shankTracker !== undefined && checkShank
  let safeZ = Number.NEGATIVE_INFINITY
  if (stats === undefined && neighborCells < 5 && !trackShank) {
    for (let nr = minR; nr <= maxR; nr += 1) {
      const dr = nr >= row ? nr - row : row - nr
      const dcMax = dr < rowChords.length ? rowChords[dr] : -1
      if (dcMax < 0) continue
      const ncLo = col - dcMax > minC ? col - dcMax : minC
      const ncHi = col + dcMax < maxC ? col + dcMax : maxC
      for (let nc = ncLo; nc <= ncHi; nc += 1) {
        safeZ = evaluateCellContribution(nr, nc, x, y, grid, cutter, outerRadiusSq, pad, safeZ)
      }
    }
    return safeZ
  }
  let seededCenter = false
  let bestFluteZ = Number.NEGATIVE_INFINITY
  let bestShankZ = Number.NEGATIVE_INFINITY

  // Seed with the query's own cell first so flat/gentle areas prune all
  // surrounding blocks whose maxZ - minBlockOffset cannot exceed the center tip.
  if (row >= minR && row <= maxR && col >= minC && col <= maxC) {
    seededCenter = true
    if (stats !== undefined) stats.visitedCells += 1
    const prevZ = safeZ
    safeZ = evaluateCellContribution(row, col, x, y, grid, cutter, outerRadiusSq, pad, safeZ)
    if (trackShank && safeZ > prevZ) {
      const cx = originX + (col + 0.5) * cellSize
      const cy = originY + (row + 0.5) * cellSize
      const d = pad > 0
        ? Math.max(0, Math.sqrt((cx - x) * (cx - x) + (cy - y) * (cy - y)) - pad)
        : Math.sqrt((cx - x) * (cx - x) + (cy - y) * (cy - y))
      if (d <= cutter.fluteTopRadius) bestFluteZ = safeZ
      else bestShankZ = safeZ
    }
  }

  const bCols = pyramid.cols
  const blockMaxZ = pyramid.maxZ
  const isF64Grid = !(grid.data instanceof Float32Array)
  const br0 = minR >> 2
  const br1 = maxR >> 2
  const bc0 = minC >> 2
  const bc1 = maxC >> 2
  const eps = 1e-11
  const slackFactor = trackShank ? 1e-9 : eps

  for (let br = br0; br <= br1; br += 1) {
    const rStart = (br << 2) < minR ? minR : (br << 2)
    const rEnd = (br << 2) + 3 > maxR ? maxR : (br << 2) + 3
    const minDr = row < rStart ? rStart - row : row > rEnd ? row - rEnd : 0
    const maxDcInBlockRow = minDr < rowChords.length ? rowChords[minDr] : -1
    if (maxDcInBlockRow < 0) {
      if (stats !== undefined) stats.prunedBlocks += bc1 - bc0 + 1
      continue
    }
    const bcRowMin = (col - maxDcInBlockRow) >> 2
    const bcRowMax = (col + maxDcInBlockRow) >> 2
    const bcStart = bcRowMin > bc0 ? bcRowMin : bc0
    const bcEnd = bcRowMax < bc1 ? bcRowMax : bc1
    if (stats !== undefined) {
      if (bcStart > bc0) stats.prunedBlocks += Math.min(bcStart - 1, bc1) - bc0 + 1
      if (bcEnd < bc1) stats.prunedBlocks += bc1 - Math.max(bcEnd + 1, bc0) + 1
    }
    if (bcStart > bcEnd) continue

    const yLo = originY + (rStart + 0.5) * cellSize
    const yHi = originY + (rEnd + 0.5) * cellSize
    const dyMin = y < yLo ? yLo - y : y > yHi ? y - yHi : 0
    const dyMinSq = dyMin * dyMin
    const bOff = br * bCols

    for (let bc = bcStart; bc <= bcEnd; bc += 1) {
      const rawBm = blockMaxZ[bOff + bc]
      if (!Number.isFinite(rawBm)) {
        if (stats !== undefined) stats.prunedBlocks += 1
        continue
      }
      const bm = isF64Grid ? rawBm + Math.abs(rawBm) * 1e-6 + 1e-12 : rawBm
      const epsScale = Number.isFinite(safeZ) ? slackFactor * (1 + (safeZ > 0 ? safeZ : -safeZ)) : 0
      if (trackShank ? bm <= safeZ - epsScale : bm <= safeZ) {
        if (stats !== undefined) stats.prunedBlocks += 1
        continue
      }

      const cStart = (bc << 2) < minC ? minC : (bc << 2)
      const cEnd = (bc << 2) + 3 > maxC ? maxC : (bc << 2) + 3
      const xLo = originX + (cStart + 0.5) * cellSize
      const xHi = originX + (cEnd + 0.5) * cellSize
      const dxMin = x < xLo ? xLo - x : x > xHi ? x - xHi : 0
      const dMinSq = dxMin * dxMin + dyMinSq

      if (pad === 0) {
        if (dMinSq > outerRadiusSq + eps * outerRadiusSq) {
          if (stats !== undefined) stats.prunedBlocks += 1
          continue
        }
        if (cutter.kind === 'ball') {
          const u = cutter.radius + safeZ - bm - epsScale
          if (u > 0 && outerRadiusSq - dMinSq <= u * u) {
            if (stats !== undefined) stats.prunedBlocks += 1
            continue
          }
        } else if (cutter.kind === 'v_bit') {
          if (bm - Math.sqrt(dMinSq) * cutter.cotHalfAngle <= safeZ - epsScale) {
            if (stats !== undefined) stats.prunedBlocks += 1
            continue
          }
        } else if (cutter.kind === 'tapered_ball') {
          const minOffset = taperedBallMinOffset(Math.sqrt(dMinSq), cutter)
          if (bm - minOffset <= safeZ - epsScale) {
            if (stats !== undefined) stats.prunedBlocks += 1
            continue
          }
        }
      } else {
        const dMin = Math.sqrt(dMinSq)
        const reachMin = Math.max(0, dMin - pad)
        if (reachMin > outerRadius + eps) {
          if (stats !== undefined) stats.prunedBlocks += 1
          continue
        }
        let minOffset = 0
        if (cutter.kind === 'ball') {
          minOffset = cutter.radius - Math.sqrt(Math.max(0, outerRadiusSq - reachMin * reachMin))
        } else if (cutter.kind === 'v_bit') {
          minOffset = reachMin * cutter.cotHalfAngle
        } else if (cutter.kind === 'tapered_ball') {
          minOffset = taperedBallMinOffset(reachMin, cutter)
        }
        if (bm - minOffset <= safeZ - epsScale) {
          if (stats !== undefined) stats.prunedBlocks += 1
          continue
        }
      }

      if (stats !== undefined) stats.visitedBlocks += 1
      for (let nr = rStart; nr <= rEnd; nr += 1) {
        const dr = nr >= row ? nr - row : row - nr
        const dcMax = dr < rowChords.length ? rowChords[dr] : -1
        if (dcMax < 0) continue
        const ncLo = col - dcMax > cStart ? col - dcMax : cStart
        const ncHi = col + dcMax < cEnd ? col + dcMax : cEnd
        if (ncLo > ncHi) continue
        for (let nc = ncLo; nc <= ncHi; nc += 1) {
          if (seededCenter && nr === row && nc === col) continue
          if (stats !== undefined) stats.visitedCells += 1
          if (trackShank) {
            const z = evaluateCellContribution(nr, nc, x, y, grid, cutter, outerRadiusSq, pad, Number.NEGATIVE_INFINITY)
            if (Number.isFinite(z)) {
              const cx = originX + (nc + 0.5) * cellSize
              const cy = originY + (nr + 0.5) * cellSize
              const d = pad > 0
                ? Math.max(0, Math.sqrt((cx - x) * (cx - x) + (cy - y) * (cy - y)) - pad)
                : Math.sqrt((cx - x) * (cx - x) + (cy - y) * (cy - y))
              if (d <= cutter.fluteTopRadius) {
                if (z > bestFluteZ) bestFluteZ = z
              } else if (z > bestShankZ) {
                bestShankZ = z
              }
              if (z > safeZ) safeZ = z
            }
          } else {
            safeZ = evaluateCellContribution(nr, nc, x, y, grid, cutter, outerRadiusSq, pad, safeZ)
          }
        }
      }
    }
  }

  if (trackShank && bestShankZ > bestFluteZ + 1e-9) {
    shankTracker.hit = true
  }
  return safeZ
}

/**
 * Contact-cell variant of {@link safeToolTipZAtWithPyramid} for smooth tool-tip
 * queries, preserving row-major `(contactRow, contactCol)` tie-breaking and
 * exact `0-ULP` FP evaluation order.
 */
export function queryBlockPyramidSmoothContact(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  pyramid: BlockSummaryPyramid,
  cutter: PyramidCutterProfile,
  shankTracker?: { hit: boolean },
): SmoothContactResult {
  const { width, height, originX, originY, cellSize, data } = grid
  if (width <= 0 || height <= 0 || !(cellSize > 0)) {
    return {
      direct: Number.NEGATIVE_INFINITY,
      contactCol: -1,
      contactRow: -1,
      bestFluteDirect: Number.NEGATIVE_INFINITY,
      bestShankDirect: Number.NEGATIVE_INFINITY,
    }
  }

  const outerRadius = cutterOuterRadius(cutter)
  const outerRadiusSq = outerRadius * outerRadius
  const reach = Math.ceil(outerRadius / cellSize)
  const col = Math.floor((x - originX) / cellSize)
  const row = Math.floor((y - originY) / cellSize)
  const minR = row - reach > 0 ? row - reach : 0
  const maxR = row + reach < height - 1 ? row + reach : height - 1
  const minC = col - reach > 0 ? col - reach : 0
  const maxC = col + reach < width - 1 ? col + reach : width - 1
  if (minR > maxR || minC > maxC) {
    return {
      direct: Number.NEGATIVE_INFINITY,
      contactCol: -1,
      contactRow: -1,
      bestFluteDirect: Number.NEGATIVE_INFINITY,
      bestShankDirect: Number.NEGATIVE_INFINITY,
    }
  }

  const checkShank = cutter.kind === 'tapered_ball' && cutter.fluteTopRadius < cutter.shankRadius - 1e-12
  const trackShank = shankTracker !== undefined && checkShank
  const fluteTopSq = cutter.kind === 'tapered_ball' ? cutter.fluteTopRadius * cutter.fluteTopRadius : 0
  const slackFactor = trackShank ? 1e-9 : 1e-11
  const rowChords = getCachedCircularRowChords(outerRadius, cellSize)

  let direct = Number.NEGATIVE_INFINITY
  let bestFluteDirect = Number.NEGATIVE_INFINITY
  let bestShankDirect = Number.NEGATIVE_INFINITY
  let contactCol = -1
  let contactRow = -1
  let seededCenter = false

  if (row >= minR && row <= maxR && col >= minC && col <= maxC) {
    seededCenter = true
    const centerZ = data[row * width + col]
    if (Number.isFinite(centerZ)) {
      const dx = originX + (col + 0.5) * cellSize - x
      const dy = originY + (row + 0.5) * cellSize - y
      const dSq = dx * dx + dy * dy
      if (dSq <= outerRadiusSq) {
        const z = evaluateSmoothCutterCell(centerZ, dSq, outerRadiusSq, cutter)
        if (checkShank) {
          if (dSq > fluteTopSq) {
            bestShankDirect = z
          } else {
            bestFluteDirect = z
          }
        }
        direct = z
        contactCol = col
        contactRow = row
      }
    }
  }

  const bCols = pyramid.cols
  const blockMaxZ = pyramid.maxZ
  const isF64Grid = !(data instanceof Float32Array)
  const br0 = minR >> 2
  const br1 = maxR >> 2
  const bc0 = minC >> 2
  const bc1 = maxC >> 2
  const isBall = cutter.kind === 'ball'

  for (let br = br0; br <= br1; br += 1) {
    const rStart = (br << 2) < minR ? minR : (br << 2)
    const rEnd = (br << 2) + 3 > maxR ? maxR : (br << 2) + 3
    const minDr = row < rStart ? rStart - row : row > rEnd ? row - rEnd : 0
    const maxDcInBlockRow = minDr < rowChords.length ? rowChords[minDr] : -1
    if (maxDcInBlockRow < 0) continue

    const bcStart = (col - maxDcInBlockRow) >> 2 > bc0 ? (col - maxDcInBlockRow) >> 2 : bc0
    const bcEnd = (col + maxDcInBlockRow) >> 2 < bc1 ? (col + maxDcInBlockRow) >> 2 : bc1
    if (bcStart > bcEnd) continue

    const yLo = originY + (rStart + 0.5) * cellSize
    const yHi = originY + (rEnd + 0.5) * cellSize
    const dyMin = y < yLo ? yLo - y : y > yHi ? y - yHi : 0
    const dyMinSq = dyMin * dyMin
    const bOff = br * bCols

    for (let bc = bcStart; bc <= bcEnd; bc += 1) {
      const rawBm = blockMaxZ[bOff + bc]
      if (!Number.isFinite(rawBm)) continue
      const bm = isF64Grid ? rawBm + Math.abs(rawBm) * 1e-6 + 1e-12 : rawBm
      const pruneSlack = Number.isFinite(direct) ? slackFactor * (1 + (direct > 0 ? direct : -direct)) : 0
      if (bm < direct - pruneSlack) continue

      const cStart = (bc << 2) < minC ? minC : (bc << 2)
      const cEnd = (bc << 2) + 3 > maxC ? maxC : (bc << 2) + 3
      const xLo = originX + (cStart + 0.5) * cellSize
      const xHi = originX + (cEnd + 0.5) * cellSize
      const dxMin = x < xLo ? xLo - x : x > xHi ? x - xHi : 0
      const dMinSq = dxMin * dxMin + dyMinSq
      if (dMinSq > outerRadiusSq + 1e-11 * outerRadiusSq) continue

      if (isBall) {
        const u = outerRadius + direct - bm - pruneSlack
        if (u > 0 && outerRadiusSq - dMinSq < u * u) continue
      } else {
        let minOffset = 0
        if (cutter.kind === 'tapered_ball') {
          minOffset = taperedBallMinOffset(Math.sqrt(dMinSq), cutter)
        } else if (cutter.kind === 'v_bit' && cutter.cotHalfAngle > 0) {
          minOffset = Math.sqrt(dMinSq) * cutter.cotHalfAngle
        }
        if (bm - minOffset < direct - pruneSlack) continue
      }

      let cellPruneSlack = pruneSlack
      for (let r = rStart; r <= rEnd; r += 1) {
        const dr = r >= row ? r - row : row - r
        const dcMax = dr < rowChords.length ? rowChords[dr] : -1
        if (dcMax < 0) continue
        const ncLo = col - dcMax > cStart ? col - dcMax : cStart
        const ncHi = col + dcMax < cEnd ? col + dcMax : cEnd
        if (ncLo > ncHi) continue

        const dy = originY + (r + 0.5) * cellSize - y
        const dySq = dy * dy
        const rowOff = r * width
        for (let c = ncLo; c <= ncHi; c += 1) {
          if (seededCenter && r === row && c === col) continue
          const cellZ = data[rowOff + c]
          if (!Number.isFinite(cellZ) || cellZ < direct - cellPruneSlack) continue
          const dx = originX + (c + 0.5) * cellSize - x
          const dSq = dx * dx + dySq
          if (dSq > outerRadiusSq) continue
          const z = evaluateSmoothCutterCell(cellZ, dSq, outerRadiusSq, cutter)
          if (checkShank) {
            if (dSq > fluteTopSq) {
              if (z > bestShankDirect) bestShankDirect = z
            } else if (z > bestFluteDirect) {
              bestFluteDirect = z
            }
          }
          if (z > direct || (z === direct && (r < contactRow || (r === contactRow && c < contactCol)))) {
            direct = z
            contactCol = c
            contactRow = r
            cellPruneSlack = slackFactor * (1 + (direct > 0 ? direct : -direct))
          }
        }
      }
    }
  }

  return {
    direct,
    contactCol,
    contactRow,
    bestFluteDirect,
    bestShankDirect,
  }
}
