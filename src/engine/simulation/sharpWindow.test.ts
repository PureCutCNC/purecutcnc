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

import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { createMoveTable, moveTableToolSlot, WINNER_NONE, WINNER_UNKNOWN } from './moveTable'
import { sharpStockSupported } from './sharpStock'
import { SHARP_CELL_PIXELS, sharpWindowFor, stockRect, visibleStockRect, windowCovers } from './sharpWindow'
import type { SimulationGrid } from './types'

function stock(overrides: Partial<SimulationGrid> = {}): SimulationGrid {
  const table = createMoveTable()
  table.count = 1
  return {
    originX: 2, originY: 3, cellSize: 0.05, cols: 200, rows: 100, stockBottomZ: 0, stockTopZ: 1,
    topZ: new Float32Array(200 * 100).fill(1),
    winners: new Uint32Array(200 * 100).fill(WINNER_NONE),
    moveTable: table,
    ...overrides,
  }
}

function camera(position: THREE.Vector3Tuple, target: THREE.Vector3Tuple, up: THREE.Vector3Tuple = [0, 0, -1]): THREE.PerspectiveCamera {
  const view = new THREE.PerspectiveCamera(45, 1.5, 0.01, 100)
  view.up.set(...up)
  view.position.set(...position)
  view.lookAt(...target)
  view.updateMatrixWorld()
  view.updateProjectionMatrix()
  return view
}

test('from far above, the whole stock is visible', () => {
  const grid = stock()
  const rect = visibleStockRect(camera([7, 40, 5.5], [7, 0, 5.5]), grid)
  assert.ok(rect)
  const whole = stockRect(grid)
  for (const key of ['minX', 'maxX', 'minY', 'maxY'] as const) assert.ok(Math.abs(rect[key] - whole[key]) < 1e-9, key)
})

test('from close above, the rectangle is what the view reaches at the stock bottom', () => {
  const rect = visibleStockRect(camera([7, 2, 5.5], [7, 0, 5.5]), stock())
  assert.ok(rect)
  const halfHeight = 2 * Math.tan(Math.PI / 8)
  assert.ok(Math.abs(rect.minY - (5.5 - halfHeight)) < 1e-5)
  assert.ok(Math.abs(rect.maxX - (7 + 1.5 * halfHeight)) < 1e-5)
})

test('every visible point of the stock lies in the rectangle, from any side', () => {
  const grid = stock()
  const views = [
    camera([7, 3, 9], [7, 0.5, 5.5], [0, 1, 0]), camera([0, 1.5, 0], [6, 0, 5], [0, 1, 0]),
    camera([7, 0.6, 5.5], [9, 0.5, 5.5], [0, 1, 0]), camera([12.5, 2, 5], [11, 1, 5.2], [0, 1, 0]),
  ]
  for (const view of views) {
    const rect = visibleStockRect(view, grid)
    assert.ok(rect)
    let seen = 0
    for (let i = 0; i <= 40; i += 1) for (let j = 0; j <= 20; j += 1) for (let k = 0; k <= 4; k += 1) {
      const point = new THREE.Vector3(2 + i * 0.25, k * 0.25, 3 + j * 0.25)
      const ndc = point.clone().project(view)
      const inFront = point.clone().applyMatrix4(view.matrixWorldInverse).z < -view.near
      if (!inFront || Math.abs(ndc.x) > 1 || Math.abs(ndc.y) > 1) continue
      seen += 1
      assert.ok(point.x >= rect.minX - 1e-6 && point.x <= rect.maxX + 1e-6 && point.z >= rect.minY - 1e-6 && point.z <= rect.maxY + 1e-6)
    }
    assert.ok(seen > 0)
  }
})

test('a view that misses the stock has no rectangle', () => {
  assert.equal(visibleStockRect(camera([7, 5, 5.5], [7, 50, 5.5]), stock()), null)
})

test('the window is as fine as the screen, and only where the grid is not', () => {
  const grid = stock()
  const rect = { minX: 6, maxX: 7.5, minY: 5, maxY: 6 }
  const pixels = 1500 * 1000
  const window = sharpWindowFor(rect, grid, pixels)
  assert.ok(window)
  assert.ok(Math.abs(window.cellSize - SHARP_CELL_PIXELS / 1000) < 1e-9)
  assert.ok(windowCovers(window, rect))
  assert.ok(!windowCovers(window, { ...rect, maxX: 7.6 }))
  assert.equal(sharpWindowFor(stockRect(grid), { ...grid, cellSize: 0.01, cols: 1000, rows: 500 }, 300 * 200), null)
})

test('a sliver of stock at the screen edge does not make an endless window', () => {
  const window = sharpWindowFor({ minX: 2, maxX: 2.0001, minY: 3, maxY: 8 }, stock(), 2800 * 1800)
  assert.ok(window)
  assert.ok(window.rows <= 4096 && window.cols <= 4096)
})

test('only stock the move table describes on its own is supported', () => {
  assert.equal(sharpStockSupported(stock()), true)
  assert.equal(sharpStockSupported(stock({ winners: undefined, moveTable: undefined })), false)
  assert.equal(sharpStockSupported(stock({ moveTable: createMoveTable() })), false)
  assert.equal(sharpStockSupported(stock({ profiledCutterReplay: true })), false)
  assert.equal(sharpStockSupported(stock({ bottomZ: new Float32Array(1) })), false)
  assert.equal(sharpStockSupported(stock({ initialTopZ: new Float32Array(1) })), false)
  assert.equal(sharpStockSupported(stock({ wrap: { axis: 'x', period: 1 } })), false)
  const winners = new Uint32Array(200 * 100).fill(WINNER_NONE)
  winners[77] = WINNER_UNKNOWN
  assert.equal(sharpStockSupported(stock({ winners })), false)
  const incomplete = createMoveTable()
  moveTableToolSlot(incomplete, { toolType: 'flat_endmill', toolRadius: 1, vBitAngle: null })
  incomplete.count = 1
  incomplete.incomplete = true
  assert.equal(sharpStockSupported(stock({ moveTable: incomplete })), false)
})
