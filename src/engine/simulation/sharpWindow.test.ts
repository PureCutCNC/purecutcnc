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
import { sharpStockSupported, solidStockRect } from './sharpStock'
import {
  cellsLeftTo, drawnCells, FINE_CELL_PIXELS, SHARP_CELL_PIXELS, sharpWindowsFor, stockRect, visibleStockRect, windowCovers,
} from './sharpWindow'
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

const SCREEN = { width: 1500, height: 1000 }

/** The size of a screen pixel at a point of the stock. */
function pixelAt(view: THREE.PerspectiveCamera, point: THREE.Vector3): number {
  const depth = -point.clone().applyMatrix4(view.matrixWorldInverse).z
  return 2 * depth * Math.tan(THREE.MathUtils.degToRad(view.fov / 2)) / SCREEN.height
}

test('from above one window is enough, as fine as the screen', () => {
  const view = camera([7, 2, 5.5], [7, 0, 5.5])
  const windows = sharpWindowsFor(view, { ...stock(), stockTopZ: 0.1 }, SCREEN)
  assert.equal(windows?.length, 1)
  const [window] = windows
  const pixel = pixelAt(view, new THREE.Vector3(7, 0.1, 5.5))
  assert.ok(Math.abs(window.cellSize - SHARP_CELL_PIXELS * pixel) < 1e-9)
  const rect = visibleStockRect(view, { ...stock(), stockTopZ: 0.1 })!
  assert.ok(windowCovers(window, rect))
  assert.ok(!windowCovers(window, { ...rect, maxX: rect.maxX + 0.1 }))
})

test('there is no window where the grid is already as fine', () => {
  const fine = stock({ cellSize: 0.005, cols: 2000, rows: 1000, topZ: new Float32Array(0) })
  assert.equal(sharpWindowsFor(camera([7, 40, 5.5], [7, 0, 5.5]), fine, SCREEN), null)
})

test('a tilted view gets windows inside each other, finer towards the camera', () => {
  const grid = stock({ stockTopZ: 0.2 })
  const view = camera([2.5, 1, 9], [6, 0, 6.5], [0, 1, 0])
  const windows = sharpWindowsFor(view, grid, SCREEN)!
  assert.ok(windows.length > 1)
  assert.ok(windowCovers(windows[0], visibleStockRect(view, grid)!), 'the first holds everything visible')
  for (let i = 1; i < windows.length; i += 1) {
    assert.ok(windows[i].cellSize < windows[i - 1].cellSize)
    const left = cellsLeftTo(windows[i], windows[i - 1])
    assert.ok(left[0] < left[2] && left[1] < left[3], 'the finer window takes a part of the one around it')
    // The coarser window reaches under what the finer one draws, on every side.
    const drawn = drawnCells(windows[i])
    const outer = windows[i - 1]
    const inner = windows[i]
    assert.ok(outer.originX + left[0] * outer.cellSize > inner.originX + drawn[0] * inner.cellSize)
    assert.ok(outer.originY + left[3] * outer.cellSize < inner.originY + drawn[3] * inner.cellSize)
  }

  // Everywhere on screen the finest window there has cells of a similar size in pixels.
  let worst = 0
  let seen = 0
  const wide = Math.max(...windows.map((window) => window.cellSize))
  for (let x = 2.05; x < 12; x += 0.1) for (let z = 3.05; z < 8; z += 0.1) {
    const point = new THREE.Vector3(x, 0.2, z)
    const ndc = point.clone().project(view)
    if (point.clone().applyMatrix4(view.matrixWorldInverse).z > 0 || Math.abs(ndc.x) > 1 || Math.abs(ndc.y) > 1) continue
    seen += 1
    const at = windows.findLast((window) => {
      const drawn = drawnCells(window)
      const cx = (x - window.originX) / window.cellSize
      const cy = (z - window.originY) / window.cellSize
      return cx >= drawn[0] && cy >= drawn[1] && cx <= drawn[2] && cy <= drawn[3]
    })
    assert.ok(at, `a window draws ${x}, ${z}`)
    worst = Math.max(worst, at.cellSize / pixelAt(view, point))
  }
  assert.ok(seen > 200)
  assert.ok(worst < wide / pixelAt(view, new THREE.Vector3(3, 0.2, 8)), 'better than one window of the widest cells')
  assert.ok(worst < 4 * SHARP_CELL_PIXELS, `cells of ${worst.toFixed(1)} pixels at most`)
})

test('the windows together stay within the cell limit, from any view', () => {
  const grid = stock({ cellSize: 0.5, cols: 20, rows: 10, topZ: new Float32Array(200) })
  const limit = 2 * SCREEN.width * SCREEN.height / SHARP_CELL_PIXELS ** 2
  for (let turn = 0; turn < 8; turn += 1) for (const height of [1.05, 1.5, 3, 8]) for (const away of [0.5, 3, 7]) {
    const angle = turn * Math.PI / 4
    const view = camera([7 + away * Math.cos(angle), height, 5.5 + away * Math.sin(angle)], [7, 0.5, 5.5], [0, 1, 0])
    const windows = sharpWindowsFor(view, grid, SCREEN)
    assert.ok(windows)
    const cells = windows.reduce((sum, { cols, rows }) => sum + cols * rows, 0)
    assert.ok(cells < 1.1 * limit, `${cells} cells at turn ${turn}, height ${height}, ${away} away`)
    assert.ok(windows.every(({ cols, rows }) => cols <= 4096 && rows <= 4096))
  }
})

test('fine cells are as much smaller as asked, within a limit of their own', () => {
  const view = camera([7, 2, 5.5], [7, 0, 5.5])
  const grid = { ...stock(), stockTopZ: 0.1 }
  const [first] = sharpWindowsFor(view, grid, SCREEN)!
  const [fine] = sharpWindowsFor(view, grid, SCREEN, FINE_CELL_PIXELS)!
  assert.ok(Math.abs(fine.cellSize / first.cellSize - FINE_CELL_PIXELS / SHARP_CELL_PIXELS) < 1e-9)
  const tilted = sharpWindowsFor(camera([2.5, 1, 9], [6, 0, 6.5], [0, 1, 0]), stock(), SCREEN, FINE_CELL_PIXELS)!
  const cells = tilted.reduce((sum, { cols, rows }) => sum + cols * rows, 0)
  assert.ok(cells < 1.1 * 2 * SCREEN.width * SCREEN.height / FINE_CELL_PIXELS ** 2, `${cells} cells`)
})

test('an orthographic view needs one window', () => {
  const view = new THREE.OrthographicCamera(-1.5, 1.5, 1, -1, 0.01, 100)
  view.position.set(3, 8, 12)
  view.lookAt(7, 0, 5.5)
  view.updateMatrixWorld()
  const windows = sharpWindowsFor(view, stock(), SCREEN)
  assert.equal(windows?.length, 1)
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

test('rectangular stock is supported when the grid reaches past its side, other shapes are not', () => {
  const grid = stock()
  assert.deepEqual(solidStockRect(grid), stockRect(grid))
  for (let row = 0; row < grid.rows; row += 1) grid.winners![row * grid.cols + grid.cols - 1] = WINNER_UNKNOWN
  assert.equal(sharpStockSupported(grid), true)
  assert.ok(Math.abs(solidStockRect(grid)!.maxX - (stockRect(grid).maxX - grid.cellSize)) < 1e-9)
  grid.winners![0] = WINNER_UNKNOWN
  assert.equal(sharpStockSupported(grid), false, 'a corner is missing')
  grid.winners!.fill(WINNER_UNKNOWN)
  assert.equal(sharpStockSupported(grid), false, 'nothing left')
})
