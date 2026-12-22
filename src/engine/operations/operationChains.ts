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

import type { Operation, OperationTarget, Project } from '../../types/project'
import { resolveFeatureInstances } from '../../store/helpers/resolveFeatures'
import { featureHasClosedGeometry } from '../../text'

export function isFlatBottomVCarveTarget(project: Project, target: OperationTarget): boolean {
  if (target.source !== 'features' || target.featureIds.length === 0) return false
  const features = resolveFeatureInstances(project, target.featureIds)
  if (features.length !== target.featureIds.length || !features.every(featureHasClosedGeometry)) return false
  const cutTargets = features.filter((feature) => feature.operation !== 'region')
  return cutTargets.length > 0 && (cutTargets.every((feature) => feature.operation === 'add')
    || cutTargets.every((feature) => feature.operation === 'subtract' || feature.operation === 'line'))
}

export function isRestSource(operation: Operation): boolean {
  return operation.target.source === 'features'
    && (operation.kind === 'pocket'
      || operation.kind === 'edge_route_inside'
      || operation.kind === 'edge_route_outside'
      || operation.kind === 'rough_surface')
}

export function operationChain(operations: readonly Operation[], rootId: string): Operation[] {
  return operations.filter((operation) => operation.id === rootId || operation.chainLink?.rootId === rootId)
}

/** A flat-bottom chain has its Pocket first, optional Rest, and one V-bit finish. */
export function flatBottomVCarveChain(operations: readonly Operation[], root: Operation): Operation[] | null {
  if (!root.flatBottomVCarve || root.chainLink || root.kind !== 'pocket') return null
  const chain = operationChain(operations, root.id)
  const index = operations.findIndex((operation) => operation.id === root.id)
  const finish = chain.at(-1)
  if (index < 0 || chain.length < 2 || finish?.chainLink?.role !== 'required'
    || finish.kind !== 'v_carve_medial') return null
  if (chain.some((pass, offset) => operations[index + offset]?.id !== pass.id
    || pass.setupId !== root.setupId || pass.enabled !== root.enabled
    || (offset > 0 && pass.flatBottomVCarve))) return null
  if (chain.slice(1, -1).some((pass) => pass.chainLink?.role !== 'rest' || pass.kind !== 'pocket')) return null
  return chain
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
  if (root.flatBottomVCarve) {
    if (!flatBottomVCarveChain(operations, root)) return null
  } else if (link.role === 'required') {
    return null
  }
  const children = operations.slice(rootIndex + 1, index + 1)
  if (root.kind === 'rough_surface') {
    if (link.role !== 'rest') return null
    if (children.some((child) => child.chainLink?.rootId !== root.id
      || child.chainLink.role !== 'rest'
      || child.setupId !== root.setupId
      || child.enabled !== root.enabled
      || child.kind !== 'rough_surface')) {
      return null
    }
    return operations.slice(rootIndex, index)
  }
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

/**
 * Linked 3D rough rest passes keep the child's stepdown, stepover, raster
 * angle, tool, stock-to-leave allowances, and feeds while inheriting the root
 * target, setup, and enabled state.
 */
export function linkedSurfaceRestSettings(source: Operation, pass: Operation): Operation {
  return {
    ...pass,
    target: source.target,
    setupId: source.setupId,
    enabled: source.enabled,
    pass: 'rough',
  }
}

/** Rest tools share the source domain and its protected stock allowance. */
export function linkedRestSettings(source: Operation, pass: Operation): Operation {
  if (source.kind === 'rough_surface') {
    return linkedSurfaceRestSettings(source, pass)
  }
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
