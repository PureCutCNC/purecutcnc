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

import type { StateCreator } from 'zustand'
import { activeFace } from '../helpers/activeFace'
import { operationFace } from '../../engine/setupTargets'
import type { Operation, Project, Tab } from '../../types/project'
import type { ProjectStore, SelectionState } from '../types'
import { suggestLayerTabs } from '../../engine/operations/layerTabs'
import { buildAutoTabsForFeature } from '../../engine/operations/autoTabs'
import { convertLength } from '../../utils/units'
import { featureHasShapeWithOperation } from '../../text'
import { sanitizeSelection } from './selectionSlice'
import { cloneProject, projectsEqual } from '../helpers/normalize'
import { resolveFeatureInstance } from '../helpers/resolveFeatures'

export type TabsSlice = Pick<
  ProjectStore,
  | 'moveTabControl'
  | 'updateTab'
  | 'updateTabs'
  | 'deleteTab'
  | 'deleteTabs'
  | 'setAllTabsVisible'
  | 'autoPlaceTabsForOperation'
>

async function checkLayer(project: Project, operation: Operation, signal?: AbortSignal) {
  if (typeof Worker === 'undefined') return suggestLayerTabs(project, operation)
  const worker = new Worker(new URL('../../engine/operations/layerTabs.worker.ts', import.meta.url), { type: 'module' })
  let cancelled: () => void = () => {}
  try {
    return await new Promise<ReturnType<typeof suggestLayerTabs> | null>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data)
      worker.onerror = event => reject(new Error(event.message))
      worker.onmessageerror = () => reject(new Error('Failed to read layer tab suggestions'))
      cancelled = () => resolve(null)
      signal?.addEventListener('abort', cancelled, { once: true })
      worker.postMessage({ project, operation })
    })
  } finally {
    signal?.removeEventListener('abort', cancelled)
    worker.terminate()
  }
}

export function createTabsSlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
  get: () => ProjectStore,
): TabsSlice {

  return {
    updateTab: (id, patch) =>
      set((s) => {
        if (activeFace(s.project) === 'around') return {}
        const nextProject = {
          ...s.project,
          tabs: s.project.tabs.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)),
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

    updateTabs: (ids, patch) =>
      set((s) => {
        if (activeFace(s.project) === 'around') return {}
        if (ids.length === 0) return {}
        const idSet = new Set(ids)
        // No-op when none of the requested IDs exist.
        if (!s.project.tabs.some((tab) => idSet.has(tab.id))) return {}
        const hasWidth = patch.w !== undefined
        const hasHeight = patch.h !== undefined
        const nextTabs = s.project.tabs.map((tab) => {
          if (!idSet.has(tab.id)) return tab
          const next = { ...tab, ...patch }
          // Center-preserving: shift x/y so the centre stays fixed.
          if (hasWidth && patch.w !== undefined) {
            next.x = tab.x + tab.w / 2 - patch.w / 2
          }
          if (hasHeight && patch.h !== undefined) {
            next.y = tab.y + tab.h / 2 - patch.h / 2
          }
          return next
        })
        // No-op when the patch produces no entity change.
        if (JSON.stringify(nextTabs) === JSON.stringify(s.project.tabs)) return {}
        const nextProject = {
          ...s.project,
          tabs: nextTabs,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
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

    deleteTab: (id) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          tabs: s.project.tabs.filter((tab) => tab.id !== id),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        const nextSelection = sanitizeSelection(nextProject, s.selection)
        return {
          project: nextProject,
          selection: nextSelection,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    deleteTabs: (ids) =>
      set((s) => {
        if (ids.length === 0) return {}
        const idSet = new Set(ids)
        // No-op when none of the requested IDs exist.
        if (!s.project.tabs.some((tab) => idSet.has(tab.id))) return {}
        const nextProject = {
          ...s.project,
          tabs: s.project.tabs.filter((tab) => !idSet.has(tab.id)),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        // Remove deleted IDs from the tab collection.
        const remainingIds = s.selection.selectedTabIds.filter((tabId) => !idSet.has(tabId))
        const nodeType = s.selection.selectedNode?.type
        // If the tab family is active, repair/clear its primary.  If another
        // family or tree node is active, preserve that unrelated selection.
        if (nodeType === 'tab' || nodeType === 'tabs_root') {
          const primaryId =
            s.selection.selectedNode?.type === 'tab' ? s.selection.selectedNode.tabId : null
          const primarySurvived = primaryId !== null && !idSet.has(primaryId)
          const nextPrimaryId = primarySurvived ? primaryId : remainingIds.at(-1) ?? null
          const nextSelection: SelectionState = {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedTabIds: remainingIds,
            selectedClampIds: [],
            selectedNode: nextPrimaryId ? { type: 'tab', tabId: nextPrimaryId } : null,
            mode: 'feature',
            activeControl: null,
            groupFolderId: null,
          }
          return {
            project: nextProject,
            selection: nextSelection,
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }
        // Another family or tree node is active — sanitize to repair
        // references but preserve the active selection.
        return {
          project: nextProject,
          selection: sanitizeSelection(nextProject, {
            ...s.selection,
            selectedTabIds: remainingIds,
          }),
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    setAllTabsVisible: (visible) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          tabs: s.project.tabs.map((tab) => ({ ...tab, visible })),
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

    moveTabControl: (tabId, control, point) =>
      set((s) => {
        if (activeFace(s.project) === 'around') return {}
        const minSize = convertLength(0.1, 'mm', s.project.meta.units)
        const nextProject = {
          ...s.project,
          tabs: s.project.tabs.map((tab) => {
            if (tab.id !== tabId) {
              return tab
            }

            if (control.kind !== 'anchor') {
              return tab
            }

            const corners = [
              { x: tab.x, y: tab.y },
              { x: tab.x + tab.w, y: tab.y },
              { x: tab.x + tab.w, y: tab.y + tab.h },
              { x: tab.x, y: tab.y + tab.h },
            ]
            const opposite = corners[(control.index + 2) % 4]
            const minX = Math.min(point.x, opposite.x)
            const maxX = Math.max(point.x, opposite.x)
            const minY = Math.min(point.y, opposite.y)
            const maxY = Math.max(point.y, opposite.y)

            return {
              ...tab,
              x: minX,
              y: minY,
              w: Math.max(maxX - minX, minSize),
              h: Math.max(maxY - minY, minSize),
            }
          }),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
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

    autoPlaceTabsForOperation: async (operationId, signal) => {
      const { project } = get()
      const operation = project.operations.find(entry => entry.id === operationId)
      if (!operation || signal?.aborted || activeFace(project) === 'around' || operationFace(project, operation) === 'around') {
        return 'unavailable'
      }
      const createdTabs: Tab[] = []
      if (project.bands) {
        const suggestion = await checkLayer(project, operation, signal)
        // Never write suggestions calculated for an earlier blank or edit.
        if (!suggestion || signal?.aborted || get().project !== project) return 'unavailable'
        if (suggestion.supported) return 'supported'
        createdTabs.push(...suggestion.tabs)
      } else {
        if (operation.kind !== 'edge_route_inside' && operation.kind !== 'edge_route_outside') {
          return 'unavailable'
        }

        if (operation.target.source !== 'features' || operation.target.featureIds.length === 0) {
          return 'unavailable'
        }

        const expectedOperation = operation.kind === 'edge_route_inside' ? 'subtract' : 'add'
        const targetFeatures = operation.target.featureIds
          .map((featureId) => resolveFeatureInstance(project, featureId))
          .filter((feature) => feature !== null)
          // An add text qualifies for an inside route through its counters (#861).
          .filter((feature) => featureHasShapeWithOperation(feature, expectedOperation) || feature.operation === 'model' || feature.operation === 'region')

        if (targetFeatures.length === 0) {
          return 'unavailable'
        }

        for (const feature of targetFeatures) {
          createdTabs.push(...buildAutoTabsForFeature(feature, project, operation, [...project.tabs, ...createdTabs]))
        }
      }
      if (createdTabs.length === 0) return 'unavailable'
      set((s) => {
        return {
          project: {
            ...s.project,
            tabs: [...s.project.tabs, ...createdTabs],
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          },
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedTabIds: [createdTabs[createdTabs.length - 1].id],
            selectedClampIds: [],
            selectedNode: { type: 'tab', tabId: createdTabs[createdTabs.length - 1].id },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      })
      return 'placed'
    },
  }
}
