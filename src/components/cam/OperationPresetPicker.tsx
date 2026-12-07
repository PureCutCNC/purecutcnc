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

import { useState } from 'react'
import { useI18n } from '../../i18n/i18nContext'
import type { Operation, Tool } from '../../types/project'
import { TOOL_PRESET_FIELDS, toolDefaultCuttingSettings } from '../../toolPresets'
import { camT } from './camI18n'
import { operationToolPresetPatch } from './operationFields'

export function OperationPresetPicker({ operation, tool, units, onApply }: {
  operation: Operation
  tool: Tool
  units: Tool['units']
  onApply: (patch: ReturnType<typeof operationToolPresetPatch>) => void
}) {
  useI18n()
  const [lastChoice, setLastChoice] = useState('')
  const presets = tool.presets
  if (tool.type === 'plasma' || operation.kind === 'plasma_profile' || !presets?.length) return null
  const defaults = operationToolPresetPatch(operation, tool, toolDefaultCuttingSettings(tool), units)
  if (Object.keys(defaults).length === 0) return null
  const choices = presets.map((preset) => ({
    label: preset.name,
    value: `preset:${preset.name}`,
    patch: operationToolPresetPatch(operation, tool, preset, units),
  }))
  function matches(patch: typeof defaults): boolean {
    return TOOL_PRESET_FIELDS.every((field) => patch[field] === undefined || operation[field] === patch[field])
  }
  // The values on the operation are authoritative. A preset edited after
  // application becomes Custom settings until the operator chooses it again.
  const matching = choices.filter(({ patch }) => matches(patch))
  const selected = matching.find(({ value }) => value === lastChoice)?.value
    ?? (matches(defaults) ? '' : matching.length === 1 ? matching[0]!.value : 'custom')

  function choose(value: string) {
    const patch = value === '' ? defaults : choices.find((choice) => choice.value === value)?.patch
    if (!patch) return
    setLastChoice(value)
    onApply(patch)
  }

  return (
    <label className="properties-field cam-operation-preset">
      <span>{camT('cam.preset.label')}</span>
      <select value={selected} onChange={(event) => choose(event.currentTarget.value)}>
        <option value="">{camT('cam.preset.none')}</option>
        {choices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        {selected === 'custom' && <option value="custom" disabled>{camT('cam.preset.custom')}</option>}
      </select>
    </label>
  )
}
