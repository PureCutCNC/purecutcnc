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

import { invalidToolCutterProfileField } from '../../taperedBallGeometry'
import { defaultPlasmaTool, isToolCompatibleWithOperation } from '../../toolPolicy'
import { isToolNumber } from '../../toolNumbers'
import { invalidToolPresetField } from '../../toolPresets'
import { projectType } from '../helpers/projectType'
import type { StateCreator } from 'zustand'
import type { Tool } from '../../types/project'
import type { ProjectStore } from '../types'
import { nextUniqueGeneratedId } from '../helpers/ids'
import { defaultTool } from '../../types/project'
import { cloneProject, normalizeTool, projectsEqual } from '../helpers/normalize'
import { toolMatchesImportedDefinition } from '../helpers/operationDefaults'

export type ToolsSlice = Pick<
  ProjectStore,
  | 'addTool'
  | 'importTools'
  | 'updateTool'
  | 'deleteTool'
  | 'duplicateTool'
>

function duplicateToolName(name: string, tools: Tool[]): string {
  const baseName = `${name} Copy`
  if (!tools.some((tool) => tool.name === baseName)) {
    return baseName
  }

  let index = 2
  while (tools.some((tool) => tool.name === `${baseName} ${index}`)) {
    index += 1
  }
  return `${baseName} ${index}`
}

/** The example torch's name, unique among the project's tools. */
function plasmaToolName(tools: Tool[]): string {
  const baseName = 'Plasma torch'
  if (!tools.some((tool) => tool.name === baseName)) {
    return baseName
  }

  let index = 2
  while (tools.some((tool) => tool.name === `${baseName} ${index}`)) {
    index += 1
  }
  return `${baseName} ${index}`
}

export function createToolsSlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
  get: Parameters<StateCreator<ProjectStore>>[1],
): ToolsSlice {

  return {
    addTool: () => {
      const state = get()
      const nextId = nextUniqueGeneratedId(state.project, 't')
      // The project type decides which family a new tool belongs to (issue #1028).
      const tool: Tool = projectType(state.project) === 'plasma'
        ? {
            ...defaultPlasmaTool(state.project.meta.units),
            id: nextId,
            name: plasmaToolName(state.project.tools),
          }
        : {
            ...defaultTool(state.project.meta.units, state.project.tools.length + 1),
            id: nextId,
          }

      set((s) => {
        const nextProject = {
          ...s.project,
          tools: [...s.project.tools, tool],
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
      })

      return nextId
    },

    importTools: (tools) => {
      const state = get()
      const imported: Tool[] = []
      let nextProject = state.project

      for (const sourceTool of tools) {
        if (nextProject.tools.some((tool) => toolMatchesImportedDefinition(tool, sourceTool))) {
          continue
        }

        const nextId = nextUniqueGeneratedId(nextProject, 't')
        const tool = normalizeTool(
          {
            ...sourceTool,
            id: nextId,
          },
          sourceTool.units,
          nextProject.tools.length,
        )

        imported.push(tool)
        nextProject = {
          ...nextProject,
          tools: [...nextProject.tools, tool],
        }
      }

      if (imported.length === 0) {
        return []
      }

      set((s) => ({
        project: {
          ...nextProject,
          meta: { ...nextProject.meta, modified: new Date().toISOString() },
        },
        history: {
          past: [...s.history.past, cloneProject(s.project)].slice(-100),
          future: [],
          transactionStart: null,
        },
      }))

      return imported.map((tool) => tool.id)
    },

    updateTool: (id, patch) =>
      set((s) => {
        const tool = s.project.tools.find((candidate) => candidate.id === id)
        if (!tool) return {}
        const nextTool = { ...tool, ...patch }
        if (tool.type !== nextTool.type) {
          if (nextTool.type !== 'bowl_tray') delete nextTool.cornerRadius
          if (nextTool.type !== 'tapered_ball_endmill') {
            delete nextTool.tipRadius
            delete nextTool.taperAngle
          }
          if (nextTool.type !== 'bowl_tray' && nextTool.type !== 'point_roundover' && nextTool.type !== 'tapered_ball_endmill') {
            delete nextTool.cuttingLength
          }
        }
        if (invalidToolCutterProfileField(nextTool)) return {}
        if (nextTool.number !== undefined && !isToolNumber(nextTool.number)) return {}
        if (nextTool.type === 'plasma') {
          if (patch.number !== undefined || patch.presets !== undefined) return {}
          delete nextTool.number
          delete nextTool.presets
        }
        if (invalidToolPresetField(nextTool.presets, nextTool.type)) return {}
        const updatedTool = nextTool.type === 'plasma' || tool.type === 'plasma'
          ? normalizeTool(nextTool, s.project.meta.units, 0)
          : nextTool
        const nextProject = {
          ...s.project,
          tools: s.project.tools.map((candidate) => candidate.id === id ? updatedTool : candidate),
          operations: s.project.operations.map((operation) =>
            operation.toolRef === id && updatedTool.type !== 'bowl_tray' && updatedTool.type !== 'point_roundover'
              && updatedTool.type !== 'tapered_ball_endmill'
              && !isToolCompatibleWithOperation(updatedTool, operation.kind)
              ? { ...operation, toolRef: null } : operation),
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

    deleteTool: (id) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          tools: s.project.tools.filter((tool) => tool.id !== id),
          operations: s.project.operations.map((operation) =>
            operation.toolRef === id ? { ...operation, toolRef: null } : operation
          ),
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

    duplicateTool: (id) => {
      const state = get()
      const sourceTool = state.project.tools.find((tool) => tool.id === id)
      if (!sourceTool) {
        return null
      }

      const nextId = nextUniqueGeneratedId(state.project, 't')
      const duplicate: Tool = {
        ...sourceTool,
        id: nextId,
        name: duplicateToolName(sourceTool.name, state.project.tools),
      }

      set((s) => ({
        project: {
          ...s.project,
          tools: [...s.project.tools, duplicate],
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
  }
}
