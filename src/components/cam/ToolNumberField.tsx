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

import { useId, useState } from 'react'
import type { Tool } from '../../types/project'
import { isToolNumber, numberedCutters, toolNumberCollisions } from '../../toolNumbers'
import { camT, toolNumberCollisionMessage, toolNumberLabel } from './camI18n'

interface ToolNumberFieldProps {
  tool: Tool
  tools: readonly Tool[]
  onCommit: (number: number | undefined) => void
}

export function ToolNumberField({ tool, tools, onCommit }: ToolNumberFieldProps) {
  const inputId = useId()
  const helpId = useId()
  const [draft, setDraft] = useState(tool.number?.toString() ?? '')
  const entered = draft.trim()
  const number = entered === '' ? undefined : Number(entered)
  const invalid = number !== undefined && (!/^\d+$/.test(entered) || !isToolNumber(number))
  const previewTools = tools.map((candidate) => candidate.id === tool.id && !invalid
    ? { ...candidate, number }
    : candidate)
  const collision = toolNumberCollisions(numberedCutters(previewTools))
    .find(({ first, second }) => first.id === tool.id || second.id === tool.id)

  return (
    <>
      <label className="properties-field" htmlFor={inputId}>
        <span>{camT('cam.tool.number')}</span>
        <input
          id={inputId}
          type="text"
          inputMode="numeric"
          value={draft}
          placeholder={toolNumberLabel(undefined, tools.findIndex((candidate) => candidate.id === tool.id) + 1)}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid || collision ? helpId : undefined}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => {
            if (!invalid) {
              setDraft(number?.toString() ?? '')
              if (number !== tool.number) onCommit(number)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
            if (event.key === 'Escape') setDraft(tool.number?.toString() ?? '')
          }}
        />
      </label>
      {(invalid || collision) && (
        <div id={helpId} className="tl-file-error" role="status">
          {invalid ? camT('cam.tool.invalidNumber') : collision && toolNumberCollisionMessage(collision)}
        </div>
      )}
    </>
  )
}
