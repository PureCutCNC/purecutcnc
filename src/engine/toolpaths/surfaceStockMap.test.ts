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
 * Tests for SurfaceInProcessStockMap and preceding surface stock discovery.
 *
 * Run with: npx tsx src/engine/toolpaths/surfaceStockMap.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTool, newProject, rectProfile, type Operation, type Project, type SketchFeature, type Tool } from '../../types/project'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { projectWithFeatures } from '../../test/projectFixtures'
import { taperedBallGeometry, taperedBallSurfaceOffset } from '../../taperedBallGeometry'
import { cutterSurfaceZ } from '../simulation/tools'
import { buildHeightMap } from './finishSurfaceParallel'
import { normalizeToolForProject } from './geometry'
import {
  applyToolpathToSurfaceStockMap,
  buildSurfaceInProcessStockMap,
  createSurfaceStockMap,
  precedingSurfaceStockOperations,
} from './surfaceStockMap'
import type { NormalizedTool, ToolpathMove } from './types'

function makeTaperedTool(id: string, diameterMm: number, tipRadiusMm: number, taperDeg: number, cuttingLengthMm: number): NormalizedTool {
  const tool: Tool = {
    ...defaultTool('mm', 1),
    id,
    name: id,
    type: 'tapered_ball_endmill',
    diameter: diameterMm,
    tipRadius: tipRadiusMm,
    taperAngle: taperDeg,
    cuttingLength: cuttingLengthMm,
  }
  const project = newProject('StockMap', 'mm')
  return normalizeToolForProject(tool, project)
}

function makeSimpleTool(id: string, type: Tool['type'], diameterMm: number, vBitAngle: number | null = null): NormalizedTool {
  const tool: Tool = {
    ...defaultTool('mm', 1),
    id,
    name: id,
    type,
    diameter: diameterMm,
    vBitAngle,
  }
  const project = newProject('StockMap', 'mm')
  return normalizeToolForProject(tool, project)
}

function makeStlBox(id: string, minX: number, minY: number, maxX: number, maxY: number): SketchFeature {
  return {
    id,
    name: id,
    kind: 'stl',
    folderId: null,
    operation: 'model',
    z_top: 10,
    z_bottom: 0,
    visible: true,
    locked: false,
    sketch: {
      profile: rectProfile(minX, minY, maxX - minX, maxY - minY),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
  }
}

test('createSurfaceStockMap initializes stock top and interpolates bilinearly', () => {
  const map = createSurfaceStockMap({
    width: 4,
    height: 4,
    minX: 0,
    minY: 0,
    cellSize: 1,
    initialStockZ: 12,
  })
  assert.equal(map.stockZ.length, 16)
  assert.equal(map.sampleStockZ(2, 2), 12)

  // Cell centres are at (0.5, 0.5), (1.5, 0.5), etc.
  map.stockZ[0 * 4 + 0] = 10
  map.stockZ[0 * 4 + 1] = 14
  map.stockZ[1 * 4 + 0] = 10
  map.stockZ[1 * 4 + 1] = 14
  assert.ok(Math.abs(map.sampleStockZ(1.0, 1.0) - 12.0) < 1e-5)
  assert.ok(Math.abs(map.sampleStockZ(0.5, 0.5) - 10.0) < 1e-5)
  assert.ok(Math.abs(map.sampleStockZ(1.5, 0.5) - 14.0) < 1e-5)
})

test('applyToolpathToSurfaceStockMap matches tapered_ball_endmill profile and ignores rapids', () => {
  const map = createSurfaceStockMap({
    width: 40,
    height: 40,
    minX: -10,
    minY: -10,
    cellSize: 0.5,
    initialStockZ: 20,
  })
  const tapered = makeTaperedTool('tb', 6.35, 0.79375, 5, 10)
  const profile = tapered.taperedBall
  assert.ok(profile)

  // Rapid move at Z=1 must not alter stockZ.
  applyToolpathToSurfaceStockMap(map, tapered, [
    { kind: 'rapid', from: { x: 0, y: 0, z: 1 }, to: { x: 5, y: 0, z: 1 } },
  ])
  for (let i = 0; i < map.stockZ.length; i += 1) {
    assert.equal(map.stockZ[i], 20)
  }

  // Stationary plunge at (0, 0) to Z=2.
  applyToolpathToSurfaceStockMap(map, tapered, [
    { kind: 'plunge', from: { x: 0, y: 0, z: 20 }, to: { x: 0, y: 0, z: 2 } },
  ])

  for (let r = 0; r < map.height; r += 1) {
    const cy = map.minY + (r + 0.5) * map.cellSize
    for (let c = 0; c < map.width; c += 1) {
      const cx = map.minX + (c + 0.5) * map.cellSize
      const d = Math.hypot(cx, cy)
      const actual = map.stockZ[r * map.width + c]
      if (d > tapered.radius + 1e-9) {
        assert.equal(actual, 20)
      } else {
        const expected = 2 + taperedBallSurfaceOffset(profile, d)
        assert.ok(Math.abs(actual - expected) < 1e-4, `at d=${d}: got ${actual}, expected ${expected}`)
      }
    }
  }
})

test('sloped 3D moves match independent dense-sampling oracle across tapered ball, ball, flat, and V-bit', () => {
  const tapered = makeTaperedTool('tb', 6.35, 0.79375, 5, 3.0)
  const ball = makeSimpleTool('ball', 'ball_endmill', 6.35)
  const flat = makeSimpleTool('flat', 'flat_endmill', 6.0)
  const vbit = makeSimpleTool('vbit', 'v_bit', 6.0, 60)

  const moves: ToolpathMove[] = [
    { kind: 'cut', from: { x: 2, y: 5, z: 2 }, to: { x: 14, y: 5, z: 8 } },
    { kind: 'cut', from: { x: 14, y: 11, z: 9 }, to: { x: 2, y: 11, z: 3 } },
  ]

  for (const tool of [tapered, ball, flat, vbit]) {
    const map = createSurfaceStockMap({
      width: 36,
      height: 36,
      minX: -2,
      minY: -2,
      cellSize: 0.5,
      initialStockZ: 15,
    })
    applyToolpathToSurfaceStockMap(map, tool, moves, 0)

    const samples = 2400
    for (let r = 0; r < map.height; r += 1) {
      const cy = map.minY + (r + 0.5) * map.cellSize
      for (let c = 0; c < map.width; c += 1) {
        const cx = map.minX + (c + 0.5) * map.cellSize
        let oracle = 15
        for (const move of moves) {
          for (let s = 0; s <= samples; s += 1) {
            const t = s / samples
            const mx = move.from.x + (move.to.x - move.from.x) * t
            const my = move.from.y + (move.to.y - move.from.y) * t
            const mz = move.from.z + (move.to.z - move.from.z) * t
            const d = Math.hypot(cx - mx, cy - my)
            const surf = cutterSurfaceZ(tool.type, tool.radius, mz, d, tool.vBitAngle, tool.taperedBall ?? undefined)
            if (surf !== null) oracle = Math.min(oracle, Math.max(0, surf))
          }
        }
        const got = map.stockZ[r * map.width + c]
        assert.ok(
          Math.abs(got - oracle) < 0.003,
          `${tool.type} at (${cx},${cy}): got ${got}, oracle ${oracle}`,
        )
      }
    }
  }
})

test('buildSurfaceInProcessStockMap accumulates rough_surface, surface_clean, and finish_surface monotonically', () => {
  const heightMap = buildHeightMap(
    new Float32Array([0, 0, 0, 20, 0, 0, 20, 20, 0, 0, 20, 0]),
    new Uint32Array([0, 1, 2, 0, 2, 3]),
    { minX: 0, maxX: 20, minY: 0, maxY: 20 },
    0.5,
  )
  const roughFlat = makeSimpleTool('flat6', 'flat_endmill', 6)
  const cleanFlat = makeSimpleTool('flat10', 'flat_endmill', 10)
  const finishBall = makeSimpleTool('ball6', 'ball_endmill', 6)
  const finishTaper = makeTaperedTool('tb', 6.35, 0.79375, 5, 10)
  assert.ok(taperedBallGeometry({ diameter: 6.35, tipRadius: 0.79375, taperAngle: 5, cuttingLength: 10 }))

  const mapAfterRough = buildSurfaceInProcessStockMap({
    heightMap,
    initialStockZ: 15,
    passes: [
      { tool: cleanFlat, moves: [{ kind: 'cut', from: { x: 0, y: 10, z: 12 }, to: { x: 20, y: 10, z: 12 } }] },
      { tool: roughFlat, moves: [{ kind: 'cut', from: { x: 4, y: 10, z: 8 }, to: { x: 16, y: 10, z: 8 } }] },
    ],
    stockFloorZ: 0,
  })
  const mapAfterFinish = buildSurfaceInProcessStockMap({
    heightMap,
    initialStockZ: 15,
    passes: [
      { tool: cleanFlat, moves: [{ kind: 'cut', from: { x: 0, y: 10, z: 12 }, to: { x: 20, y: 10, z: 12 } }] },
      { tool: roughFlat, moves: [{ kind: 'cut', from: { x: 4, y: 10, z: 8 }, to: { x: 16, y: 10, z: 8 } }] },
      { tool: finishBall, moves: [{ kind: 'cut', from: { x: 6, y: 10, z: 4 }, to: { x: 14, y: 10, z: 4 } }] },
      { tool: finishTaper, moves: [{ kind: 'cut', from: { x: 10, y: 10, z: 2 }, to: { x: 10, y: 10, z: 2 } }] },
    ],
    stockFloorZ: 0,
  })

  for (let i = 0; i < mapAfterRough.stockZ.length; i += 1) {
    assert.ok(mapAfterFinish.stockZ[i] <= mapAfterRough.stockZ[i] + 1e-6)
    assert.ok(mapAfterFinish.stockZ[i] >= 0)
  }
  assert.ok(mapAfterFinish.sampleStockZ(10, 10) < 2.5)
  assert.ok(mapAfterFinish.sampleStockZ(1, 10) <= 12.1)
  assert.equal(mapAfterFinish.sampleStockZ(1, 1), 15)
})

test('precedingSurfaceStockOperations selects only enabled same-setup same-target ops before root', () => {
  const base = newProject('Preceding Surface Ops', 'mm')
  const modelA = makeStlBox('model-a', 0, 0, 40, 40)
  const modelB = makeStlBox('model-b', 60, 0, 100, 40)
  const setup2 = {
    id: 'setup-2',
    name: 'Bottom',
    orientation: { axis: 'x' as const, angleDeg: 180 },
    indexing: 'manual' as const,
    registration: [],
    notes: '',
    operationIds: [],
  }
  const projectBase: Project = projectWithFeatures({
    ...base,
    setups: [...base.setups, setup2],
  }, [modelA, modelB])
  const setup1Id = projectBase.setups[0].id

  const mk = (id: string, kind: Operation['kind'], targetIds: string[], overrides: Partial<Operation> = {}): Operation => ({
    ...defaultOperationForTarget(projectBase, kind, kind === 'rough_surface' || kind === 'surface_clean' ? 'rough' : 'finish', { source: 'features', featureIds: targetIds }, 0),
    id,
    name: id,
    setupId: setup1Id,
    enabled: true,
    ...overrides,
  })

  const cleanStock = mk('clean-stock', 'surface_clean', [], { target: { source: 'stock' } })
  const roughA = mk('rough-a', 'rough_surface', ['model-a'])
  const roughADisabled = mk('rough-a-off', 'rough_surface', ['model-a'], { enabled: false })
  const roughAOtherSetup = mk('rough-a-s2', 'rough_surface', ['model-a'], { setupId: 'setup-2' })
  const roughB = mk('rough-b', 'rough_surface', ['model-b'])
  const rootFinish = mk('finish-a', 'finish_surface', ['model-a'])
  const restFinish = mk('finish-a-rest', 'finish_surface', ['model-a'], {
    chainLink: { rootId: 'finish-a', role: 'rest' },
  })
  const roughAfter = mk('rough-after', 'rough_surface', ['model-a'])

  const project: Project = {
    ...projectBase,
    operations: [cleanStock, roughA, roughADisabled, roughAOtherSetup, roughB, rootFinish, restFinish, roughAfter],
  }

  const found = precedingSurfaceStockOperations(project, restFinish)
  assert.deepEqual(
    found.map((op) => op.id),
    ['clean-stock', 'rough-a'],
  )
})

test('precedingSurfaceStockOperations includes valid linked rough_surface rest children and excludes invalid-chain children', () => {
  const base = newProject('Preceding Linked Roughs', 'mm')
  const modelA = makeStlBox('model-a', 0, 0, 40, 40)
  const modelB = makeStlBox('model-b', 60, 0, 100, 40)
  const projectBase: Project = projectWithFeatures(base, [modelA, modelB])
  const setup1Id = projectBase.setups[0].id

  const mk = (id: string, kind: Operation['kind'], targetIds: string[], overrides: Partial<Operation> = {}): Operation => ({
    ...defaultOperationForTarget(projectBase, kind, kind === 'rough_surface' ? 'rough' : 'finish', { source: 'features', featureIds: targetIds }, 0),
    id,
    name: id,
    setupId: setup1Id,
    enabled: true,
    ...overrides,
  })

  const roughA = mk('rough-a', 'rough_surface', ['model-a'])
  const roughARest1 = mk('rough-a-rest-1', 'rough_surface', ['model-a'], {
    chainLink: { rootId: 'rough-a', role: 'rest' },
  })
  const roughARest2 = mk('rough-a-rest-2', 'rough_surface', ['model-a'], {
    chainLink: { rootId: 'rough-a', role: 'rest' },
  })
  const roughOrphan = mk('rough-orphan', 'rough_surface', ['model-a'], {
    chainLink: { rootId: 'missing-root', role: 'rest' },
  })
  const roughB = mk('rough-b', 'rough_surface', ['model-b'])
  const roughBRest = mk('rough-b-rest', 'rough_surface', ['model-b'], {
    chainLink: { rootId: 'rough-b', role: 'rest' },
  })
  const roughADisabled = mk('rough-a-off', 'rough_surface', ['model-a'], { enabled: false })
  const roughADisabledRest = mk('rough-a-off-rest', 'rough_surface', ['model-a'], {
    enabled: true, // invalid: child enabled !== root enabled
    chainLink: { rootId: 'rough-a-off', role: 'rest' },
  })
  const finishRoot = mk('finish-a', 'finish_surface', ['model-a'])
  const finishRest = mk('finish-a-rest', 'finish_surface', ['model-a'], {
    chainLink: { rootId: 'finish-a', role: 'rest' },
  })

  const project: Project = {
    ...projectBase,
    operations: [
      roughA,
      roughARest1,
      roughARest2,
      roughOrphan,
      roughB,
      roughBRest,
      roughADisabled,
      roughADisabledRest,
      finishRoot,
      finishRest,
    ],
  }

  assert.deepEqual(
    precedingSurfaceStockOperations(project, finishRoot).map((op) => op.id),
    ['rough-a', 'rough-a-rest-1', 'rough-a-rest-2'],
  )
  assert.deepEqual(
    precedingSurfaceStockOperations(project, finishRest).map((op) => op.id),
    ['rough-a', 'rough-a-rest-1', 'rough-a-rest-2'],
  )
})
