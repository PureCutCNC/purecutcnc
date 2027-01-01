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
import { createSharpView, KEEP_FINE_WITHIN_MS, SHARP_SETTLE_MS, TRY_FINE_WITHIN_MS, type SharpViewStock } from './sharpView'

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
    /** Rest until something is cut. */
    rest() {
      card.done = false
      frame(0)
      frame(SHARP_SETTLE_MS)
    },
    /** Let the card take `ms` to draw the last cut. What follows from that is cut in the same frame. */
    draw(ms: number) {
      card.done = false
      frame(1)
      card.done = true
      frame(ms - 1)
      card.done = false
    },
  }
}

const FIRST = SHARP_CELL_PIXELS
const FINE = FINE_CELL_PIXELS

test('fine cells follow the first ones, are timed themselves, and come at once from then on', () => {
  const s = setUp()
  s.rest()
  assert.deepEqual(s.cuts, [FIRST])
  assert.equal(s.view.state, 'waiting')
  assert.equal(s.stock.group.visible, false, 'the first cells are on screen meanwhile')
  s.frame(16)
  assert.deepEqual(s.cuts, [FIRST], 'nothing more until they are drawn')
  s.draw(TRY_FINE_WITHIN_MS - 50)
  assert.deepEqual(s.cuts, [FIRST, FINE], 'tried even when the first ones took longer than fine ones may')
  assert.equal(s.view.state, 'waiting')
  assert.equal(s.shown.size, 1, 'the first cells are gone')
  assert.equal(s.stock.group.visible, false)
  s.draw(KEEP_FINE_WITHIN_MS)
  assert.equal(s.view.state, 'sharp')
  assert.deepEqual(s.cuts, [FIRST, FINE], 'what is on screen stays')

  s.moveTo(4)
  s.rest()
  assert.deepEqual(s.cuts, [FIRST, FINE, FINE])
  assert.equal(s.view.state, 'sharp')
})

test('very slow first cells: timed once more, and fine ones are never tried', () => {
  const s = setUp()
  s.rest()
  s.draw(TRY_FINE_WITHIN_MS + 1)
  assert.deepEqual(s.cuts, [FIRST, FIRST])
  s.draw(TRY_FINE_WITHIN_MS + 1)
  assert.deepEqual(s.cuts, [FIRST, FIRST], 'what is on screen stays')
  assert.equal(s.view.state, 'sharp')
  s.moveTo(4)
  s.rest()
  s.draw(10)
  assert.deepEqual(s.cuts, [FIRST, FIRST, FIRST])
  assert.equal(s.view.state, 'sharp')
  assert.equal(s.shown.size, 1)

  s.newStock()
  s.moveTo(4.1)
  s.rest()
  s.draw(TRY_FINE_WITHIN_MS + 1)
  assert.deepEqual(s.cuts.slice(3), [FIRST], 'once is enough for the next stock')
  assert.equal(s.view.state, 'sharp')
  s.newStock()
  s.moveTo(4.2)
  s.rest()
  s.draw(50)
  s.draw(50)
  assert.deepEqual(s.cuts.slice(4), [FIRST, FINE], 'but a quick time still counts')
})

test('only the preparation was slow: fine cells after the second timing', () => {
  const s = setUp()
  s.rest()
  s.draw(TRY_FINE_WITHIN_MS + 500)
  s.draw(50)
  s.draw(50)
  assert.deepEqual(s.cuts, [FIRST, FIRST, FINE])
  assert.equal(s.view.state, 'sharp')
})

test('fine cells that are slow twice give way to the first ones, with a picture all the time', () => {
  const s = setUp()
  s.rest()
  for (const ms of [50, KEEP_FINE_WITHIN_MS + 1, KEEP_FINE_WITHIN_MS + 1]) {
    s.draw(ms)
    assert.equal(s.shown.size, 1)
    assert.equal(s.stock.group.visible, false)
  }
  assert.deepEqual(s.cuts, [FIRST, FINE, FINE, FIRST])
  assert.equal(s.view.state, 'sharp')
  s.moveTo(4)
  s.rest()
  assert.equal(s.cuts.at(-1), FIRST)
})

test('one slow moment does not cost a stock its fine cells', () => {
  const s = setUp()
  s.rest()
  s.draw(50)
  s.draw(KEEP_FINE_WITHIN_MS + 500)
  s.draw(50)
  assert.deepEqual(s.cuts, [FIRST, FINE, FINE])
  assert.equal(s.view.state, 'sharp')
  s.moveTo(4)
  s.rest()
  assert.equal(s.cuts.at(-1), FINE)
})

test('moving the camera stops the timing, and another stock is timed anew', () => {
  const s = setUp()
  s.rest()
  s.card.done = true
  s.moveTo(4.9)
  s.frame(16)
  assert.deepEqual(s.cuts, [FIRST])
  s.rest()
  s.draw(50)
  s.moveTo(4.8)
  s.rest()
  assert.deepEqual(s.cuts.slice(1), [FIRST, FINE, FINE], 'the first cells need no second time')
  s.draw(50)
  assert.equal(s.view.state, 'sharp')
  s.newStock()
  s.moveTo(4.7)
  s.rest()
  s.draw(50)
  assert.deepEqual(s.cuts.slice(4), [FIRST, FINE])
})

test('a grid between the two cell sizes keeps its own picture until fine cells are ready', () => {
  // A screen pixel is about 0.004 here, so the first cells would be 0.014.
  const s = setUp(0.01)
  s.rest()
  assert.deepEqual(s.cuts, [FIRST], 'cut only to time it')
  assert.equal(s.stock.group.visible, true)
  s.moveTo(4.9)
  s.frame(16)
  assert.equal(s.stock.group.visible, true, 'and never shown')
  assert.equal(s.shown.size, 0)
  s.rest()
  s.draw(50)
  assert.equal(s.cuts.at(-1), FINE)
  assert.equal(s.stock.group.visible, false)
  s.draw(50)
  assert.equal(s.view.state, 'sharp')
})

test('a grid between the two cell sizes gets its own picture back when fine cells are slow', () => {
  const s = setUp(0.01)
  s.rest()
  s.draw(50)
  s.draw(KEEP_FINE_WITHIN_MS + 1)
  s.draw(KEEP_FINE_WITHIN_MS + 1)
  assert.deepEqual(s.cuts, [FIRST, FINE, FINE])
  assert.equal(s.view.state, 'plain')
  assert.equal(s.stock.group.visible, true)
  assert.equal(s.shown.size, 0)
})
