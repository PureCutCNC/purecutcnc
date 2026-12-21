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
 * Circular row-chord spans and 4x4 max-Z block pruning for height-map tool-tip
 * queries (`safeToolTipZAt` and `smoothToolTipZAt`, issue #1201).
 *
 * Reuses `#1389`'s existing `4x4` `Float64Array` tile summary
 * (`getHeightMapTileMax` in `surfacePathCliffs.ts`) so height maps build and
 * cache only one summary structure. All pruning bounds carry conservative
 * floating-point slack scaled to `1 + |bound| + |blockMax| + outerRadius`, and
 * surviving cells are evaluated with the exact IEEE-754 expressions used by the
 * unpruned scans so results stay bit-exact (`Object.is`), including
 * `tapered_ball_endmill` shank-clearance tracking (#1464 / #1468).
 */

import { taperedBallSurfaceOffset, type TaperedBallProfile } from '../../taperedBallGeometry'
import type { HeightMap } from './finishSurfaceParallel'
import { getHeightMapTileMax } from './surfacePathCliffs'
import type { NormalizedTool } from './types'

/**
 * Sub-samples per cell side for {@link smoothToolTipZAtWithPyramid} (issue #1212).
 * Odd, so the sub-grid contains every cell centre. A lattice read's dip falls
 * with the square of its spacing, so 3 leaves a ninth of the single-sample
 * ripple: 0.00007 in on a 0.025 in cell under a 1/4 in ball, against the
 * 0.000625 in that showed as a honeycomb on the guitar top.
 */
const SUBSAMPLES_PER_CELL = 3
const SUBSAMPLE_STEP = 1 / SUBSAMPLES_PER_CELL
const SUBSAMPLE_HALF = (SUBSAMPLES_PER_CELL - 1) / 2
const PRUNE_SLACK_FACTOR = 1e-11
const CHORD_EPS = 1e-9
const SHANK_HIT_EPS = 1e-9

export interface BlockSummaryPyramid {
  readonly cols: number
  readonly maxZ: Float64Array | Float32Array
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
  | { readonly kind: 'tapered_ball'; readonly radius: number; readonly taperedBall: TaperedBallProfile }
  | { readonly kind: 'v_bit'; readonly radius: number; readonly tanHalfAngle: number; readonly cotHalfAngle: number }

export interface PyramidQueryStats {
  visitedCells: number
  visitedBlocks: number
  prunedBlocks: number
}

const toolProfileCache = new WeakMap<NormalizedTool, PyramidCutterProfile>()
let mruTool: NormalizedTool | null = null
let mruProfile: PyramidCutterProfile | null = null

/**
 * Convert a {@link NormalizedTool} to a cached {@link PyramidCutterProfile}.
 */
export function toPyramidCutterProfile(tool: NormalizedTool): PyramidCutterProfile {
  if (tool === mruTool && mruProfile !== null) return mruProfile
  const cached = toolProfileCache.get(tool)
  if (cached !== undefined) {
    mruTool = tool
    mruProfile = cached
    return cached
  }
  let profile: PyramidCutterProfile
  if (tool.type === 'ball_endmill') {
    profile = { kind: 'ball', radius: tool.radius }
  } else if (tool.type === 'tapered_ball_endmill' && tool.taperedBall) {
    profile = { kind: 'tapered_ball', radius: tool.radius, taperedBall: tool.taperedBall }
  } else if (tool.type === 'v_bit' && tool.vBitAngle && tool.vBitAngle > 0) {
    const tanHalfAngle = Math.tan(((tool.vBitAngle / 2) * Math.PI) / 180)
    profile = {
      kind: 'v_bit',
      radius: tool.radius,
      tanHalfAngle,
      cotHalfAngle: 1 / tanHalfAngle,
    }
  } else {
    profile = { kind: 'flat', radius: tool.radius }
  }
  toolProfileCache.set(tool, profile)
  mruTool = tool
  mruProfile = profile
  return profile
}

/**
 * Precompute integer column-offset half-chords indexed by integer row offset
 * `dr = |nr - row|`.
 *
 * For any continuous query `(x, y)` inside cell `(row, col)`, any cell centre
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
  for (let dr = 0; dr <= maxDr; dr += 1) {
    const dyMin = dr === 0 ? 0 : Math.max(0, (dr - 0.5) * cellSize)
    if (dyMin > radius + CHORD_EPS * cellSize) {
      chords[dr] = -1
      continue
    }
    const dxMax = Math.sqrt(Math.max(0, rSq - dyMin * dyMin))
    chords[dr] = Math.floor(dxMax / cellSize + 0.5 + CHORD_EPS)
  }
  return chords
}

const cachedRowChords = new Map<string, Int32Array>()
let mruChordRadius = Number.NaN
let mruChordCellSize = Number.NaN
let mruChords: Int32Array | null = null

/**
 * Cached wrapper around {@link computeCircularRowChords} with a zero-allocation
 * 1-slot MRU front cache for hot per-query callers.
 */
export function getCachedCircularRowChords(radius: number, cellSize: number): Int32Array {
  if (radius === mruChordRadius && cellSize === mruChordCellSize && mruChords !== null) {
    return mruChords
  }
  if (!Number.isFinite(radius) || !Number.isFinite(cellSize) || radius < 0 || cellSize <= 0) {
    return new Int32Array(0)
  }
  const key = `${radius}|${cellSize}`
  const existing = cachedRowChords.get(key)
  if (existing !== undefined) {
    mruChordRadius = radius
    mruChordCellSize = cellSize
    mruChords = existing
    return existing
  }
  const built = computeCircularRowChords(radius, cellSize)
  if (cachedRowChords.size >= 64) {
    cachedRowChords.clear()
  }
  cachedRowChords.set(key, built)
  mruChordRadius = radius
  mruChordCellSize = cellSize
  mruChords = built
  return built
}

let mruGrid: PyramidHeightGrid | null = null
let mruPyramid: BlockSummaryPyramid | null = null

/**
 * Reuse `#1389`'s cached 4x4 `Float64Array` tile-max summary from
 * `surfacePathCliffs.ts`, fronted by a 1-slot MRU cache so repeated queries on
 * the same height map avoid `WeakMap.get`.
 */
export function getCachedHeightBlockPyramid(grid: PyramidHeightGrid): BlockSummaryPyramid {
  if (grid === mruGrid && mruPyramid !== null) return mruPyramid
  const built = getHeightMapTileMax(grid as HeightMap)
  mruGrid = grid
  mruPyramid = built
  return built
}

/**
 * The deepest a single-sample lattice read can sit below the reads around it:
 * the tool's drop at `h`, half a cell's diagonal, the farthest any point is from
 * its nearest centre (issue #1212). Zero for a flat end mill, whose read does
 * not fall off with distance.
 */
function latticeDipBoundForProfile(cellSize: number, cutter: PyramidCutterProfile): number {
  const h = cellSize * Math.SQRT1_2
  if (cutter.kind === 'ball') {
    const radius = cutter.radius
    return h >= radius ? radius : radius - Math.sqrt(radius * radius - h * h)
  }
  if (cutter.kind === 'tapered_ball') {
    return taperedBallSurfaceOffset(cutter.taperedBall, Math.min(h, cutter.taperedBall.outerRadius))
  }
  if (cutter.kind === 'v_bit') {
    return cutter.tanHalfAngle > 0 ? h / cutter.tanHalfAngle : 0
  }
  return 0
}

function resolvePaddedCellZ(
  idx: number,
  dSq: number,
  grid: PyramidHeightGrid,
  outerRadiusSq: number,
  pad: number,
): number {
  let cellZ = grid.data[idx]
  // #1095 slice D: a retained wall is stock to keep, not a surface to
  // finish. A cell a wall covers, which the **unpadded** footprint misses,
  // is material the cutter's body only touches at the wall face -- a
  // tangency, not contact -- so it must not lift the tip to the wall's top.
  // Read the model-only height of that cell instead: the target here is the
  // model beside the wall, and a ball tangent to a wall a full radius away
  // cannot gouge it. Any real overlap puts the wall cell inside `radiusSq`
  // (the pull-in keeps every sample at or beyond one radius) and still
  // lifts, which keeps the wall safe.
  const coverage = grid.wallCoverage?.[idx]
  if (pad > 0 && coverage !== undefined && (coverage & 2) !== 0 && dSq > outerRadiusSq) {
    cellZ = grid.modelOnly?.[idx] ?? Number.NEGATIVE_INFINITY
  }
  return cellZ
}

function safeSmallReach(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  cutter: PyramidCutterProfile,
  pad: number,
  rowChords: Int32Array,
  row: number,
  col: number,
  minR: number,
  maxR: number,
  minC: number,
  maxC: number,
  stats: PyramidQueryStats | undefined,
  shankTracker: { hit: boolean } | undefined,
): number {
  const { width, originX, originY, cellSize, data } = grid
  const outerRadius = cutter.radius
  const outerRadiusSq = outerRadius * outerRadius
  const isBall = cutter.kind === 'ball'
  const taperedBall = cutter.kind === 'tapered_ball' ? cutter.taperedBall : null
  const checkShank = shankTracker !== undefined
    && taperedBall !== null
    && taperedBall.fluteTopRadius < taperedBall.outerRadius - 1e-12
  const fluteTopSq = taperedBall !== null ? taperedBall.fluteTopRadius * taperedBall.fluteTopRadius : 0
  const cotHalf = cutter.kind === 'v_bit' ? cutter.cotHalfAngle : 0

  let safeZ = Number.NEGATIVE_INFINITY
  let bestFluteZ = Number.NEGATIVE_INFINITY
  let bestShankZ = Number.NEGATIVE_INFINITY

  if (pad === 0) {
    for (let nr = minR; nr <= maxR; nr += 1) {
      const dr = nr >= row ? nr - row : row - nr
      const dcMax = dr < rowChords.length ? rowChords[dr] : -1
      if (dcMax < 0) continue
      const ncLo = col - dcMax > minC ? col - dcMax : minC
      const ncHi = col + dcMax < maxC ? col + dcMax : maxC
      if (ncLo > ncHi) continue
      const dy = originY + (nr + 0.5) * cellSize - y
      const dySq = dy * dy
      const rowOff = nr * width
      for (let nc = ncLo; nc <= ncHi; nc += 1) {
        if (stats !== undefined) stats.visitedCells += 1
        const cellZ = data[rowOff + nc]
        if (!Number.isFinite(cellZ)) continue
        const dx = originX + (nc + 0.5) * cellSize - x
        const dSq = dx * dx + dySq
        if (dSq > outerRadiusSq) continue
        const constrained = isBall
          ? cellZ - outerRadius + Math.sqrt(outerRadiusSq - dSq)
          : taperedBall !== null
            ? cellZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(dSq))
            : cotHalf > 0
              ? cellZ - Math.sqrt(dSq) * cotHalf
              : cellZ
        if (checkShank) {
          if (dSq > fluteTopSq) {
            if (constrained > bestShankZ) bestShankZ = constrained
          } else if (constrained > bestFluteZ) {
            bestFluteZ = constrained
          }
        }
        if (constrained > safeZ) safeZ = constrained
      }
    }
    if (shankTracker && checkShank && bestShankZ > bestFluteZ + SHANK_HIT_EPS) {
      shankTracker.hit = true
    }
    return safeZ
  }

  for (let nr = minR; nr <= maxR; nr += 1) {
    const dr = nr >= row ? nr - row : row - nr
    const dcMax = dr < rowChords.length ? rowChords[dr] : -1
    if (dcMax < 0) continue
    const ncLo = col - dcMax > minC ? col - dcMax : minC
    const ncHi = col + dcMax < maxC ? col + dcMax : maxC
    if (ncLo > ncHi) continue
    for (let nc = ncLo; nc <= ncHi; nc += 1) {
      if (stats !== undefined) stats.visitedCells += 1
      const idx = nr * width + nc
      const dx = originX + (nc + 0.5) * cellSize - x
      const dy = originY + (nr + 0.5) * cellSize - y
      const dSq = dx * dx + dy * dy
      const cellZ = resolvePaddedCellZ(idx, dSq, grid, outerRadiusSq, pad)
      if (!Number.isFinite(cellZ)) continue
      const reachSq = Math.max(0, Math.sqrt(dSq) - pad) ** 2
      if (reachSq > outerRadiusSq) continue
      const constrained = isBall
        ? cellZ - outerRadius + Math.sqrt(outerRadiusSq - reachSq)
        : taperedBall !== null
          ? cellZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(reachSq))
          : cotHalf > 0
            ? cellZ - Math.sqrt(reachSq) * cotHalf
            : cellZ
      if (checkShank) {
        if (reachSq > fluteTopSq) {
          if (constrained > bestShankZ) bestShankZ = constrained
        } else if (constrained > bestFluteZ) {
          bestFluteZ = constrained
        }
      }
      if (constrained > safeZ) safeZ = constrained
    }
  }
  if (shankTracker && checkShank && bestShankZ > bestFluteZ + SHANK_HIT_EPS) {
    shankTracker.hit = true
  }
  return safeZ
}

function safeBlockPruned(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  pyramid: BlockSummaryPyramid | undefined,
  cutter: PyramidCutterProfile,
  pad: number,
  rowChords: Int32Array,
  row: number,
  col: number,
  minR: number,
  maxR: number,
  minC: number,
  maxC: number,
  stats: PyramidQueryStats | undefined,
  shankTracker: { hit: boolean } | undefined,
): number {
  const { width, originX, originY, cellSize, data } = grid
  const outerRadius = cutter.radius
  const outerRadiusSq = outerRadius * outerRadius
  const isBall = cutter.kind === 'ball'
  const taperedBall = cutter.kind === 'tapered_ball' ? cutter.taperedBall : null
  const checkShank = shankTracker !== undefined
    && taperedBall !== null
    && taperedBall.fluteTopRadius < taperedBall.outerRadius - 1e-12
  const fluteTopSq = taperedBall !== null ? taperedBall.fluteTopRadius * taperedBall.fluteTopRadius : 0
  const cotHalf = cutter.kind === 'v_bit' ? cutter.cotHalfAngle : 0
  const cotHalfSq = cotHalf * cotHalf
  const tanRadiusSq = taperedBall !== null ? taperedBall.tanRadius * taperedBall.tanRadius : 0
  const tipRadius = taperedBall !== null ? taperedBall.tipRadius : 0
  const tipRadiusSq = tipRadius * tipRadius
  const cotBetaSq = taperedBall !== null ? taperedBall.cotBeta * taperedBall.cotBeta : 0
  const apexOffset = taperedBall !== null ? taperedBall.apexOffset : 0
  const cuttingLength = taperedBall !== null ? taperedBall.cuttingLength : 0

  let safeZ = Number.NEGATIVE_INFINITY
  let bestFluteZ = Number.NEGATIVE_INFINITY
  let bestShankZ = Number.NEGATIVE_INFINITY
  let seededCenter = false

  if (row >= minR && row <= maxR && col >= minC && col <= maxC) {
    seededCenter = true
    if (stats !== undefined) stats.visitedCells += 1
    const idx = row * width + col
    const dx = originX + (col + 0.5) * cellSize - x
    const dy = originY + (row + 0.5) * cellSize - y
    const dSq = dx * dx + dy * dy
    const cellZ = pad > 0 ? resolvePaddedCellZ(idx, dSq, grid, outerRadiusSq, pad) : data[idx]
    if (Number.isFinite(cellZ)) {
      const reachSq = pad > 0 ? Math.max(0, Math.sqrt(dSq) - pad) ** 2 : dSq
      if (reachSq <= outerRadiusSq) {
        const constrained = isBall
          ? cellZ - outerRadius + Math.sqrt(outerRadiusSq - reachSq)
          : taperedBall !== null
            ? cellZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(reachSq))
            : cotHalf > 0
              ? cellZ - Math.sqrt(reachSq) * cotHalf
              : cellZ
        if (checkShank) {
          if (reachSq > fluteTopSq) {
            if (constrained > bestShankZ) bestShankZ = constrained
          } else if (constrained > bestFluteZ) {
            bestFluteZ = constrained
          }
        }
        if (constrained > safeZ) safeZ = constrained
      }
    }
  }

  const resolvedPyramid = pyramid ?? getCachedHeightBlockPyramid(grid)
  const bCols = resolvedPyramid.cols
  const blockMaxZ = resolvedPyramid.maxZ
  const br0 = minR >> 2
  const br1 = maxR >> 2
  const bc0 = minC >> 2
  const bc1 = maxC >> 2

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
      const bm = blockMaxZ[bOff + bc]
      if (!Number.isFinite(bm)) {
        if (stats !== undefined) stats.prunedBlocks += 1
        continue
      }
      const baseSlack = Number.isFinite(safeZ)
        ? PRUNE_SLACK_FACTOR * (1 + Math.abs(safeZ) + Math.abs(bm) + outerRadius)
        : 0
      const slack = checkShank && Number.isFinite(safeZ) ? baseSlack + SHANK_HIT_EPS : baseSlack
      const need = bm - safeZ + slack
      if (need <= 0) {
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
        if (dMinSq > outerRadiusSq + PRUNE_SLACK_FACTOR * outerRadiusSq) {
          if (stats !== undefined) stats.prunedBlocks += 1
          continue
        }
        if (isBall) {
          const u = outerRadius - need
          if (u > 0 && outerRadiusSq - dMinSq <= u * u) {
            if (stats !== undefined) stats.prunedBlocks += 1
            continue
          }
        } else if (taperedBall !== null) {
          if (dMinSq > tanRadiusSq) {
            if (need < cuttingLength) {
              const rhs = need - apexOffset
              if (cotBetaSq * dMinSq > rhs * rhs * (1 + PRUNE_SLACK_FACTOR)) {
                if (stats !== undefined) stats.prunedBlocks += 1
                continue
              }
            }
          } else if (dMinSq > 0) {
            const u = tipRadius - need
            if (u > 0 && tipRadiusSq - dMinSq < u * u) {
              if (stats !== undefined) stats.prunedBlocks += 1
              continue
            }
          }
        } else if (cotHalf > 0) {
          if (cotHalfSq * dMinSq > need * need * (1 + PRUNE_SLACK_FACTOR)) {
            if (stats !== undefined) stats.prunedBlocks += 1
            continue
          }
        }
      } else {
        const reachMin = Math.max(0, Math.sqrt(dMinSq) - pad)
        if (reachMin > outerRadius + CHORD_EPS) {
          if (stats !== undefined) stats.prunedBlocks += 1
          continue
        }
        let minOffset = 0
        if (isBall) {
          minOffset = outerRadius - Math.sqrt(Math.max(0, outerRadiusSq - reachMin * reachMin))
        } else if (taperedBall !== null) {
          minOffset = taperedBallSurfaceOffset(taperedBall, reachMin)
        } else if (cotHalf > 0) {
          minOffset = reachMin * cotHalf
        }
        if (bm - minOffset <= safeZ - slack) {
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
        if (pad === 0) {
          const dy = originY + (nr + 0.5) * cellSize - y
          const dySq = dy * dy
          const rowOff = nr * width
          for (let nc = ncLo; nc <= ncHi; nc += 1) {
            if (seededCenter && nr === row && nc === col) continue
            if (stats !== undefined) stats.visitedCells += 1
            const cellZ = data[rowOff + nc]
            if (!Number.isFinite(cellZ)) continue
            const dx = originX + (nc + 0.5) * cellSize - x
            const dSq = dx * dx + dySq
            if (dSq > outerRadiusSq) continue
            const constrained = isBall
              ? cellZ - outerRadius + Math.sqrt(outerRadiusSq - dSq)
              : taperedBall !== null
                ? cellZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(dSq))
                : cotHalf > 0
                  ? cellZ - Math.sqrt(dSq) * cotHalf
                  : cellZ
            if (checkShank) {
              if (dSq > fluteTopSq) {
                if (constrained > bestShankZ) bestShankZ = constrained
              } else if (constrained > bestFluteZ) {
                bestFluteZ = constrained
              }
            }
            if (constrained > safeZ) safeZ = constrained
          }
        } else {
          for (let nc = ncLo; nc <= ncHi; nc += 1) {
            if (seededCenter && nr === row && nc === col) continue
            if (stats !== undefined) stats.visitedCells += 1
            const idx = nr * width + nc
            const dx = originX + (nc + 0.5) * cellSize - x
            const dy = originY + (nr + 0.5) * cellSize - y
            const dSq = dx * dx + dy * dy
            const cellZ = resolvePaddedCellZ(idx, dSq, grid, outerRadiusSq, pad)
            if (!Number.isFinite(cellZ)) continue
            const reachSq = Math.max(0, Math.sqrt(dSq) - pad) ** 2
            if (reachSq > outerRadiusSq) continue
            const constrained = isBall
              ? cellZ - outerRadius + Math.sqrt(outerRadiusSq - reachSq)
              : taperedBall !== null
                ? cellZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(reachSq))
                : cotHalf > 0
                  ? cellZ - Math.sqrt(reachSq) * cotHalf
                  : cellZ
            if (checkShank) {
              if (reachSq > fluteTopSq) {
                if (constrained > bestShankZ) bestShankZ = constrained
              } else if (constrained > bestFluteZ) {
                bestFluteZ = constrained
              }
            }
            if (constrained > safeZ) safeZ = constrained
          }
        }
      }
    }
  }

  if (shankTracker && checkShank && bestShankZ > bestFluteZ + SHANK_HIT_EPS) {
    shankTracker.hit = true
  }

  return safeZ
}

/**
 * Query the minimum safe tool-tip Z at `(x, y)` using `#1201` circular row
 * chords and 4x4 `maxZ` block pruning. Returns a bit-exact (`Object.is`) result
 * matching the unpruned bounding-box scan, including optional `shankTracker`
 * reporting for short-flute tapered ball endmills.
 */
export function safeToolTipZAtWithPyramid(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  pyramid: BlockSummaryPyramid | undefined,
  cutter: PyramidCutterProfile,
  cellPad = 0,
  chords?: Int32Array,
  stats?: PyramidQueryStats,
  shankTracker?: { hit: boolean },
): number {
  const { width, height, originX, originY, cellSize } = grid
  const outerRadius = cutter.radius
  const pad = cellPad > 0 ? cellPad : 0
  const neighbourRadius = outerRadius + pad
  const neighborCells = Math.ceil(neighbourRadius / cellSize)
  const col = Math.floor((x - originX) / cellSize)
  const row = Math.floor((y - originY) / cellSize)
  const minC = col - neighborCells > 0 ? col - neighborCells : 0
  const maxC = col + neighborCells < width - 1 ? col + neighborCells : width - 1
  const minR = row - neighborCells > 0 ? row - neighborCells : 0
  const maxR = row + neighborCells < height - 1 ? row + neighborCells : height - 1
  if (minC > maxC || minR > maxR) return Number.NEGATIVE_INFINITY

  const rowChords = chords ?? getCachedCircularRowChords(neighbourRadius, cellSize)
  // Small footprints skip 4x4 block-loop overhead and scan circular row chords
  // directly (skipping the square's corners outside the cutter disc).
  if (neighborCells <= 5) {
    return safeSmallReach(x, y, grid, cutter, pad, rowChords, row, col, minR, maxR, minC, maxC, stats, shankTracker)
  }
  return safeBlockPruned(x, y, grid, pyramid, cutter, pad, rowChords, row, col, minR, maxR, minC, maxC, stats, shankTracker)
}

function smoothSubsampleAroundContact(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  cutter: PyramidCutterProfile,
  direct: number,
  maxRaise: number,
  contactRow: number,
  contactCol: number,
  bestFluteDirect: number,
  bestShankDirect: number,
  shankTracker: { hit: boolean } | undefined,
): number {
  const { width, height, originX, originY, cellSize, data } = grid
  const outerRadius = cutter.radius
  const outerRadiusSq = outerRadius * outerRadius
  const isBall = cutter.kind === 'ball'
  const taperedBall = cutter.kind === 'tapered_ball' ? cutter.taperedBall : null
  const checkShank = shankTracker !== undefined
    && taperedBall !== null
    && taperedBall.fluteTopRadius < taperedBall.outerRadius - 1e-12
  const fluteTopSq = taperedBall !== null ? taperedBall.fluteTopRadius * taperedBall.fluteTopRadius : 0
  const cotHalf = cutter.kind === 'v_bit' ? cutter.cotHalfAngle : 0

  const ceiling = direct + maxRaise
  let best = direct
  let bestFluteSub = bestFluteDirect
  let bestShankSub = bestShankDirect
  const subR0 = contactRow > 0 ? contactRow - 1 : 0
  const subR1 = contactRow + 1 < height ? contactRow + 1 : height - 1
  const subC0 = contactCol > 0 ? contactCol - 1 : 0
  const subC1 = contactCol + 1 < width ? contactCol + 1 : width - 1
  for (let r = subR0; r <= subR1; r += 1) {
    for (let c = subC0; c <= subC1; c += 1) {
      if (!Number.isFinite(data[r * width + c])) continue
      for (let j = -SUBSAMPLE_HALF; j <= SUBSAMPLE_HALF; j += 1) {
        // Grid position of the sub-sample, in centre units (cell c's centre at c).
        const gv = r + j * SUBSAMPLE_STEP
        const r0 = Math.floor(gv)
        const fv = gv - r0
        const r1 = fv > 0 ? r0 + 1 : r0
        if (r0 < 0 || r1 >= height) continue
        const dy = originY + (gv + 0.5) * cellSize - y
        const dySq = dy * dy
        if (dySq > outerRadiusSq) continue
        const row0 = r0 * width
        const row1 = r1 * width
        const oneMinusFv = 1 - fv
        for (let i = -SUBSAMPLE_HALF; i <= SUBSAMPLE_HALF; i += 1) {
          const gu = c + i * SUBSAMPLE_STEP
          const c0 = Math.floor(gu)
          const fu = gu - c0
          const c1 = fu > 0 ? c0 + 1 : c0
          if (c0 < 0 || c1 >= width) continue
          const dx = originX + (gu + 0.5) * cellSize - x
          const dSq = dx * dx + dySq
          if (dSq > outerRadiusSq) continue
          const z00 = data[row0 + c0]
          const z10 = data[row0 + c1]
          const z01 = data[row1 + c0]
          const z11 = data[row1 + c1]
          if (!Number.isFinite(z00) || !Number.isFinite(z10) || !Number.isFinite(z01) || !Number.isFinite(z11)) continue
          const sampleZ = (z00 * (1 - fu) + z10 * fu) * oneMinusFv + (z01 * (1 - fu) + z11 * fu) * fv
          const z = isBall
            ? sampleZ - outerRadius + Math.sqrt(outerRadiusSq - dSq)
            : taperedBall !== null
              ? sampleZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(dSq))
              : cotHalf > 0
                ? sampleZ - Math.sqrt(dSq) * cotHalf
                : sampleZ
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
      if (!checkShank && best >= ceiling) return ceiling
    }
  }
  if (shankTracker && checkShank && bestShankSub > bestFluteSub + SHANK_HIT_EPS) {
    shankTracker.hit = true
  }
  return best > ceiling ? ceiling : best
}

function smoothDirectSmallReach(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  cutter: PyramidCutterProfile,
  maxRaise: number,
  rowChords: Int32Array,
  row: number,
  col: number,
  minR: number,
  maxR: number,
  minC: number,
  maxC: number,
  shankTracker: { hit: boolean } | undefined,
): number {
  const { width, originX, originY, cellSize, data } = grid
  const outerRadius = cutter.radius
  const outerRadiusSq = outerRadius * outerRadius
  const isBall = cutter.kind === 'ball'
  const taperedBall = cutter.kind === 'tapered_ball' ? cutter.taperedBall : null
  const checkShank = shankTracker !== undefined
    && taperedBall !== null
    && taperedBall.fluteTopRadius < taperedBall.outerRadius - 1e-12
  const fluteTopSq = taperedBall !== null ? taperedBall.fluteTopRadius * taperedBall.fluteTopRadius : 0
  const cotHalf = cutter.kind === 'v_bit' ? cutter.cotHalfAngle : 0

  let direct = Number.NEGATIVE_INFINITY
  let bestFluteDirect = Number.NEGATIVE_INFINITY
  let bestShankDirect = Number.NEGATIVE_INFINITY
  let contactCol = -1
  let contactRow = -1

  for (let r = minR; r <= maxR; r += 1) {
    const dr = r >= row ? r - row : row - r
    const dcMax = dr < rowChords.length ? rowChords[dr] : -1
    if (dcMax < 0) continue
    const ncLo = col - dcMax > minC ? col - dcMax : minC
    const ncHi = col + dcMax < maxC ? col + dcMax : maxC
    if (ncLo > ncHi) continue
    const dy = originY + (r + 0.5) * cellSize - y
    const dySq = dy * dy
    const rowOff = r * width
    for (let c = ncLo; c <= ncHi; c += 1) {
      const cellZ = data[rowOff + c]
      if (!Number.isFinite(cellZ)) continue
      const dx = originX + (c + 0.5) * cellSize - x
      const dSq = dx * dx + dySq
      if (dSq > outerRadiusSq) continue
      const z = isBall
        ? cellZ - outerRadius + Math.sqrt(outerRadiusSq - dSq)
        : taperedBall !== null
          ? cellZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(dSq))
          : cotHalf > 0
            ? cellZ - Math.sqrt(dSq) * cotHalf
            : cellZ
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
  return smoothSubsampleAroundContact(
    x,
    y,
    grid,
    cutter,
    direct,
    maxRaise,
    contactRow,
    contactCol,
    bestFluteDirect,
    bestShankDirect,
    shankTracker,
  )
}

function smoothDirectBlockPruned(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  pyramid: BlockSummaryPyramid | undefined,
  cutter: PyramidCutterProfile,
  maxRaise: number,
  rowChords: Int32Array,
  row: number,
  col: number,
  minR: number,
  maxR: number,
  minC: number,
  maxC: number,
  shankTracker: { hit: boolean } | undefined,
): number {
  const { width, originX, originY, cellSize, data } = grid
  const outerRadius = cutter.radius
  const outerRadiusSq = outerRadius * outerRadius
  const isBall = cutter.kind === 'ball'
  const taperedBall = cutter.kind === 'tapered_ball' ? cutter.taperedBall : null
  const checkShank = shankTracker !== undefined
    && taperedBall !== null
    && taperedBall.fluteTopRadius < taperedBall.outerRadius - 1e-12
  const fluteTopSq = taperedBall !== null ? taperedBall.fluteTopRadius * taperedBall.fluteTopRadius : 0
  const cotHalf = cutter.kind === 'v_bit' ? cutter.cotHalfAngle : 0
  const cotHalfSq = cotHalf * cotHalf
  const tanRadiusSq = taperedBall !== null ? taperedBall.tanRadius * taperedBall.tanRadius : 0
  const tipRadius = taperedBall !== null ? taperedBall.tipRadius : 0
  const tipRadiusSq = tipRadius * tipRadius
  const cotBetaSq = taperedBall !== null ? taperedBall.cotBeta * taperedBall.cotBeta : 0
  const apexOffset = taperedBall !== null ? taperedBall.apexOffset : 0
  const cuttingLength = taperedBall !== null ? taperedBall.cuttingLength : 0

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
        const z = isBall
          ? centerZ - outerRadius + Math.sqrt(outerRadiusSq - dSq)
          : taperedBall !== null
            ? centerZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(dSq))
            : cotHalf > 0
              ? centerZ - Math.sqrt(dSq) * cotHalf
              : centerZ
        if (checkShank && Number.isFinite(z)) {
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

  const resolvedPyramid = pyramid ?? getCachedHeightBlockPyramid(grid)
  const bCols = resolvedPyramid.cols
  const blockMaxZ = resolvedPyramid.maxZ
  const br0 = minR >> 2
  const br1 = maxR >> 2
  const bc0 = minC >> 2
  const bc1 = maxC >> 2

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
      const bm = blockMaxZ[bOff + bc]
      if (!Number.isFinite(bm)) continue
      const baseSlack = Number.isFinite(direct)
        ? PRUNE_SLACK_FACTOR * (1 + Math.abs(direct) + Math.abs(bm) + outerRadius)
        : 0
      const slack = checkShank && Number.isFinite(direct) ? baseSlack + SHANK_HIT_EPS : baseSlack
      const need = bm - direct + slack
      if (need < 0) continue

      const cStart = (bc << 2) < minC ? minC : (bc << 2)
      const cEnd = (bc << 2) + 3 > maxC ? maxC : (bc << 2) + 3
      const xLo = originX + (cStart + 0.5) * cellSize
      const xHi = originX + (cEnd + 0.5) * cellSize
      const dxMin = x < xLo ? xLo - x : x > xHi ? x - xHi : 0
      const dMinSq = dxMin * dxMin + dyMinSq
      if (dMinSq > outerRadiusSq + PRUNE_SLACK_FACTOR * outerRadiusSq) continue
      if (isBall) {
        const u = outerRadius - need
        if (u > 0 && outerRadiusSq - dMinSq < u * u) continue
      } else if (taperedBall !== null) {
        if (dMinSq > tanRadiusSq) {
          if (need < cuttingLength) {
            const rhs = need - apexOffset
            if (cotBetaSq * dMinSq > rhs * rhs * (1 + PRUNE_SLACK_FACTOR)) continue
          }
        } else if (dMinSq > 0) {
          const u = tipRadius - need
          if (u > 0 && tipRadiusSq - dMinSq < u * u) continue
        }
      } else if (cotHalf > 0) {
        if (cotHalfSq * dMinSq > need * need * (1 + PRUNE_SLACK_FACTOR)) continue
      }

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
          if (!Number.isFinite(cellZ)) continue
          const dx = originX + (c + 0.5) * cellSize - x
          const dSq = dx * dx + dySq
          if (dSq > outerRadiusSq) continue
          const z = isBall
            ? cellZ - outerRadius + Math.sqrt(outerRadiusSq - dSq)
            : taperedBall !== null
              ? cellZ - taperedBallSurfaceOffset(taperedBall, Math.sqrt(dSq))
              : cotHalf > 0
                ? cellZ - Math.sqrt(dSq) * cotHalf
                : cellZ
          if (checkShank && Number.isFinite(z)) {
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
          }
        }
      }
    }
  }

  if (!Number.isFinite(direct)) return direct
  return smoothSubsampleAroundContact(
    x,
    y,
    grid,
    cutter,
    direct,
    maxRaise,
    contactRow,
    contactCol,
    bestFluteDirect,
    bestShankDirect,
    shankTracker,
  )
}

/**
 * Accelerated `smoothToolTipZAt` (issue #1201 + #1212) with zero heap
 * allocation per query: uses circular row-chord spans on small footprints and
 * `4x4` `maxZ` block pruning (with exact row-major `(contactRow, contactCol)`
 * tie-breaking) on larger footprints, preserving exact `Object.is` parity with
 * the unpruned scan (including `tapered_ball_endmill` shank tracking).
 */
export function smoothToolTipZAtWithPyramid(
  x: number,
  y: number,
  grid: PyramidHeightGrid,
  pyramid: BlockSummaryPyramid | undefined,
  cutter: PyramidCutterProfile,
  shankTracker?: { hit: boolean },
): number {
  const { width, height, originX, originY, cellSize } = grid
  const maxRaise = latticeDipBoundForProfile(cellSize, cutter)
  if (!(maxRaise > 0)) {
    return safeToolTipZAtWithPyramid(x, y, grid, pyramid, cutter, 0, undefined, undefined, shankTracker)
  }
  if (width <= 0 || height <= 0 || !(cellSize > 0)) return Number.NEGATIVE_INFINITY

  const outerRadius = cutter.radius
  const reach = Math.ceil(outerRadius / cellSize)
  const col = Math.floor((x - originX) / cellSize)
  const row = Math.floor((y - originY) / cellSize)
  const minR = row - reach > 0 ? row - reach : 0
  const maxR = row + reach < height - 1 ? row + reach : height - 1
  const minC = col - reach > 0 ? col - reach : 0
  const maxC = col + reach < width - 1 ? col + reach : width - 1
  if (minR > maxR || minC > maxC) return Number.NEGATIVE_INFINITY

  const rowChords = getCachedCircularRowChords(outerRadius, cellSize)
  if (reach <= 6) {
    return smoothDirectSmallReach(x, y, grid, cutter, maxRaise, rowChords, row, col, minR, maxR, minC, maxC, shankTracker)
  }
  return smoothDirectBlockPruned(x, y, grid, pyramid, cutter, maxRaise, rowChords, row, col, minR, maxR, minC, maxC, shankTracker)
}
