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

import { invalidBowlTrayField } from './bowlTrayGeometry'

interface CutterProfileFields {
  type?: unknown
  diameter?: unknown
  cornerRadius?: unknown
  cuttingLength?: unknown
}

/** Check the supported profile dimensions at the tool editor and file boundaries. */
export function invalidCutterProfileField(tool: CutterProfileFields): 'diameter' | 'cornerRadius' | 'cuttingLength' | null {
  if (tool.type !== 'point_roundover') return invalidBowlTrayField(tool)
  const { diameter, cornerRadius, cuttingLength } = tool
  if (typeof diameter !== 'number' || !Number.isFinite(diameter) || diameter <= 0) return 'diameter'
  if (cornerRadius !== undefined) return 'cornerRadius'
  if (typeof cuttingLength !== 'number' || !Number.isFinite(cuttingLength) || cuttingLength < diameter / 2) return 'cuttingLength'
  return null
}

/** Lower cutting surface above the on-axis tip, within the cutting diameter. */
export function pointRoundoverSurfaceOffset(radius: number, distance: number): number {
  const r = Math.min(radius, Math.max(0, distance))
  return Math.sqrt(r * (2 * radius - r))
}

/** Cutting radius at a specified height above the tip. */
export function pointRoundoverReach(radius: number, height: number): number {
  if (height >= radius) return radius
  if (height <= 0) return 0
  // The rationalized form preserves a small reach near the point.
  return height * height / (radius + Math.sqrt((radius - height) * (radius + height)))
}

/** One side of the section from the tip to the top of the cutting edge. */
export function pointRoundoverSection(radius: number, cuttingLength: number): Array<{ radius: number; height: number }> {
  const section = [{ radius: 0, height: 0 }]
  for (let i = 1; i <= 16; i += 1) {
    const radialDistance = radius * (1 - Math.cos(i * Math.PI / 32))
    section.push({ radius: radialDistance, height: pointRoundoverSurfaceOffset(radius, radialDistance) })
  }
  section.push({ radius, height: cuttingLength })
  return section
}
