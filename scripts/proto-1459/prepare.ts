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

import { readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { applyMoveToGrid } from '../../src/engine/simulation/replay'
import { cutterProfileCode } from '../../src/engine/simulation/edgeCrossings'
import { createMoveTable, WINNER_NONE, appendMoveTableEntry, type MoveTableTool } from '../../src/engine/simulation/moveTable'
import type { SimulationGrid } from '../../src/engine/simulation/types'
import type { ToolpathMove } from '../../src/engine/toolpaths/types'

const root = 'work/p2/'
const pitch = 20 / 1320
const top = 0.75
const size = 256
const { items, stock, units } = JSON.parse(readFileSync(root + 'guitar.meta.json', 'utf8'))
assert.equal(units, 'inch')
assert.equal(stock.thickness, top)
assert.equal(items.length, 4)
const guitar = new Float64Array(new Uint8Array(readFileSync(root + 'guitar.moves.bin')).buffer)

// Coordinates here are in coarse cell units. The groove misses every coarse centre.
// Two through cuts leave a 0.3-cell tab. A separate slot straddles x = 32.
const control = new Float64Array([
  6, 1, .73, 6, 30, .73, 0,
  10, 12, 0, 15.85, 12, 0, 1,
  20.15, 12, 0, 25, 12, 0, 1,
  26, 20, 0, 55, 22, 0, 1,
].map((v, i) => i % 7 % 3 === 2 || i % 7 === 6 ? v : v * pitch))

function prepare(name: string, data: Float64Array, tools: MoveTableTool[]) {
  const count = data.length / 7
  const table = createMoveTable(Math.ceil(count / 1024) * 1024)
  table.tools = tools
  const move: ToolpathMove = { kind: 'cut', from: { x: 0, y: 0, z: 0 }, to: { x: 0, y: 0, z: 0 } }
  function load(i: number) {
    const j = i * 7
    move.from.x = data[j]
    move.from.y = data[j + 1]
    move.from.z = data[j + 2]
    move.to.x = data[j + 3]
    move.to.y = data[j + 4]
    move.to.z = data[j + 5]
    return data[j + 6]
  }
  // No index, no filtering or float32 packing before CPU evaluation.
  function replay(x: number, y: number, cols: number, rows: number, scale: number) {
    const grid: SimulationGrid = {
      originX: x * pitch, originY: y * pitch, cols, rows, cellSize: pitch / scale,
      stockBottomZ: 0, stockTopZ: top, topZ: new Float32Array(cols * rows).fill(top),
    }
    if (scale === 1) {
      grid.winners = new Uint32Array(cols * rows).fill(WINNER_NONE)
      grid.moveTable = table
    }
    for (let i = 0; i < count; i++) {
      const slot = load(i)
      const tool = tools[slot]
      const id = grid.winners ? appendMoveTableEntry(table, move, slot) : undefined
      applyMoveToGrid(grid, move, tool.toolRadius, tool.toolType, tool.vBitAngle, move, 1, id)
    }
    return grid
  }
  const coarse = replay(0, 0, 1320, 990, 1)
  const start = performance.now()
  // AABB index over all full 32-cell patches. Keep the first maximum on ties.
  function visit(i: number, step: number, x: number, y: number, w: number, h: number,
    add: (key: number, slot: number) => void) {
    const slot = load(i)
    const r = tools[slot].toolRadius + 1e-9
    const lo = (a: number, b: number, o: number) => Math.max(0, Math.floor(((Math.min(a, b) - r) / pitch - o) / step))
    const hi = (a: number, b: number, o: number, n: number) => Math.min(n - 1, Math.floor(((Math.max(a, b) + r) / pitch - o) / step))
    const left = lo(move.from.x, move.to.x, x)
    const right = hi(move.from.x, move.to.x, x, w)
    const bottom = hi(move.from.y, move.to.y, y, h)
    for (let row = lo(move.from.y, move.to.y, y); row <= bottom; row++)
      for (let col = left; col <= right; col++) add(row * w + col, slot)
  }
  const w = Math.floor(coarse.cols / 32)
  const h = Math.floor(coarse.rows / 32)
  const hits = new Uint32Array(w * h)
  const ball = new Uint32Array(w * h)
  for (let i = 0; i < count; i++) visit(i, 32, 0, 0, w, h, (k, slot) => {
    hits[k]++
    if (tools[slot].toolType === 'ball_endmill') ball[k]++
  })
  const maxPos = (a: Uint32Array) => {
    const k = a.indexOf(Math.max(...a))
    return { x: k % w * 32, y: Math.floor(k / w) * 32 }
  }
  const searchMs = performance.now() - start
  let rim = { x: 0, y: 0, distance: Infinity }
  for (let i = 1; i < coarse.topZ.length - 1; i++) {
    const x = i % coarse.cols
    const y = Math.floor(i / coarse.cols)
    const distance = Math.hypot(x * pitch - 10, y * pitch - 2.5)
    if (distance < rim.distance && coarse.topZ[i] > 0 && coarse.topZ[i] < .7 &&
      (!coarse.topZ[i - 1] || !coarse.topZ[i + 1])) rim = { x: x - 16, y: y - 16, distance }
  }
  const areas = name === 'guitar' ? [
    { label: 'busy', ...maxPos(hits) }, { label: 'ball', ...maxPos(ball) },
    { label: 'rim', x: rim.x, y: rim.y },
  ] : [{ label: 'control', x: 0, y: 0 }]
  const ids: number[] = []
  const refs: Float32Array[] = []
  const cases = []
  let indexMs = 0
  for (const area of areas) {
    const x = Math.max(0, Math.min(1064, area.x - 128))
    const y = area.y - Math.min(4, Math.floor(area.y / 32)) * 32
    console.log(name, area, 'coarse', x, y)
    const t = performance.now()
    const bins = Array.from({ length: 64 }, (): number[] => [])
    const all: number[] = []
    for (let i = 0; i < count; i++) {
      visit(i, size, x, y, 1, 1, () => all.push(i))
      visit(i, 32, x, y, 8, 8, k => bins[k].push(i))
    }
    const tile = (left: number, row: number, scale: number, entries: number[]) => {
      const offset = ids.length
      for (const entry of entries) ids.push(entry)
      return { x: left, y: row, scale, offset, count: entries.length }
    }
    const base = tile(x, y, 1, all)
    const cover = bins.map((b, i) => tile(x + i % 8 * 32, y + Math.floor(i / 8) * 32, 8, b))
    const fine = cover.find(v => v.x === area.x && v.y === area.y)
    assert(fine)
    if (area.label === 'busy') assert.equal(fine.count, Math.max(...hits))
    indexMs += performance.now() - t
    const dense = replay(area.x, area.y, size * 2, size, 8)
    function sample(grid: SimulationGrid, col: number, row: number) {
      const out = new Float32Array(size * size)
      for (let j = 0; j < size; j++) {
        const k = (row + j) * grid.cols + col
        out.set(grid.topZ.subarray(k, k + size), j * size)
      }
      refs.push(out)
    }
    sample(coarse, x, y)
    sample(dense, 0, 0)
    sample(dense, size, 0)
    const adjacent = cover.find(v => v.x === area.x + 32 && v.y === area.y)
    assert(adjacent)
    cases.push({ label: area.label, base, fine, adjacent, cover })
  }
  const profiles = tools.flatMap(t => [cutterProfileCode(t.toolType), t.toolRadius,
    t.vBitAngle ? 1 / Math.tan(t.vBitAngle * Math.PI / 360) : 0])
  const meta = { count, profiles, cases, searchMs, indexMs, pitch, top, size }
  writeFileSync(root + name + '.json', JSON.stringify(meta))
  const buffers = [table.data, coarse.winners!, new Uint32Array(ids), ...refs]
  writeFileSync(root + name + '.bin', Buffer.concat(buffers.map(a => Buffer.from(a.buffer))))
  console.log(count, searchMs, indexMs, ids.length)
}

prepare('control', control, [
  { toolType: 'v_bit', toolRadius: .35 * pitch, vBitAngle: 90 },
  { toolType: 'flat_endmill', toolRadius: 2 * pitch, vBitAngle: null },
])
prepare('guitar', guitar, items)
