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

/**
 * Two linked Rest projects for the link census (#1489). They are built in code
 * because every `.camj` under `src/engine/test-fixtures/` joins the parity
 * corpus. In both, a 10 mm cutter leaves three separate areas that a 4 mm
 * linked Rest pass clears over several depths.
 */

import { defaultTool, newProject, polygonProfile, rectProfile } from '../types/project'
import type { Operation, OperationKind, Point, Project, SketchFeature } from '../types/project'
import { defaultOperationForTarget } from '../store/helpers/operationDefaults'
import { projectWithFeatures } from './projectFixtures'

const STOCK_TOP = 12
const FLOOR = 2

/** Three slots, 6 mm wide, reaching 16 mm out from the y = `edge` line. */
function slots(edge: number, direction: 1 | -1): Point[] {
  return [20, 50, 80].flatMap((x) => [
    { x: x - 3, y: edge },
    { x: x - 3, y: edge + 16 * direction },
    { x: x + 3, y: edge + 16 * direction },
    { x: x + 3, y: edge },
  ])
}

function restProject(name: string, kind: OperationKind, featureOperation: SketchFeature['operation'], outline: Point[]): Project {
  const blank = newProject(name, 'mm')
  const base: Project = {
    ...blank,
    meta: { ...blank.meta, units: 'mm' },
    stock: { ...blank.stock, shape: 'block', profile: rectProfile(0, 0, 100, 80), thickness: STOCK_TOP },
    tools: [10, 4].map((diameter, index) => ({
      ...defaultTool('mm', index + 1), id: `cutter-${diameter}`, name: `Cutter ${diameter}`,
      type: 'flat_endmill' as const, diameter, maxCutDepth: 20,
    })),
  }
  const project = projectWithFeatures(base, [{
    id: 'outline', name: 'Outline', kind: 'polygon', folderId: null, operation: featureOperation,
    z_top: STOCK_TOP, z_bottom: FLOOR, visible: true, locked: false,
    sketch: { profile: polygonProfile(outline), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  }])
  const rough: Operation = {
    ...defaultOperationForTarget(project, kind, 'rough', { source: 'features', featureIds: ['outline'] }, 0),
    id: 'rough', name: 'Rough', toolRef: 'cutter-10', enabled: true, showToolpath: true,
    stepdown: 2.5, stepover: 0.4, stockToLeaveRadial: 0, stockToLeaveAxial: 0,
    feed: 1200, plungeFeed: 300,
    pocketPattern: 'offset', cornerRelief: 'none', entryStrategy: 'plunge',
  }
  const rest: Operation = {
    ...rough, id: 'rest', name: 'Rest', toolRef: 'cutter-4', chainLink: { role: 'rest', rootId: rough.id },
  }
  return { ...project, operations: [rough, rest] }
}

/** A pocket with three narrow arms: three leftover areas at every depth. */
export function restPocketProject(): Project {
  return restProject('Rest pocket', 'pocket', 'subtract', [
    { x: 8, y: 10 }, { x: 92, y: 10 }, { x: 92, y: 45 }, ...slots(45, 1).reverse(), { x: 8, y: 45 },
  ])
}

/** An outside profile with three narrow notches the large cutter cannot enter. */
export function restProfileProject(): Project {
  return restProject('Rest profile', 'edge_route_outside', 'add', [
    { x: 8, y: 15 }, { x: 92, y: 15 }, { x: 92, y: 60 }, ...slots(60, -1).reverse(), { x: 8, y: 60 },
  ])
}

/** Every built-in census project, by the name it is reported under. */
export const LINK_CENSUS_FIXTURES: Readonly<Record<string, () => Project>> = {
  'fixture:rest-pocket': restPocketProject,
  'fixture:rest-profile': restProfileProject,
}
