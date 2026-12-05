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

import type { Tool } from './types/project'

export function isToolNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function effectiveToolNumber(tool: Pick<Tool, 'number' | 'type'>, position: number): number {
  return tool.type === 'plasma' ? position : tool.number ?? position
}

export function projectToolNumber(tools: readonly Tool[], toolId: string): number {
  const index = tools.findIndex((tool) => tool.id === toolId)
  return index < 0 ? 1 : effectiveToolNumber(tools[index]!, index + 1)
}

export function numberedCutters<T extends Pick<Tool, 'number' | 'type'>>(tools: readonly T[]) {
  return tools.flatMap((tool, index) => tool.type === 'plasma'
    ? []
    : [{ tool, number: effectiveToolNumber(tool, index + 1) }])
}

export function toolNumberCollisions<T>(entries: readonly { tool: T; number: number }[]) {
  const firstByNumber = new Map<number, T>()
  const collisions: { number: number; first: T; second: T }[] = []
  for (const { tool, number } of entries) {
    const first = firstByNumber.get(number)
    if (first === undefined) firstByNumber.set(number, tool)
    else collisions.push({ number, first, second: tool })
  }
  return collisions
}
