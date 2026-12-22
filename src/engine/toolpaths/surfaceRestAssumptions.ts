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

import { findOperationTool } from '../../toolPolicy'
import type { Operation, Project } from '../../types/project'
import { operationChainPrefix } from '../operations/operationChains'
import { precedingSurfaceStockOperations } from './surfaceStockMap'

/**
 * Earlier operations whose cleared stock a linked 3D surface rest pass assumes
 * has already been removed, deduplicated in project order.
 */
export function assumedPrecedingSurfaceOperations(project: Project, operation: Operation): Operation[] {
  if ((operation.kind !== 'rough_surface' && operation.kind !== 'finish_surface')
    || operation.chainLink?.role !== 'rest') {
    return []
  }
  const prefix = operationChainPrefix(project.operations, operation)
  if (!prefix || prefix.length === 0) return []
  const ids = new Set<string>()
  for (const op of precedingSurfaceStockOperations(project, operation)) {
    if (findOperationTool(project, op) !== null) ids.add(op.id)
  }
  for (const op of prefix) {
    ids.add(op.id)
  }
  return project.operations.filter((op) => ids.has(op.id))
}

/**
 * Per-operation program comment naming the earlier passes a linked 3D surface
 * rest pass assumes have already run. Uses no parentheses or semicolons so
 * parenthesized G-code dialects cannot nest comment markers.
 */
export function surfaceRestAssumptionComment(project: Project, operation: Operation): string | null {
  const assumed = assumedPrecedingSurfaceOperations(project, operation)
  if (assumed.length === 0) return null
  const names = assumed.map((op) => op.name.trim() || op.id).join(', ')
  return `Rest pass assumes stock already cleared by: ${names}.`
}
