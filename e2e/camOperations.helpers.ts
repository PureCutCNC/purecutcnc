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

import type { Page } from '@playwright/test'
import { seedProject } from './helpers'

function resolvedRectProfile(cx: number, cy: number, w: number, h: number) {
  return {
    start: { x: cx, y: cy },
    segments: [
      { type: 'line' as const, to: { x: cx + w, y: cy } },
      { type: 'line' as const, to: { x: cx + w, y: cy + h } },
      { type: 'line' as const, to: { x: cx, y: cy + h } },
      { type: 'line' as const, to: { x: cx, y: cy } },
    ],
    closed: true,
  }
}

function buildCamQuickOperationProjectJson(): string {
  const now = '2026-01-01T00:00:00.000Z'
  const stockW = 180
  const stockH = 120
  return JSON.stringify({
    version: '3.0',
    meta: {
      name: 'CAM Quick Operation E2E Fixture',
      created: now,
      modified: now,
      units: 'inch',
      showFeatureInfo: true,
      showDimensions: true,
      copyMode: 'reference',
      maxTravelZ: 2,
      operationClearanceZ: 0.2,
      clampClearanceXY: 0.5,
      clampClearanceZ: 0.2,
      machineDefinitions: [],
      selectedMachineId: null,
    },
    grid: {
      extent: 200,
      majorSpacing: 1,
      minorSpacing: 0.25,
      snapEnabled: false,
      snapIncrement: 0.25,
      visible: true,
    },
    stock: {
      profile: resolvedRectProfile(0, 0, stockW, stockH),
      thickness: 2,
      material: 'aluminum_6061',
      color: '#b9a83c',
      visible: true,
      origin: { x: 0, y: 0 },
    },
    origin: { name: 'Origin', x: stockW / 2, y: stockH / 2, z: 2, visible: true },
    backdrop: null,
    dimensions: {},
    annotations: [],
    modelAssets: {},
    featureDefinitions: {
      'def-machinable-add': {
        id: 'def-machinable-add',
        kind: 'rect',
        profile: resolvedRectProfile(0, 0, 60, 40),
        dimensions: [],
        text: null,
        stl: null,
        operation: 'add',
      },
      'def-carve-target': {
        id: 'def-carve-target',
        kind: 'rect',
        profile: resolvedRectProfile(0, 0, 40, 8),
        dimensions: [],
        text: null,
        stl: null,
        operation: 'subtract',
      },
      'def-drill-target': {
        id: 'def-drill-target',
        kind: 'circle',
        profile: {
          start: { x: 10, y: 0 },
          segments: [
            { type: 'circle', center: { x: 0, y: 0 }, to: { x: 10, y: 0 }, clockwise: true },
          ],
          closed: true,
        },
        dimensions: [],
        text: null,
        stl: null,
        operation: 'subtract',
      },
      // An imported model — the only feature kind that offers 3D surface
      // quick operations, so the 2D/3D grouping has something to group.
      'def-imported-model': {
        id: 'def-imported-model',
        kind: 'stl',
        profile: resolvedRectProfile(0, 0, 40, 20),
        dimensions: [],
        text: null,
        stl: {
          format: 'stl',
          scale: 1,
          axisSwap: 'none',
          silhouettePaths: [[
            { x: 0, y: 0 },
            { x: 40, y: 0 },
            { x: 40, y: 20 },
            { x: 0, y: 20 },
          ]],
        },
        operation: 'model',
      },
    },
    features: [
      {
        id: 'f-machinable-add',
        name: 'Machinable Add',
        definitionId: 'def-machinable-add',
        transform: { a: 1, b: 0, c: 0, d: 1, e: 30, f: 30 },
        constraints: [],
        folderId: null,
        z_top: 5,
        z_bottom: 0,
        visible: true,
        locked: false,
      },
      {
        id: 'f-carve-target',
        name: 'Carve Target',
        definitionId: 'def-carve-target',
        transform: { a: 1, b: 0, c: 0, d: 1, e: 100, f: 30 },
        constraints: [],
        folderId: null,
        z_top: 2,
        z_bottom: 1.5,
        visible: true,
        locked: false,
      },
      {
        id: 'f-drill-target',
        name: 'Drill Target',
        definitionId: 'def-drill-target',
        transform: { a: 1, b: 0, c: 0, d: 1, e: 140, f: 60 },
        constraints: [],
        folderId: null,
        z_top: 2,
        z_bottom: 1,
        visible: true,
        locked: false,
      },
      {
        id: 'f-imported-model',
        name: 'Imported Model',
        definitionId: 'def-imported-model',
        transform: { a: 1, b: 0, c: 0, d: 1, e: 30, f: 80 },
        constraints: [],
        folderId: null,
        z_top: 5,
        z_bottom: 0,
        visible: true,
        locked: false,
      },
    ],
    featureFolders: [],
    featureTree: [],
    global_constraints: [],
    tools: [],
    operations: [],
    tabs: [],
    clamps: [],
    ai_history: [],
  })
}

const CAM_QUICK_OPERATION_FIXTURE_JSON = buildCamQuickOperationProjectJson()

/**
 * The fixture's raw JSON, for specs that need to vary it (issue #1028's
 * project-type smoke seeds it with a machine and a stored project type).
 */
export const camQuickOperationProjectJson = CAM_QUICK_OPERATION_FIXTURE_JSON

export async function seedCamQuickOperationProject(page: Page): Promise<void> {
  await seedProject(page, CAM_QUICK_OPERATION_FIXTURE_JSON)
}

/**
 * The same project with one tab under Carve Target that sits below any cut a
 * pocket makes there (tab z 0 -> 1, cut z 1.5 -> 2), so an operation on that
 * feature reliably reports a toolpath warning (#837).
 */
export async function seedCamQuickOperationProjectWithLowTab(page: Page): Promise<void> {
  const project = JSON.parse(CAM_QUICK_OPERATION_FIXTURE_JSON) as { tabs: unknown[] }
  project.tabs = [{
    id: 'tb-low', name: 'Low Tab', x: 95, y: 25, w: 10, h: 10, z_top: 1, z_bottom: 0, visible: true,
  }]
  await seedProject(page, JSON.stringify(project))
}

/**
 * The same project with Carve Target shrunk to 4 x 2 in. A seeded-circle
 * pocket on the full 40 x 8 in target is ~283k moves and ~42 s of synchronous
 * generation (#908); this size still generates real seeded toolpaths in ~1 s.
 */
/**
 * A seeded quick-operation project reduced to Machinable Add, 0.25 in tall.
 * An outside route ramps in from clearance on every depth pass, so a fine
 * preset stepdown on the full 5 in feature is ~822k moves, and drawing that on
 * a 2-vCPU runner blocked the page past the test timeout (#1418).
 */
export function withShallowMachinableAdd<T extends { features: Array<{ id: string }> }>(project: T): T {
  const features = project.features
    .filter((feature) => feature.id === 'f-machinable-add')
    .map((feature) => ({ ...feature, z_top: 0.25, z_bottom: 0 }))
  return { ...project, features }
}

export async function seedCamQuickOperationProjectWithSmallCarveTarget(page: Page): Promise<void> {
  const project = JSON.parse(CAM_QUICK_OPERATION_FIXTURE_JSON) as {
    featureDefinitions: Record<string, { profile: unknown }>
  }
  project.featureDefinitions['def-carve-target'].profile = resolvedRectProfile(0, 0, 4, 2)
  await seedProject(page, JSON.stringify(project))
}
