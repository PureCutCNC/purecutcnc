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

import { isToolNumber, projectToolNumber, toolNumberCollisions } from '../../toolNumbers'
import type { ToolpathWarning } from '../toolpaths/warningCodes'
import type { PostProcessorInput } from './types'
import { resolveMachineKind } from './types'

/** Validate the exact set of cutters sent to this program, once per tool ID. */
export function programToolNumberErrors(input: PostProcessorInput): ToolpathWarning[] {
  if (resolveMachineKind(input.definition) === 'plasma') return []
  const projectTools = new Map(input.project.tools.map((tool) => [tool.id, tool]))
  if (![...projectTools.values()].some((tool) => tool.number !== undefined)) return []

  const warnings: ToolpathWarning[] = []
  const used = new Map<string, { tool: { name: string; explicit: boolean }; number: number }>()
  for (const { tool } of input.operations) {
    if (used.has(tool.id)) continue
    const explicit = projectTools.get(tool.id)?.number
    const name = tool.name || tool.id
    if (explicit !== undefined && !isToolNumber(explicit)) {
      warnings.push({ code: 'postInvalidToolNumber', params: { tool: name } })
    }
    used.set(tool.id, { tool: { name, explicit: explicit !== undefined }, number: projectToolNumber(input.project.tools, tool.id) })
  }
  for (const { number, first, second } of toolNumberCollisions([...used.values()])) {
    if (first.explicit || second.explicit) warnings.push({
      code: 'postToolNumberCollision',
      params: { number, first: first.name, second: second.name },
    })
  }
  return warnings
}
