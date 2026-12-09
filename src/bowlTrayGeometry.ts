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

export interface BowlTrayGeometry {
  radius: number
  cornerRadius: number
  cuttingLength: number
  flatRadius: number
}

interface ProfileFields {
  type?: unknown
  diameter?: unknown
  cornerRadius?: unknown
  cuttingLength?: unknown
}

function positiveLength(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Check the stored dimensions before accepting a tool at a file boundary. */
export function invalidBowlTrayField(tool: ProfileFields): 'diameter' | 'cornerRadius' | 'cuttingLength' | null {
  if (tool.type !== 'bowl_tray') {
    if (tool.cornerRadius !== undefined) return 'cornerRadius'
    return tool.cuttingLength !== undefined ? 'cuttingLength' : null
  }
  if (!positiveLength(tool.diameter)) return 'diameter'
  if (!positiveLength(tool.cornerRadius) || tool.cornerRadius >= tool.diameter / 2) return 'cornerRadius'
  if (!positiveLength(tool.cuttingLength) || tool.cuttingLength < tool.cornerRadius) return 'cuttingLength'
  return null
}

export function bowlTrayGeometry(tool: ProfileFields): BowlTrayGeometry | undefined {
  if (tool.type !== 'bowl_tray' || invalidBowlTrayField(tool)) return undefined
  const radius = Number(tool.diameter) / 2
  const cornerRadius = Number(tool.cornerRadius)
  return { radius, cornerRadius, cuttingLength: Number(tool.cuttingLength), flatRadius: radius - cornerRadius }
}

/** Height of the cutting edge above the programmed tip plane, within its radius. */
export function bowlTraySurfaceOffset(profile: BowlTrayGeometry, distance: number): number {
  const offset = Math.min(profile.cornerRadius, Math.max(0, distance - profile.flatRadius))
  const radius = profile.cornerRadius
  return radius - Math.sqrt((radius - offset) * (radius + offset))
}

/** Cutter reach at a height greater than or equal to the tip plane. */
export function bowlTrayReach(profile: BowlTrayGeometry, height: number): number {
  if (height >= profile.cornerRadius) return profile.radius
  const rise = Math.max(0, height)
  return profile.flatRadius + Math.sqrt(rise * (2 * profile.cornerRadius - rise))
}

/** Cutter section from the axis out along the bottom, then up the side. */
export function bowlTraySection(profile: BowlTrayGeometry): Array<{ radius: number; height: number }> {
  const section = [{ radius: 0, height: 0 }, { radius: profile.flatRadius, height: 0 }]
  for (let i = 1; i <= 16; i += 1) {
    const distance = profile.flatRadius + profile.cornerRadius * Math.sin(i * Math.PI / 32)
    section.push({ radius: distance, height: bowlTraySurfaceOffset(profile, distance) })
  }
  section.push({ radius: profile.radius, height: profile.cuttingLength })
  return section
}
