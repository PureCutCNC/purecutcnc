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
 * When the Sharp view uses fine cells (issue #1600). The cutter and the graphics
 * card are stand-ins: this is about the decision, not the picture.
 */

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import * as THREE from 'three'
import type { SharpStockCutter } from '../../engine/simulation/sharpStock'
import { FINE_CELL_PIXELS, SHARP_CELL_PIXELS } from '../../engine/simulation/sharpWindow'
import { createMoveTable, WINNER_NONE } from '../../engine/simulation/moveTable'
import type { SimulationGrid } from '../../engine/simulation/types'
import { createSharpView, FINE_CELLS_WITHIN_MS, SHARP_SETTLE_MS, type SharpViewStock } from './sharpView'

function setUp(cellSize = 0.1) {
  const cuts: number[] = []
  const shown = new Set<THREE.Group>()
  const cutter: SharpStockCutter = {
    cut(_renderer, _grid, _shading, _relief, _color, windows, cellPixels) {
      cuts.push(cellPixels!)
      const group = new THREE.Group()
      shown.add(group)
      return {
        group,
        parts: windows.map((window) => ({ window })) as never,
        dispose() {
          group.removeFromParent()
          shown.delete(group)
        },
      }
    },
    dispose() {},
  }
  const card = { done: false }
  const gl = {
    SIGNALED: 1,
    isContextLost: () => false,
    fenceSync: () => ({}),
    flush() {},
    getSyncParameter: () => (card.done ? 1 : 0),
    deleteSync() {},
  }
  const renderer = {
    getContext: () => gl,
    getDrawingBufferSize: (size: THREE.Vector2) => size.set(1000, 800),
    extensions: { has: () => true },
  } as unknown as THREE.WebGLRenderer
  const cols = Math.round(10 / cellSize)
  const moveTable = createMoveTable()
  moveTable.count = 1
  const grid: SimulationGrid = {
    originX: 0, originY: 0, cellSize, cols, rows: cols, stockBottomZ: 0, stockTopZ: 1,
    topZ: new Float32Array(0), winners: new Uint32Array(cols * cols).fill(WINNER_NONE), moveTable,
  }
  const makeStock = (): SharpViewStock => {
    const group = new THREE.Group()
    new THREE.Scene().add(group)
    return { grid, group, color: new THREE.Color(), winners: {} as never, relief: {} as never }
  }
  const camera = new THREE.PerspectiveCamera(45, 1.25, 0.1, 100)
  const moveTo = (x: number): void => {
    camera.position.set(x, 4, 5)
    camera.up.set(0, 0, -1)
    camera.lookAt(x, 0, 5)
    camera.updateMatrixWorld()
  }
  moveTo(5)
  const view = createSharpView(() => {}, () => cutter)
  view.setEnabled(true)
  let stock = makeStock()
  view.setStock(stock)
  let now = 1000
  /** Let `ms` pass, then draw a frame. */
  const frame = (ms: number): boolean => view.frame(renderer, camera, now += ms)
  return {
    view, cuts, shown, card, frame, moveTo,
    get stock() { return stock },
    newStock() { view.setStock(stock = makeStock()) },
    /** Rest until the first cells are cut, and let the card take `ms` to draw them. */
    cutAndDraw(ms: number) {
      card.done = false
      frame(0)
      frame(SHARP_SETTLE_MS)
      frame(1)
      card.done = true
      frame(ms - 1)
    },
  }
}

test('fine cells follow when the first ones were quick, and come at once from then on', () => {
  const s = setUp()
  s.frame(0)
  s.frame(SHARP_SETTLE_MS)
  assert.deepEqual(s.cuts, [SHARP_CELL_PIXELS])
  assert.equal(s.view.state, 'waiting')
  assert.equal(s.stock.group.visible, false, 'the first cells are on screen meanwhile')
  s.frame(16)
  assert.deepEqual(s.cuts, [SHARP_CELL_PIXELS], 'nothing more until they are drawn')
  s.card.done = true
  assert.equal(s.frame(16), true)
  assert.deepEqual(s.cuts, [SHARP_CELL_PIXELS, FINE_CELL_PIXELS])
  assert.equal(s.view.state, 'sharp')
  assert.equal(s.shown.size, 1, 'the first cells are gone')

  s.moveTo(4)
  s.frame(16)
  s.frame(SHARP_SETTLE_MS)
  assert.deepEqual(s.cuts.slice(2), [FINE_CELL_PIXELS])
  assert.equal(s.view.state, 'sharp')
})

test('a slow graphics card keeps the first cells', () => {
  const s = setUp()
  // The first time includes preparing the shaders, so it is taken again.
  s.cutAndDraw(FINE_CELLS_WITHIN_MS + 500)
  assert.deepEqual(s.cuts, [SHARP_CELL_PIXELS, SHARP_CELL_PIXELS])
  s.card.done = false
  s.frame(1)
  s.card.done = true
  s.frame(FINE_CELLS_WITHIN_MS)
  s.frame(16)
  assert.equal(s.view.state, 'sharp')
  s.moveTo(4)
  s.frame(16)
  s.frame(SHARP_SETTLE_MS)
  s.frame(16)
  assert.ok(s.cuts.every((pixels) => pixels === SHARP_CELL_PIXELS), 'never fine cells')
  assert.equal(s.view.state, 'sharp')
  assert.equal(s.shown.size, 1)
})

test('only the preparation was slow: fine cells after the second timing', () => {
  const s = setUp()
  s.cutAndDraw(FINE_CELLS_WITHIN_MS + 500)
  s.frame(16)
  assert.deepEqual(s.cuts, [SHARP_CELL_PIXELS, SHARP_CELL_PIXELS, FINE_CELL_PIXELS])
  assert.equal(s.view.state, 'sharp')
})

test('moving the camera stops the timing, and another stock is timed anew', () => {
  const s = setUp()
  s.frame(0)
  s.frame(SHARP_SETTLE_MS)
  s.card.done = true
  s.moveTo(4.9)
  s.frame(16)
  assert.deepEqual(s.cuts, [SHARP_CELL_PIXELS])
  s.cutAndDraw(50)
  assert.deepEqual(s.cuts.slice(1), [SHARP_CELL_PIXELS, FINE_CELL_PIXELS])
  s.newStock()
  s.moveTo(4.8)
  s.cutAndDraw(50)
  assert.deepEqual(s.cuts.slice(3), [SHARP_CELL_PIXELS, FINE_CELL_PIXELS])
})

test('a grid between the two cell sizes keeps its own picture until fine cells are ready', () => {
  // A screen pixel is about 0.004 here, so the first cells would be 0.014.
  const s = setUp(0.01)
  s.card.done = false
  s.frame(0)
  s.frame(SHARP_SETTLE_MS)
  assert.deepEqual(s.cuts, [SHARP_CELL_PIXELS], 'cut only to time it')
  assert.equal(s.stock.group.visible, true)
  s.moveTo(4.9)
  s.frame(16)
  assert.equal(s.stock.group.visible, true, 'and never shown')
  assert.equal(s.shown.size, 0)
  s.cutAndDraw(50)
  assert.equal(s.cuts.at(-1), FINE_CELL_PIXELS)
  assert.equal(s.stock.group.visible, false)
  assert.equal(s.view.state, 'sharp')
})
