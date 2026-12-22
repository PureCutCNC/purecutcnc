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

import { invalidCutterProfileField } from './pointRoundoverGeometry'
import type { Tool } from './types/project'

/** Default dead-tip contact angle threshold (degrees) where SFM approaches zero. */
export const DEFAULT_DEAD_TIP_ANGLE_DEG = 12

/** Dead-tip threshold angle for ball / tapered-ball cutters. */
export function toolDeadTipAngleDeg(tool?: { type?: string }): number {
  void tool
  return DEFAULT_DEAD_TIP_ANGLE_DEG
}

export interface TaperedBallProfile {
  readonly outerRadius: number   // R_shank = diameter / 2
  readonly tipRadius: number     // 0 < r_tip < outerRadius (e.g. 1/32" = 0.03125" for a 1/16" tip bit)
  readonly taperAngle: number    // degrees (0 < beta < 90), side half-angle from vertical
  readonly cuttingLength: number // L >= tanHeight (reuses Tool.cuttingLength)
  readonly tanRadius: number     // d_tan = r_tip * cos(beta)
  readonly tanHeight: number     // h_tan = r_tip * (1 - sin(beta))
  readonly cotBeta: number       // k = cot(beta)
  readonly apexOffset: number    // z_apex = r_tip * (1 - csc(beta)) < 0
  readonly fluteTopRadius: number
}

interface TaperedBallProfileFields {
  type?: unknown
  diameter?: unknown
  cornerRadius?: unknown
  tipRadius?: unknown
  taperAngle?: unknown
  cuttingLength?: unknown
}

function positiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Validate tapered-ball fields on a tool record at editor and file boundaries. */
export function invalidTaperedBallField(tool: Partial<Tool> | TaperedBallProfileFields): string | null {
  if (tool.type !== 'tapered_ball_endmill') {
    if (tool.tipRadius !== undefined) return 'tipRadius'
    return tool.taperAngle !== undefined ? 'taperAngle' : null
  }
  if (!positiveFinite(tool.diameter)) return 'diameter'
  if (tool.cornerRadius !== undefined) return 'cornerRadius'
  if (!positiveFinite(tool.tipRadius) || tool.tipRadius >= tool.diameter / 2) return 'tipRadius'
  if (!positiveFinite(tool.taperAngle) || tool.taperAngle >= 90) return 'taperAngle'
  const betaRad = (tool.taperAngle * Math.PI) / 180
  const tanHeight = tool.tipRadius * (1 - Math.sin(betaRad))
  if (!positiveFinite(tool.cuttingLength) || tool.cuttingLength < tanHeight) return 'cuttingLength'
  return null
}

/** Combined cutter-profile validation across bowl/tray, point roundover, and tapered ball tools. */
export function invalidToolCutterProfileField(tool: TaperedBallProfileFields): string | null {
  if (tool.type === 'tapered_ball_endmill') {
    return invalidTaperedBallField(tool)
  }
  return invalidTaperedBallField(tool) ?? invalidCutterProfileField(tool)
}

export function taperedBallGeometry(
  tool: Pick<Tool, 'diameter' | 'tipRadius' | 'taperAngle' | 'cuttingLength'> & { type?: Tool['type'] },
): TaperedBallProfile | null {
  if (tool.type !== undefined && tool.type !== 'tapered_ball_endmill') return null
  if (!positiveFinite(tool.diameter)) return null
  const outerRadius = tool.diameter / 2
  if (!positiveFinite(tool.tipRadius) || tool.tipRadius >= outerRadius) return null
  if (!positiveFinite(tool.taperAngle) || tool.taperAngle >= 90) return null

  const betaRad = (tool.taperAngle * Math.PI) / 180
  const sinB = Math.sin(betaRad)
  const cosB = Math.cos(betaRad)
  const tanB = Math.tan(betaRad)
  const cotBeta = cosB / sinB
  const tanRadius = tool.tipRadius * cosB
  const tanHeight = tool.tipRadius * (1 - sinB)
  if (!positiveFinite(tool.cuttingLength) || tool.cuttingLength < tanHeight) return null

  const apexOffset = tool.tipRadius * (1 - 1 / sinB)
  const fluteTopRadius = Math.min(outerRadius, tanRadius + Math.max(0, tool.cuttingLength - tanHeight) * tanB)

  return {
    outerRadius,
    tipRadius: tool.tipRadius,
    taperAngle: tool.taperAngle,
    cuttingLength: tool.cuttingLength,
    tanRadius,
    tanHeight,
    cotBeta,
    apexOffset,
    fluteTopRadius,
  }
}

/** Height of the cutting surface above the programmed tip at radial distance d in [0, outerRadius]. */
export function taperedBallSurfaceOffset(profile: TaperedBallProfile, radialDistance: number): number {
  const d = Math.min(profile.outerRadius, Math.max(0, radialDistance))
  if (d <= profile.tanRadius) {
    return profile.tipRadius - Math.sqrt(Math.max(0, profile.tipRadius * profile.tipRadius - d * d))
  }
  return Math.min(profile.cuttingLength, profile.apexOffset + profile.cotBeta * d)
}

/** Radial surface slope dz/dd (>= 0) at radial distance d from the cutter axis. */
export function taperedBallSlope(profile: TaperedBallProfile, radialDistance: number): number {
  const d = Math.min(profile.outerRadius, Math.max(0, radialDistance))
  if (d <= 0) return 0
  if (d <= profile.tanRadius) {
    return d / Math.sqrt(Math.max(1e-18, profile.tipRadius * profile.tipRadius - d * d))
  }
  if (d <= profile.fluteTopRadius) {
    return profile.cotBeta
  }
  return 0
}

/** Cutter radial reach at height h above the programmed tip. */
export function taperedBallReach(profile: TaperedBallProfile, heightAboveTip: number): number {
  if (heightAboveTip <= 0) return 0
  if (heightAboveTip <= profile.tanHeight) {
    return Math.sqrt(Math.max(0, heightAboveTip * (2 * profile.tipRadius - heightAboveTip)))
  }
  if (heightAboveTip <= profile.cuttingLength) {
    return Math.min(profile.outerRadius, profile.tanRadius + (heightAboveTip - profile.tanHeight) / profile.cotBeta)
  }
  return profile.outerRadius
}

/** Tip radius used for scallop, curvature, and rest-overlap calculations. */
export function effectiveToolTipRadius(tool: {
  radius: number
  taperedBall?: TaperedBallProfile | null
  tipRadius?: number
  type?: string
}): number {
  if (tool.taperedBall) return tool.taperedBall.tipRadius
  if (tool.type === 'tapered_ball_endmill' && positiveFinite(tool.tipRadius)) return tool.tipRadius
  return tool.radius
}

/** Half-section polyline from the axis tip up to the top of the cutting edge. */
export function taperedBallSection(profile: TaperedBallProfile): Array<{ radius: number; height: number }> {
  const section: Array<{ radius: number; height: number }> = [{ radius: 0, height: 0 }]
  const maxTheta = Math.PI / 2 - (profile.taperAngle * Math.PI) / 180
  const steps = 12
  for (let i = 1; i <= steps; i += 1) {
    const theta = (maxTheta * i) / steps
    const radius = profile.tipRadius * Math.sin(theta)
    const height = profile.tipRadius * (1 - Math.cos(theta))
    section.push({ radius, height })
  }
  if (profile.cuttingLength > profile.tanHeight + 1e-9) {
    section.push({ radius: profile.fluteTopRadius, height: profile.cuttingLength })
  }
  if (profile.fluteTopRadius < profile.outerRadius - 1e-9) {
    section.push({ radius: profile.outerRadius, height: profile.cuttingLength })
  }
  return section
}
