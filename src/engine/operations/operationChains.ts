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

import type { Operation } from '../../types/project'

export function isRestSource(operation: Operation): boolean {
  return operation.target.source === 'features'
    && (operation.kind === 'pocket' || operation.kind === 'edge_route_inside' || operation.kind === 'edge_route_outside')
}

export function operationChain(operations: readonly Operation[], rootId: string): Operation[] {
  return operations.filter((operation) => operation.id === rootId || operation.chainLink?.rootId === rootId)
}

/** Reject orphaned, nested, cyclic, out-of-order, or cross-setup passes. */
export function operationChainPrefix(
  operations: readonly Operation[],
  operation: Operation,
): readonly Operation[] | null {
  const link = operation.chainLink
  if (!link) return []
  const index = operations.findIndex((candidate) => candidate.id === operation.id)
  const rootIndex = operations.findIndex((candidate) => candidate.id === link.rootId)
  if (rootIndex < 0 || rootIndex >= index) return null
  const root = operations[rootIndex]
  if (root.chainLink) return null
  const children = operations.slice(rootIndex + 1, index + 1)
  if (children.some((child) => child.chainLink?.rootId !== root.id
    || child.setupId !== root.setupId
    || child.enabled !== root.enabled
    || (child.chainLink.role !== 'rest' && child.chainLink.role !== 'required'))) return null
  return operations.slice(rootIndex, index)
}

/** The first prerequisite missing from the chosen execution prefix, if any. */
export function missingOperationChainPass(
  operations: readonly Operation[],
  selectedIds: ReadonlySet<string>,
  operation: Operation,
): Operation | undefined {
  if (!operation.chainLink) return undefined
  return operationChainPrefix(operations, operation)?.find((pass) => !selectedIds.has(pass.id))
}

/** Rest tools share the source domain and its protected stock allowance. */
export function linkedRestSettings(source: Operation, pass: Operation): Operation {
  return {
    ...pass,
    target: source.target,
    pass: source.kind === 'pocket' ? 'rough' : source.pass,
    edgeStrategy: source.edgeStrategy,
    stockToLeaveAxial: Math.max(source.stockToLeaveAxial, pass.stockToLeaveAxial),
    stockToLeaveRadial: Math.max(source.stockToLeaveRadial, pass.stockToLeaveRadial),
    verticalOvercut: source.verticalOvercut,
    xyLeadStrategy: undefined,
    cornerRelief: 'none',
  }
}
