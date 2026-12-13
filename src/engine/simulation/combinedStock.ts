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

import { isBarStock } from '../../types/barStock'
import type { MachiningSetup, Project } from '../../types/project'
import { findOperationTool } from '../../toolPolicy'
import { normalizeToolForProject } from '../toolpaths/geometry'
import type { ToolpathResult } from '../toolpaths/types'
import { setupFrame } from '../setupOrientation'
import { toolpathInSetupFrame } from '../setupFrameProject'
import { bandFrame, priorSetups } from '../zBands'
import { replayItemsIntoGrid } from './replay'
import { seedBlank } from './grid'
import type { SimulationGrid, SimulationReplayItem } from './types'

export function isCombined(project: Project): boolean {
  return !!project.bands || (project.meta.projectType === 'milling' && (project.setups?.length ?? 0) > 1 && !isBarStock(project.stock))
}

export function precedingOperations(project: Project, setup: MachiningSetup) {
  return priorSetups(project, setup).flatMap(previous =>
    project.operations.filter(op => op.setupId === previous.id && op.enabled && op.toolRef))
}

/** Canonical moves are projected onto the current face's lattice, avoiding a
 * second rounding of the mesh at each flip. Opposing cuts lower a second map
 * measured from the reverse face. Empty columns stay empty in either view. */
export function withStartingStock(project: Project, setup: MachiningSetup, paths: ReadonlyMap<string, ToolpathResult>): Project {
  const prior = precedingOperations(project, setup)
  if (!project.bands && !prior.length) return project
  const { glued, height, base, bottom, tabs, zero } = bandFrame(project, setup)
  const floor = glued ? base : 0
  const ceiling = glued ? base + height : project.stock.thickness
  const frame = bottom ? setupFrame(setup.orientation, project.stock) : undefined
  const seed = (grid: SimulationGrid) => {
    grid.stockBottomZ = floor
    grid.stockTopZ = ceiling
    const { topZ } = grid
    for (let i = 0; i < topZ.length; i++) topZ[i] = topZ[i] > 0 ? ceiling : floor
    if (!prior.length) return
    const opposite: SimulationGrid = { ...grid, topZ: topZ.slice(), winners: undefined,
      moveTable: undefined, edgeCrossings: undefined }
    const reflect = (z: number) => floor + ceiling - z
    for (const op of prior) {
      const path = paths.get(op.id)
      const tool = findOperationTool(project, op)
      if (!path || !tool) continue
      const source = project.setups.find(s => s.id === op.setupId)
      const reverse = source?.orientation.angleDeg !== setup.orientation.angleDeg
      const local = toolpathInSetupFrame(path, frame)
      const normalized = normalizeToolForProject(tool, project)
      const item: SimulationReplayItem = {
        operationId: op.id, operationName: op.name, toolRef: tool.id, toolType: tool.type,
        toolRadius: normalized.radius, vBitAngle: normalized.vBitAngle, bowlTray: normalized.bowlTray,
        toolpath: !reverse ? local : { ...local, moves: local.moves.map(move => ({
          ...move, from: { ...move.from, z: reflect(move.from.z) }, to: { ...move.to, z: reflect(move.to.z) },
        })) },
      }
      replayItemsIntoGrid(reverse ? opposite : grid, [item])
    }
    grid.bottomZ = opposite.topZ
    for (let i = 0; i < topZ.length; i++) {
      const lower = grid.bottomZ[i] = Math.max(floor, reflect(grid.bottomZ[i]))
      if (topZ[i] <= lower + 1e-6) topZ[i] = floor
    }
    grid.initialTopZ = topZ.slice()
  }
  const seeded = { ...project, tabs, origin: glued ? { ...project.origin, z: zero } : project.origin, [seedBlank]: seed }
  return seeded
}
