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
 * A model taller than the stock (#1402).
 *
 * Stock is a flat box, so a part is machined in Z bands by making the model
 * taller than the stock in the lower project. Two things must hold there:
 *
 *  - 3D rough cuts nothing above the stock top: that is air.
 *  - Every rapid clears the model top, which is real material from the
 *    upper band, not the stock top.
 *
 * Run with: npx tsx src/engine/toolpaths/modelAboveStock.test.ts
 */

import { defaultTool, newProject, rectProfile, type Operation, type Project, type SketchFeature, type Tool } from '../../types/project'
import { serializeImportedMesh } from '../importedMesh'
import { projectWithFeatures } from '../../test/projectFixtures'
import { generateRoughSurfaceToolpath } from './roughSurface'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { getOperationClearance, getOperationSafeZ } from './geometry'
import type { ToolpathMove } from './types'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const EPS = 1e-6
const BOX = { minX: 20, maxX: 80, minY: 20, maxY: 60 }
const MODEL_TOP = 15

function makeTool(): Tool {
  return {
    ...defaultTool('mm', 1),
    id: 'tool1',
    name: '6 mm flat endmill',
    type: 'flat_endmill',
    diameter: 6,
    defaultStepdown: 2,
    defaultStepover: 0.4,
    maxCutDepth: 40,
  }
}

function makeOperation(kind: 'rough_surface' | 'finish_surface'): Operation {
  return {
    id: kind,
    name: kind,
    kind,
    pass: kind === 'rough_surface' ? 'rough' : 'finish',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target: { source: 'features', featureIds: ['model1'] },
    toolRef: 'tool1',
    stepdown: 2,
    stepover: 0.4,
    feed: 800,
    plungeFeed: 300,
    rpm: 18000,
    pocketPattern: kind === 'rough_surface' ? 'offset' : 'parallel',
    pocketAngle: 0,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: true,
    finishFloor: true,
    carveDepth: 1,
    maxCarveDepth: 1,
    cutDirection: 'conventional',
    machiningOrder: 'level_first',
  } as unknown as Operation
}

/** A closed box mesh from z 0 to `MODEL_TOP`, centred in the default 100 x 80 stock. */
function boxMesh(): { positions: Float32Array; index: Uint32Array } {
  const { minX, maxX, minY, maxY } = BOX
  const z0 = 0, z1 = MODEL_TOP
  const v = [
    [minX, minY, z0], [maxX, minY, z0], [maxX, maxY, z0], [minX, maxY, z0],
    [minX, minY, z1], [maxX, minY, z1], [maxX, maxY, z1], [minX, maxY, z1],
  ]
  const faces = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
  ]
  return { positions: new Float32Array(v.flat()), index: new Uint32Array(faces.flat()) }
}

function makeProject(stockThickness: number): Project {
  const { minX, maxX, minY, maxY } = BOX
  const mesh = boxMesh()
  const model: SketchFeature = {
    id: 'model1',
    name: 'Box',
    kind: 'stl',
    folderId: null,
    stl: {
      format: 'stl',
      meshAssetId: 'box-mesh',
      scale: 1,
      axisSwap: 'none',
      silhouettePaths: [[
        { x: minX, y: minY }, { x: maxX, y: minY }, { x: maxX, y: maxY }, { x: minX, y: maxY },
      ]],
    },
    sketch: {
      profile: rectProfile(minX, minY, maxX - minX, maxY - minY),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: 'model',
    z_top: MODEL_TOP,
    z_bottom: 0,
    visible: true,
    locked: false,
  } as unknown as SketchFeature

  const project = projectWithFeatures({
    ...newProject('model-above-stock', 'mm'),
    tools: [makeTool()],
    modelAssets: {
      'box-mesh': serializeImportedMesh({
        ...mesh,
        bounds: { minX, maxX, minY, maxY, minZ: 0, maxZ: MODEL_TOP },
      }, 'stl'),
    },
  }, [model])
  project.stock.thickness = stockThickness
  return project
}

/**
 * Rapids that do not descend: travels and retracts. Both run at the safe
 * height; only a rapid down toward the next cut may end lower.
 */
function retractAndTravelRapids(moves: ToolpathMove[]): ToolpathMove[] {
  return moves.filter((move) => move.kind === 'rapid' && move.to.z >= move.from.z - EPS)
}

function testRoughStaysInsideStock(): void {
  console.log('Testing 3D rough cuts nothing above the stock top...')
  const project = makeProject(6)
  const result = generateRoughSurfaceToolpath(project, makeOperation('rough_surface'))
  const cuts = result.moves.filter((move) => move.kind === 'cut')
  assert(cuts.length > 0, 'rough emitted cutting moves')
  const highest = cuts.reduce((z, move) => Math.max(z, move.from.z, move.to.z), -Infinity)
  assert(highest <= 6 + EPS, `highest rough cut at ${highest} is above the 6 mm stock top`)
  const lowest = cuts.reduce((z, move) => Math.min(z, move.to.z), Infinity)
  assert(lowest <= EPS, `rough still reaches the stock floor (lowest ${lowest})`)
}

function testRapidsClearModelTop(): void {
  console.log('Testing rapids clear a model taller than the stock...')
  const project = makeProject(6)
  const floor = MODEL_TOP + getOperationClearance(project)
  assert(Math.abs(getOperationSafeZ(project) - floor) < EPS, `safe Z ${getOperationSafeZ(project)} is model top + clearance`)
  for (const kind of ['rough_surface', 'finish_surface'] as const) {
    const result = generateFinishOrRough(project, kind)
    const rapids = retractAndTravelRapids(result.moves)
    assert(rapids.length > 0, `${kind} emitted rapids`)
    for (const move of rapids) {
      assert(move.to.z >= floor - EPS, `${kind} rapid at z ${move.to.z} is below ${floor}`)
    }
  }
}

function generateFinishOrRough(project: Project, kind: 'rough_surface' | 'finish_surface') {
  return kind === 'rough_surface'
    ? generateRoughSurfaceToolpath(project, makeOperation(kind))
    : generateFinishSurfaceToolpath(project, makeOperation(kind))
}

function testModelInsideStockUnchanged(): void {
  console.log('Testing safe Z is stock top + clearance when the model fits the stock...')
  const project = makeProject(20)
  const expected = 20 + getOperationClearance(project)
  assert(Math.abs(getOperationSafeZ(project) - expected) < EPS, `safe Z ${getOperationSafeZ(project)} is stock top + clearance`)
}

testRoughStaysInsideStock()
testRapidsClearModelTop()
testModelInsideStockUnchanged()
console.log('modelAboveStock: all tests passed')
