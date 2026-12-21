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

import { bowlTrayGeometry } from './bowlTrayGeometry'
import { taperedBallGeometry } from './taperedBallGeometry'
import type { Tool, ToolPreset } from './types/project'

export const TOOL_PRESET_FIELDS = ['feed', 'plungeFeed', 'rpm', 'stepdown', 'stepover'] as const
export type ToolPresetField = typeof TOOL_PRESET_FIELDS[number]
export type ToolCuttingSettings = Pick<ToolPreset, ToolPresetField>

export function toolDefaultStepover(tool: Tool): number {
  const bowl = bowlTrayGeometry(tool)
  if (bowl) return Math.min(tool.defaultStepover, bowl.flatRadius / bowl.radius)
  const tapered = tool.type === 'tapered_ball_endmill' ? taperedBallGeometry(tool) : null
  if (tapered && tapered.outerRadius > 0) {
    return tool.defaultStepover * (tapered.tipRadius / tapered.outerRadius)
  }
  return tool.defaultStepover
}

export function toolDefaultCuttingSettings(tool: Tool): ToolCuttingSettings {
  return {
    feed: tool.defaultFeed,
    plungeFeed: tool.defaultPlungeFeed,
    rpm: tool.defaultRpm,
    stepdown: tool.defaultStepdown,
    stepover: toolDefaultStepover(tool),
  }
}

export function toolPresetNameKey(name: string): string {
  return name.trim().toLowerCase()
}

export function isToolPresetFieldValue(field: ToolPresetField, value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return false
  if (field === 'rpm') return Number.isSafeInteger(value)
  return field !== 'stepover' || value <= 1
}

/** A path into the first malformed preset in a saved tool or library row. */
export function invalidToolPresetField(value: unknown, toolType: unknown): string | null {
  if (value === undefined) return null
  if (!Array.isArray(value) || toolType === 'plasma') return 'presets'
  const names = new Set<string>()
  for (const [index, preset] of value.entries()) {
    const path = `presets[${index}]`
    if (!preset || typeof preset !== 'object' || Array.isArray(preset)) return path
    const row = preset as Record<string, unknown>
    const { name } = row
    if (typeof name !== 'string' || !name || name !== name.trim()) return `${path}.name`
    const nameKey = toolPresetNameKey(name)
    if (names.has(nameKey)) return `${path}.name`
    names.add(nameKey)
    for (const field of TOOL_PRESET_FIELDS) {
      if (!isToolPresetFieldValue(field, row[field])) return `${path}.${field}`
    }
    const extraField = Object.keys(row).find((field) => field !== 'name' && !TOOL_PRESET_FIELDS.some((known) => known === field))
    if (extraField !== undefined) return `${path}.${extraField}`
  }
  return null
}

export function sameToolPresets(a: readonly ToolPreset[] = [], b: readonly ToolPreset[] = []): boolean {
  return a.length === b.length && a.every((preset, index) => {
    const other = b[index]!
    return other.name === preset.name && TOOL_PRESET_FIELDS.every((field) => other[field] === preset[field])
  })
}
