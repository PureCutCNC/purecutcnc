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

import { isToolCompatibleWithOperation, supportsTaperedBall, withCompatibleOperationTool } from '../../toolPolicy'
import type { StateCreator } from 'zustand'
import { flatBottomVCarveChain, isFlatBottomVCarveTarget, isRestSource, operationChain, operationChainPrefix } from '../../engine/operations/operationChains'
import { selectToolForOperation, toolInUnits } from '../../engine/operations/toolSelection'
import { materializeCamPlan } from '../helpers/camPlanApply'
import { uniqueName } from '../../import'
import { defaultTool } from '../../types/project'
import type {
  Operation,
  OperationTarget,
  Project,
  Tool,
} from '../../types/project'
import { activeSetup } from '../helpers/activeFace'
import { setupForOperation } from '../../engine/setupOrientation'
import { nextUniqueGeneratedId } from '../helpers/ids'
import { cloneProject, projectsEqual } from '../helpers/normalize'
import { defaultOperationForTarget, isOperationTargetValid, toolMatchesTemplate, withCannedPatternTargetDepth } from '../helpers/operationDefaults'
import { rejectedOperationTargets, targetAllowedInSetup } from '../../engine/setupTargets'
import { projectType } from '../helpers/projectType'
import type { ProjectStore } from '../types'

export type OperationsSlice = Pick<
  ProjectStore,
  | 'addOperation'
  | 'addFlatBottomVCarve'
  | 'updateOperation'
  | 'createRestOperation'
  | 'applyCamPlan'
  | 'setAllOperationToolpathVisibility'
  | 'setSetupOperationToolpathVisibility'
  | 'deleteOperation'
  | 'duplicateOperation'
  | 'reorderOperations'
>

function duplicateOperationName(name: string, operations: Operation[]): string {
  const baseName = `${name} Copy`
  if (!operations.some((operation) => operation.name === baseName)) {
    return baseName
  }

  let index = 2
  while (operations.some((operation) => operation.name === `${baseName} ${index}`)) {
    index += 1
  }
  return `${baseName} ${index}`
}

/**
 * The operations one setup's CAM-panel card lists (issue #1186), so its eye
 * hides exactly the rows beneath it. Membership is the panel's, the export's
 * and the simulation's (`app/simulationSetup` `setupOperations`): an operation
 * that names no setup reads as the project's first setup. Written here rather
 * than imported because the store does not depend on the app layer.
 */
function setupOperationIds(project: Project, setupId: string): Set<string> {
  const saved = project.setups ?? []
  const active = activeSetup(project)
  const listed = saved.some((setup) => setup.id === active.id) ? saved : [...saved, active]
  const firstSetup = listed[0]
  const ids = new Set<string>()
  for (const operation of project.operations) {
    // Throws for an operation naming a setup the project does not define, as
    // the panel's own grouping does.
    const owner = setupForOperation(project, operation) ?? firstSetup
    if (owner?.id === setupId) ids.add(operation.id)
  }
  return ids
}

/** Whether two targets name the same set, so a repeated patch is not a change. */
function sameOperationTarget(a: OperationTarget, b: OperationTarget): boolean {
  if (a.source === 'stock' || b.source === 'stock') return a.source === b.source
  return a.featureIds.length === b.featureIds.length
    && a.featureIds.every((featureId) => b.featureIds.includes(featureId))
}

export function createOperationsSlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
  get: Parameters<StateCreator<ProjectStore>>[1],
): OperationsSlice {

  return {
    applyCamPlan: (plan) => {
      const state = get()
      const result = materializeCamPlan(state.project, plan)
      if (!result.ok) return result
      set((current) => ({
        project: result.project,
        history: {
          past: [...current.history.past, cloneProject(current.project)].slice(-100),
          future: [],
          transactionStart: null,
        },
      }))
      return { ok: true, operationIds: result.operationIds }
    },

    addOperation: (kind, pass, target, libraryTools) => {
      const state = get()
      if (!isOperationTargetValid(state.project, kind, target)) {
        return null
      }
      // A new operation joins the active setup, so its targets are judged
      // from that setup's face (issue #946).
      if (!targetAllowedInSetup(state.project, target, state.project.activeSetupId, kind)) {
        return null
      }

      const nextId = nextUniqueGeneratedId(state.project, 'op')

      // Choose a proper tool for this operation (type/units/feature size) instead
      // of always using tools[0]. An 'import' result is added to the project's
      // tool list in the same undo step; operation defaults derive from it.
      const selection = selectToolForOperation(state.project, kind, target, libraryTools ?? [])
      let toolToAdd: Tool | null = null
      let resolvedTool: Tool
      let resolvedToolRef: string | null

      if (selection?.source === 'existing') {
        resolvedTool = state.project.tools.find((tool) => tool.id === selection.toolId) ?? defaultTool(state.project.meta.units, 1)
        resolvedToolRef = selection.toolId
      } else if (selection?.source === 'import') {
        const existingMatch = state.project.tools.find((tool) => toolMatchesTemplate(tool, selection.tool))
        if (existingMatch) {
          resolvedTool = existingMatch
          resolvedToolRef = existingMatch.id
        } else {
          toolToAdd = { ...selection.tool, id: nextUniqueGeneratedId(state.project, 't') }
          resolvedTool = toolToAdd
          resolvedToolRef = toolToAdd.id
        }
      } else {
        // The fallback is held to the same units rule as the selector (issue
        // #1132): a project whose only compatible cutters are in the other unit
        // system gets the project-units default tool with no reference, never
        // one of them.
        const fallback = state.project.tools.find((tool) =>
          toolInUnits(tool, state.project.meta.units) && isToolCompatibleWithOperation(tool, kind),
        )
        resolvedTool = fallback ?? defaultTool(state.project.meta.units, 1)
        resolvedToolRef = fallback?.id ?? null
      }

      const template = defaultOperationForTarget(
        state.project,
        kind,
        pass,
        target,
        state.project.operations.length,
        { tool: resolvedTool, toolRef: resolvedToolRef },
      )
      const operation: Operation = {
        ...template,
        id: nextId,
        showToolpath: true,
        pass,
      }

      set((s) => ({
        project: {
          ...s.project,
          tools: toolToAdd ? [...s.project.tools, toolToAdd] : s.project.tools,
          operations: [...s.project.operations, operation],
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        },
        history: {
          past: [...s.history.past, cloneProject(s.project)].slice(-100),
          future: [],
          transactionStart: null,
        },
      }))

      return nextId
    },

    addFlatBottomVCarve: (target, libraryTools = []) => {
      const { project } = get()
      if (projectType(project) === 'plasma'
        || !isFlatBottomVCarveTarget(project, target)
        || !targetAllowedInSetup(project, target, project.activeSetupId, 'pocket')) return null

      const tools = [...project.tools]
      const append = (kind: 'pocket' | 'v_carve_medial', type: 'flat_endmill' | 'v_bit', pass: 'rough' | 'finish') => {
        const compatible = { ...project, tools: tools.filter((tool) => tool.type === type) }
        const selection = selectToolForOperation(compatible, kind, target, libraryTools.filter((tool) => tool.type === type))
        if (selection?.source === 'import') tools.push({ ...selection.tool, id: nextUniqueGeneratedId({ ...project, tools }, 't') })
        const chosen = selection?.source === 'existing'
          ? tools.find((tool) => tool.id === selection.toolId)
          : selection?.source === 'import' ? tools.at(-1) : undefined
        return defaultOperationForTarget(
          project, kind, pass, target, project.operations.length,
          { tool: chosen ?? defaultTool(project.meta.units, 1), toolRef: chosen?.id ?? null },
        )
      }
      const id = nextUniqueGeneratedId(project, 'op')
      const first = append('pocket', 'flat_endmill', 'rough')
      const root: Operation = {
        ...first,
        id,
        name: uniqueName('Flat-bottom V-carve', project.operations.map(({ name }) => name)),
        arcFittingEnabled: false,
        flatBottomVCarve: {},
      }
      const finish: Operation = {
        ...append('v_carve_medial', 'v_bit', 'finish'),
        id: nextUniqueGeneratedId({ ...project, operations: [...project.operations, root] }, 'op'),
        name: 'V-bit wall finishing',
        arcFittingEnabled: false,
        chainLink: { rootId: root.id, role: 'required' },
      }
      set((state) => ({
        project: {
          ...project,
          tools,
          operations: [...project.operations, root, finish],
          meta: { ...project.meta, modified: new Date().toISOString() },
        },
        history: {
          past: [...state.history.past, cloneProject(project)].slice(-100),
          future: [],
          transactionStart: null,
        },
      }))
      return id
    },

    updateOperation: (id, patch) =>
      set((s) => {
        const current = s.project.operations.find((operation) => operation.id === id)
        if (!current) return {}
        if (current.chainLink && (patch.target !== undefined || patch.kind !== undefined
          || patch.setupId !== undefined || patch.enabled !== undefined)) return {}
        if ('chainLink' in patch || 'id' in patch) return {}
        if ('flatBottomVCarve' in patch && (!current.flatBottomVCarve || !patch.flatBottomVCarve)) return {}
        const flatBottom = current.flatBottomVCarve
          || s.project.operations.find(({ id }) => id === current.chainLink?.rootId)?.flatBottomVCarve
        if (flatBottom && patch.kind !== undefined && patch.kind !== current.kind) return {}
        const next = { ...current, ...patch }
        const tool = s.project.tools.find((candidate) => candidate.id === next.toolRef)
        if (flatBottom && tool && patch.toolRef !== undefined
          && tool.type !== (current.chainLink?.role === 'required' ? 'v_bit' : 'flat_endmill')) return {}
        if (tool && ((tool.type === 'tapered_ball_endmill' && !supportsTaperedBall(s.project, next))
          || !isToolCompatibleWithOperation(tool, next.kind))
          && (patch.toolRef !== undefined || patch.kind !== undefined)) return {}
        const nextProject = {
          ...s.project,
          operations: s.project.operations.map((operation) => {
            if (operation.id !== id) {
              return operation
            }

            const nextOperation = withCompatibleOperationTool(s.project, { ...operation, ...patch })
            if (nextOperation.flatBottomVCarve
              ? !isFlatBottomVCarveTarget(s.project, nextOperation.target)
              : !flatBottom && !isOperationTargetValid(s.project, nextOperation.kind, nextOperation.target)) {
              return operation
            }
            // A Follow line cuts a canned Thread/Flutes at the feature's own
            // stored depth, whichever path changed the target (decision 3,
            // #1112): "Add to operation" merges the target here too, so the
            // rule belongs in the store rather than in each UI handler.
            const targetChanged = patch.target !== undefined
              && !sameOperationTarget(operation.target, nextOperation.target)
            // A target or setup edit may not hand the operation a feature its
            // setup cannot reach (issue #946). Judged on what the edit adds: a
            // target that became unreachable some other way — its feature was
            // made shallower — must not lock every later edit out, including
            // the one that removes it.
            if (patch.target !== undefined || patch.setupId !== undefined || patch.kind !== undefined) {
              const before = new Set(rejectedOperationTargets(s.project, operation).map((verdict) => verdict.featureId))
              const introduced = rejectedOperationTargets(s.project, nextOperation)
                .some((verdict) => !before.has(verdict.featureId))
              if (introduced) return operation
            }
            if (targetChanged && nextOperation.flatBottomVCarve) {
              return { ...nextOperation, flatBottomVCarve: {} }
            }
            return targetChanged ? withCannedPatternTargetDepth(s.project, nextOperation) : nextOperation
          }),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        const owner = nextProject.operations.find((operation) => operation.id === id)
        if (owner && owner !== current && !owner.chainLink
          && (owner.target !== current.target || owner.setupId !== current.setupId || owner.enabled !== current.enabled)) {
          nextProject.operations = nextProject.operations.map((operation) => (
            operation.chainLink?.rootId === id
              ? { ...operation, target: owner.target, setupId: owner.setupId, enabled: owner.enabled }
              : operation
          ))
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    createRestOperation: (operationId) => {
      const { project } = get()
      const selected = project.operations.find((operation) => operation.id === operationId)
      if (!selected) {
        return { operationId: null, regionIds: [], warnings: [{ code: 'restOperationNotFound' as const }] }
      }
      const prefix = operationChainPrefix(project.operations, selected)
      const root = selected.chainLink ? prefix?.[0] : selected
      if (!root || !isRestSource(root)) {
        return { operationId: null, regionIds: [], warnings: [{ code: 'restOnlyPocketEdgeTargets' as const }] }
      }
      if (root.kind !== 'pocket' && root.kind !== 'rough_surface' && root.edgeStrategy === 'trochoidal') {
        return { operationId: null, regionIds: [], warnings: [{ code: 'restTrochoidalUnsupported' as const }] }
      }
      const chain = operationChain(project.operations, root.id)
      const flatBottom = root.flatBottomVCarve ? flatBottomVCarveChain(project.operations, root) : null
      if (root.flatBottomVCarve && !flatBottom) {
        return { operationId: null, regionIds: [], warnings: [{ code: 'restChainInvalidLink' as const }] }
      }
      const insertAt = project.operations.indexOf(chain[chain.length - 1]) + (flatBottom ? 0 : 1)
      const id = nextUniqueGeneratedId(project, 'op')
      const names = project.operations.map((item) => item.name)
      let operation: Operation
      if (root.kind === 'rough_surface') {
        const lastPass = chain[chain.length - 1] ?? root
        operation = {
          ...lastPass,
          id,
          name: uniqueName(root.name + ' Rest', names),
          showToolpath: true,
          toolRef: null,
          pass: 'rough',
          setupId: root.setupId,
          target: root.target,
          enabled: root.enabled,
          stockToLeaveAxial: lastPass.stockToLeaveAxial,
          stockToLeaveRadial: lastPass.stockToLeaveRadial,
          chainLink: { rootId: root.id, role: 'rest' },
        }
      } else {
        const { flatBottomVCarve: _flatBottomVCarve, ...template } = root
        operation = {
          ...template,
          id,
          name: uniqueName(root.name + ' Rest', names),
          showToolpath: true,
          toolRef: null,
          pass: root.kind === 'pocket' ? 'rough' : root.pass,
          stockToLeaveAxial: 0,
          stockToLeaveRadial: 0,
          chainLink: { rootId: root.id, role: 'rest' },
        }
      }
      set((s) => ({
        project: {
          ...s.project,
          operations: [...project.operations.slice(0, insertAt), operation, ...project.operations.slice(insertAt)],
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        },
        history: {
          past: [...s.history.past, cloneProject(s.project)].slice(-100),
          future: [],
          transactionStart: null,
        },
      }))
      return { operationId: id, regionIds: [], warnings: [] }
    },

    setAllOperationToolpathVisibility: (visible) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          operations: s.project.operations.map((operation) => ({
            ...operation,
            showToolpath: visible,
          })),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    setSetupOperationToolpathVisibility: (setupId, visible) =>
      set((s) => {
        // Only this setup's rows change, and all of them in one step, so one
        // undo puts the card back the way it was (issue #1186).
        const ids = setupOperationIds(s.project, setupId)
        if (ids.size === 0) {
          return {}
        }
        const nextProject = {
          ...s.project,
          operations: s.project.operations.map((operation) => (
            ids.has(operation.id) ? { ...operation, showToolpath: visible } : operation
          )),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    deleteOperation: (id) =>
      set((s) => {
        const current = s.project.operations.find((operation) => operation.id === id)
        if (!current || current.chainLink?.role === 'required') return {}
        const nextProject = {
          ...s.project,
          operations: s.project.operations.filter((operation) => (
            operation.id !== id && (current.chainLink || operation.chainLink?.rootId !== id)
          )),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    duplicateOperation: (id) => {
      const state = get()
      const sourceOperation = state.project.operations.find((operation) => operation.id === id)
      if (!sourceOperation) {
        return null
      }

      if (sourceOperation.chainLink) return null
      const chain = operationChain(state.project.operations, sourceOperation.id)
      const duplicates: Operation[] = []
      const nextId = nextUniqueGeneratedId(state.project, 'op')
      for (const operation of chain) {
        const existing = [...state.project.operations, ...duplicates]
        duplicates.push({
          ...withCompatibleOperationTool(state.project, operation),
          id: operation === sourceOperation ? nextId : nextUniqueGeneratedId({ ...state.project, operations: existing }, 'op'),
          name: duplicateOperationName(operation.name, existing),
          showToolpath: true,
          ...(operation.chainLink ? { chainLink: { ...operation.chainLink, rootId: nextId } } : {}),
        })
      }

      set((s) => ({
        project: {
          ...s.project,
          operations: [...s.project.operations, ...duplicates],
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        },
        history: {
          past: [...s.history.past, cloneProject(s.project)].slice(-100),
          future: [],
          transactionStart: null,
        },
      }))

      return nextId
    },

    reorderOperations: (ids) =>
      set((s) => {
        const operations = s.project.operations
        const rootIds = new Set(operations.filter((operation) => !operation.chainLink).map((operation) => operation.id))
        const orderedRootIds = [...new Set([...ids, ...rootIds])].filter((id) => rootIds.has(id))
        const ordered = orderedRootIds.flatMap((id) => operationChain(operations, id))
        const orderedIds = new Set(ordered.map((operation) => operation.id))
        const nextOperations = [...ordered, ...operations.filter((operation) => !orderedIds.has(operation.id))]
        const nextProject = {
          ...s.project,
          operations: nextOperations,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),
  }
}
