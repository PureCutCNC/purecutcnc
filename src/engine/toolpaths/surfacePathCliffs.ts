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
import {
  cutterOuterRadius,
  getCachedCircularRowChords,
  getCachedHeightBlockPyramid,
  latticeDipBoundForProfile,
  safeToolTipZAtWithPyramid,
  taperedBallMinOffset,
  toPyramidCutterProfile,
  type PyramidCutterProfile,
} from './surfacePyramid'
import type { NormalizedTool, ToolpathPoint } from './types'

/**
 * Structural height-map contract consumed by {@link buildHeightMapCliffOracle}
 * and {@link fastSafeToolTipZAt}. Keeping this structural avoids a module
 * cycle with `finishSurfaceParallel.ts` while accepting both `Float32Array`
 * production height maps and `Float64Array` test fixtures.
 */
export interface CliffOracleHeightMap {
  readonly data: Float32Array | Float64Array
  readonly width: number
  readonly height: number
  readonly originX: number
  readonly originY: number
  readonly cellSize: number
}

export interface HeightMapCliffOracleOptions {
  heightMap: CliffOracleHeightMap
  tool: NormalizedTool
  axialLeave?: number
  smooth?: boolean
  includeRawTopZ?: boolean
  support?: ExactCutterSupport | null
  requireFiniteContactAlongChord?: boolean
  constantFloorMax?: number
  checkExtraFloor?: (ax: number, ay: number, bx: number, by: number, minZLimit: number) => boolean
  endpointsDominateTipZ?: boolean
}

export interface CliffRefineOracle {
  refine(
    points: ToolpathPoint[],
    requiredZ: (x: number, y: number) => number,
    cellSize: number,
    closed: boolean,
    fallbackMaxZ?: number,
  ): ToolpathPoint[]
}

interface HeightMapPyramid {
  bCols: number
  bRows: number
  blockMax: Float32Array | Float64Array
  blockAllFinite: Uint8Array | null
  sCols: number
  sRows: number
  superMax: Float32Array | Float64Array
  discCoveredByRadius: Map<number, Uint8Array>
  cellCoveredByRadius: Map<number, Uint8Array>
  centersBuilt: boolean
  bColCenter: Float64Array | null
  bColHalf: Float64Array | null
  bRowCenter: Float64Array | null
  bRowHalf: Float64Array | null
  sColCenter: Float64Array | null
  sColHalf: Float64Array | null
  sRowCenter: Float64Array | null
  sRowHalf: Float64Array | null
  planeArraysAllocated: boolean
  bPlaneBuilt: Uint8Array | null
  bP0: Float64Array | null
  bGx: Float32Array | null
  bGy: Float32Array | null
  sPlaneBuilt: Uint8Array | null
  sP0: Float64Array | null
  sGx: Float32Array | null
  sGy: Float32Array | null
}

const pyramidCache = new WeakMap<object, HeightMapPyramid>()
let lastPyrHm: CliffOracleHeightMap | null = null
let lastPyrVal: HeightMapPyramid | null = null

function padFloat32MaxToFloat64(src: Float32Array): Float64Array {
  const out = new Float64Array(src.length)
  for (let i = 0; i < src.length; i += 1) {
    const v = src[i]
    out[i] = Number.isFinite(v) ? v + Math.abs(v) * 1e-6 + 1e-12 : v
  }
  return out
}

function getHeightMapPyramid(hm: CliffOracleHeightMap): HeightMapPyramid {
  if (hm === lastPyrHm && lastPyrVal !== null) return lastPyrVal
  let pyr = pyramidCache.get(hm)
  if (pyr) {
    lastPyrHm = hm
    lastPyrVal = pyr
    return pyr
  }
  const base = getCachedHeightBlockPyramid(hm)
  const bCols = base.cols
  const bRows = base.rows
  const isF32 = hm.data instanceof Float32Array
  const blockMax: Float32Array | Float64Array = isF32 ? base.maxZ : padFloat32MaxToFloat64(base.maxZ)

  const sCols = (bCols + 3) >> 2
  const sRows = (bRows + 3) >> 2
  const sLen = sCols * sRows
  const superMax = isF32 ? new Float32Array(sLen) : new Float64Array(sLen)

  for (let sr = 0; sr < sRows; sr += 1) {
    const br0 = sr << 2
    const br1 = br0 + 4 < bRows ? br0 + 4 : bRows
    for (let sc = 0; sc < sCols; sc += 1) {
      const bc0 = sc << 2
      const bc1 = bc0 + 4 < bCols ? bc0 + 4 : bCols
      let m = Number.NEGATIVE_INFINITY
      for (let br = br0; br < br1; br += 1) {
        const bOff = br * bCols
        for (let bc = bc0; bc < bc1; bc += 1) {
          const bm = blockMax[bOff + bc]
          if (bm > m) m = bm
        }
      }
      superMax[sr * sCols + sc] = m
    }
  }

  pyr = {
    bCols,
    bRows,
    blockMax,
    blockAllFinite: null,
    sCols,
    sRows,
    superMax,
    discCoveredByRadius: new Map(),
    cellCoveredByRadius: new Map(),
    centersBuilt: false,
    bColCenter: null,
    bColHalf: null,
    bRowCenter: null,
    bRowHalf: null,
    sColCenter: null,
    sColHalf: null,
    sRowCenter: null,
    sRowHalf: null,
    planeArraysAllocated: false,
    bPlaneBuilt: null,
    bP0: null,
    bGx: null,
    bGy: null,
    sPlaneBuilt: null,
    sP0: null,
    sGx: null,
    sGy: null,
  }
  pyramidCache.set(hm, pyr)
  lastPyrHm = hm
  lastPyrVal = pyr
  return pyr
}

function ensureBlockAllFinite(hm: CliffOracleHeightMap, pyr: HeightMapPyramid): Uint8Array {
  if (pyr.blockAllFinite !== null) return pyr.blockAllFinite
  const { width, height, data } = hm
  const { bCols, bRows } = pyr
  const blockAllFinite = new Uint8Array(bCols * bRows)
  for (let br = 0; br < bRows; br += 1) {
    const r0 = br << 2
    const r1 = r0 + 4 < height ? r0 + 4 : height
    const fullRows = r1 - r0 === 4
    for (let bc = 0; bc < bCols; bc += 1) {
      const c0 = bc << 2
      const c1 = c0 + 4 < width ? c0 + 4 : width
      let fin = fullRows && c1 - c0 === 4 ? 1 : 0
      if (fin === 1) {
        for (let r = r0; r < r1 && fin === 1; r += 1) {
          const base = r * width + c0
          if (
            !Number.isFinite(data[base])
            || !Number.isFinite(data[base + 1])
            || !Number.isFinite(data[base + 2])
            || !Number.isFinite(data[base + 3])
          ) {
            fin = 0
          }
        }
      }
      blockAllFinite[br * bCols + bc] = fin
    }
  }
  pyr.blockAllFinite = blockAllFinite
  return blockAllFinite
}

function ensurePyramidCenters(hm: CliffOracleHeightMap, pyr: HeightMapPyramid): void {
  if (pyr.centersBuilt) return
  const { width, height, originX, originY, cellSize } = hm
  const { bCols, bRows, sCols, sRows } = pyr
  const bColCenter = new Float64Array(bCols)
  const bColHalf = new Float64Array(bCols)
  const bRowCenter = new Float64Array(bRows)
  const bRowHalf = new Float64Array(bRows)
  for (let bc = 0; bc < bCols; bc += 1) {
    const c0 = bc << 2
    const c1 = c0 + 3 < width ? c0 + 3 : width - 1
    const x0 = originX + (c0 + 0.5) * cellSize
    const x1 = originX + (c1 + 0.5) * cellSize
    bColCenter[bc] = 0.5 * (x0 + x1)
    bColHalf[bc] = 0.5 * (x1 - x0)
  }
  for (let br = 0; br < bRows; br += 1) {
    const r0 = br << 2
    const r1 = r0 + 3 < height ? r0 + 3 : height - 1
    const y0 = originY + (r0 + 0.5) * cellSize
    const y1 = originY + (r1 + 0.5) * cellSize
    bRowCenter[br] = 0.5 * (y0 + y1)
    bRowHalf[br] = 0.5 * (y1 - y0)
  }
  const sColCenter = new Float64Array(sCols)
  const sColHalf = new Float64Array(sCols)
  const sRowCenter = new Float64Array(sRows)
  const sRowHalf = new Float64Array(sRows)
  for (let sc = 0; sc < sCols; sc += 1) {
    const c0 = sc << 4
    const c1 = c0 + 15 < width ? c0 + 15 : width - 1
    const x0 = originX + (c0 + 0.5) * cellSize
    const x1 = originX + (c1 + 0.5) * cellSize
    sColCenter[sc] = 0.5 * (x0 + x1)
    sColHalf[sc] = 0.5 * (x1 - x0)
  }
  for (let sr = 0; sr < sRows; sr += 1) {
    const r0 = sr << 4
    const r1 = r0 + 15 < height ? r0 + 15 : height - 1
    const y0 = originY + (r0 + 0.5) * cellSize
    const y1 = originY + (r1 + 0.5) * cellSize
    sRowCenter[sr] = 0.5 * (y0 + y1)
    sRowHalf[sr] = 0.5 * (y1 - y0)
  }
  pyr.bColCenter = bColCenter
  pyr.bColHalf = bColHalf
  pyr.bRowCenter = bRowCenter
  pyr.bRowHalf = bRowHalf
  pyr.sColCenter = sColCenter
  pyr.sColHalf = sColHalf
  pyr.sRowCenter = sRowCenter
  pyr.sRowHalf = sRowHalf
  pyr.centersBuilt = true
}

function ensurePlaneArrays(pyr: HeightMapPyramid): void {
  if (pyr.planeArraysAllocated) return
  const bLen = pyr.bCols * pyr.bRows
  pyr.bPlaneBuilt = new Uint8Array(bLen)
  pyr.bP0 = new Float64Array(bLen)
  pyr.bGx = new Float32Array(bLen)
  pyr.bGy = new Float32Array(bLen)
  const sLen = pyr.sCols * pyr.sRows
  pyr.sPlaneBuilt = new Uint8Array(sLen)
  pyr.sP0 = new Float64Array(sLen)
  pyr.sGx = new Float32Array(sLen)
  pyr.sGy = new Float32Array(sLen)
  pyr.planeArraysAllocated = true
}

function buildSingleBlockPlane(hm: CliffOracleHeightMap, pyr: HeightMapPyramid, br: number, bc: number, bIdx: number): void {
  const bPlaneBuilt = pyr.bPlaneBuilt!
  bPlaneBuilt[bIdx] = 1
  const m = pyr.blockMax[bIdx]
  const bP0 = pyr.bP0!
  const bGx = pyr.bGx!
  const bGy = pyr.bGy!
  if (!(m > Number.NEGATIVE_INFINITY)) {
    bP0[bIdx] = Number.NEGATIVE_INFINITY
    return
  }
  const { width, height, originX, originY, cellSize, data } = hm
  const r0 = br << 2
  const r1 = r0 + 4 < height ? r0 + 4 : height
  const c0 = bc << 2
  const c1 = c0 + 4 < width ? c0 + 4 : width
  if (c1 - c0 < 2 && r1 - r0 < 2) {
    bP0[bIdx] = m + 1e-9
    return
  }
  let minZ = Number.POSITIVE_INFINITY
  let numGx = 0
  let denGx = 0
  for (let r = r0; r < r1; r += 1) {
    const rowOff = r * width
    let fc = -1
    let fz = 0
    let lc = -1
    let lz = 0
    for (let c = c0; c < c1; c += 1) {
      const z = data[rowOff + c]
      if (z > Number.NEGATIVE_INFINITY && z < Number.POSITIVE_INFINITY) {
        if (z < minZ) minZ = z
        if (fc < 0) {
          fc = c
          fz = z
        }
        lc = c
        lz = z
      }
    }
    if (lc > fc) {
      numGx += lz - fz
      denGx += lc - fc
    }
  }
  if (m - minZ <= cellSize * 0.125) {
    bP0[bIdx] = m + 1e-9
    return
  }
  let numGy = 0
  let denGy = 0
  for (let c = c0; c < c1; c += 1) {
    let fr = -1
    let fz = 0
    let lr = -1
    let lz = 0
    for (let r = r0; r < r1; r += 1) {
      const z = data[r * width + c]
      if (z > Number.NEGATIVE_INFINITY && z < Number.POSITIVE_INFINITY) {
        if (fr < 0) {
          fr = r
          fz = z
        }
        lr = r
        lz = z
      }
    }
    if (lr > fr) {
      numGy += lz - fz
      denGy += lr - fr
    }
  }
  const invCell = 1 / cellSize
  const gx = denGx > 0 ? (numGx / denGx) * invCell : 0
  const gy = denGy > 0 ? (numGy / denGy) * invCell : 0
  if (Math.abs(gx) > 20 || Math.abs(gy) > 20 || (gx === 0 && gy === 0)) {
    bP0[bIdx] = m + 1e-9
    return
  }
  bGx[bIdx] = gx
  bGy[bIdx] = gy
  const gxr = bGx[bIdx]
  const gyr = bGy[bIdx]
  const stepX = gxr * cellSize
  const stepY = gyr * cellSize
  let localP0 = Number.NEGATIVE_INFINITY
  for (let r = r0; r < r1; r += 1) {
    const dyCell = (r - r0) * stepY
    const rowOff = r * width
    for (let c = c0; c < c1; c += 1) {
      const z = data[rowOff + c]
      if (z > Number.NEGATIVE_INFINITY && z < Number.POSITIVE_INFINITY) {
        const intercept = z - (c - c0) * stepX - dyCell
        if (intercept > localP0) localP0 = intercept
      }
    }
  }
  bP0[bIdx] = localP0 - gxr * (originX + (c0 + 0.5) * cellSize) - gyr * (originY + (r0 + 0.5) * cellSize) + 1e-9
}

function buildSingleSuperPlane(hm: CliffOracleHeightMap, pyr: HeightMapPyramid, sr: number, sc: number, sIdx: number): void {
  pyr.sPlaneBuilt![sIdx] = 1
  if (!(pyr.superMax[sIdx] > Number.NEGATIVE_INFINITY)) {
    pyr.sP0![sIdx] = Number.NEGATIVE_INFINITY
    return
  }
  const { bCols, bRows, blockMax, bPlaneBuilt } = pyr
  const bColCenter = pyr.bColCenter!
  const bColHalf = pyr.bColHalf!
  const bRowCenter = pyr.bRowCenter!
  const bRowHalf = pyr.bRowHalf!
  const bP0 = pyr.bP0!
  const bGx = pyr.bGx!
  const bGy = pyr.bGy!
  const br0 = sr << 2
  const br1 = br0 + 4 < bRows ? br0 + 4 : bRows
  const bc0 = sc << 2
  const bc1 = bc0 + 4 < bCols ? bc0 + 4 : bCols
  let sumGx = 0
  let sumGy = 0
  let cnt = 0
  for (let br = br0; br < br1; br += 1) {
    const bOff = br * bCols
    for (let bc = bc0; bc < bc1; bc += 1) {
      const bIdx = bOff + bc
      if (!(blockMax[bIdx] > Number.NEGATIVE_INFINITY)) continue
      if (bPlaneBuilt![bIdx] === 0) buildSingleBlockPlane(hm, pyr, br, bc, bIdx)
      if (bGx[bIdx] !== 0 || bGy[bIdx] !== 0) {
        sumGx += bGx[bIdx]
        sumGy += bGy[bIdx]
        cnt += 1
      }
    }
  }
  const sGx = pyr.sGx!
  const sGy = pyr.sGy!
  const sP0 = pyr.sP0!
  if (cnt > 0) {
    sGx[sIdx] = sumGx / cnt
    sGy[sIdx] = sumGy / cnt
  }
  const sgx = sGx[sIdx]
  const sgy = sGy[sIdx]
  let p0 = Number.NEGATIVE_INFINITY
  for (let br = br0; br < br1; br += 1) {
    const bOff = br * bCols
    const ry = bRowCenter[br]
    const rhy = bRowHalf[br]
    for (let bc = bc0; bc < bc1; bc += 1) {
      const bIdx = bOff + bc
      if (!(blockMax[bIdx] > Number.NEGATIVE_INFINITY)) continue
      const dgx = bGx[bIdx] - sgx
      const dgy = bGy[bIdx] - sgy
      const cand = bP0[bIdx] + dgx * bColCenter[bc] + Math.abs(dgx) * bColHalf[bc] + dgy * ry + Math.abs(dgy) * rhy
      if (cand > p0) p0 = cand
    }
  }
  sP0[sIdx] = p0 + 1e-9
}

interface OracleCtx {
  hm: CliffOracleHeightMap
  pyr: HeightMapPyramid
  axialLeave: number
  smooth: boolean
  includeRawTopZ: boolean
  support: ExactCutterSupport | null
  requireFiniteContactAlongChord: boolean
  constantFloorMax: number
  checkExtraFloor: ((ax: number, ay: number, bx: number, by: number, minZLimit: number) => boolean) | undefined
  endpointsDominateTipZ: boolean
  R: number
  radiusSq: number
  isBall: boolean
  taperedProfile: Extract<PyramidCutterProfile, { kind: 'tapered_ball' }> | null
  cotHalf: number
  invCotHalf: number
  invCotHalfSq: number
  maxRaise: number
  rawTopReach: number
  rawTopReachSq: number
  expandBox: number
  radiusCoversCell: boolean
  blockDiscCovered: Uint8Array | null
  cellDiscCovered: Uint8Array | null
}

let activeCx = new Float64Array(256)
let activeCy = new Float64Array(256)
let activeCz = new Float64Array(256)
let activeZeroDrop = new Uint8Array(256)
let sampleMaxZ = new Float64Array(1024)

function ensureActiveCap(n: number): void {
  if (n <= activeCx.length) return
  const next = Math.max(n, activeCx.length * 2)
  const ncx = new Float64Array(next)
  ncx.set(activeCx)
  activeCx = ncx
  const ncy = new Float64Array(next)
  ncy.set(activeCy)
  activeCy = ncy
  const ncz = new Float64Array(next)
  ncz.set(activeCz)
  activeCz = ncz
  const nzd = new Uint8Array(next)
  nzd.set(activeZeroDrop)
  activeZeroDrop = nzd
}

function isBlockDiscCoveredTop(ctx: OracleCtx, br: number, bc: number): boolean {
  let blockDiscCovered = ctx.blockDiscCovered
  const pyr = ctx.pyr
  if (blockDiscCovered === null) {
    blockDiscCovered = pyr.discCoveredByRadius.get(ctx.R) ?? null
    if (blockDiscCovered === null) {
      blockDiscCovered = new Uint8Array(pyr.bCols * pyr.bRows)
      pyr.discCoveredByRadius.set(ctx.R, blockDiscCovered)
    }
    ctx.blockDiscCovered = blockDiscCovered
  }
  const bCols = pyr.bCols
  const bIdx = br * bCols + bc
  const st = blockDiscCovered[bIdx]
  if (st !== 0) return st === 1
  if (ctx.radiusCoversCell && ensureBlockAllFinite(ctx.hm, pyr)[bIdx] === 1) {
    blockDiscCovered[bIdx] = 1
    return true
  }
  const R = ctx.R
  if (!(R > 0)) {
    blockDiscCovered[bIdx] = 2
    return false
  }
  const { width, height, originX, originY, cellSize, data } = ctx.hm
  const invCellSize = 1 / cellSize
  const bRows = pyr.bRows
  const blockMax = pyr.blockMax
  const xLo = originX + (bc << 2) * cellSize
  const xHi = originX + Math.min(width, (bc << 2) + 4) * cellSize
  const yLo = originY + (br << 2) * cellSize
  const yHi = originY + Math.min(height, (br << 2) + 4) * cellSize
  const xMid = 0.5 * (xLo + xHi)
  const yMid = 0.5 * (yLo + yHi)
  const nbc0 = Math.max(0, Math.floor((xLo - R - originX) * invCellSize) >> 2)
  const nbc1 = Math.min(bCols - 1, Math.floor((xHi + R - originX) * invCellSize) >> 2)
  const nbr0 = Math.max(0, Math.floor((yLo - R - originY) * invCellSize) >> 2)
  const nbr1 = Math.min(bRows - 1, Math.floor((yHi + R - originY) * invCellSize) >> 2)
  const rLimSq = ctx.radiusSq - 1e-9
  for (let nbr = nbr0; nbr <= nbr1; nbr += 1) {
    const nbOff = nbr * bCols
    for (let nbc = nbc0; nbc <= nbc1; nbc += 1) {
      if (!(blockMax[nbOff + nbc] > Number.NEGATIVE_INFINITY)) continue
      const rEnd = Math.min(height - 1, (nbr << 2) + 3)
      const cEnd = Math.min(width - 1, (nbc << 2) + 3)
      for (let r = nbr << 2; r <= rEnd; r += 1) {
        const cy = originY + (r + 0.5) * cellSize
        const dyFarthest = cy >= yMid ? cy - yLo : yHi - cy
        const dyFSq = dyFarthest * dyFarthest
        if (dyFSq > rLimSq) continue
        const rOff = r * width
        for (let c = nbc << 2; c <= cEnd; c += 1) {
          const z = data[rOff + c]
          if (!(z > Number.NEGATIVE_INFINITY) || z === Number.POSITIVE_INFINITY) continue
          const cx = originX + (c + 0.5) * cellSize
          const dxFarthest = cx >= xMid ? cx - xLo : xHi - cx
          if (dxFarthest * dxFarthest + dyFSq <= rLimSq) {
            blockDiscCovered[bIdx] = 1
            return true
          }
        }
      }
    }
  }
  blockDiscCovered[bIdx] = 2
  return false
}

function isCellDiscCoveredTop(ctx: OracleCtx, r: number, c: number): boolean {
  let cellDiscCovered = ctx.cellDiscCovered
  const { width, height, originX, originY, cellSize, data } = ctx.hm
  if (cellDiscCovered === null) {
    cellDiscCovered = ctx.pyr.cellCoveredByRadius.get(ctx.R) ?? null
    if (cellDiscCovered === null) {
      cellDiscCovered = new Uint8Array(width * height)
      ctx.pyr.cellCoveredByRadius.set(ctx.R, cellDiscCovered)
    }
    ctx.cellDiscCovered = cellDiscCovered
  }
  const cIdx = r * width + c
  const st = cellDiscCovered[cIdx]
  if (st !== 0) return st === 1
  const R = ctx.R
  if (!(R > 0)) {
    cellDiscCovered[cIdx] = 2
    return false
  }
  if (ctx.radiusCoversCell) {
    const zSelf = data[cIdx]
    if (zSelf > Number.NEGATIVE_INFINITY && zSelf < Number.POSITIVE_INFINITY) {
      cellDiscCovered[cIdx] = 1
      return true
    }
  }
  const invCellSize = 1 / cellSize
  const { bCols, bRows, blockMax } = ctx.pyr
  const xLo = originX + c * cellSize
  const xHi = xLo + cellSize
  const xMid = 0.5 * (xLo + xHi)
  const yLo = originY + r * cellSize
  const yHi = yLo + cellSize
  const yMid = 0.5 * (yLo + yHi)
  const nbc0 = Math.max(0, Math.floor((xLo - R - originX) * invCellSize) >> 2)
  const nbc1 = Math.min(bCols - 1, Math.floor((xHi + R - originX) * invCellSize) >> 2)
  const nbr0 = Math.max(0, Math.floor((yLo - R - originY) * invCellSize) >> 2)
  const nbr1 = Math.min(bRows - 1, Math.floor((yHi + R - originY) * invCellSize) >> 2)
  const rLimSq = ctx.radiusSq - 1e-9
  for (let nbr = nbr0; nbr <= nbr1; nbr += 1) {
    const nbOff = nbr * bCols
    for (let nbc = nbc0; nbc <= nbc1; nbc += 1) {
      if (!(blockMax[nbOff + nbc] > Number.NEGATIVE_INFINITY)) continue
      const rEnd = Math.min(height - 1, (nbr << 2) + 3)
      const cEnd = Math.min(width - 1, (nbc << 2) + 3)
      for (let nr = nbr << 2; nr <= rEnd; nr += 1) {
        const cy = originY + (nr + 0.5) * cellSize
        const dyF = cy >= yMid ? cy - yLo : yHi - cy
        const dyFSq = dyF * dyF
        if (dyFSq > rLimSq) continue
        const rOff = nr * width
        for (let nc = nbc << 2; nc <= cEnd; nc += 1) {
          const z = data[rOff + nc]
          if (!(z > Number.NEGATIVE_INFINITY) || z === Number.POSITIVE_INFINITY) continue
          const cx = originX + (nc + 0.5) * cellSize
          const dxF = cx >= xMid ? cx - xLo : xHi - cx
          if (dxF * dxF + dyFSq <= rLimSq) {
            cellDiscCovered[cIdx] = 1
            return true
          }
        }
      }
    }
  }
  cellDiscCovered[cIdx] = 2
  return false
}

function rawBoxCanExceedTop(ctx: OracleCtx, minX: number, minY: number, maxX: number, maxY: number, rawLimit: number): boolean {
  const { width, height, originX, originY, cellSize } = ctx.hm
  const invCellSize = 1 / cellSize
  const c0 = Math.max(0, Math.floor((minX - originX) * invCellSize))
  const c1 = Math.min(width - 1, Math.floor((maxX - originX) * invCellSize))
  const r0 = Math.max(0, Math.floor((minY - originY) * invCellSize))
  const r1 = Math.min(height - 1, Math.floor((maxY - originY) * invCellSize))
  if (c0 > c1 || r0 > r1) return false
  const { bCols, bRows, blockMax, sCols, superMax } = ctx.pyr
  const sc0 = c0 >> 4
  const sc1 = c1 >> 4
  const sr0 = r0 >> 4
  const sr1 = r1 >> 4
  for (let sr = sr0; sr <= sr1; sr += 1) {
    const sOff = sr * sCols
    for (let sc = sc0; sc <= sc1; sc += 1) {
      if (!(superMax[sOff + sc] > rawLimit)) continue
      const br0 = Math.max(r0 >> 2, sr << 2)
      const br1 = Math.min(r1 >> 2, Math.min(bRows - 1, (sr << 2) + 3))
      const bc0 = Math.max(c0 >> 2, sc << 2)
      const bc1 = Math.min(c1 >> 2, Math.min(bCols - 1, (sc << 2) + 3))
      for (let br = br0; br <= br1; br += 1) {
        const bOff = br * bCols
        for (let bc = bc0; bc <= bc1; bc += 1) {
          if (blockMax[bOff + bc] > rawLimit) return true
        }
      }
    }
  }
  return false
}

function chordHasFiniteContactTop(
  ctx: OracleCtx,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  length: number,
  ux: number,
  uy: number,
): boolean {
  const { width, height, originX, originY, cellSize, data } = ctx.hm
  const invCellSize = 1 / cellSize
  const subStep = 4 * cellSize
  const nSubs = Math.max(1, Math.ceil(length / subStep))
  let allCov = true
  let px = ax
  let py = ay
  for (let s = 1; s <= nSubs; s += 1) {
    const qx = s === nSubs ? bx : ax + (bx - ax) * (s / nSubs)
    const qy = s === nSubs ? by : ay + (by - ay) * (s / nSubs)
    const minX = px < qx ? px : qx
    const maxX = px > qx ? px : qx
    const minY = py < qy ? py : qy
    const maxY = py > qy ? py : qy
    const c0 = Math.floor((minX - originX) * invCellSize)
    const c1 = Math.floor((maxX - originX) * invCellSize)
    const r0 = Math.floor((minY - originY) * invCellSize)
    const r1 = Math.floor((maxY - originY) * invCellSize)
    if (c0 < 0 || r0 < 0 || c1 >= width || r1 >= height) {
      allCov = false
      break
    }
    const br0 = r0 >> 2
    const br1 = r1 >> 2
    const bc0 = c0 >> 2
    const bc1 = c1 >> 2
    let blockSubOk = true
    for (let br = br0; br <= br1 && blockSubOk; br += 1) {
      for (let bc = bc0; bc <= bc1; bc += 1) {
        if (!isBlockDiscCoveredTop(ctx, br, bc)) {
          blockSubOk = false
          break
        }
      }
    }
    if (!blockSubOk) {
      const cellSteps = Math.max(1, Math.ceil(Math.hypot(qx - px, qy - py) * invCellSize))
      let sx0 = px
      let sy0 = py
      for (let cs = 1; cs <= cellSteps; cs += 1) {
        const sx1 = cs === cellSteps ? qx : px + (qx - px) * (cs / cellSteps)
        const sy1 = cs === cellSteps ? qy : py + (qy - py) * (cs / cellSteps)
        const cc0 = Math.floor(((sx0 < sx1 ? sx0 : sx1) - originX) * invCellSize)
        const cc1 = Math.floor(((sx0 > sx1 ? sx0 : sx1) - originX) * invCellSize)
        const rr0 = Math.floor(((sy0 < sy1 ? sy0 : sy1) - originY) * invCellSize)
        const rr1 = Math.floor(((sy0 > sy1 ? sy0 : sy1) - originY) * invCellSize)
        for (let rr = rr0; rr <= rr1 && allCov; rr += 1) {
          for (let cc = cc0; cc <= cc1; cc += 1) {
            if (!isCellDiscCoveredTop(ctx, rr, cc)) {
              allCov = false
              break
            }
          }
        }
        if (!allCov) break
        sx0 = sx1
        sy0 = sy1
      }
      if (!allCov) break
    }
    px = qx
    py = qy
  }
  if (allCov) return true

  const R = ctx.R
  const radiusSq = ctx.radiusSq
  if (!(R > 0)) return false
  ensurePyramidCenters(ctx.hm, ctx.pyr)
  const { bCols, bRows, blockMax } = ctx.pyr
  const bColCenter = ctx.pyr.bColCenter!
  const bColHalf = ctx.pyr.bColHalf!
  const bRowCenter = ctx.pyr.bRowCenter!
  const bRowHalf = ctx.pyr.bRowHalf!
  const maxSteps = Math.ceil(length / Math.max(cellSize * 0.25, R * 0.1)) + 32
  let sCov = 0
  let lastHitCol = -1
  let lastHitRow = -1

  for (let guard = 0; guard < maxSteps && sCov < length; guard += 1) {
    const qx = ax + ux * sCov
    const qy = ay + uy * sCov
    let bestEnd = -1
    let bestCol = -1
    let bestRow = -1

    const cCenter = Math.floor((qx - originX) * invCellSize)
    const rCenter = Math.floor((qy - originY) * invCellSize)
    if (cCenter >= 0 && rCenter >= 0 && cCenter < width && rCenter < height) {
      const z = data[rCenter * width + cCenter]
      if (z > Number.NEGATIVE_INFINITY && z < Number.POSITIVE_INFINITY) {
        const dxa = originX + (cCenter + 0.5) * cellSize - ax
        const dya = originY + (rCenter + 0.5) * cellSize - ay
        const beta = dxa * uy - dya * ux
        const betaSq = beta * beta
        if (betaSq < radiusSq) {
          const half = Math.sqrt(radiusSq - betaSq)
          const alpha = dxa * ux + dya * uy
          if (alpha - half <= sCov + 1e-9 && alpha + half > bestEnd) {
            bestEnd = alpha + half
            bestCol = cCenter
            bestRow = rCenter
          }
        }
      }
    }
    if (lastHitCol >= 0 && bestEnd <= sCov + 0.5 * cellSize) {
      const rLo = Math.max(0, lastHitRow - 2)
      const rHi = Math.min(height - 1, lastHitRow + 2)
      const cLo = Math.max(0, lastHitCol - 2)
      const cHi = Math.min(width - 1, lastHitCol + 2)
      for (let nr = rLo; nr <= rHi; nr += 1) {
        const dya = originY + (nr + 0.5) * cellSize - ay
        const rOff = nr * width
        for (let nc = cLo; nc <= cHi; nc += 1) {
          const z = data[rOff + nc]
          if (!(z > Number.NEGATIVE_INFINITY) || z === Number.POSITIVE_INFINITY) continue
          const dxa = originX + (nc + 0.5) * cellSize - ax
          const beta = dxa * uy - dya * ux
          const betaSq = beta * beta
          if (betaSq >= radiusSq) continue
          const half = Math.sqrt(radiusSq - betaSq)
          const alpha = dxa * ux + dya * uy
          if (alpha - half <= sCov + 1e-9 && alpha + half > bestEnd) {
            bestEnd = alpha + half
            bestCol = nc
            bestRow = nr
          }
        }
      }
    }
    if (bestEnd <= sCov + 0.25 * cellSize) {
      const bc0 = Math.max(0, Math.floor((qx - R - originX) * invCellSize) >> 2)
      const bc1 = Math.min(bCols - 1, Math.floor((qx + R - originX) * invCellSize) >> 2)
      const br0 = Math.max(0, Math.floor((qy - R - originY) * invCellSize) >> 2)
      const br1 = Math.min(bRows - 1, Math.floor((qy + R - originY) * invCellSize) >> 2)
      for (let br = br0; br <= br1; br += 1) {
        const bOff = br * bCols
        const dyB = Math.max(0, Math.abs(qy - bRowCenter[br]) - bRowHalf[br])
        const dyBSq = dyB * dyB
        if (dyBSq > radiusSq) continue
        for (let bc = bc0; bc <= bc1; bc += 1) {
          if (!(blockMax[bOff + bc] > Number.NEGATIVE_INFINITY)) continue
          const dxB = Math.max(0, Math.abs(qx - bColCenter[bc]) - bColHalf[bc])
          if (dxB * dxB + dyBSq > radiusSq) continue
          const rEnd = Math.min(height - 1, (br << 2) + 3)
          const cEnd = Math.min(width - 1, (bc << 2) + 3)
          for (let r = br << 2; r <= rEnd; r += 1) {
            const cy = originY + (r + 0.5) * cellSize
            const dya = cy - ay
            const rOff = r * width
            for (let c = bc << 2; c <= cEnd; c += 1) {
              const z = data[rOff + c]
              if (!(z > Number.NEGATIVE_INFINITY) || z === Number.POSITIVE_INFINITY) continue
              const dxa = originX + (c + 0.5) * cellSize - ax
              const beta = dxa * uy - dya * ux
              const betaSq = beta * beta
              if (betaSq >= radiusSq) continue
              const half = Math.sqrt(radiusSq - betaSq)
              const alpha = dxa * ux + dya * uy
              if (alpha - half <= sCov + 1e-9 && alpha + half > bestEnd) {
                bestEnd = alpha + half
                bestCol = c
                bestRow = r
              }
            }
          }
        }
      }
    }
    if (bestEnd <= sCov + 1e-6) return false
    sCov = bestEnd
    lastHitCol = bestCol
    lastHitRow = bestRow
  }
  return sCov >= length
}

/**
 * Exact Legendre-conjugate pruning test for a ball endmill against a block's
 * guaranteed linear upper-bound plane `Z(x, y) <= p0 + gx * x + gy * y`.
 * Evaluates in closed form without `Math.sqrt` whether any point inside the
 * block's rotated `(alpha, beta)` interval can lift the ball tip more than
 * `tolMinusSlack` above the chord.
 */
function ballBlockPlanePrunedTop(
  idx: number,
  R: number,
  radiusSq: number,
  ax: number,
  ay: number,
  azRaw: number,
  ux: number,
  uy: number,
  length: number,
  slope: number,
  absSlope: number,
  sigmaSq: number,
  alpha0: number,
  alpha1: number,
  beta0: number,
  beta1: number,
  dAlpha: number,
  tolMinusSlack: number,
  p0Arr: Float64Array,
  gxArr: Float32Array,
  gyArr: Float32Array,
): boolean {
  const bgx = gxArr[idx]
  const bgy = gyArr[idx]
  if (bgx === 0 && bgy === 0) return false
  const gAlpha = bgx * ux + bgy * uy
  const M = gAlpha - slope
  const maxLinA = M >= 0 ? M * alpha1 : M * alpha0
  const basePlane = p0Arr[idx] + bgx * ax + bgy * ay - azRaw + maxLinA
  const gBeta = bgx * uy - bgy * ux
  const gBetaSq = gBeta * gBeta

  if (dAlpha > 0 && dAlpha * dAlpha * sigmaSq >= absSlope * absSlope * radiusSq) {
    const rEffSq = radiusSq - dAlpha * dAlpha
    if (rEffSq <= 0) return false
    if ((beta0 > 0 && beta0 * beta0 > rEffSq) || (beta1 < 0 && beta1 * beta1 > rEffSq)) return true
    const dirSlope = alpha0 > length ? slope : -slope
    const rhs1 = R + tolMinusSlack - basePlane - dirSlope * dAlpha
    const onePlusGBSq = 1 + gBetaSq
    if (rhs1 >= 0 && rEffSq * onePlusGBSq <= 0.999999999999 * rhs1 * rhs1) return true
    if (beta0 > 0 && (gBeta <= 0 || rEffSq * gBetaSq < beta0 * beta0 * onePlusGBSq)) {
      const rhsC = rhs1 - gBeta * beta0
      return rhsC >= 0 && rEffSq - beta0 * beta0 <= 0.999999999999 * rhsC * rhsC
    }
    if (beta1 < 0 && (gBeta >= 0 || rEffSq * gBetaSq < beta1 * beta1 * onePlusGBSq)) {
      const rhsC = rhs1 - gBeta * beta1
      return rhsC >= 0 && rEffSq - beta1 * beta1 <= 0.999999999999 * rhsC * rhsC
    }
    return false
  }

  const cLo = beta0 < -R ? -R : beta0
  const cHi = beta1 > R ? R : beta1
  if (cLo > cHi) return true
  const denomSq = sigmaSq + gBetaSq
  const rhsA = R + tolMinusSlack - basePlane
  if (rhsA >= 0 && radiusSq * denomSq <= 0.999999999999 * rhsA * rhsA) return true

  const rGBSq = radiusSq * gBetaSq
  const belowLo = cLo > 0
    ? gBeta <= 0 || rGBSq < cLo * cLo * denomSq
    : gBeta < 0 && rGBSq > cLo * cLo * denomSq
  if (belowLo) {
    const rhsB = rhsA - gBeta * cLo
    return rhsB >= 0 && sigmaSq * Math.max(0, radiusSq - cLo * cLo) <= 0.999999999999 * rhsB * rhsB
  }
  const aboveHi = cHi < 0
    ? gBeta >= 0 || rGBSq < cHi * cHi * denomSq
    : gBeta > 0 && rGBSq > cHi * cHi * denomSq
  if (aboveHi) {
    const rhsB = rhsA - gBeta * cHi
    return rhsB >= 0 && sigmaSq * Math.max(0, radiusSq - cHi * cHi) <= 0.999999999999 * rhsB * rhsB
  }
  return false
}

function gatherForRootChordTop(
  ctx: OracleCtx,
  a: ToolpathPoint,
  b: ToolpathPoint,
  length: number,
  tolerance: number,
  fallbackMaxZ: number,
): number {
  const ax = a.x
  const ay = a.y
  const az = a.z
  const bx = b.x
  const by = b.y
  const bz = b.z
  const minEndZ = az < bz ? az : bz
  const minZLimit = minEndZ + tolerance - 1e-7

  if (ctx.constantFloorMax > minZLimit) return -1
  if (ctx.checkExtraFloor !== undefined && ctx.checkExtraFloor(ax, ay, bx, by, minZLimit)) return -1
  const maxRaise = ctx.maxRaise
  if (maxRaise >= tolerance * 0.9) return -1

  const invLen = 1 / length
  const ux = (bx - ax) * invLen
  const uy = (by - ay) * invLen

  if (ctx.requireFiniteContactAlongChord && fallbackMaxZ > minZLimit) {
    if (!chordHasFiniteContactTop(ctx, ax, ay, bx, by, length, ux, uy)) {
      return -1
    }
  }

  const hm = ctx.hm
  const { width, height, originX, originY, cellSize, data } = hm
  const invCellSize = 1 / cellSize
  const expandBox = ctx.expandBox
  const segMinX = ax < bx ? ax : bx
  const segMaxX = ax > bx ? ax : bx
  const segMinY = ay < by ? ay : by
  const segMaxY = ay > by ? ay : by

  const minCol = Math.max(0, Math.floor((segMinX - expandBox - originX) * invCellSize))
  const maxCol = Math.min(width - 1, Math.floor((segMaxX + expandBox - originX) * invCellSize))
  const minRow = Math.max(0, Math.floor((segMinY - expandBox - originY) * invCellSize))
  const maxRow = Math.min(height - 1, Math.floor((segMaxY + expandBox - originY) * invCellSize))
  if (minCol > maxCol || minRow > maxRow) return 0

  const R = ctx.R
  const radiusSq = ctx.radiusSq
  const isBall = ctx.isBall
  const taperedProfile = ctx.taperedProfile
  const cotHalf = ctx.cotHalf
  const invCotHalfSq = ctx.invCotHalfSq
  const includeRawTopZ = ctx.includeRawTopZ
  const rawTopReach = ctx.rawTopReach
  const rawTopReachSq = ctx.rawTopReachSq
  const endpointsDominateTipZ = ctx.endpointsDominateTipZ
  const axialLeave = ctx.axialLeave

  const tolMinusSlack = tolerance - maxRaise - 1e-7
  const lenSq = length * length
  const maxRemPossible = radiusSq - 0.25 * lenSq
  const tol64Sq = endpointsDominateTipZ && tolMinusSlack > 0 && maxRemPossible > 0
    ? 63.999999 * tolMinusSlack * tolMinusSlack
    : 0
  const canSkipByEndpoints = tol64Sq > 0 && (
    (!isBall && taperedProfile === null && cotHalf === 0)
    || (isBall && (lenSq * radiusSq) * (lenSq * radiusSq) <= tol64Sq * maxRemPossible * maxRemPossible * maxRemPossible)
  )

  const rawTopTolMinusSlack = tolerance - 1e-7
  const azRaw = az - axialLeave
  const minEndRaw = minEndZ - axialLeave
  const minCellLimit = minEndRaw + tolMinusSlack

  const dzSeg = bz - az
  const absUx = Math.abs(ux)
  const absUy = Math.abs(uy)
  const slope = dzSeg * invLen
  const absSlope = Math.abs(slope)
  const slopeSq = slope * slope
  const sigmaSq = 1 + slopeSq

  // Concavity ceiling boost for ball cutters when both chord endpoints already
  // dominate their own ball-contact Z: any cell inside both endpoint discs at
  // height cz lifts the chord midpoint by at most sqrt(R^2 - beta^2) - sqrt(R^2 - beta^2 - u_max^2),
  // raising the minimum cell height needed to exceed `tolSafe` by `R - uReq`.
  let tipMinCellLimit = minCellLimit
  const tolSafe = tolMinusSlack - 1e-5
  if (isBall && endpointsDominateTipZ && tolSafe > 1e-5 && 0.5 * length < R) {
    const halfL = 0.5 * length
    const sigma = absSlope <= 1e-12 ? 1 : Math.sqrt(sigmaSq)
    const uReq = (sigma * halfL > tolSafe
      ? (halfL * halfL + (absSlope * halfL + tolSafe) ** 2) / (2 * tolSafe)
      : halfL * (sigma + absSlope)) + 1e-6
    if (R > uReq) {
      tipMinCellLimit = minCellLimit + (R - uReq)
    }
  }
  const outerMinCellLimit = includeRawTopZ ? minCellLimit : tipMinCellLimit

  const pyr = ctx.pyr
  ensurePyramidCenters(hm, pyr)
  const { bCols, bRows, blockMax, sCols, superMax } = pyr
  const blockAllFinite = ensureBlockAllFinite(hm, pyr)
  const bColCenter = pyr.bColCenter!
  const bColHalf = pyr.bColHalf!
  const bRowCenter = pyr.bRowCenter!
  const bRowHalf = pyr.bRowHalf!
  const sColCenter = pyr.sColCenter!
  const sColHalf = pyr.sColHalf!
  const sRowCenter = pyr.sRowCenter!
  const sRowHalf = pyr.sRowHalf!

  let planeArraysReady = pyr.planeArraysAllocated
  let bPlaneBuilt = pyr.bPlaneBuilt
  let bP0 = pyr.bP0
  let bGx = pyr.bGx
  let bGy = pyr.bGy
  let sPlaneBuilt = pyr.sPlaneBuilt
  let sP0 = pyr.sP0
  let sGx = pyr.sGx
  let sGy = pyr.sGy

  const sc0 = minCol >> 4
  const sc1 = maxCol >> 4
  const sr0 = minRow >> 4
  const sr1 = maxRow >> 4
  const brMin = minRow >> 2
  const brMax = maxRow >> 2
  const bcMin = minCol >> 2
  const bcMax = maxCol >> 2
  const useSuperPlanes = maxCol - minCol >= 24 || maxRow - minRow >= 24
  const clampByUy = absUy > 0.25
  const clampByUx = absUx > 0.25
  const invUy = clampByUy ? 1 / uy : 0
  const absInvUy = Math.abs(invUy)
  const invUx = clampByUx ? 1 / ux : 0
  const absInvUx = Math.abs(invUx)
  const maxBandPad = expandBox + 2.0 * cellSize
  const stepAlphaCell = cellSize * ux
  const stepBetaCell = cellSize * uy
  let activeCount = 0

  for (let sr = sr0; sr <= sr1; sr += 1) {
    const sRowOff = sr * sCols
    const smy = sRowCenter[sr] - ay
    const shy = sRowHalf[sr]
    for (let sc = sc0; sc <= sc1; sc += 1) {
      const sIdx = sRowOff + sc
      const sm = superMax[sIdx]
      if (!(sm > outerMinCellLimit)) continue

      const smx = sColCenter[sc] - ax
      const shx = sColHalf[sc]
      const sAlpha = smx * ux + smy * uy
      const sAlphaHalf = shx * absUx + shy * absUy + 1e-9
      const sAlpha0 = sAlpha - sAlphaHalf
      const sAlpha1 = sAlpha + sAlphaHalf
      const sBetaCenter = smx * uy - smy * ux
      const sBetaCenterAbs = Math.abs(sBetaCenter)
      const sBetaHalf = shx * absUy + shy * absUx + 1e-9
      const sBetaMin = sBetaCenterAbs > sBetaHalf ? sBetaCenterAbs - sBetaHalf : 0
      const sDAlpha = sAlpha0 > length ? sAlpha0 - length : sAlpha1 < 0 ? -sAlpha1 : 0
      const sDSqMin = sBetaMin * sBetaMin + sDAlpha * sDAlpha
      const inRawTopReach = includeRawTopZ && sDSqMin <= rawTopReachSq
      if (sDSqMin > radiusSq && !inRawTopReach) continue
      if (!inRawTopReach && !(sm > tipMinCellLimit)) continue

      if (canSkipByEndpoints && !inRawTopReach) {
        const sUMax = Math.max(Math.abs(sAlpha1), Math.abs(length - sAlpha0))
        const sBetaMax = sBetaCenterAbs + sBetaHalf
        const sHMinSq = radiusSq - sBetaMax * sBetaMax
        const sRemMin = sHMinSq - sUMax * sUMax
        if (sRemMin > 0) {
          if (!isBall && cotHalf === 0) continue
          if (isBall) {
            const lhs = lenSq * sHMinSq
            if (lhs * lhs <= tol64Sq * sRemMin * sRemMin * sRemMin) continue
          }
        }
      }

      let sLimit = minCellLimit
      if (absSlope > 1e-12) {
        const reachR = inRawTopReach && rawTopReach > R ? rawTopReach : R
        const sFast = slope >= 0
          ? sAlpha0 - reachR > 0 ? (sAlpha0 - reachR < length ? sAlpha0 - reachR : length) : 0
          : sAlpha1 + reachR < length ? (sAlpha1 + reachR > 0 ? sAlpha1 + reachR : 0) : length
        sLimit = azRaw + slope * sFast + tolMinusSlack
        if (!(sm > sLimit)) continue
      }
      if (!inRawTopReach) {
        if (isBall) {
          const u = R + sLimit - sm
          if (u > 0 && radiusSq - sDSqMin <= u * u) continue
          if (useSuperPlanes) {
            if (!planeArraysReady) {
              ensurePlaneArrays(pyr)
              bPlaneBuilt = pyr.bPlaneBuilt
              bP0 = pyr.bP0
              bGx = pyr.bGx
              bGy = pyr.bGy
              sPlaneBuilt = pyr.sPlaneBuilt
              sP0 = pyr.sP0
              sGx = pyr.sGx
              sGy = pyr.sGy
              planeArraysReady = true
            }
            if (sPlaneBuilt![sIdx] === 0) buildSingleSuperPlane(hm, pyr, sr, sc, sIdx)
            if (ballBlockPlanePrunedTop(
              sIdx, R, radiusSq, ax, ay, azRaw, ux, uy, length, slope, absSlope, sigmaSq,
              sAlpha0, sAlpha1, sBetaCenter - sBetaHalf, sBetaCenter + sBetaHalf, sDAlpha, tolMinusSlack,
              sP0!, sGx!, sGy!,
            )) continue
          }
        } else if (invCotHalfSq > 0) {
          const diff = sm - sLimit
          if (sDSqMin >= diff * diff * invCotHalfSq) continue
        } else if (taperedProfile !== null) {
          const minOffset = taperedBallMinOffset(Math.sqrt(sDSqMin), taperedProfile)
          if (sm - minOffset <= sLimit) continue
        }
      }

      let brStart = Math.max(brMin, sr << 2)
      let brEnd = Math.min(brMax, Math.min(bRows - 1, (sr << 2) + 3))
      const bcSuperStart = Math.max(bcMin, sc << 2)
      const bcSuperEnd = Math.min(bcMax, Math.min(bCols - 1, (sc << 2) + 3))

      if (clampByUx && brEnd > brStart) {
        const yMidSuper = ay + (smx * uy) * invUx
        const yBand = (maxBandPad + shx * absUy) * absInvUx
        const rLo = Math.floor((yMidSuper - yBand - originY) * invCellSize) >> 2
        const rHi = Math.floor((yMidSuper + yBand - originY) * invCellSize) >> 2
        if (rLo > brStart) brStart = rLo
        if (rHi < brEnd) brEnd = rHi
      }

      for (let br = brStart; br <= brEnd; br += 1) {
        const bRowOff = br * bCols
        const bmy = bRowCenter[br] - ay
        const bhy = bRowHalf[br]

        let bcStart = bcSuperStart
        let bcEnd = bcSuperEnd
        if (bcEnd > bcStart) {
          if (clampByUy) {
            const band = (maxBandPad + bhy * absUx) * absInvUy
            const xMidRow = ax + (bmy * ux) * invUy
            const cRowLo = Math.floor((xMidRow - band - originX) * invCellSize) >> 2
            const cRowHi = Math.floor((xMidRow + band - originX) * invCellSize) >> 2
            if (cRowLo > bcStart) bcStart = cRowLo
            if (cRowHi < bcEnd) bcEnd = cRowHi
          }
          if (clampByUx && bcEnd > bcStart) {
            const padA = maxBandPad + bhy * absUy
            const xA0 = ax + (-padA - bmy * uy) * invUx
            const xA1 = ax + (length + padA - bmy * uy) * invUx
            const xLo = xA0 < xA1 ? xA0 : xA1
            const xHi = xA0 > xA1 ? xA0 : xA1
            const cALo = Math.floor((xLo - originX) * invCellSize) >> 2
            const cAHi = Math.floor((xHi - originX) * invCellSize) >> 2
            if (cALo > bcStart) bcStart = cALo
            if (cAHi < bcEnd) bcEnd = cAHi
          }
        }

        for (let bc = bcStart; bc <= bcEnd; bc += 1) {
          const bIdx = bRowOff + bc
          const bm = blockMax[bIdx]
          if (!(bm > outerMinCellLimit)) continue

          const bmx = bColCenter[bc] - ax
          const bhx = bColHalf[bc]
          const bAlpha = bmx * ux + bmy * uy
          const bAlphaHalf = bhx * absUx + bhy * absUy + 1e-9
          const bAlpha0 = bAlpha - bAlphaHalf
          const bAlpha1 = bAlpha + bAlphaHalf
          const bBetaCenter = bmx * uy - bmy * ux
          const bBetaHalf = bhx * absUy + bhy * absUx + 1e-9
          const bBeta0 = bBetaCenter - bBetaHalf
          const bBeta1 = bBetaCenter + bBetaHalf
          const bBetaMin = bBeta0 > 0 ? bBeta0 : bBeta1 < 0 ? -bBeta1 : 0
          const bBetaSq = bBetaMin * bBetaMin
          const bDAlpha = bAlpha0 > length ? bAlpha0 - length : bAlpha1 < 0 ? -bAlpha1 : 0
          const bDSqMin = bBetaSq + bDAlpha * bDAlpha
          const bInRawTop = includeRawTopZ && bDSqMin <= rawTopReachSq
          if (bDSqMin > radiusSq && !bInRawTop) continue
          if (!bInRawTop && !(bm > tipMinCellLimit)) continue

          let bLimit = minCellLimit
          if (absSlope > 1e-12) {
            const bReachR = bInRawTop && rawTopReach > R ? rawTopReach : R
            const bFast = slope >= 0
              ? bAlpha0 - bReachR > 0 ? (bAlpha0 - bReachR < length ? bAlpha0 - bReachR : length) : 0
              : bAlpha1 + bReachR < length ? (bAlpha1 + bReachR > 0 ? bAlpha1 + bReachR : 0) : length
            bLimit = azRaw + slope * bFast + tolMinusSlack
            if (!(bm > bLimit)) continue
          }

          if (!bInRawTop) {
            if (canSkipByEndpoints) {
              const bUMax = Math.max(Math.abs(bAlpha1), Math.abs(length - bAlpha0))
              const bBetaMax = Math.abs(bBetaCenter) + bBetaHalf
              const bHMinSq = radiusSq - bBetaMax * bBetaMax
              const bRemMin = bHMinSq - bUMax * bUMax
              if (bRemMin > 0) {
                if (!isBall && cotHalf === 0) continue
                if (isBall) {
                  const lhs = lenSq * bHMinSq
                  if (lhs * lhs <= tol64Sq * bRemMin * bRemMin * bRemMin) continue
                }
              }
            }
            if (isBall) {
              const u = R + bLimit - bm
              if (u > 0 && radiusSq - bDSqMin <= u * u) continue
              if (!planeArraysReady) {
                ensurePlaneArrays(pyr)
                bPlaneBuilt = pyr.bPlaneBuilt
                bP0 = pyr.bP0
                bGx = pyr.bGx
                bGy = pyr.bGy
                sPlaneBuilt = pyr.sPlaneBuilt
                sP0 = pyr.sP0
                sGx = pyr.sGx
                sGy = pyr.sGy
                planeArraysReady = true
              }
              if (bPlaneBuilt![bIdx] === 0) buildSingleBlockPlane(hm, pyr, br, bc, bIdx)
              if (ballBlockPlanePrunedTop(
                bIdx, R, radiusSq, ax, ay, azRaw, ux, uy, length, slope, absSlope, sigmaSq,
                bAlpha0, bAlpha1, bBeta0, bBeta1, bDAlpha, tolMinusSlack, bP0!, bGx!, bGy!,
              )) continue
            } else if (invCotHalfSq > 0) {
              const diff = bm - bLimit
              if (bDSqMin >= diff * diff * invCotHalfSq) continue
            } else if (taperedProfile !== null) {
              const minOffset = taperedBallMinOffset(Math.sqrt(bDSqMin), taperedProfile)
              if (bm - minOffset <= bLimit) continue
            }
          } else if (isBall) {
            if (!planeArraysReady) {
              ensurePlaneArrays(pyr)
              bPlaneBuilt = pyr.bPlaneBuilt
              bP0 = pyr.bP0
              bGx = pyr.bGx
              bGy = pyr.bGy
              sPlaneBuilt = pyr.sPlaneBuilt
              sP0 = pyr.sP0
              sGx = pyr.sGx
              sGy = pyr.sGy
              planeArraysReady = true
            }
            if (bPlaneBuilt![bIdx] === 0) buildSingleBlockPlane(hm, pyr, br, bc, bIdx)
            const tipOk = ballBlockPlanePrunedTop(
              bIdx, R, radiusSq, ax, ay, azRaw, ux, uy, length, slope, absSlope, sigmaSq,
              bAlpha0, bAlpha1, bBeta0, bBeta1, bDAlpha, tolMinusSlack, bP0!, bGx!, bGy!,
            )
            if (tipOk && blockAllFinite[bIdx] === 1) {
              const bgx = bGx![bIdx]
              const bgy = bGy![bIdx]
              if (bgx !== 0 || bgy !== 0) {
                const M = bgx * ux + bgy * uy - slope
                const rawLinS = M >= 0 ? M * length : 0
                if (bP0![bIdx] + bgx * ax + bgy * ay - azRaw + rawLinS <= rawTopTolMinusSlack) continue
              }
            }
          }

          const rStart = Math.max(minRow, br << 2)
          const rEnd = Math.min(maxRow, Math.min(height - 1, (br << 2) + 3))
          const cStart = Math.max(minCol, bc << 2)
          const cEnd = Math.min(maxCol, Math.min(width - 1, (bc << 2) + 3))

          for (let r = rStart; r <= rEnd; r += 1) {
            const cy = originY + (r + 0.5) * cellSize
            const dya = cy - ay
            const rOff = r * width
            const dxa0 = originX + (cStart + 0.5) * cellSize - ax
            let alpha = dxa0 * ux + dya * uy - stepAlphaCell
            let sBeta = dxa0 * uy - dya * ux - stepBetaCell
            for (let c = cStart; c <= cEnd; c += 1) {
              alpha += stepAlphaCell
              sBeta += stepBetaCell
              const cz = data[rOff + c]
              if (!(cz > outerMinCellLimit) || cz === Number.POSITIVE_INFINITY) continue
              const beta = sBeta < 0 ? -sBeta : sBeta
              const betaSq = beta * beta
              const dAlpha = alpha > length ? alpha - length : alpha < 0 ? -alpha : 0
              const dSqMin = betaSq + dAlpha * dAlpha

              let canRawTop = false
              if (includeRawTopZ && dSqMin <= rawTopReachSq) {
                const rawR = blockAllFinite[bIdx] === 1 ? 1.5 * cellSize : rawTopReach
                if (beta <= rawR && dSqMin <= rawR * rawR) {
                  const hRaw = Math.sqrt(rawR * rawR - betaSq)
                  const sRaw = slope >= 0
                    ? alpha - hRaw > 0 ? (alpha - hRaw < length ? alpha - hRaw : length) : 0
                    : alpha + hRaw < length ? (alpha + hRaw > 0 ? alpha + hRaw : 0) : length
                  if (cz > azRaw + slope * sRaw + rawTopTolMinusSlack) canRawTop = true
                }
              }

              let canTip = false
              if (dSqMin <= radiusSq && betaSq <= radiusSq && cz > tipMinCellLimit) {
                const hSq = radiusSq - betaSq
                let skipByEndpoints = false
                if (canSkipByEndpoints) {
                  const cUMax = Math.max(Math.abs(alpha), Math.abs(length - alpha))
                  const cRemMin = hSq - cUMax * cUMax
                  if (cRemMin > 0) {
                    if (!isBall && cotHalf === 0) skipByEndpoints = true
                    else if (isBall) {
                      const lhs = lenSq * hSq
                      if (lhs * lhs <= tol64Sq * cRemMin * cRemMin * cRemMin) skipByEndpoints = true
                    }
                  }
                }
                if (!skipByEndpoints) {
                  if (isBall) {
                    const rhsCell = R + azRaw + slope * alpha + tolMinusSlack - cz
                    if (!(rhsCell >= 0 && sigmaSq * hSq <= 0.999999999999 * rhsCell * rhsCell)) {
                      const d1 = alpha - length
                      if (
                        (alpha < 0 && (slope >= 0 || slopeSq * hSq < alpha * alpha * sigmaSq))
                        || (alpha >= 0 && slope > 0 && slopeSq * hSq > alpha * alpha * sigmaSq)
                      ) {
                        const rem0 = hSq - alpha * alpha
                        const rhs0 = R + azRaw + tolMinusSlack - cz
                        if (rem0 >= 0 && (rhs0 < 0 || rem0 > 0.999999999999 * rhs0 * rhs0)) canTip = true
                      } else if (
                        (d1 > 0 && (slope <= 0 || slopeSq * hSq < d1 * d1 * sigmaSq))
                        || (d1 <= 0 && slope < 0 && slopeSq * hSq > d1 * d1 * sigmaSq)
                      ) {
                        const rem1 = hSq - d1 * d1
                        const rhs1 = R + azRaw + slope * length + tolMinusSlack - cz
                        if (rem1 >= 0 && (rhs1 < 0 || rem1 > 0.999999999999 * rhs1 * rhs1)) canTip = true
                      } else {
                        canTip = true
                      }
                    }
                  } else if (invCotHalfSq > 0) {
                    if (absSlope <= 1e-12) {
                      const diff = cz - minCellLimit
                      if (dSqMin < diff * diff * invCotHalfSq) canTip = true
                    } else {
                      const halfSpan = Math.sqrt(hSq)
                      const sEnd = slope > 0
                        ? alpha - halfSpan > 0 ? (alpha - halfSpan < length ? alpha - halfSpan : length) : 0
                        : alpha + halfSpan < length ? (alpha + halfSpan > 0 ? alpha + halfSpan : 0) : length
                      const diff = cz - (azRaw + slope * sEnd + tolMinusSlack)
                      if (diff > 0 && dSqMin < diff * diff * invCotHalfSq) canTip = true
                    }
                  } else if (taperedProfile !== null) {
                    const minOffset = taperedBallMinOffset(Math.sqrt(dSqMin), taperedProfile)
                    const halfSpan = Math.sqrt(hSq)
                    const sEnd = slope >= 0
                      ? alpha - halfSpan > 0 ? (alpha - halfSpan < length ? alpha - halfSpan : length) : 0
                      : alpha + halfSpan < length ? (alpha + halfSpan > 0 ? alpha + halfSpan : 0) : length
                    if (cz - minOffset > azRaw + slope * sEnd + tolMinusSlack) canTip = true
                  } else {
                    const halfSpan = Math.sqrt(hSq)
                    const sEnd = slope >= 0
                      ? alpha - halfSpan > 0 ? (alpha - halfSpan < length ? alpha - halfSpan : length) : 0
                      : alpha + halfSpan < length ? (alpha + halfSpan > 0 ? alpha + halfSpan : 0) : length
                    if (cz > azRaw + slope * sEnd + tolMinusSlack) canTip = true
                  }
                }
              }

              if (!canTip && !canRawTop) continue

              ensureActiveCap(activeCount + 1)
              activeCx[activeCount] = originX + (c + 0.5) * cellSize
              activeCy[activeCount] = cy
              activeCz[activeCount] = cz
              activeZeroDrop[activeCount] = canRawTop ? 1 : 0
              activeCount += 1
            }
          }
        }
      }
    }
  }
  return activeCount
}

function callRequired(requiredZ: (x: number, y: number) => number, x: number, y: number): number {
  const z = requiredZ(x, y)
  return Number.isFinite(z) ? z : Number.NEGATIVE_INFINITY
}

function genericWorstTop(
  a: ToolpathPoint,
  b: ToolpathPoint,
  sampleSpacing: number,
  tolerance: number,
  requiredZ: (x: number, y: number) => number,
): { t: number; z: number } | null {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const dz = b.z - a.z
  const length = Math.hypot(dx, dy)
  const steps = Math.max(2, Math.ceil(length / sampleSpacing))
  let worstT = 0
  let worstZ = 0
  let worstUnder = tolerance
  let found = false
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps
    const z = callRequired(requiredZ, a.x + dx * t, a.y + dy * t)
    const under = z - (a.z + dz * t)
    if (under > worstUnder) {
      worstUnder = under
      worstT = t
      worstZ = z
      found = true
    }
  }
  return found ? { t: worstT, z: worstZ } : null
}

function activeWorstTop(
  ctx: OracleCtx,
  a: ToolpathPoint,
  b: ToolpathPoint,
  activeCount: number,
  sampleSpacing: number,
  tolerance: number,
  tolMinusSlack: number,
  requiredZ: (x: number, y: number) => number,
): { t: number; z: number } | null {
  const dxSeg = b.x - a.x
  const dySeg = b.y - a.y
  const length = Math.hypot(dxSeg, dySeg)
  const steps = Math.max(2, Math.ceil(length / sampleSpacing))
  const dzSeg = b.z - a.z
  const invLen = 1 / length
  const ux = dxSeg * invLen
  const uy = dySeg * invLen
  const axialLeave = ctx.axialLeave
  const azRaw = a.z - axialLeave
  const bzRaw = b.z - axialLeave
  const minEndRaw = azRaw < bzRaw ? azRaw : bzRaw
  const minLimit = minEndRaw + tolMinusSlack
  const R = ctx.R
  const radiusSq = ctx.radiusSq
  const isBall = ctx.isBall
  const taperedProfile = ctx.taperedProfile
  const cotHalf = ctx.cotHalf
  const invCotHalf = ctx.invCotHalf
  const maxRaise = ctx.maxRaise
  const rawTopReachSq = ctx.rawTopReachSq

  if (steps > sampleMaxZ.length) sampleMaxZ = new Float64Array(Math.max(steps, sampleMaxZ.length * 2))
  let touchedAny = false
  let minTouched = steps
  let maxTouched = 0

  for (let k = 0; k < activeCount; k += 1) {
    const cz = activeCz[k]
    if (!(cz > minLimit)) continue
    const cx = activeCx[k]
    const cy = activeCy[k]
    const zd = activeZeroDrop[k] === 1
    const dxa = cx - a.x
    const dya = cy - a.y
    const alpha = dxa * ux + dya * uy
    const beta = dxa * uy - dya * ux
    const betaSq = beta * beta
    const maxReachSq = zd && rawTopReachSq > radiusSq ? rawTopReachSq : radiusSq
    if (betaSq > maxReachSq) continue

    let dMaxSq = radiusSq
    if (!zd) {
      if (isBall) {
        const u = R + minLimit - cz
        if (u > 0) {
          dMaxSq = radiusSq - u * u
          if (dMaxSq <= betaSq) continue
        }
      } else if (invCotHalf > 0) {
        const dMax = (cz - minLimit) * invCotHalf
        dMaxSq = Math.min(radiusSq, dMax * dMax)
        if (dMaxSq <= betaSq) continue
      }
    } else {
      dMaxSq = Math.max(dMaxSq, rawTopReachSq)
    }
    const halfSpan = Math.sqrt(dMaxSq - betaSq)
    const i0 = Math.max(1, Math.ceil((alpha - halfSpan) * invLen * steps - 1e-9))
    const i1 = Math.min(steps - 1, Math.floor((alpha + halfSpan) * invLen * steps + 1e-9))
    if (i0 > i1) continue

    if (!touchedAny) {
      for (let i = 1; i < steps; i += 1) sampleMaxZ[i] = Number.NEGATIVE_INFINITY
      touchedAny = true
    }
    if (i0 < minTouched) minTouched = i0
    if (i1 > maxTouched) maxTouched = i1

    for (let i = i0; i <= i1; i += 1) {
      const t = i / steps
      const dx = cx - (a.x + dxSeg * t)
      const dy = cy - (a.y + dySeg * t)
      const dSq = dx * dx + dy * dy
      if (dSq <= radiusSq) {
        const z = isBall
          ? cz - R + Math.sqrt(radiusSq - dSq)
          : taperedProfile !== null
            ? cz - taperedBallMinOffset(Math.sqrt(dSq), taperedProfile)
            : cotHalf > 0
              ? cz - Math.sqrt(dSq) * cotHalf
              : cz
        if (z > sampleMaxZ[i]) sampleMaxZ[i] = z
      }
      if (zd && dSq <= rawTopReachSq) {
        const zRaw = cz - maxRaise
        if (zRaw > sampleMaxZ[i]) sampleMaxZ[i] = zRaw
      }
    }
  }

  const support = ctx.support
  if (support !== null) {
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps
      const chordRaw = a.z + dzSeg * t - axialLeave
      const supThresh = chordRaw + tolerance - 1e-7
      if (touchedAny && i >= minTouched && i <= maxTouched && sampleMaxZ[i] + maxRaise + 1e-7 > chordRaw + tolerance) {
        continue
      }
      const supZ = support.tipZAt(a.x + dxSeg * t, a.y + dySeg * t, supThresh)
      if (supZ > supThresh) {
        if (!touchedAny) {
          for (let j = 1; j < steps; j += 1) sampleMaxZ[j] = Number.NEGATIVE_INFINITY
          touchedAny = true
        }
        if (i < minTouched) minTouched = i
        if (i > maxTouched) maxTouched = i
        sampleMaxZ[i] = supZ
      }
    }
  }

  if (!touchedAny) return null
  const directTipIsExact = !ctx.smooth && !ctx.includeRawTopZ && support === null && taperedProfile === null
  if (directTipIsExact) {
    let bestI = -1
    let bestUnder = tolerance
    for (let i = minTouched; i <= maxTouched; i += 1) {
      const upperRaw = sampleMaxZ[i]
      if (upperRaw === Number.NEGATIVE_INFINITY) continue
      const t = i / steps
      const under = upperRaw + axialLeave - (a.z + dzSeg * t)
      if (under > bestUnder) {
        bestUnder = under
        bestI = i
      }
    }
    if (bestI < 0) return null
    const bestT = bestI / steps
    const exactZ = callRequired(requiredZ, a.x + dxSeg * bestT, a.y + dySeg * bestT)
    const exactUnder = exactZ - (a.z + dzSeg * bestT)
    return exactUnder > tolerance ? { t: bestT, z: exactZ } : null
  }

  let worstT = 0
  let worstZ = 0
  let worstUnder = tolerance
  let found = false
  for (let i = minTouched; i <= maxTouched; i += 1) {
    const upperRaw = sampleMaxZ[i]
    if (upperRaw === Number.NEGATIVE_INFINITY) continue
    const t = i / steps
    const chord = a.z + dzSeg * t
    if (upperRaw + axialLeave + maxRaise + 1e-7 <= chord + tolerance) continue
    const z = callRequired(requiredZ, a.x + dxSeg * t, a.y + dySeg * t)
    const under = z - chord
    if (under > worstUnder) {
      worstUnder = under
      worstT = t
      worstZ = z
      found = true
    }
  }
  return found ? { t: worstT, z: worstZ } : null
}

function supportMayExceedTop(
  support: ExactCutterSupport | null,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rawLimit: number,
): boolean {
  if (support === null) return false
  if (support.canExceedOnSegment !== undefined) return support.canExceedOnSegment(ax, ay, bx, by, rawLimit)
  return true
}

function refineGenericRec(
  a: ToolpathPoint,
  b: ToolpathPoint,
  depth: number,
  rootIdx: number,
  minimumLengthSq: number,
  maxLevelSkipLengthSq: number,
  sampleSpacing: number,
  tolerance: number,
  requiredZ: (x: number, y: number) => number,
  points: ToolpathPoint[],
  outBox: { arr: ToolpathPoint[] | null },
): void {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lenSq = dx * dx + dy * dy
  if (lenSq <= minimumLengthSq || depth >= 32 || (lenSq <= maxLevelSkipLengthSq && Math.abs(b.z - a.z) <= tolerance)) {
    if (outBox.arr !== null) outBox.arr.push(b)
    return
  }
  const violation = genericWorstTop(a, b, sampleSpacing, tolerance, requiredZ)
  if (violation === null) {
    if (outBox.arr !== null) outBox.arr.push(b)
    return
  }
  if (outBox.arr === null) outBox.arr = points.slice(0, rootIdx + 1)
  const lifted: ToolpathPoint = { x: a.x + dx * violation.t, y: a.y + dy * violation.t, z: violation.z }
  refineGenericRec(a, lifted, depth + 1, rootIdx, minimumLengthSq, maxLevelSkipLengthSq, sampleSpacing, tolerance, requiredZ, points, outBox)
  refineGenericRec(lifted, b, depth + 1, rootIdx, minimumLengthSq, maxLevelSkipLengthSq, sampleSpacing, tolerance, requiredZ, points, outBox)
}

function refineActiveRec(
  ctx: OracleCtx,
  a: ToolpathPoint,
  b: ToolpathPoint,
  depth: number,
  activeCount: number,
  rootIdx: number,
  minimumLengthSq: number,
  maxLevelSkipLengthSq: number,
  sampleSpacing: number,
  tolerance: number,
  tolMinusSlack: number,
  requiredZ: (x: number, y: number) => number,
  points: ToolpathPoint[],
  outBox: { arr: ToolpathPoint[] | null },
): void {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lenSq = dx * dx + dy * dy
  if (lenSq <= minimumLengthSq || depth >= 32 || (lenSq <= maxLevelSkipLengthSq && Math.abs(b.z - a.z) <= tolerance)) {
    if (outBox.arr !== null) outBox.arr.push(b)
    return
  }
  const violation = activeWorstTop(ctx, a, b, activeCount, sampleSpacing, tolerance, tolMinusSlack, requiredZ)
  if (violation === null) {
    if (outBox.arr !== null) outBox.arr.push(b)
    return
  }
  if (outBox.arr === null) outBox.arr = points.slice(0, rootIdx + 1)
  const lifted: ToolpathPoint = { x: a.x + dx * violation.t, y: a.y + dy * violation.t, z: violation.z }
  refineActiveRec(ctx, a, lifted, depth + 1, activeCount, rootIdx, minimumLengthSq, maxLevelSkipLengthSq, sampleSpacing, tolerance, tolMinusSlack, requiredZ, points, outBox)
  refineActiveRec(ctx, lifted, b, depth + 1, activeCount, rootIdx, minimumLengthSq, maxLevelSkipLengthSq, sampleSpacing, tolerance, tolMinusSlack, requiredZ, points, outBox)
}

function refineWithOracleTop(
  ctx: OracleCtx,
  points: ToolpathPoint[],
  requiredZ: (x: number, y: number) => number,
  cs: number,
  closed: boolean,
  fallbackMaxZ: number,
): ToolpathPoint[] {
  const tolerance = Math.max(1e-6, cs / 4)
  const sampleSpacing = cs / 2
  const minimumLength = cs / 4
  const minimumLengthSq = minimumLength * minimumLength
  const maxLevelSkipLength = cs * (1 + 1e-6)
  const maxLevelSkipLengthSq = maxLevelSkipLength * maxLevelSkipLength
  const tolMinusSlack = tolerance - ctx.maxRaise - 1e-7
  const outBox: { arr: ToolpathPoint[] | null } = { arr: null }

  const { width, height, originX, originY, cellSize } = ctx.hm
  const invCellSize = 1 / cellSize
  const {
    axialLeave,
    expandBox,
    isBall,
    endpointsDominateTipZ,
    includeRawTopZ,
    R,
    checkExtraFloor,
    constantFloorMax,
    requireFiniteContactAlongChord,
    support,
  } = ctx

  const nPts = points.length
  const count = closed ? nPts : nPts - 1
  let i = 0
  let nextBatchIdx = 0
  let batchMissedOnLong = false
  const batchStep = endpointsDominateTipZ && !includeRawTopZ ? 4 : 8
  while (i < count) {
    const a = points[i]
    const b = points[i + 1 === nPts ? 0 : i + 1]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lenSq = dx * dx + dy * dy
    if (lenSq <= minimumLengthSq || (lenSq <= maxLevelSkipLengthSq && Math.abs(b.z - a.z) <= tolerance)) {
      if (outBox.arr !== null) outBox.arr.push(b)
      i += 1
      continue
    }

    if (checkExtraFloor === undefined && i >= nextBatchIdx && count - i >= batchStep) {
      const batchEnd = i + batchStep
      let bMinX = a.x
      let bMaxX = bMinX
      let bMinY = a.y
      let bMaxY = bMinY
      let bMinZ = a.z
      let prevP = a
      let maxSegLenSq = 0
      let maxDzSqPerLenSq = 0
      for (let j = i + 1; j <= batchEnd; j += 1) {
        const p = points[j === nPts ? 0 : j]
        if (p.x < bMinX) bMinX = p.x
        if (p.x > bMaxX) bMaxX = p.x
        if (p.y < bMinY) bMinY = p.y
        if (p.y > bMaxY) bMaxY = p.y
        if (p.z < bMinZ) bMinZ = p.z
        const sdx = p.x - prevP.x
        const sdy = p.y - prevP.y
        const slenSq = sdx * sdx + sdy * sdy
        if (slenSq > maxSegLenSq) maxSegLenSq = slenSq
        if (slenSq > 1e-18) {
          const sdz = p.z - prevP.z
          const ratio = (sdz * sdz) / slenSq
          if (ratio > maxDzSqPerLenSq) maxDzSqPerLenSq = ratio
        }
        prevP = p
      }
      const maxHalfL = 0.5 * Math.sqrt(maxSegLenSq)
      const maxAbsM = maxDzSqPerLenSq > 0 ? Math.sqrt(maxDzSqPerLenSq) : 0
      const bMinLimit = bMinZ + tolerance - 1e-7
      let bRawLimit = bMinZ - axialLeave + tolMinusSlack
      const bTolSafe = tolMinusSlack - 1e-5
      if (isBall && endpointsDominateTipZ && !includeRawTopZ && bTolSafe > 1e-5 && maxHalfL > 0 && maxHalfL < R) {
        const bSigma = Math.sqrt(1 + maxAbsM * maxAbsM)
        const bUReq = (bSigma * maxHalfL > bTolSafe
          ? (maxHalfL * maxHalfL + (maxAbsM * maxHalfL + bTolSafe) ** 2) / (2 * bTolSafe)
          : maxHalfL * (bSigma + maxAbsM)) + 1e-6
        if (R > bUReq) bRawLimit += R - bUReq
      }
      const bSupLimit = bMinLimit - axialLeave
      let finBatchOk = !requireFiniteContactAlongChord || fallbackMaxZ <= bMinLimit
      if (!finBatchOk) {
        const c0 = Math.floor((bMinX - originX) * invCellSize)
        const c1 = Math.floor((bMaxX - originX) * invCellSize)
        const r0 = Math.floor((bMinY - originY) * invCellSize)
        const r1 = Math.floor((bMaxY - originY) * invCellSize)
        if (c0 >= 0 && r0 >= 0 && c1 < width && r1 < height) {
          finBatchOk = true
          for (let br = r0 >> 2; br <= (r1 >> 2) && finBatchOk; br += 1) {
            for (let bc = c0 >> 2; bc <= (c1 >> 2); bc += 1) {
              if (!isBlockDiscCoveredTop(ctx, br, bc)) {
                finBatchOk = false
                break
              }
            }
          }
        }
      }
      if (
        constantFloorMax <= bMinLimit
        && finBatchOk
        && !rawBoxCanExceedTop(ctx, bMinX - expandBox, bMinY - expandBox, bMaxX + expandBox, bMaxY + expandBox, bRawLimit)
        && !supportMayExceedTop(support, bMinX, bMinY, bMaxX, bMaxY, bSupLimit)
      ) {
        if (outBox.arr !== null) {
          for (let j = i; j < batchEnd; j += 1) outBox.arr.push(points[j + 1 === nPts ? 0 : j + 1])
        }
        i = batchEnd
        nextBatchIdx = batchEnd
        batchMissedOnLong = false
        continue
      }
      if (maxHalfL > 3 * cs) {
        nextBatchIdx = batchMissedOnLong ? count : i + 24
        batchMissedOnLong = true
      } else {
        nextBatchIdx = batchEnd
      }
    }

    const segIdx = i
    i += 1
    const length = Math.sqrt(lenSq)
    const activeCount = gatherForRootChordTop(ctx, a, b, length, tolerance, fallbackMaxZ)
    if (activeCount < 0) {
      refineGenericRec(a, b, 0, segIdx, minimumLengthSq, maxLevelSkipLengthSq, sampleSpacing, tolerance, requiredZ, points, outBox)
      continue
    }
    if (activeCount === 0) {
      const minEndZ = a.z < b.z ? a.z : b.z
      const rawLimit = minEndZ + tolerance - axialLeave - 1e-7
      if (!supportMayExceedTop(support, a.x, a.y, b.x, b.y, rawLimit)) {
        if (outBox.arr !== null) outBox.arr.push(b)
        continue
      }
    }
    refineActiveRec(ctx, a, b, 0, activeCount, segIdx, minimumLengthSq, maxLevelSkipLengthSq, sampleSpacing, tolerance, tolMinusSlack, requiredZ, points, outBox)
  }

  if (outBox.arr === null) return points
  if (closed) outBox.arr.pop()
  return outBox.arr
}

/**
 * Build a reusable spatial cliff-refinement oracle over `heightMap` (issue #1375).
 *
 * Checking every equal-Z chord longer than one cell would otherwise probe
 * `requiredZ` at `cellSize / 2` along hundreds of thousands of flat floor,
 * pocket, and shallow-cone chords. The oracle caches a `16x16` + `4x4`
 * `Float64Array` height-map max pyramid (plus lazy on-demand Legendre
 * upper-bound planes for ball endmills and cached disc-coverage flags near
 * height-map voids) via `WeakMap<object, HeightMapPyramid>` so chords and
 * 4/8-chord batches whose swept cutter envelope provably cannot rise more than
 * `tolerance` above the chord are skipped without calling `requiredZ`, while
 * chords with surviving active cells inherit that cell list across recursive
 * subdivisions and invoke `requiredZ` only at samples whose upper bound clears
 * `chordZ + tolerance`.
 */
export function buildHeightMapCliffOracle(options: HeightMapCliffOracleOptions): CliffRefineOracle {
  const {
    heightMap: hm,
    tool,
    axialLeave = 0,
    smooth = false,
    includeRawTopZ = false,
    support = null,
    requireFiniteContactAlongChord = false,
    constantFloorMax = Number.NEGATIVE_INFINITY,
    checkExtraFloor,
    endpointsDominateTipZ = false,
  } = options

  const pyr = getHeightMapPyramid(hm)
  const { cellSize } = hm
  const profile = toPyramidCutterProfile(tool)
  const R = cutterOuterRadius(profile)
  const radiusSq = R * R
  const isBall = profile.kind === 'ball'
  const taperedProfile = profile.kind === 'tapered_ball' ? profile : null
  const cotHalf = profile.kind === 'v_bit' ? profile.cotHalfAngle : 0
  const invCotHalf = cotHalf > 0 ? 1 / cotHalf : 0
  const invCotHalfSq = invCotHalf * invCotHalf
  const maxRaise = smooth ? latticeDipBoundForProfile(cellSize, profile) : 0
  const rawTopReach = 2.5 * cellSize
  const rawTopReachSq = rawTopReach * rawTopReach
  const expandBox = Math.max(R, smooth || includeRawTopZ ? rawTopReach : 0)
  const radiusCoversCell = R >= cellSize * Math.SQRT1_2

  const ctx: OracleCtx = {
    hm,
    pyr,
    axialLeave,
    smooth,
    includeRawTopZ,
    support,
    requireFiniteContactAlongChord,
    constantFloorMax,
    checkExtraFloor,
    endpointsDominateTipZ,
    R,
    radiusSq,
    isBall,
    taperedProfile,
    cotHalf,
    invCotHalf,
    invCotHalfSq,
    maxRaise,
    rawTopReach,
    rawTopReachSq,
    expandBox,
    radiusCoversCell,
    blockDiscCovered: requireFiniteContactAlongChord ? (pyr.discCoveredByRadius.get(R) ?? null) : null,
    cellDiscCovered: requireFiniteContactAlongChord ? (pyr.cellCoveredByRadius.get(R) ?? null) : null,
  }

  return {
    refine(points, requiredZ, cs, closed, fallbackMaxZ = Number.POSITIVE_INFINITY) {
      return refineWithOracleTop(ctx, points, requiredZ, cs, closed, fallbackMaxZ)
    },
  }
}

/**
 * Unpadded (`cellPad === 0`) single-point `safeToolTipZAt` accelerated by
 * {@link getCachedHeightBlockPyramid} and {@link safeToolTipZAtWithPyramid}.
 * Produces the exact IEEE-754 value of the full unpadded neighbourhood scan.
 */
export function fastSafeToolTipZAt(
  x: number,
  y: number,
  hm: CliffOracleHeightMap,
  tool: NormalizedTool,
): number {
  const profile = toPyramidCutterProfile(tool)
  const pyramid = getCachedHeightBlockPyramid(hm)
  const chords = getCachedCircularRowChords(cutterOuterRadius(profile), hm.cellSize)
  return safeToolTipZAtWithPyramid(x, y, hm, pyramid, profile, 0, chords)
}

/**
 * Keep a surface-following pass from cutting across a cliff (issues #938, #1375).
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
 * An examined segment is checked against `requiredZ` every half cell (or
 * pruned first through an optional {@link CliffRefineOracle} built over the
 * strategy's height map). Where the straight line runs more than a quarter
 * cell below `requiredZ`, the worst point is lifted onto the surface and both
 * halves are examined again, down to a quarter-cell length. Anything smaller
 * is the height map's own resolution, which places a wall to within a cell, so
 * a smooth surface is left exactly as it was.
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
  oracle?: CliffRefineOracle,
  fallbackMaxZ?: number,
): ToolpathPoint[] {
  if (points.length < 2 || !(cellSize > 0)) return points
  if (oracle) return oracle.refine(points, requiredZ, cellSize, closed, fallbackMaxZ)
  const tolerance = Math.max(1e-6, cellSize / 4)
  const sampleSpacing = cellSize / 2
  const minimumLength = cellSize / 4
  const minimumLengthSq = minimumLength * minimumLength
  // Absorb 1-2 ULP IEEE-754 overshoot on `densify(..., cellSize)` 1-cell
  // segments so Constant Scallop's ~1-cell moves stay O(1) without probing.
  const maxLevelSkipLength = cellSize * (1 + 1e-6)
  const maxLevelSkipLengthSq = maxLevelSkipLength * maxLevelSkipLength
  const outBox: { arr: ToolpathPoint[] | null } = { arr: null }

  const nPts = points.length
  const count = closed ? nPts : nPts - 1
  for (let i = 0; i < count; i += 1) {
    refineGenericRec(
      points[i],
      points[i + 1 === nPts ? 0 : i + 1],
      0,
      i,
      minimumLengthSq,
      maxLevelSkipLengthSq,
      sampleSpacing,
      tolerance,
      requiredZ,
      points,
      outBox,
    )
  }
  if (outBox.arr === null) return points
  // A closed ring came back to its first vertex; keep the ring's own shape.
  if (closed) outBox.arr.pop()
  return outBox.arr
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
