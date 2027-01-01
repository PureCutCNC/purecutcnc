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

import type { ExactCutterSupport } from './exactCutterSupport'
import type { HeightMap } from './finishSurfaceParallel'
import type { NormalizedTool, ToolpathPoint } from './types'

const TILE_SHIFT = 2
const TILE_SIZE = 1 << TILE_SHIFT
const FULL_TILE_CELLS = TILE_SIZE * TILE_SIZE

export interface HeightMapTileMax {
  readonly cols: number
  readonly maxZ: Float64Array
  readonly finiteCount: Uint8Array
  readonly maxStep: Float32Array
}

const tileMaxCache = new WeakMap<HeightMap, HeightMapTileMax>()

export function getHeightMapTileMax(heightMap: HeightMap): HeightMapTileMax {
  const cached = tileMaxCache.get(heightMap)
  if (cached) return cached
  const { width, height, data } = heightMap
  const cols = (width + TILE_SIZE - 1) >> TILE_SHIFT
  const rows = (height + TILE_SIZE - 1) >> TILE_SHIFT
  const maxZ = new Float64Array(cols * rows).fill(Number.NEGATIVE_INFINITY)
  const finiteCount = new Uint8Array(cols * rows)
  const maxStep = new Float32Array(cols * rows)
  for (let r = 0; r < height; r += 1) {
    const trBase = (r >> TILE_SHIFT) * cols
    const rowBase = r * width
    for (let c = 0; c < width; c += 1) {
      const z = data[rowBase + c]
      if (!Number.isFinite(z)) continue
      const ti = trBase + (c >> TILE_SHIFT)
      if (z > maxZ[ti]) maxZ[ti] = z
      finiteCount[ti] += 1
      if (c + 1 < width) {
        const zr = data[rowBase + c + 1]
        if (Number.isFinite(zr)) {
          const d = Math.abs(zr - z)
          if (d > maxStep[ti]) maxStep[ti] = d
        }
      }
      if (r + 1 < height) {
        const zd = data[rowBase + width + c]
        if (Number.isFinite(zd)) {
          const d = Math.abs(zd - z)
          if (d > maxStep[ti]) maxStep[ti] = d
        }
      }
    }
  }
  const built: HeightMapTileMax = { cols, maxZ, finiteCount, maxStep }
  tileMaxCache.set(heightMap, built)
  return built
}

function topZExceedsSegment(
  heightMap: HeightMap,
  a: ToolpathPoint,
  b: ToolpathPoint,
  segDx: number,
  segDy: number,
  steps: number,
  axialLeave: number,
  tolerance: number,
): boolean {
  const { width, originX, originY, cellSize, data } = heightMap
  const invCs = 1 / cellSize
  const dz = b.z - a.z
  const baseZ = a.z - axialLeave
  const tol = tolerance - 1e-9
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps
    const gx = (a.x + segDx * t - originX) * invCs - 0.5
    const gy = (a.y + segDy * t - originY) * invCs - 0.5
    const c0 = Math.floor(gx)
    const r0 = Math.floor(gy)
    const tx = gx - c0
    const ty = gy - r0
    const idx0 = r0 * width + c0
    const idx1 = idx0 + width
    const z = (data[idx0] * (1 - tx) + data[idx0 + 1] * tx) * (1 - ty)
      + (data[idx1] * (1 - tx) + data[idx1 + 1] * tx) * ty
    if (z - (baseZ + dz * t) > tol) return true
  }
  return false
}

function ballLatticeDipBound(cellSize: number, tool: NormalizedTool): number {
  if (tool.type !== 'ball_endmill') return 0
  const h = cellSize * Math.SQRT1_2
  const radius = tool.radius
  return h >= radius ? radius : radius - Math.sqrt(radius * radius - h * h)
}

function hasFiniteCellInRadius(
  heightMap: HeightMap,
  tileCols: number,
  tileMaxZ: Float64Array,
  x: number,
  y: number,
  radius: number,
  radiusSq: number,
): boolean {
  const { width, height, originX, originY, cellSize, data } = heightMap
  const col = Math.floor((x - originX) / cellSize)
  const row = Math.floor((y - originY) / cellSize)
  if (
    radius >= cellSize * Math.SQRT1_2
    && col >= 0 && row >= 0 && col < width && row < height
    && Number.isFinite(data[row * width + col])
  ) {
    return true
  }
  const reach = Math.ceil(radius / cellSize)
  const c0 = Math.max(0, col - reach)
  const c1 = Math.min(width - 1, col + reach)
  const r0 = Math.max(0, row - reach)
  const r1 = Math.min(height - 1, row + reach)
  for (let r = r0; r <= r1; r += 1) {
    const dy = originY + (r + 0.5) * cellSize - y
    const dySq = dy * dy
    if (dySq > radiusSq) continue
    const rowBase = r * width
    const trBase = (r >> TILE_SHIFT) * tileCols
    for (let c = c0; c <= c1; c += 1) {
      if (!Number.isFinite(tileMaxZ[trBase + (c >> TILE_SHIFT)])) {
        c = ((c >> TILE_SHIFT) + 1 << TILE_SHIFT) - 1
        continue
      }
      if (!Number.isFinite(data[rowBase + c])) continue
      const dx = originX + (c + 0.5) * cellSize - x
      if (dx * dx + dySq <= radiusSq) return true
    }
  }
  return false
}

export type SegmentCliffCheckResult = 'clear' | 'fallback' | { t: number; z: number }

let probeBestZ = new Float64Array(256)

/**
 * Two-layer conservative segment check for `refineSurfacePathAtCliffs`:
 * 1. Layer 1 (`O(tiles)`): rejects segments whose `4x4` tile-max (boosted by
 *    the ball endpoint-concavity bound `R - uReq`) and optional `exactSupport`
 *    bucket max cannot reach `min(a.z, b.z) + tol`.
 * 2. Layer 2 (inverted per-cell segment sweep): visits surviving tiles once
 *    per segment with a closed-form per-cell bound instead of re-scanning the
 *    2D tool disc at every half-cell sample. When `resolveDirect` is true, also
 *    accumulates exact discrete violations (combining `exactSupport.tipZAt`
 *    when present, falling back to `fallbackZ` only on off-mesh points).
 *
 * `axialLeave` raises the surface. `fallbackZ` answers with it already added,
 * and a returned `z` has it too.
 */
export function checkHeightMapSegment(
  heightMap: HeightMap,
  a: ToolpathPoint,
  b: ToolpathPoint,
  tool: NormalizedTool,
  tolerance: number,
  sampleSpacing: number,
  axialLeave = 0,
  includeSmooth = false,
  resolveDirect = false,
  exactSupport: ExactCutterSupport | null = null,
  fallbackZ?: (x: number, y: number) => number,
  allowEndpointBoost = true,
): SegmentCliffCheckResult {
  const { width, height, originX, originY, cellSize, data } = heightMap
  // Tapered ball endmills use a sphere + tangent cone + cylindrical shank envelope;
  // defer directly to the caller's exact cutter probe rather than falling through
  // to the flat-endmill branch below.
  if (tool.type === 'tapered_ball_endmill') return 'fallback'
  const radius = tool.radius
  const radiusSq = radius * radius
  const isBall = tool.type === 'ball_endmill'
  const isVBit = tool.type === 'v_bit' && Boolean(tool.vBitAngle && tool.vBitAngle > 0)
  const cotHalf = isVBit ? 1 / Math.tan((tool.vBitAngle! * 0.5 * Math.PI) / 180) : 0
  const maxRaise = includeSmooth ? ballLatticeDipBound(cellSize, tool) : 0
  const effTol = tolerance - maxRaise - 1e-9
  const minChordZ = (a.z < b.z ? a.z : b.z) - axialLeave
  const boxLimit = minChordZ + effTol
  const segDx = b.x - a.x
  const segDy = b.y - a.y
  const segLen = Math.hypot(segDx, segDy)
  if (!(segLen > 0)) return 'fallback'
  const minX = a.x < b.x ? a.x : b.x
  const maxX = a.x > b.x ? a.x : b.x
  const minY = a.y < b.y ? a.y : b.y
  const maxY = a.y > b.y ? a.y : b.y
  const invCs = 1 / cellSize
  const segC0 = Math.floor((minX - originX) * invCs)
  const segC1 = Math.floor((maxX - originX) * invCs)
  const segR0 = Math.floor((minY - originY) * invCs)
  const segR1 = Math.floor((maxY - originY) * invCs)
  const reach = Math.ceil(radius * invCs) + (isVBit && includeSmooth ? 2 : 0)
  const c0 = Math.max(0, segC0 - reach)
  const c1 = Math.min(width - 1, segC1 + reach)
  const r0 = Math.max(0, segR0 - reach)
  const r1 = Math.min(height - 1, segR1 + reach)

  // Both endpoints already sit at or above `safeToolTipZAt`, so any cell (or
  // triangle) pushing a ball tip more than `effTol` above the chord must
  // contact at sphere height `u < uReq`, forcing its Z above `boxLimit + R - uReq`.
  let ballBoost = 0
  if (allowEndpointBoost && isBall && effTol > 1e-6 && 0.5 * segLen < radius) {
    const halfL = 0.5 * segLen
    const absSlope = Math.abs(b.z - a.z) / segLen
    const sigma = absSlope <= 1e-12 ? 1 : Math.sqrt(1 + absSlope * absSlope)
    const uReq = (sigma * halfL > effTol
      ? (halfL * halfL + (absSlope * halfL + effTol) ** 2) / (2 * effTol)
      : halfL * (sigma + absSlope)) + 1e-6
    if (radius > uReq) ballBoost = radius - uReq
  }
  const tipBoxLimit = boxLimit + ballBoost

  const { cols, maxZ, finiteCount, maxStep } = getHeightMapTileMax(heightMap)
  const steps = Math.max(2, Math.ceil(segLen / sampleSpacing))

  // Check finiteness (and raw-topZ ceiling for Parallel) on the 1–2 tiles along the segment.
  const pad = includeSmooth ? 2 : 0
  const inBounds = segC0 - pad >= 0 && segR0 - pad >= 0 && segC1 + pad < width && segR1 + pad < height
  let segTilesFinite = inBounds
  let segTileAbove = false
  if (includeSmooth || (inBounds && radius >= cellSize * Math.SQRT1_2)) {
    const sc0 = Math.max(0, segC0 - pad) >> TILE_SHIFT
    const sc1 = Math.min(width - 1, segC1 + pad) >> TILE_SHIFT
    const sr0 = Math.max(0, segR0 - pad) >> TILE_SHIFT
    const sr1 = Math.min(height - 1, segR1 + pad) >> TILE_SHIFT
    const topBoxLimit = minChordZ + tolerance - 1e-9
    for (let tr = sr0; tr <= sr1; tr += 1) {
      const base = tr * cols
      for (let tc = sc0; tc <= sc1; tc += 1) {
        const ti = base + tc
        if (finiteCount[ti] !== FULL_TILE_CELLS) segTilesFinite = false
        if (maxZ[ti] > topBoxLimit) segTileAbove = true
      }
    }
  }
  if (includeSmooth && segTileAbove) {
    if (!segTilesFinite || topZExceedsSegment(heightMap, a, b, segDx, segDy, steps, axialLeave, tolerance)) {
      return 'fallback'
    }
  }
  const chordAllFinite = segTilesFinite && radius >= cellSize * Math.SQRT1_2

  const exactBoost = exactSupport !== null && ballBoost > 0
    && exactSupport.hasNear(a.x, a.y) && exactSupport.hasNear(b.x, b.y)
    ? ballBoost
    : 0
  let exactMayExceed = exactSupport !== null
    && exactSupport.canExceedOnBox(minX, minY, maxX, maxY, minChordZ + tolerance + exactBoost)
  let anyTileAbove = false
  // For a V-bit, if every tile in the full footprint is finite and every
  // cell-to-cell step stays <= `cotHalf * cellSize / sqrt(2)`, then `||∇z|| <= cotHalf`
  // everywhere on the bilinear patch, so `smoothToolTipZAt` and `safeToolTipZAt`
  // are bounded above by `queryHeightMapTopZ` (already checked by `topZExceedsSegment`).
  const vBitStepLimit = cotHalf * cellSize * Math.SQRT1_2 - 1e-9
  let vBitConeDominated = isVBit && vBitStepLimit > 0
    && segC0 - reach >= 0 && segR0 - reach >= 0 && segC1 + reach < width && segR1 + reach < height
  const tc0 = c0 >> TILE_SHIFT
  const tc1 = c1 >> TILE_SHIFT
  const tr0 = r0 >> TILE_SHIFT
  const tr1 = r1 >> TILE_SHIFT
  if (c0 <= c1 && r0 <= r1) {
    for (let tr = tr0; tr <= tr1; tr += 1) {
      const base = tr * cols
      for (let tc = tc0; tc <= tc1; tc += 1) {
        const ti = base + tc
        if (maxZ[ti] > tipBoxLimit) anyTileAbove = true
        if (vBitConeDominated && (finiteCount[ti] !== FULL_TILE_CELLS || maxStep[ti] > vBitStepLimit)) {
          vBitConeDominated = false
        }
        if (anyTileAbove && !vBitConeDominated) break
      }
      if (anyTileAbove && !vBitConeDominated) break
    }
  }
  const direct = resolveDirect && !includeSmooth
  const needsFallback = fallbackZ !== undefined && !chordAllFinite
  if (!anyTileAbove && !exactMayExceed && (!direct || !needsFallback)) return 'clear'
  if (exactMayExceed && exactSupport !== null && (!direct || vBitConeDominated)) {
    let anyNear = false
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps
      const x = a.x + segDx * t
      const y = a.y + segDy * t
      if (
        exactSupport.hasNear(x, y)
        || (!chordAllFinite && !hasFiniteCellInRadius(heightMap, cols, maxZ, x, y, radius, radiusSq))
      ) {
        anyNear = true
        break
      }
    }
    if (!anyNear) exactMayExceed = false
    else if (!direct) return 'fallback'
  }
  if (!anyTileAbove && !exactMayExceed && (!direct || !needsFallback)) return 'clear'
  if (vBitConeDominated && !exactMayExceed && (!direct || !needsFallback)) {
    if (includeSmooth || !topZExceedsSegment(heightMap, a, b, segDx, segDy, steps, axialLeave, tolerance)) {
      return 'clear'
    }
  }
  if ((isVBit && includeSmooth) || !(effTol > 0)) return 'fallback'
  const ux = segDx / segLen
  const uy = segDy / segLen
  const slope = (b.z - a.z) / segLen
  const baseZ = a.z - axialLeave
  const ballShift = isBall ? -slope / Math.sqrt(1 + slope * slope) : 0
  const vBitInterior = isVBit && Math.abs(slope) < cotHalf
  const vBitShift = vBitInterior ? -slope / Math.sqrt(cotHalf * cotHalf - slope * slope) : 0

  const stepLen = direct ? segLen / steps : 0
  let anyDirectViolation = false
  if (direct) {
    if (probeBestZ.length < steps) probeBestZ = new Float64Array(steps * 2)
    for (let i = 1; i < steps; i += 1) probeBestZ[i] = Number.NEGATIVE_INFINITY
  }

  if (anyTileAbove) {
    for (let tr = tr0; tr <= tr1; tr += 1) {
      const base = tr * cols
      const cellR0 = Math.max(r0, tr << TILE_SHIFT)
      const cellR1 = Math.min(r1, ((tr + 1) << TILE_SHIFT) - 1)
      const tileY0 = originY + (cellR0 + 0.5) * cellSize
      const tileY1 = originY + (cellR1 + 0.5) * cellSize
      const dyBox = tileY0 > maxY ? tileY0 - maxY : minY > tileY1 ? minY - tileY1 : 0
      const dyBoxSq = dyBox * dyBox
      if (dyBoxSq > radiusSq) continue
      for (let tc = tc0; tc <= tc1; tc += 1) {
        const tileZ = maxZ[base + tc]
        if (!(tileZ > tipBoxLimit)) continue
        const cellC0 = Math.max(c0, tc << TILE_SHIFT)
        const cellC1 = Math.min(c1, ((tc + 1) << TILE_SHIFT) - 1)
        const tileX0 = originX + (cellC0 + 0.5) * cellSize
        const tileX1 = originX + (cellC1 + 0.5) * cellSize
        const dxBox = tileX0 > maxX ? tileX0 - maxX : minX > tileX1 ? minX - tileX1 : 0
        const dBoxSq = dxBox * dxBox + dyBoxSq
        if (dBoxSq > radiusSq) continue
        const tileBound = isBall
          ? tileZ - radius + Math.sqrt(radiusSq - dBoxSq)
          : isVBit
            ? tileZ - cotHalf * Math.sqrt(dBoxSq)
            : tileZ
        if (!(tileBound > boxLimit)) continue
        for (let r = cellR0; r <= cellR1; r += 1) {
          const cy = originY + (r + 0.5) * cellSize
          const ry = cy - a.y
          const rowBase = r * width
          for (let c = cellC0; c <= cellC1; c += 1) {
            const cellZ = data[rowBase + c]
            if (!Number.isFinite(cellZ) || !(cellZ > tipBoxLimit)) continue
            const cx = originX + (c + 0.5) * cellSize
            const rx = cx - a.x
            const perp = rx * uy - ry * ux
            const perpSq = perp * perp
            if (perpSq > radiusSq) continue
            const s = rx * ux + ry * uy
            const rEffSq = radiusSq - perpSq
            const rEff = Math.sqrt(rEffSq)
            const sMin = Math.max(0, s - rEff)
            const sMax = Math.min(segLen, s + rEff)
            if (sMin > sMax) continue
            let cellViolates: boolean
            if (isBall) {
              let sp = s + ballShift * rEff
              if (sp < sMin) sp = sMin
              else if (sp > sMax) sp = sMax
              const ds = sp - s
              const remSq = rEffSq - ds * ds
              cellViolates = cellZ - radius + (remSq > 0 ? Math.sqrt(remSq) : 0) - (baseZ + slope * sp) > effTol
            } else if (isVBit) {
              let sp = vBitInterior ? s + vBitShift * Math.abs(perp) : (slope >= 0 ? sMin : sMax)
              if (sp < sMin) sp = sMin
              else if (sp > sMax) sp = sMax
              const ds = sp - s
              cellViolates = cellZ - cotHalf * Math.sqrt(perpSq + ds * ds) - (baseZ + slope * sp) > effTol
            } else {
              cellViolates = cellZ - (baseZ + slope * (slope >= 0 ? sMin : sMax)) > effTol
            }
            if (!cellViolates) continue
            if (!direct) return 'fallback'
            const i0 = Math.max(1, Math.floor(sMin / stepLen))
            const i1 = Math.min(steps - 1, Math.ceil(sMax / stepLen))
            for (let i = i0; i <= i1; i += 1) {
              const t = i / steps
              const dx = cx - (a.x + segDx * t)
              const dy = cy - (a.y + segDy * t)
              const dSq = dx * dx + dy * dy
              if (dSq > radiusSq) continue
              const z = axialLeave + (isBall
                ? cellZ - radius + Math.sqrt(radiusSq - dSq)
                : isVBit
                  ? cellZ - cotHalf * Math.sqrt(dSq)
                  : cellZ)
              if (z > probeBestZ[i]) {
                probeBestZ[i] = z
                if (z - (a.z + (b.z - a.z) * t) > tolerance) anyDirectViolation = true
              }
            }
          }
        }
      }
    }
  }
  if (!direct) return 'clear'
  const needsPointCheck = exactMayExceed || needsFallback
  if (!needsPointCheck && !anyDirectViolation) return 'clear'
  let worst: { t: number; z: number; under: number } | null = null
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps
    const chordZ = a.z + (b.z - a.z) * t
    let z = probeBestZ[i]
    if (needsPointCheck) {
      const x = a.x + segDx * t
      const y = a.y + segDy * t
      const onMesh = chordAllFinite || Number.isFinite(z) || hasFiniteCellInRadius(heightMap, cols, maxZ, x, y, radius, radiusSq)
      if (!onMesh && needsFallback) {
        const fb = fallbackZ!(x, y)
        if (Number.isFinite(fb) && fb > z) z = fb
      } else if (exactMayExceed && exactSupport !== null) {
        const minNeeded = z > chordZ + tolerance ? z : chordZ + tolerance
        const exactZ = exactSupport.tipZAt(x, y, minNeeded - axialLeave) + axialLeave
        if (exactZ > minNeeded) z = exactZ
      }
    }
    if (!Number.isFinite(z)) continue
    const under = z - chordZ
    if (under > tolerance && (worst === null || under > worst.under)) worst = { t, z, under }
  }
  return worst ?? 'clear'
}

/**
 * Keep a surface-following pass from cutting across a cliff (issue #938).
 *
 * A finish pass that follows the surface is a polyline whose vertices sit on
 * the cutter-location surface, sampled every so often. Each vertex is right;
 * the straight move between two of them is not when they straddle a cliff.
 * Partway across, the cutter is still beside a face it has not yet passed and
 * already below its top, and it takes the corner off. On a guitar top that
 * was a 0.6" drop into a cavity over one 0.062" sample, cutting 0.2" into the
 * cavity's edge.
 *
 * A level segment (endpoints within a quarter cell in height) is skipped only
 * when its length is at most one `cellSize` (plus a tiny relative slack for
 * IEEE-754 rounding on 1-cell densified segments, keeping Constant Scallop's
 * 1-cell moves O(1)). Longer equal-Z chords — simplified Waterline chords
 * spanning a ridge between equal-depth cavities, or Parallel scanline chords
 * up to `2 * cellSize` straddling a sharp V-bit crest or a holding-tab corner
 * — can hide a taller obstacle between their endpoints and are therefore
 * probed like any sloped segment (issue #1375).
 *
 * An examined segment is checked against `requiredZ` every half cell. Where
 * the straight line runs more than a quarter cell below it, the worst point
 * is lifted onto the surface and both halves are examined again, down to a
 * quarter-cell length. Anything smaller is the height map's own resolution,
 * which places a wall to within a cell, so a smooth surface is left exactly
 * as it was: a tighter bound split ordinary curvature into extra moves for
 * nothing the map can resolve.
 *
 * `requiredZ` is the strategy's own Z for a vertex at that point, with every
 * clamp it applies, so a vertex added here is one the strategy would itself
 * have placed. A non-finite value means nothing constrains the point.
 */
export function refineSurfacePathAtCliffs(
  points: ToolpathPoint[],
  requiredZ: (x: number, y: number) => number,
  cellSize: number,
  closed = false,
  checkSegment?: (a: ToolpathPoint, b: ToolpathPoint, tolerance: number, sampleSpacing: number) => SegmentCliffCheckResult,
): ToolpathPoint[] {
  if (points.length < 2 || !(cellSize > 0)) return points
  const tolerance = Math.max(1e-6, cellSize / 4)
  const sampleSpacing = cellSize / 2
  const minimumLength = cellSize / 4
  // Absorb 1-2 ULP IEEE-754 overshoot on `densify(..., cellSize)` 1-cell
  // segments so Constant Scallop's ~1-cell moves stay O(1) without probing.
  const maxLevelSkipLength = cellSize * (1 + 1e-6)
  const out: ToolpathPoint[] = [points[0]]
  let changed = false

  const required = (x: number, y: number): number => {
    const z = requiredZ(x, y)
    return Number.isFinite(z) ? z : Number.NEGATIVE_INFINITY
  }

  /** The point along a to b the line runs furthest under, or null if it never does. */
  const worstViolation = (a: ToolpathPoint, b: ToolpathPoint): { t: number; z: number } | null => {
    const length = Math.hypot(b.x - a.x, b.y - a.y)
    const steps = Math.max(2, Math.ceil(length / sampleSpacing))
    let worst: { t: number; z: number; under: number } | null = null
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps
      const z = required(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)
      const under = z - (a.z + (b.z - a.z) * t)
      if (under > tolerance && (worst === null || under > worst.under)) worst = { t, z, under }
    }
    return worst
  }

  const refine = (a: ToolpathPoint, b: ToolpathPoint, depth: number): void => {
    const length = Math.hypot(b.x - a.x, b.y - a.y)
    // Shorter than a quarter cell, what is left is within the height map's
    // own resolution, which places a wall to within a cell. Up to one cell,
    // a level segment cannot straddle a resolved obstacle between its ends.
    if (
      length <= minimumLength
      || depth >= 32
      || (length <= maxLevelSkipLength && Math.abs(b.z - a.z) <= tolerance)
    ) {
      out.push(b)
      return
    }
    let violation: { t: number; z: number } | null
    if (checkSegment !== undefined) {
      const checked = checkSegment(a, b, tolerance, sampleSpacing)
      if (checked === 'clear') {
        out.push(b)
        return
      }
      violation = checked === 'fallback' ? worstViolation(a, b) : checked
    } else {
      violation = worstViolation(a, b)
    }
    if (violation === null) {
      out.push(b)
      return
    }
    changed = true
    const lifted: ToolpathPoint = {
      x: a.x + (b.x - a.x) * violation.t,
      y: a.y + (b.y - a.y) * violation.t,
      z: violation.z,
    }
    refine(a, lifted, depth + 1)
    refine(lifted, b, depth + 1)
  }

  const count = closed ? points.length : points.length - 1
  for (let i = 0; i < count; i += 1) {
    refine(points[i], points[(i + 1) % points.length], 0)
  }
  if (!changed) return points
  // A closed ring came back to its first vertex; keep the ring's own shape.
  if (closed) out.pop()
  return out
}

/**
 * Split the final cutter path after floor clamps and cliff refinement, which
 * can both raise vertices. A closed pass must open at a rejected sample so
 * its closing edge cannot span the missing section (#1402).
 */
export function runsBelowStockTop(
  path: { points: ToolpathPoint[]; closed: boolean },
  ceiling: number,
): Array<{ points: ToolpathPoint[]; closed: boolean }> {
  if (ceiling === Infinity) return [path]
  const { points, closed } = path
  const gap = points.findIndex((point) => point.z > ceiling)
  if (gap < 0) return [path]
  const runs: Array<{ points: ToolpathPoint[]; closed: boolean }> = []
  let run: ToolpathPoint[] = []
  const start = closed ? gap + 1 : 0
  for (let i = 0; i < points.length; i++) {
    const point = points[(start + i) % points.length]
    if (point.z <= ceiling) {
      run.push(point)
    } else {
      if (run.length >= 2) runs.push({ points: run, closed: false })
      run = []
    }
  }
  if (run.length >= 2) runs.push({ points: run, closed: false })
  return runs
}
