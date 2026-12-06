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
import { camT } from './camI18n'
import { operationToolPresetPatch } from './operationFields'

export function OperationPresetPicker({ operation, tool, units, onApply }: {
  operation: Operation
  tool: Tool
  units: Tool['units']
  onApply: (patch: ReturnType<typeof operationToolPresetPatch>) => void
}) {
  useI18n()
  const [name, setName] = useState('')
  const presets = tool.presets
  if (tool.type === 'plasma' || operation.kind === 'plasma_profile' || !presets?.length) return null
  const selected = presets.find((preset) => preset.name === name)
  const patch = selected ? operationToolPresetPatch(operation, tool, selected, units) : null
  return (
    <div className="cam-operation-preset">
      <label className="properties-field">
        <span>{camT('cam.preset.label')}</span>
        <select value={selected?.name ?? ''} onChange={(event) => setName(event.currentTarget.value)}>
          <option value="">{camT('cam.preset.select')}</option>
          {presets.map(({ name }) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      <div className="cam-preset-actions">
        <button
          type="button"
          className="cam-header-action"
          disabled={!patch || Object.keys(patch).length === 0}
          onClick={() => patch && onApply(patch)}
        >{camT('cam.preset.apply')}</button>
      </div>
    </div>
  )
}
