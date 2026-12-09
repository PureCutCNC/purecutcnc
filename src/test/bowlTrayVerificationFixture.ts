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
import { defaultTool, newProject, rectProfile, type Operation, type Project, type SketchFeature } from '../types/project'
import { projectWithFeatures } from './projectFixtures'

function rectangle(id: string, operation: SketchFeature['operation'], x: number, y: number, width: number, height: number, floor: number): SketchFeature {
  return {
    id, name: id, kind: 'rect', folderId: null, operation, visible: true, locked: false,
    z_top: 0.75, z_bottom: floor,
    sketch: { profile: rectProfile(x, y, width, height), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  }
}

/** A square CAD recess and an open engraving guide over otherwise solid stock. */
export function bowlTrayVerificationProject(): Project {
  const base = newProject('Verify bowl/tray', 'inch')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, 5, 4), thickness: 0.75 }
  base.origin = { name: 'Recess origin', x: 0.25, y: 3.75, z: 0.55, visible: true }
  base.tools = [
    { ...defaultTool('inch', 1), id: 'small-bowl', name: '7/16 inch bowl', type: 'bowl_tray',
      diameter: 7 / 16, cornerRadius: 1 / 8, cuttingLength: 5 / 16, maxCutDepth: 5 / 16 },
    { ...defaultTool('inch', 2), id: 'large-bowl', name: '3/4 inch bowl', type: 'bowl_tray',
      diameter: 3 / 4, cornerRadius: 1 / 4, cuttingLength: 5 / 8, maxCutDepth: 5 / 8 },
    { ...defaultTool('inch', 3), id: 'flat', diameter: 3 / 4, maxCutDepth: 5 / 8 },
  ]
  const grbl = BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!
  base.meta.machineDefinitions = [grbl]
  base.meta.selectedMachineId = grbl.id

  const guide: SketchFeature = {
    id: 'guide', name: 'Engraving guide', kind: 'polygon', folderId: null, operation: 'subtract', visible: true, locked: false,
    z_top: 0.75, z_bottom: 0,
    sketch: {
      profile: { start: { x: 0.75, y: 3.25 }, segments: [{ type: 'line', to: { x: 3.25, y: 3.25 } }], closed: false },
      origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [],
    },
  }
  const project = projectWithFeatures(base, [
    rectangle('body', 'add', 0, 0, 5, 4, 0),
    rectangle('recess', 'subtract', 0.5, 0.5, 3, 2, 0.5),
    guide,
  ])
  const pocket: Operation = {
    ...defaultOperationForTarget(project, 'pocket', 'rough', { source: 'features', featureIds: ['recess'] }, 0),
    id: 'bowl-pocket', name: 'Bowl pocket', toolRef: 'small-bowl', stepdown: 0.1, stepover: 0.5,
    pocketPattern: 'trochoidal', entryStrategy: 'plunge', trochoidalCutWidth: (7 / 16) * 1.4, trochoidalAdvance: 0.08,
  }
  const engrave: Operation = {
    ...defaultOperationForTarget(project, 'follow_line', 'rough', { source: 'features', featureIds: ['guide'] }, 1),
    id: 'bowl-engrave', name: 'Bowl engraving', toolRef: 'large-bowl', carveStrategy: 'direct',
    carveDepth: 0.0625, stepdown: 0.0625, entryStrategy: 'plunge',
  }
  return syncProjectSetups({ ...project, operations: [pocket, engrave] })
}
