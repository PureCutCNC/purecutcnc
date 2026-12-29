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

/**
 * The last 3D roughs one worker calculated, so a Rest pass after one does not
 * calculate it again (#1580).
 *
 * A kept path is used only while everything it was calculated from is equal.
 * Snapshots are copies, so that is compared by value, not by identity.
 */

import type { Operation, Project } from '../../types/project'
import type { ToolpathResult } from './types'

/** Each can hold hundreds of thousands of moves. */
const MOST_KEPT = 2

/** What a 3D rough reads. Of other operations, only which features they machine counts (#749). */
function readBy(project: Project, operation: Operation): unknown {
  const { operations, tools, meta: { modified: _modified, ...meta }, ...rest } = project
  const { showToolpath: _shown, ...own } = operation
  return {
    ...rest,
    meta,
    own,
    tool: tools.find(({ id }) => id === operation.toolRef),
    others: operations
      .filter(({ id, chainLink }) => id !== operation.id && chainLink?.rootId !== operation.id)
      .map(({ enabled, target }) => ({ enabled, target })),
  }
}

/** Equal plain data. A missing key and an undefined one are the same. */
function equalData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>]
  return Object.keys(left).every((key) => equalData(left[key], right[key]))
    && Object.keys(right).every((key) => key in left || right[key] === undefined)
}

export class RoughReuse {
  private readonly kept = new Map<string, { inputs: unknown; result: ToolpathResult }>()

  /** The path of an unlinked 3D rough: the kept one if it still holds, else what `generate` returns. */
  pathFor(project: Project, operation: Operation, generate: () => ToolpathResult | null): ToolpathResult | null {
    if (operation.kind !== 'rough_surface' || operation.chainLink) return generate()
    const inputs = readBy(project, operation)
    const known = this.kept.get(operation.id)
    this.kept.delete(operation.id)
    const result = known && equalData(known.inputs, inputs) ? known.result : generate()
    if (result) {
      this.kept.set(operation.id, { inputs, result })
      if (this.kept.size > MOST_KEPT) this.kept.delete([...this.kept.keys()][0])
    }
    return result
  }
}
