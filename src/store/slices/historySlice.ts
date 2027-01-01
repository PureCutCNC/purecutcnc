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
import type { Project } from '../../types/project'
import type { ProjectStore } from '../types'
import { cloneProject, projectsEqual } from '../helpers/normalize'
import { keepWorkspaceFace } from '../helpers/provisionalSetup'
import type { ProjectMigrationInfo } from '../helpers/projectFormat'
import { rescueMachinesToLibrary } from '../../machine/store'
import type { MachineLoadDiagnostic } from '../../machine/diagnostics'
import { sanitizeSelection } from './selectionSlice'

export interface HistorySliceDependencies {
  normalizeProject: (project: Project, migrationInfo?: ProjectMigrationInfo) => Project
}

export type HistorySlice = Pick<
  ProjectStore,
  | 'undo'
  | 'redo'
  | 'beginHistoryTransaction'
  | 'commitHistoryTransaction'
  | 'cancelHistoryTransaction'
>

/**
 * A restored snapshot is a copy, so every part of it is a new object even when
 * the undone edit never touched it. Toolpaths and the simulation tell what
 * changed by reference, so parts equal to the current ones keep the current
 * reference; otherwise undoing a stock colour recalculates everything (#1605).
 */
function keepUnchangedParts(restored: Project, current: Project): Project {
  // Meshes are large and shared with the snapshot, so they compare by reference.
  const sameMeshes = Object.keys({ ...restored.modelAssets, ...current.modelAssets })
    .every((id) => restored.modelAssets[id] === current.modelAssets[id])
  const unchanged = (Object.keys(restored) as (keyof Project)[])
    .filter((key) => key === 'modelAssets' ? sameMeshes : projectsEqual(restored[key], current[key]))
    .map((key) => [key, current[key]])
  return { ...restored, ...Object.fromEntries(unchanged) }
}

export function createHistorySlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
  _get: Parameters<StateCreator<ProjectStore>>[1],
  deps: HistorySliceDependencies,
): HistorySlice {
  const {
    normalizeProject,
  } = deps

  // Which setup the workspace is on is a view choice, not an edit (issue
  // #944): a snapshot is restored onto the face the user is looking at. When
  // the snapshot has no setup for that face — the undone edit was the one
  // that made it — the face stays in view provisionally (issue #945).
  const restoreSnapshot = (
    snapshot: Project,
    { project: current, sketchEditSession }: ProjectStore,
  ): { project: Project, diagnostics: MachineLoadDiagnostic[] } => {
    const copy = { ...cloneProject(snapshot), activeSetupId: current.activeSetupId }
    // While editing a shaped blank its source temporarily doubles as an
    // editable feature. A segment's dimension transaction can even start
    // on an unfinished profile. Only restore that draft inside its session.
    const { shaped, sourceFeatureId } = snapshot.stock
    const id = sketchEditSession?.entityId
    if (shaped && sketchEditSession?.entityType === 'feature' &&
        (id === sourceFeatureId || id === shaped.side.id) && snapshot.features.some(f => f.id === id)) {
      return { project: keepWorkspaceFace(copy, current), diagnostics: [] }
    }
    // A history snapshot is already compact, but running the same rescue seam
    // as a load means a machine it somehow still carries reaches My Machines
    // instead of being dropped when the snapshot is normalized. When the
    // library cannot store it, the restored project keeps it (#1119).
    const info: ProjectMigrationInfo = {
      retractHeightsReexpressed: 0,
      edgeEntryStrategiesReset: 0,
      machineDiagnostics: [],
      rescuedMachineDefinitions: [],
      rescueMachineDefinitions: rescueMachinesToLibrary,
    }
    const restored = normalizeProject(copy, info)
    return {
      project: keepWorkspaceFace(keepUnchangedParts(restored, current), current),
      diagnostics: info.machineDiagnostics,
    }
  }

  /** Surface a kept-machine diagnostic from a history restore, if there is one. */
  const diagnosticsPatch = (diagnostics: MachineLoadDiagnostic[]) => (
    diagnostics.some((diagnostic) => diagnostic.kind === 'machine-kept-in-project')
      ? { machineLoadDiagnostics: diagnostics }
      : {}
  )

  return {
    undo: () =>
      set((state) => {
        const previous = state.history.past.at(-1)
        if (!previous) {
          return {}
        }
        const restored = restoreSnapshot(previous, state)
        return {
          project: restored.project,
          ...diagnosticsPatch(restored.diagnostics),
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: null,
          pendingOffset: null,
          selection: sanitizeSelection(restored.project, state.selection),
          history: {
            past: state.history.past.slice(0, -1),
            future: [cloneProject(state.project), ...state.history.future].slice(0, 100),
            transactionStart: null,
          },
        }
      }),

    redo: () =>
      set((state) => {
        const next = state.history.future[0]
        if (!next) {
          return {}
        }
        const restored = restoreSnapshot(next, state)
        return {
          project: restored.project,
          ...diagnosticsPatch(restored.diagnostics),
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: null,
          pendingOffset: null,
          selection: sanitizeSelection(restored.project, state.selection),
          history: {
            past: [...state.history.past, cloneProject(state.project)].slice(-100),
            future: state.history.future.slice(1),
            transactionStart: null,
          },
        }
      }),

    beginHistoryTransaction: () =>
      set((state) => {
        if (state.history.transactionStart) {
          return {}
        }
        return {
          history: {
            ...state.history,
            transactionStart: cloneProject(state.project),
          },
        }
      }),

    commitHistoryTransaction: () =>
      set((state) => {
        const { transactionStart } = state.history
        if (!transactionStart) {
          return {}
        }
        // Switching setups inside a transaction is not a change to undo.
        if (projectsEqual({ ...transactionStart, activeSetupId: state.project.activeSetupId }, state.project)) {
          return {
            history: {
              ...state.history,
              transactionStart: null,
            },
          }
        }
        return {
          history: {
            past: [...state.history.past, cloneProject(transactionStart)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    cancelHistoryTransaction: () =>
      set((state) => {
        const { transactionStart } = state.history
        if (!transactionStart) {
          return {}
        }
        const restored = restoreSnapshot(transactionStart, state)
        return {
          project: restored.project,
          ...diagnosticsPatch(restored.diagnostics),
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: null,
          pendingOffset: null,
          selection: sanitizeSelection(restored.project, state.selection),
          history: {
            ...state.history,
            transactionStart: null,
          },
        }
      }),
  }
}
