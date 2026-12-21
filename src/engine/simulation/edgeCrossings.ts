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
 * Where the cut really ends between two cells (issue #973).
 *
 * A cell holds one height: what its centre sees. That alone cannot say where
 * between two cell centres a wall stands, so a wall drawn from heights alone
 * zigzags along the cell edges. When the flat replay kernel stamps a move it
 * knows the tool's swept boundary exactly, so it records it: for the line from
 * a cell's centre to its east neighbour's centre and to its south neighbour's,
 * the fraction along that line where the boundary crosses, and the boundary's
 * direction there. The corner pass (`outlineCorners.ts`) places every wall
 * corner from these by dual contouring.
 *
 * Layout: `grid.edgeCrossings`, 4 bytes per cell in the heightfield's cell
 * order — east position, east normal, south position, south normal. A position
 * byte of 0 means no crossing is known (that edge then stays on the cell
 * edge); 1..255 is the fraction (code - 1) / 254 from this cell's centre toward
 * the neighbour's. A normal byte is the boundary normal's angle in the grid's
 * (x, y) plane over a full turn, in 256 steps. The heights themselves are
 * untouched.
 */

import { bowlTrayReach, bowlTraySurfaceOffset, type BowlTrayGeometry } from '../../bowlTrayGeometry'
import { pointRoundoverReach, pointRoundoverSurfaceOffset } from '../../pointRoundoverGeometry'
import { taperedBallReach, taperedBallSurfaceOffset, type TaperedBallProfile } from '../../taperedBallGeometry'
import type { ToolType } from '../../types/project'
import { SHALLOW_SLOPE_CELLS } from './stepThreshold'

export function cutterProfileCode(type: ToolType): number {
  switch (type) {
    case 'ball_endmill': return 1
    case 'v_bit': return 2
    case 'plasma': return 3
    case 'point_roundover': return 4
    case 'tapered_ball_endmill': return 5
    default: return 0
  }
}

/** Bytes per cell in `grid.edgeCrossings`. */
export const EDGE_CROSSING_STRIDE = 4

/** Position byte meaning "no crossing recorded". */
export const EDGE_CROSSING_NONE = 0

/** Byte offsets within a cell's four. */
export const EDGE_CROSSING_EAST = 0
export const EDGE_CROSSING_SOUTH = 2

export function encodeCrossingPosition(fraction: number): number {
  return 1 + Math.round(Math.min(1, Math.max(0, fraction)) * 254)
}

export function decodeCrossingPosition(code: number): number {
  return (code - 1) / 254
}

export function encodeCrossingAngle(normalX: number, normalY: number): number {
  const turn = Math.atan2(normalY, normalX) / (2 * Math.PI)
  return Math.round((turn < 0 ? turn + 1 : turn) * 256) & 255
}

export function decodeCrossingAngle(code: number): number {
  return (code * 2 * Math.PI) / 256
}

/**
 * One move's cutter, as the stamping kernel sees it, for the crossing search:
 * the same profile math as the kernel's own loop. One instance is reused for
 * every move (`set`), so the kernel allocates nothing and its loop variables
 * stay out of any closure.
 */
export class SweptCutter {
  private x0 = 0
  private y0 = 0
  private z0 = 0
  private segDx = 0
  private segDy = 0
  private segDz = 0
  private invSegLengthSq = 0
  private stationary = true
  private stationaryZ = 0
  private reachSq = 0
  private radius = 0
  private radiusSq = 0
  /** 0 flat (endmill, drill), 1 ball, 2 V-bit, 3 plasma, 4 point-cutting roundover, 5 tapered ball nose. */
  private profile = 0
  private bowlTray?: BowlTrayGeometry
  private taperedBall?: TaperedBallProfile
  private vBitInvSlope = 0
  private stockBottomZ = 0
  /** Unit normal of the path, and its angle byte either way, for side exits. */
  private perpX = 0
  private perpY = 0
  private perpCode = 0
  /** Sloped 3D swept-envelope invariants (flat/drill, ball, V-bit, tapered ball with dz != 0). */
  private sloped = false
  private segLength = 0
  private invSegLength = 0
  private slopeM = 0
  private ballSqrt1PlusM2 = 0
  private ballSlopeFactor = 0
  private ballSlopeFactorSq = 0
  private vBitSteep = false
  private vBitSlopeFactor = 0
  private tbSteep = false
  private tbSphereSlopeFactor = 0
  private tbConeSlopeFactor = 0
  /** The boundary normal's angle byte where `exitFraction` last left the tool. */
  exitAngleCode = 0

  set(
    x0: number, y0: number, z0: number, segDx: number, segDy: number, segDz: number,
    invSegLengthSq: number, stationary: boolean, stationaryZ: number,
    reachSq: number, radius: number, profile: number, vBitInvSlope: number, stockBottomZ: number,
    bowlTray?: BowlTrayGeometry,
    taperedBall?: TaperedBallProfile,
  ): void {
    this.x0 = x0
    this.y0 = y0
    this.z0 = z0
    this.segDx = segDx
    this.segDy = segDy
    this.segDz = segDz
    this.invSegLengthSq = invSegLengthSq
    this.stationary = stationary
    this.stationaryZ = stationaryZ
    this.reachSq = reachSq
    this.radius = radius
    this.radiusSq = radius * radius
    this.profile = profile
    this.bowlTray = bowlTray
    this.taperedBall = taperedBall
    this.vBitInvSlope = vBitInvSlope
    this.stockBottomZ = stockBottomZ
    this.sloped = !stationary && (profile <= 2 || (profile === 5 && taperedBall !== undefined)) && bowlTray === undefined && Math.abs(segDz) > 1e-12
    this.segLength = 0
    this.invSegLength = 0
    this.slopeM = 0
    this.ballSqrt1PlusM2 = 0
    this.ballSlopeFactor = 0
    this.ballSlopeFactorSq = 0
    this.vBitSteep = false
    this.vBitSlopeFactor = 0
    this.tbSteep = false
    this.tbSphereSlopeFactor = 0
    this.tbConeSlopeFactor = 0
    if (!stationary) {
      const length = Math.sqrt(segDx * segDx + segDy * segDy)
      this.segLength = length
      this.perpX = -segDy / length
      this.perpY = segDx / length
      this.perpCode = encodeCrossingAngle(this.perpX, this.perpY)
      if (this.sloped) {
        this.invSegLength = 1 / length
        const slopeM = segDz * this.invSegLength
        this.slopeM = slopeM
        if (profile === 1) {
          this.ballSqrt1PlusM2 = Math.sqrt(1 + slopeM * slopeM)
          this.ballSlopeFactor = slopeM / this.ballSqrt1PlusM2
          this.ballSlopeFactorSq = this.ballSlopeFactor * this.ballSlopeFactor
        } else if (profile === 2) {
          this.vBitSteep = Math.abs(slopeM) >= vBitInvSlope
          if (!this.vBitSteep) {
            this.vBitSlopeFactor = slopeM / Math.sqrt(vBitInvSlope * vBitInvSlope - slopeM * slopeM)
          }
        } else if (profile === 5 && taperedBall) {
          const cotB = taperedBall.cotBeta
          this.tbSteep = Math.abs(slopeM) >= cotB
          this.tbSphereSlopeFactor = slopeM / Math.sqrt(1 + slopeM * slopeM)
          if (!this.tbSteep) {
            this.tbConeSlopeFactor = slopeM / Math.sqrt(cotB * cotB - slopeM * slopeM)
          }
        }
      }
    }
  }

  /** Where along the path the point is nearest, 0..1. */
  private along(x: number, y: number): number {
    if (this.stationary) return 0
    const t = ((x - this.x0) * this.segDx + (y - this.y0) * this.segDy) * this.invSegLengthSq
    return t < 0 ? 0 : t > 1 ? 1 : t
  }

  private slopedTaperedBallAtUC(u: number, c: number): { cutZ: number; tStar: number } {
    const tb = this.taperedBall!
    const cSq = c * c
    const rSec = Math.sqrt(Math.max(0, this.radiusSq - cSq))
    let tLo = (u - rSec) * this.invSegLength
    if (tLo < 0) tLo = 0
    else if (tLo > 1) tLo = 1
    let tHi = (u + rSec) * this.invSegLength
    if (tHi < tLo) tHi = tLo
    else if (tHi > 1) tHi = 1
    const tShank = this.segDz > 0 ? tLo : tHi
    const shankCutZ = this.z0 + this.segDz * tShank + tb.cuttingLength
    let bestZ = shankCutZ
    let bestT = tShank
    const fluteTopSq = tb.fluteTopRadius * tb.fluteTopRadius
    if (cSq <= fluteTopSq) {
      const rFluteSec = Math.sqrt(fluteTopSq - cSq)
      const rawLo = (u - rFluteSec) * this.invSegLength
      const rawHi = (u + rFluteSec) * this.invSegLength
      if (rawHi >= 0 && rawLo <= 1) {
        const fLo = rawLo < 0 ? 0 : rawLo
        const fHi = rawHi > 1 ? 1 : rawHi
        let fStar: number
        if (this.tbSteep) {
          fStar = this.segDz > 0 ? fLo : fHi
        } else {
          const cotSq = tb.cotBeta * tb.cotBeta
          let sStar: number
          if (cSq * cotSq <= tb.tanRadius * tb.tanRadius * (cotSq - this.slopeM * this.slopeM)) {
            sStar = this.tbSphereSlopeFactor * Math.sqrt(Math.max(0, tb.tipRadius * tb.tipRadius - cSq))
          } else {
            sStar = this.tbConeSlopeFactor * Math.abs(c)
          }
          if (sStar < -rFluteSec) sStar = -rFluteSec
          else if (sStar > rFluteSec) sStar = rFluteSec
          const rawT = (u - sStar) * this.invSegLength
          fStar = rawT < fLo ? fLo : rawT > fHi ? fHi : rawT
        }
        const duFlute = u - this.segLength * fStar
        const fluteDistSq = Math.min(fluteTopSq, duFlute * duFlute + cSq)
        const fluteOffset = fluteDistSq <= tb.tanRadius * tb.tanRadius
          ? tb.tipRadius - Math.sqrt(Math.max(0, tb.tipRadius * tb.tipRadius - fluteDistSq))
          : Math.min(tb.cuttingLength, tb.apexOffset + Math.sqrt(fluteDistSq) * tb.cotBeta)
        const fluteCutZ = this.z0 + this.segDz * fStar + fluteOffset
        if (fluteCutZ <= shankCutZ) {
          bestZ = fluteCutZ
          bestT = fStar
        }
      }
    }
    return { cutZ: bestZ, tStar: bestT }
  }

  /**
   * Exact 3D swept-envelope minimizer `tStar ∈ [0, 1]` on sloped moves, or
   * `along(x, y)` on horizontal/stationary/plasma/profiled moves.
   */
  private sweptAlong(x: number, y: number): number {
    if (!this.sloped) return this.along(x, y)
    const relX = x - this.x0
    const relY = y - this.y0
    const u = (relX * this.segDx + relY * this.segDy) * this.invSegLength
    const crossPerp = (relX * this.segDy - relY * this.segDx) * this.invSegLength
    const dPerp = Math.abs(crossPerp)
    const rSec = Math.sqrt(Math.max(0, this.radiusSq - crossPerp * crossPerp))
    let tLo = (u - rSec) * this.invSegLength
    if (tLo < 0) tLo = 0
    else if (tLo > 1) tLo = 1
    let tHi = (u + rSec) * this.invSegLength
    if (tHi < tLo) tHi = tLo
    else if (tHi > 1) tHi = 1
    if (this.profile === 1) {
      const tStar = (u - this.ballSlopeFactor * rSec) * this.invSegLength
      return tStar < tLo ? tLo : tStar > tHi ? tHi : tStar
    }
    if (this.profile === 2) {
      if (this.vBitSteep) return this.segDz > 0 ? tLo : tHi
      let sStar = this.vBitSlopeFactor * dPerp
      if (sStar < -rSec) sStar = -rSec
      else if (sStar > rSec) sStar = rSec
      const tStar = (u - sStar) * this.invSegLength
      return tStar < tLo ? tLo : tStar > tHi ? tHi : tStar
    }
    if (this.profile === 5 && this.taperedBall) {
      return this.slopedTaperedBallAtUC(u, crossPerp).tStar
    }
    return this.segDz > 0 ? tLo : tHi
  }

  /** Sloped 3D swept-envelope cut height in orthonormal move coordinates (u, c). */
  private slopedCutAtUC(u: number, c: number): number {
    const cSq = c * c
    let distSq: number
    if (u < 0) distSq = u * u + cSq
    else if (u > this.segLength) {
      const du = u - this.segLength
      distSq = du * du + cSq
    } else {
      distSq = cSq
    }
    if (distSq > this.reachSq) return Infinity
    const rSecSq = this.radiusSq - cSq
    if (this.profile === 1) {
      const uEnd = u - this.segLength
      const atStart = this.segDz > 0
        ? (u <= 0 || u * u <= this.ballSlopeFactorSq * rSecSq)
        : (u <= 0 && (rSecSq <= 0 || u * u >= this.ballSlopeFactorSq * rSecSq))
      if (atStart) {
        const dSq = Math.min(this.radiusSq, u * u + cSq)
        return this.z0 + this.radius - Math.sqrt(this.radiusSq - dSq)
      }
      const atEnd = this.segDz > 0
        ? (uEnd >= 0 && (rSecSq <= 0 || uEnd * uEnd >= this.ballSlopeFactorSq * rSecSq))
        : (uEnd >= 0 || uEnd * uEnd <= this.ballSlopeFactorSq * rSecSq)
      if (atEnd) {
        const dSq = Math.min(this.radiusSq, uEnd * uEnd + cSq)
        return this.z0 + this.segDz + this.radius - Math.sqrt(this.radiusSq - dSq)
      }
      const rSec = rSecSq > 0 ? Math.sqrt(rSecSq) : 0
      return this.z0 + this.slopeM * u + this.radius - rSec * this.ballSqrt1PlusM2
    }
    const rSec = rSecSq > 0 ? Math.sqrt(rSecSq) : 0
    if (this.profile === 2) {
      let tLo = (u - rSec) * this.invSegLength
      if (tLo < 0) tLo = 0
      else if (tLo > 1) tLo = 1
      let tHi = (u + rSec) * this.invSegLength
      if (tHi < tLo) tHi = tLo
      else if (tHi > 1) tHi = 1
      let tStar: number
      if (this.vBitSteep) {
        tStar = this.segDz > 0 ? tLo : tHi
      } else {
        let sStar = this.vBitSlopeFactor * Math.abs(c)
        if (sStar < -rSec) sStar = -rSec
        else if (sStar > rSec) sStar = rSec
        const rawT = (u - sStar) * this.invSegLength
        tStar = rawT < tLo ? tLo : rawT > tHi ? tHi : rawT
      }
      const du = u - this.segLength * tStar
      const sweptDistSq = Math.min(this.radiusSq, du * du + cSq)
      return this.z0 + this.segDz * tStar + Math.sqrt(sweptDistSq) * this.vBitInvSlope
    }
    if (this.profile === 5 && this.taperedBall) {
      return this.slopedTaperedBallAtUC(u, c).cutZ
    }
    let tStar = (this.segDz > 0 ? u - rSec : u + rSec) * this.invSegLength
    if (tStar < 0) tStar = 0
    else if (tStar > 1) tStar = 1
    return this.z0 + this.segDz * tStar
  }

  /** The tool's unclamped cut height at a point, or +Infinity outside its reach. */
  cutAt(x: number, y: number): number {
    if (this.sloped) {
      const relX = x - this.x0
      const relY = y - this.y0
      const u = (relX * this.segDx + relY * this.segDy) * this.invSegLength
      const c = (relX * this.segDy - relY * this.segDx) * this.invSegLength
      return this.slopedCutAtUC(u, c)
    }
    const t = this.along(x, y)
    const dx = x - (this.x0 + this.segDx * t)
    const dy = y - (this.y0 + this.segDy * t)
    const distanceSq = dx * dx + dy * dy
    if (distanceSq > this.reachSq) return Infinity
    const centerZ = this.profile === 3 ? this.stockBottomZ : this.stationary ? this.stationaryZ : this.z0 + this.segDz * t
    if (this.bowlTray) return centerZ + bowlTraySurfaceOffset(this.bowlTray, Math.sqrt(distanceSq))
    if (this.profile === 1) return centerZ + this.radius - Math.sqrt(this.radiusSq - Math.min(this.radiusSq, distanceSq))
    if (this.profile === 2) return centerZ + Math.sqrt(distanceSq) * this.vBitInvSlope
    if (this.profile === 4) return centerZ + pointRoundoverSurfaceOffset(this.radius, Math.sqrt(distanceSq))
    if (this.profile === 5 && this.taperedBall) return centerZ + taperedBallSurfaceOffset(this.taperedBall, Math.sqrt(distanceSq))
    return centerZ
  }

  /**
   * How far along the line from (ax, ay) to (nx, ny) the tool's surface first
   * rises above `level`, as a fraction 0..1. The start must be at or below it.
   * Horizontal, stationary, plasma, and profiled moves solve the 2D capsule in
   * closed form; sloped 3D moves bisect the convex swept sublevel set in
   * linearized move coordinates and derive the outward normal analytically via
   * disk-envelope tangency.
   */
  exitFraction(ax: number, ay: number, nx: number, ny: number, level: number): number {
    if (this.sloped) {
      // When `level` sits above the entire swept cutter surface, the sublevel
      // set is the full 2D capsule, so the closed-form capsule solver is exact.
      const maxTipZ = this.segDz > 0 ? this.z0 + this.segDz : this.z0
      const maxSurfaceZ = this.profile === 1
        ? maxTipZ + this.radius
        : this.profile === 2
          ? maxTipZ + this.radius * this.vBitInvSlope
          : this.profile === 5 && this.taperedBall
            ? maxTipZ + taperedBallSurfaceOffset(this.taperedBall, this.radius)
            : maxTipZ
      if (level < maxSurfaceZ + 1e-6) {
        const dx = nx - ax
        const dy = ny - ay
        const relAx = ax - this.x0
        const relAy = ay - this.y0
        const u0 = (relAx * this.segDx + relAy * this.segDy) * this.invSegLength
        const du = (dx * this.segDx + dy * this.segDy) * this.invSegLength
        const c0 = (relAx * this.segDy - relAy * this.segDx) * this.invSegLength
        const dc = (dx * this.segDy - dy * this.segDx) * this.invSegLength
        let lo = 0
        let hi = 1
        let fraction: number
        let hiOutside = false
        const endCut = this.slopedCutAtUC(u0 + du, c0 + dc)
        if (this.slopedCutAtUC(u0, c0) > level) {
          lo = 0
          hi = 0
          fraction = 0
        } else if (endCut <= level) {
          lo = 1
          hi = 1
          fraction = 1
        } else {
          hiOutside = endCut === Infinity
          // 10 iterations place the crossing within 0.5/1024 (< 1/8 of one byte step).
          for (let iter = 0; iter < 10; iter += 1) {
            const mid = 0.5 * (lo + hi)
            const cutMid = this.slopedCutAtUC(u0 + du * mid, c0 + dc * mid)
            if (cutMid <= level) lo = mid
            else {
              hi = mid
              hiOutside = cutMid === Infinity
            }
          }
          fraction = 0.5 * (lo + hi)
        }
        const cx = ax + dx * fraction
        const cy = ay + dy * fraction
        const tRef = hi > lo && hiOutside ? this.along(cx, cy) : this.sweptAlong(cx, cy)
        let normalX = cx - (this.x0 + this.segDx * tRef)
        let normalY = cy - (this.y0 + this.segDy * tRef)
        if (Math.abs(normalX) <= 1e-12 && Math.abs(normalY) <= 1e-12) {
          normalX = this.segDz * this.segDx
          normalY = this.segDz * this.segDy
          if (Math.abs(normalX) <= 1e-12 && Math.abs(normalY) <= 1e-12) {
            normalX = dx
            normalY = dy
          }
        }
        this.exitAngleCode = encodeCrossingAngle(normalX, normalY)
        return fraction
      }
    }
    const t = this.along(ax, ay)
    const centerZ = this.profile === 3 ? this.stockBottomZ : this.stationary ? this.stationaryZ : this.z0 + this.segDz * t
    const rise = level - centerZ
    let reach = Math.sqrt(this.reachSq)
    if (this.bowlTray) {
      reach = bowlTrayReach(this.bowlTray, rise)
    } else if (this.profile === 1 && rise < this.radius) {
      const below = this.radius - Math.max(0, rise)
      reach = Math.sqrt(Math.max(0, this.radiusSq - below * below))
    } else if (this.profile === 4) {
      reach = pointRoundoverReach(this.radius, rise)
    } else if (this.profile === 2 && this.vBitInvSlope > 0) {
      reach = Math.min(reach, Math.max(0, rise) / this.vBitInvSlope)
    } else if (this.profile === 5 && this.taperedBall) {
      reach = Math.min(reach, taperedBallReach(this.taperedBall, rise))
    }
    const dx = nx - ax
    const dy = ny - ay
    const reachSq = reach * reach
    // Most crossings leave through the side of the path, not round an end:
    // then the exit is one division and the normal the path's own.
    let s0 = 0
    let s1 = 0
    let u0 = 0
    let u1 = 0
    if (!this.stationary) {
      s0 = (ax - this.x0) * this.perpX + (ay - this.y0) * this.perpY
      s1 = dx * this.perpX + dy * this.perpY
      u0 = ((ax - this.x0) * this.segDx + (ay - this.y0) * this.segDy) * this.invSegLengthSq
      u1 = (dx * this.segDx + dy * this.segDy) * this.invSegLengthSq
      if (s1 !== 0 && s0 >= -reach && s0 <= reach && u0 >= 0 && u0 <= 1) {
        const side = ((s1 > 0 ? reach : -reach) - s0) / s1
        const u = u0 + u1 * side
        if (u >= 0 && u <= 1) {
          this.exitAngleCode = s1 > 0 ? this.perpCode : (this.perpCode + 128) & 255
          return side < 0 ? 0 : side > 1 ? 1 : side
        }
      }
    }
    // Intervals of the line inside each piece, chained from the start.
    let slabLow = 1
    let slabHigh = -1
    if (!this.stationary) {
      // |s0 + s1 t| <= reach across the path, 0 <= u0 + u1 t <= 1 along it.
      slabLow = -Infinity
      slabHigh = Infinity
      if (s1 === 0) {
        if (s0 < -reach || s0 > reach) slabHigh = -Infinity
      } else {
        const ta = (-reach - s0) / s1
        const tb = (reach - s0) / s1
        slabLow = ta < tb ? ta : tb
        slabHigh = ta < tb ? tb : ta
      }
      if (u1 === 0) {
        if (u0 < 0 || u0 > 1) slabHigh = -Infinity
      } else {
        const ta = -u0 / u1
        const tb = (1 - u0) / u1
        slabLow = Math.max(slabLow, ta < tb ? ta : tb)
        slabHigh = Math.min(slabHigh, ta < tb ? tb : ta)
      }
    }
    // Disc at each end of the path: |a + t d - p|^2 <= reach^2.
    const lineSq = dx * dx + dy * dy
    let fx = ax - this.x0
    let fy = ay - this.y0
    let half = (fx * dx + fy * dy) / lineSq
    let disc = half * half - (fx * fx + fy * fy - reachSq) / lineSq
    const startLow = disc < 0 ? 1 : -half - Math.sqrt(disc)
    const startHigh = disc < 0 ? -1 : -half + Math.sqrt(disc)
    let endLow = 1
    let endHigh = -1
    if (!this.stationary) {
      fx = ax - (this.x0 + this.segDx)
      fy = ay - (this.y0 + this.segDy)
      half = (fx * dx + fy * dy) / lineSq
      disc = half * half - (fx * fx + fy * fy - reachSq) / lineSq
      if (disc >= 0) {
        endLow = -half - Math.sqrt(disc)
        endHigh = -half + Math.sqrt(disc)
      }
    }
    let end = 0
    for (let pass = 0; pass < 3; pass += 1) {
      if (slabLow <= end + 1e-12 && slabHigh > end) end = slabHigh
      if (startLow <= end + 1e-12 && startHigh > end) end = startHigh
      if (endLow <= end + 1e-12 && endHigh > end) end = endHigh
    }
    const fraction = end < 0 ? 0 : end > 1 ? 1 : end
    const px = ax + dx * fraction
    const py = ay + dy * fraction
    const nearest = this.along(px, py)
    const normalX = px - (this.x0 + this.segDx * nearest)
    const normalY = py - (this.y0 + this.segDy * nearest)
    this.exitAngleCode = normalX === 0 && normalY === 0 ? encodeCrossingAngle(dx, dy) : encodeCrossingAngle(normalX, normalY)
    return fraction
  }

  /** The nearest point of the tool's path. */
  axisX(x: number, y: number): number {
    return this.x0 + this.segDx * this.along(x, y)
  }

  axisY(x: number, y: number): number {
    return this.y0 + this.segDy * this.along(x, y)
  }
}

/**
 * Record where this move's boundary crosses the lines from cell `(col, row)`
 * toward the neighbours that lie outward from the tool. Called by the kernel
 * only for cells this move cut to their current height (`heightA`), near the
 * edge of its reach or where it bottoms out. `lowered` says the move lowered
 * the cell: a crossing it finds replaces the old one; otherwise the move only
 * matched an earlier cut at the same depth, and the crossing that reaches
 * further toward the neighbour wins (the union of the two cuts).
 *
 * Only edges the shared step test could call a wall are searched — one side on
 * the stock bottom, or a rise steeper than `SHALLOW_SLOPE_CELLS` — the same
 * cheap test `edgeMayBeStep` makes on the GPU. Returns the cells it wrote, as
 * a bit per neighbour (1 horizontal, 2 vertical), or 0.
 */
export function stampEdgeCrossings(
  crossings: Uint8Array,
  topZ: Float32Array,
  cols: number,
  rows: number,
  originX: number,
  originY: number,
  cellSize: number,
  stockBottomZ: number,
  cutter: SweptCutter,
  col: number,
  row: number,
  heightA: number,
  lowered: boolean,
  outwardX: number,
  outwardY: number,
): number {
  let written = 0
  const ax = originX + (col + 0.5) * cellSize
  const ay = originY + (row + 0.5) * cellSize
  for (let axis = 0; axis < 2; axis += 1) {
    const outward = axis === 0 ? outwardX : outwardY
    if (outward === 0) continue
    const step = outward > 0 ? 1 : -1
    const nCol = axis === 0 ? col + step : col
    const nRow = axis === 0 ? row : row + step
    if (nCol < 0 || nCol >= cols || nRow < 0 || nRow >= rows) continue
    const heightNow = topZ[nRow * cols + nCol]
    if (heightNow <= heightA + 1e-9) continue
    // The neighbour can only end lower than it is now, so a rise too small to
    // be a step now never will be: decided without evaluating the cutter.
    const throughA = heightA <= stockBottomZ + 1e-6
    if (!throughA && heightNow - heightA <= SHALLOW_SLOPE_CELLS * cellSize) continue
    const nx = axis === 0 ? ax + step * cellSize : ax
    const ny = axis === 0 ? ay : ay + step * cellSize
    const cutN = cutter.cutAt(nx, ny)
    const stampedN = cutN > stockBottomZ ? cutN : stockBottomZ
    const heightN = stampedN < heightNow ? stampedN : heightNow
    if (heightN <= heightA + 1e-9) continue
    if (!throughA && heightN - heightA <= SHALLOW_SLOPE_CELLS * cellSize) continue

    // The tool's surface rises through this level exactly once on the way
    // out; for a flat cutter that is its rim. Beside a through cut the hole
    // ends where the surface leaves the stock bottom, however thin the skin
    // past it; between two floors, halfway up the rise.
    const level = throughA ? stockBottomZ + 1e-6 : (heightA + heightN) / 2

    // The edge is stored on its low-index cell, measured from that cell's centre.
    const ownerCol = step > 0 ? col : nCol
    const ownerRow = step > 0 ? row : nRow
    const offset = (ownerRow * cols + ownerCol) * EDGE_CROSSING_STRIDE + (axis === 0 ? EDGE_CROSSING_EAST : EDGE_CROSSING_SOUTH)
    if (!lowered) {
      // A pass matching an earlier one's depth matters only if it reaches
      // past the crossing already there; most overlapping passes do not, and
      // one probe a code step further out says so.
      const existing = crossings[offset]
      if (existing !== EDGE_CROSSING_NONE) {
        const existingFromA = step > 0 ? decodeCrossingPosition(existing) : 1 - decodeCrossingPosition(existing)
        const probe = existingFromA + 1 / 254
        if (probe >= 1 || cutter.cutAt(ax + (nx - ax) * probe, ay + (ny - ay) * probe) > level) continue
      }
    }
    const fraction = cutter.exitFraction(ax, ay, nx, ny, level)
    const fromOwner = step > 0 ? fraction : 1 - fraction
    if (!lowered) {
      // A pass matching an earlier one's depth wins only if it reaches further.
      const existing = crossings[offset]
      if (existing !== EDGE_CROSSING_NONE) {
        const existingFromA = step > 0 ? decodeCrossingPosition(existing) : 1 - decodeCrossingPosition(existing)
        if (existingFromA >= fraction) continue
      }
    }
    crossings[offset] = encodeCrossingPosition(fromOwner)
    crossings[offset + 1] = cutter.exitAngleCode
    written |= axis === 0 ? 1 : 2
  }
  return written
}

/** Neighbour direction bits in an outline mask: east, west, south, north. */
const OUTLINE_EAST = 1
const OUTLINE_WEST = 2
const OUTLINE_SOUTH = 4
const OUTLINE_NORTH = 8

/**
 * Which neighbours of each cell rise from it by what the shared step test could
 * call a wall: the cheap test `edgeMayBeStep` makes on the GPU — one side on
 * the stock bottom, or a rise steeper than `SHALLOW_SLOPE_CELLS`. One bit per
 * neighbour (east, west, south, north); 0 for a cell on no outline.
 */
export function outlineMasks(topZ: Float32Array, cols: number, rows: number, cellSize: number, stockBottomZ: number): Uint8Array {
  const masks = new Uint8Array(cols * rows)
  const rise = SHALLOW_SLOPE_CELLS * cellSize
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const index = row * cols + col
      const height = topZ[index]
      const through = height <= stockBottomZ + 1e-6
      let mask = 0
      if (col + 1 < cols) {
        const next = topZ[index + 1]
        if (next > height + 1e-9 && (through || next - height > rise)) mask |= OUTLINE_EAST
      }
      if (col > 0) {
        const next = topZ[index - 1]
        if (next > height + 1e-9 && (through || next - height > rise)) mask |= OUTLINE_WEST
      }
      if (row + 1 < rows) {
        const next = topZ[index + cols]
        if (next > height + 1e-9 && (through || next - height > rise)) mask |= OUTLINE_SOUTH
      }
      if (row > 0) {
        const next = topZ[index - cols]
        if (next > height + 1e-9 && (through || next - height > rise)) mask |= OUTLINE_NORTH
      }
      masks[index] = mask
    }
  }
  return masks
}

/**
 * After a replay, the crossings of one outline cell `(col, row)` from one move
 * that cut it to its final height `heightA`: for each rising neighbour in
 * `mask`, where this move's boundary crosses toward it, kept only if it
 * reaches further than the crossing already there (the union of every pass
 * that reached this depth). Same placement as `stampEdgeCrossings`, judged
 * against the final heights instead of the heights mid-replay, so no search is
 * spent on a neighbour a later move cuts anyway.
 */
export function refineEdgeCrossings(
  crossings: Uint8Array,
  topZ: Float32Array,
  cols: number,
  originX: number,
  originY: number,
  cellSize: number,
  stockBottomZ: number,
  cutter: SweptCutter,
  col: number,
  row: number,
  heightA: number,
  mask: number,
): void {
  const ax = originX + (col + 0.5) * cellSize
  const ay = originY + (row + 0.5) * cellSize
  const throughA = heightA <= stockBottomZ + 1e-6
  for (let bit = OUTLINE_EAST; bit <= OUTLINE_NORTH; bit <<= 1) {
    if ((mask & bit) === 0) continue
    const horizontal = bit === OUTLINE_EAST || bit === OUTLINE_WEST
    const step = bit === OUTLINE_EAST || bit === OUTLINE_SOUTH ? 1 : -1
    const nCol = horizontal ? col + step : col
    const nRow = horizontal ? row : row + step
    const heightN = topZ[nRow * cols + nCol]
    const level = throughA ? stockBottomZ + 1e-6 : (heightA + heightN) / 2
    const nx = horizontal ? ax + step * cellSize : ax
    const ny = horizontal ? ay : ay + step * cellSize
    const ownerCol = step > 0 ? col : nCol
    const ownerRow = step > 0 ? row : nRow
    const offset = (ownerRow * cols + ownerCol) * EDGE_CROSSING_STRIDE + (horizontal ? EDGE_CROSSING_EAST : EDGE_CROSSING_SOUTH)
    const existing = crossings[offset]
    if (existing !== EDGE_CROSSING_NONE) {
      // Only a move reaching past the crossing already there can change it;
      // one probe a code step further out says whether this one does.
      const existingFromA = step > 0 ? decodeCrossingPosition(existing) : 1 - decodeCrossingPosition(existing)
      const probe = existingFromA + 1 / 254
      if (probe >= 1 || cutter.cutAt(ax + (nx - ax) * probe, ay + (ny - ay) * probe) > level) continue
    }
    const fraction = cutter.exitFraction(ax, ay, nx, ny, level)
    crossings[offset] = encodeCrossingPosition(step > 0 ? fraction : 1 - fraction)
    crossings[offset + 1] = cutter.exitAngleCode
  }
}
