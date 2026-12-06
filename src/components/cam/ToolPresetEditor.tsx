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

import { useState, type FormEvent } from 'react'
import { useI18n } from '../../i18n/i18nContext'
import { isToolPresetFieldValue, TOOL_PRESET_FIELDS, toolPresetNameKey, type ToolPresetField } from '../../toolPresets'
import type { Tool, ToolPreset } from '../../types/project'
import { parseLengthInput } from '../../utils/units'
import { camT } from './camI18n'

type PresetDraft = {
  originalName: string | null
  name: string
  values: Record<ToolPresetField, string>
}

function makeDraft(preset: ToolPreset, originalName: string | null): PresetDraft {
  return {
    originalName,
    name: preset.name,
    values: {
      feed: String(preset.feed),
      plungeFeed: String(preset.plungeFeed),
      rpm: String(preset.rpm),
      stepdown: String(preset.stepdown),
      stepover: String(preset.stepover),
    },
  }
}

function fieldLabel(field: ToolPresetField, units: Tool['units']): string {
  const length = units === 'mm' ? 'mm' : 'in'
  switch (field) {
    case 'feed': return `${camT('cam.operation.feed')} (${length}/min)`
    case 'plungeFeed': return `${camT('cam.operation.plungeFeed')} (${length}/min)`
    case 'rpm': return camT('cam.operation.rpm')
    case 'stepdown': return `${camT('cam.operation.stepdown')} (${length})`
    case 'stepover': return camT('cam.operation.stepoverRatio')
  }
}

export function ToolPresetEditor({ tool, onChange }: {
  tool: Tool
  onChange: (presets: ToolPreset[] | undefined) => void
}) {
  useI18n()
  const [selectedName, setSelectedName] = useState('')
  const [draft, setDraft] = useState<PresetDraft | null>(null)
  const [error, setError] = useState<string | null>(null)
  const presets = tool.presets ?? []
  const selected = presets.find(({ name }) => name === selectedName)

  function begin(draft: PresetDraft) {
    setError(null)
    setDraft(draft)
  }

  function startNew() {
    begin(makeDraft({
      name: '',
      feed: tool.defaultFeed,
      plungeFeed: tool.defaultPlungeFeed,
      rpm: tool.defaultRpm,
      stepdown: tool.defaultStepdown,
      stepover: tool.defaultStepover,
    }, null))
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft) return
    const name = draft.name.trim()
    if (!name) {
      setError(camT('cam.preset.nameRequired'))
      return
    }
    if (presets.some((preset) => preset.name !== draft.originalName
      && toolPresetNameKey(preset.name) === toolPresetNameKey(name))) {
      setError(camT('cam.preset.duplicate'))
      return
    }
    const preset: ToolPreset = { name, feed: 0, plungeFeed: 0, rpm: 0, stepdown: 0, stepover: 0 }
    for (const field of TOOL_PRESET_FIELDS) {
      const value = parseLengthInput(draft.values[field], tool.units)
      if (!isToolPresetFieldValue(field, value)) {
        setError(camT('cam.preset.invalidValue', { field: fieldLabel(field, tool.units) }))
        return
      }
      preset[field] = value
    }
    if (draft.originalName !== null && !presets.some(({ name }) => name === draft.originalName)) {
      setDraft(null)
      return
    }
    onChange(draft.originalName === null ? [...presets, preset]
      : presets.map((item) => item.name === draft.originalName ? preset : item))
    setSelectedName(name)
    setDraft(null)
  }

  function remove() {
    if (!selected) return
    const next = presets.filter((preset) => preset.name !== selected.name)
    onChange(next.length > 0 ? next : undefined)
    setSelectedName('')
  }

  return (
    <section className="properties-group cam-preset-editor" aria-label={camT('cam.preset.group')}>
      <h4>{camT('cam.preset.group')}</h4>
      {draft ? (
        <form onSubmit={save}>
          <label className="properties-field">
            <span>{camT('cam.preset.name')}</span>
            <input value={draft.name} onChange={(event) => {
              setDraft({ ...draft, name: event.currentTarget.value })
              setError(null)
            }} />
          </label>
          {TOOL_PRESET_FIELDS.map((field) => (
            <label className="properties-field" key={field}>
              <span>{fieldLabel(field, tool.units)}</span>
              <input
                inputMode={field === 'rpm' ? 'numeric' : 'decimal'}
                value={draft.values[field]}
                onChange={(event) => {
                  setDraft({ ...draft, values: { ...draft.values, [field]: event.currentTarget.value } })
                  setError(null)
                }}
              />
            </label>
          ))}
          {error && <div role="alert" className="tl-file-error">{error}</div>}
          <div className="cam-preset-actions">
            <button type="submit" className="cam-header-action cam-header-action--primary">{camT('cam.preset.save')}</button>
            <button type="button" className="cam-header-action" onClick={() => setDraft(null)}>{camT('cam.plan.cancel')}</button>
          </div>
        </form>
      ) : (
        <>
          {presets.length > 0 && (
            <label className="properties-field">
              <span>{camT('cam.preset.label')}</span>
              <select value={selected?.name ?? ''} onChange={(event) => setSelectedName(event.currentTarget.value)}>
                <option value="">{camT('cam.preset.select')}</option>
                {presets.map(({ name }) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
          )}
          <div className="cam-preset-actions">
            <button type="button" className="cam-header-action" onClick={startNew}>{camT('cam.preset.add')}</button>
            {selected && (
              <>
                <button type="button" className="cam-header-action" onClick={() => begin(makeDraft(selected, selected.name))}>{camT('cam.preset.edit')}</button>
                <button type="button" className="cam-header-action cam-header-action--danger" onClick={remove}>{camT('cam.preset.remove')}</button>
              </>
            )}
          </div>
        </>
      )}
    </section>
  )
}
