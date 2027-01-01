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
 * Hollow and rim shading (issue #1600, step 2): which cells are compared, and
 * which materials read the result. The values the pass writes are checked on a
 * graphics card in `e2e/sharpSimulation.smoke.spec.ts`.
 *
 * Run with: npx tsx src/engine/simulation/reliefShade.test.ts
 */

import assert from 'node:assert/strict'
import * as THREE from 'three'
import { newProject, roundStock } from '../../types/project'
import { aroundFrame, unrolledProject } from '../aroundFrame'
import { createSimulationGrid } from './grid'
import { reliefOffsets, reliefReach } from './reliefShade'
import { buildSimulationStockScene } from './simulationScene'

// The reach is the same distance on the stock at most Detail settings.
{
  const side = 300
  const distance = (cells: number): number => reliefReach({ cellSize: side / cells }, side) * side / cells
  assert(Math.abs(distance(1000) - distance(2000)) < 0.1 * distance(1000), 'the reach does not follow the cell size')
  assert.equal(reliefReach({ cellSize: side / 100 }, side), 6, 'coarse stock still compares a few cells')
  assert.equal(reliefReach({ cellSize: side / 100000 }, side), 24, 'a sharp view does not reach past the tested cells')
  assert.equal(reliefReach({ cellSize: side / 100000 }, side, 56), 56, 'fine cells reach as far on screen')
}

// Every compared cell is another cell within reach, and counts less further out.
for (const reach of [6, 12, 24]) {
  const offsets = reliefOffsets(reach)
  for (const { x, y, weight } of offsets) {
    assert(x !== 0 || y !== 0, 'a cell is not compared with itself')
    assert(Number.isInteger(x) && Number.isInteger(y) && Math.max(Math.abs(x), Math.abs(y)) <= reach, 'a whole cell within reach')
    assert(weight > 0 && weight <= 1, 'a positive weight')
  }
  const last = offsets[offsets.length - 1]
  assert(last.weight < 0.35 && last.weight < offsets[0].weight, 'the effect fades out towards the reach')
}

// The surface and the walls of a flat stock read one texture; a wrapped bar has none.
{
  const materials = (object: THREE.Object3D): THREE.ShaderMaterial[] => {
    const found: THREE.ShaderMaterial[] = []
    object.traverse((child) => {
      if (child instanceof THREE.Mesh && child.material instanceof THREE.ShaderMaterial) found.push(child.material)
    })
    return found
  }
  const color = new THREE.Color(0x8899aa)
  const flat = buildSimulationStockScene(createSimulationGrid(newProject()), color)
  assert(flat.relief, 'a flat stock has the shading')
  const shaded = materials(flat.group)
  assert(shaded.length >= 3, 'surface and walls')
  for (const material of shaded) {
    assert.equal(material.defines.RELIEF_SHADE, 1)
    assert.equal(material.uniforms.uRelief.value, flat.relief.target.texture)
  }

  const stock = roundStock(20, 85, 'x', { x: 13, y: -17 })
  const frame = aroundFrame(stock)
  const grid = createSimulationGrid(unrolledProject({ ...newProject(), stock }, frame), { targetLongAxisCells: 123, wrap: { axis: 'x', period: 10 } })
  const wrapped = buildSimulationStockScene(grid, color, frame)
  assert.equal(wrapped.relief, null, 'a wrapped bar has none')
  assert(materials(wrapped.group).every((material) => material.defines?.RELIEF_SHADE === undefined))
}

console.log('reliefShade tests passed')
