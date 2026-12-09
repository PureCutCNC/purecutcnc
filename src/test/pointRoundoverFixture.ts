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

import { BUNDLED_DEFINITIONS } from '../engine/gcode/definitions'
import { defaultOperationForTarget } from '../store/helpers/operationDefaults'
import { syncProjectSetups } from '../store/helpers/setups'
import { defaultTool, newProject, rectProfile, type Operation, type Project } from '../types/project'
import { projectWithFeatures } from './projectFixtures'

/** An on-edge guide at Y=0, or a centered guide for the decorative groove case. */
export function pointRoundoverProject(guideY = 0, depth = 0.25): Project {
  const base = newProject('Point-cutting roundover fixture', 'inch')
  const profile = rectProfile(0, 0, 3, 2)
  base.stock = { ...base.stock, profile, thickness: 0.75 }
  base.tools = [{
    ...defaultTool('inch'), id: 'roundover', name: 'Point roundover fixture tool',
    type: 'point_roundover', diameter: 0.5, cuttingLength: 0.5,
  }]
  const grbl = BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!
  base.meta.machineDefinitions = [grbl]
  base.meta.selectedMachineId = grbl.id

  const project = projectWithFeatures(base, [
    { id: 'body', name: 'Body', kind: 'rect', operation: 'add', visible: true, locked: false, folderId: null,
      z_top: 0.75, z_bottom: 0, sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] } },
    { id: 'guide', name: 'Roundover guide', kind: 'polygon', operation: 'line', visible: true, locked: false, folderId: null,
      z_top: 0.75, z_bottom: 0, sketch: {
        profile: { start: { x: 0.5, y: guideY }, segments: [{ type: 'line', to: { x: 2.5, y: guideY } }], closed: false },
        origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [],
      } },
  ])
  const operation: Operation = {
    ...defaultOperationForTarget(project, 'follow_line', 'finish', { source: 'features', featureIds: ['guide'] }, 0),
    id: 'round-guide', name: 'Roundover', toolRef: 'roundover',
    carveStrategy: 'direct', carveDepth: depth, entryStrategy: 'plunge', stepdown: depth,
  }
  return syncProjectSetups({ ...project, operations: [operation] })
}
