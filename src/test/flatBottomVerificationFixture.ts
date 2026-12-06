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

function feature(id: string, operation: 'add' | 'subtract', x: number, y: number, w: number, h: number, floorZ: number): SketchFeature {
  return {
    id, name: id, kind: 'rect', folderId: null, visible: true, locked: false, operation, z_top: 10, z_bottom: floorZ,
    sketch: { profile: rectProfile(x, y, w, h), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  }
}

/** Rectangular panel inside wider stock, with a 60-degree bevel around a pocket. */
export function flatBottomVerificationProject(): Project {
  const base = newProject('Verify Flat-bottom V-carve', 'mm')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, 60, 40), thickness: 10 }
  base.tools = [
    { ...defaultTool('mm', 1), id: 'flat', diameter: 3, maxCutDepth: 12 },
    { ...defaultTool('mm', 2), id: 'cone', type: 'v_bit', diameter: 12, vBitAngle: 60, maxCutDepth: 8 },
  ]
  const grbl = BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!
  base.meta.machineDefinitions = [grbl]
  base.meta.selectedMachineId = grbl.id
  const project = projectWithFeatures(base, [
    feature('Panel', 'add', 4, 0, 52, 40, 0),
    feature('Pocket', 'subtract', 20, 10, 20, 20, 6),
    feature('Uncut hole', 'subtract', 8, 12, 4, 4, 0),
  ])
  const target = { source: 'features' as const, featureIds: ['Pocket'] }
  const root: Operation = {
    ...defaultOperationForTarget(project, 'pocket', 'rough', target, 0),
    id: 'flat-clearance', name: 'Flat-bottom V-carve', toolRef: 'flat', stepdown: 2, stepover: 0.4,
    flatBottomVCarve: {}, arcFittingEnabled: false, showToolpath: true,
  }
  const finish: Operation = {
    ...defaultOperationForTarget(project, 'v_carve_medial', 'finish', target, 1),
    id: 'flat-walls', name: 'V-bit wall finishing', toolRef: 'cone', maxCarveDepth: 4,
    chainLink: { rootId: root.id, role: 'required' }, arcFittingEnabled: false, showToolpath: true,
  }
  return syncProjectSetups({ ...project, operations: [root, finish] })
}
