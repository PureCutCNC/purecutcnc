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
 * 3D rough Rest passes (#1580): they cut the spots the earlier cutters do not
 * fit into and nothing else. Depth of cut and stock to leave are read off a
 * simulated blank, not off the planned levels.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTool, newProject, rectProfile, type Operation, type Project, type SketchFeature } from '../../types/project'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { projectWithFeatures } from '../../test/projectFixtures'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import { STAY_DOWN_SOURCE } from './stayDown'
import { applyToolpathToSurfaceStockMap, createSurfaceStockMap, type SurfaceInProcessStockMap } from './surfaceStockMap'
import type { ToolpathMove, ToolpathResult } from './types'

const WIDTH = 60
const DEPTH = 40
const TOP = 12
const CELL = 0.1

/** A shape given by its height at each point, with grid lines where it bends. */
interface Shape { xs: number[]; ys: number[]; heightAt(x: number, y: number): number }

/** Grid lines either side of a wall, which leans 0.002 mm. */
const wall = (at: number): number[] => [at - 0.001, at + 0.001]

function modelStl({ xs, ys, heightAt }: Shape): string {
  const lines = ['solid shape']
  type Corner = [number, number, number]
  const quad = (a: Corner, b: Corner, c: Corner, d: Corner): void => {
    for (const triangle of [[a, b, c], [a, c, d]]) {
      lines.push('facet normal 0 0 0', 'outer loop', ...triangle.map((p) => 'vertex ' + p.join(' ')), 'endloop', 'endfacet')
    }
  }
  const top = (i: number, j: number): Corner => [xs[i], ys[j], heightAt(xs[i], ys[j])]
  const base = (i: number, j: number): Corner => [xs[i], ys[j], 0]
  const lastX = xs.length - 1
  const lastY = ys.length - 1
  for (let i = 0; i < lastX; i += 1) {
    for (let j = 0; j < lastY; j += 1) {
      quad(top(i, j), top(i + 1, j), top(i + 1, j + 1), top(i, j + 1))
      quad(base(i, j), base(i, j + 1), base(i + 1, j + 1), base(i + 1, j))
    }
    quad(base(i, 0), base(i + 1, 0), top(i + 1, 0), top(i, 0))
    quad(base(i + 1, lastY), base(i, lastY), top(i, lastY), top(i + 1, lastY))
  }
  for (let j = 0; j < lastY; j += 1) {
    quad(base(0, j + 1), base(0, j), top(0, j), top(0, j + 1))
    quad(base(lastX, j), base(lastX, j + 1), top(lastX, j + 1), top(lastX, j))
  }
  return 'data:model/stl;base64,' + Buffer.from([...lines, 'endsolid shape'].join('\n')).toString('base64')
}

/** A 3D rough with the first diameter, then a Rest pass for each of the others. */
function fixture(
  shape: Shape,
  diameters: number[],
  settings: Partial<Operation> = {},
  passes: Partial<Operation>[] = [],
): Project {
  const blank = newProject('Rough rest', 'mm')
  const model: SketchFeature = {
    id: 'model', name: 'model', kind: 'stl', folderId: null, operation: 'model',
    z_top: TOP, z_bottom: 0, visible: true, locked: false,
    sketch: { profile: rectProfile(0, 0, WIDTH, DEPTH), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    stl: {
      format: 'stl', fileData: modelStl(shape), scale: 1, axisSwap: 'none',
      silhouettePaths: [[{ x: 0, y: 0 }, { x: WIDTH, y: 0 }, { x: WIDTH, y: DEPTH }, { x: 0, y: DEPTH }]],
    },
  }
  const project = projectWithFeatures({
    ...blank,
    stock: { ...blank.stock, shape: 'block', profile: rectProfile(0, 0, WIDTH, DEPTH), thickness: TOP },
    tools: diameters.map((diameter, index) => ({
      ...defaultTool('mm', index + 1), id: 'tool-' + index, type: 'flat_endmill', diameter, maxCutDepth: 40,
    })),
    operations: [],
  }, [model])
  const target = { source: 'features' as const, featureIds: ['model'] }
  return {
    ...project,
    operations: diameters.map((_, index): Operation => ({
      ...defaultOperationForTarget(project, 'rough_surface', 'rough', target, 0),
      id: 'pass-' + index, name: 'pass ' + index, toolRef: 'tool-' + index, enabled: true,
      stepdown: 4, stepover: 0.4, stockToLeaveRadial: 0, stockToLeaveAxial: 0,
      pocketPattern: 'offset', followModelSurface: false, entryStrategy: 'plunge',
      ...(index > 0 ? { chainLink: { rootId: 'pass-0', role: 'rest' } } : {}),
      ...settings,
      ...passes[index],
    })),
  }
}

function generate(project: Project): ToolpathResult[] {
  return project.operations.map((operation) => {
    const envelope = computeOperationToolpath(project, operation)
    assert(envelope)
    return envelope.result
  })
}

const toolOf = (project: Project, index: number) => normalizeToolForProject(project.tools[index], project)

/** The blank once the first rough has cut it, and a copy to compare with. */
function stockAfter(project: Project, first: ToolpathResult): { stock: SurfaceInProcessStockMap; before: Float32Array } {
  const stock = createSurfaceStockMap({
    width: (WIDTH + 20) / CELL, height: (DEPTH + 20) / CELL, minX: -10, minY: -10, cellSize: CELL, initialStockZ: TOP,
  })
  applyToolpathToSurfaceStockMap(stock, toolOf(project, 0), first.moves, 0)
  return { stock, before: stock.stockZ.slice() }
}

/** Cut the moves and return the deepest bite any one of them took. */
function deepestBite(stock: SurfaceInProcessStockMap, project: Project, index: number, moves: readonly ToolpathMove[]): number {
  const tool = toolOf(project, index)
  // Points the cutter's edge only grazes do not count as a bite.
  const inner = { ...tool, radius: tool.radius - 0.02 }
  let deepest = 0
  for (const move of moves) {
    if (move.kind === 'rapid') continue
    const [left, right] = [Math.min(move.from.x, move.to.x), Math.max(move.from.x, move.to.x)]
      .map((x, side) => Math.floor((x - stock.minX + (side ? 1 : -1) * tool.radius) / CELL))
    const [low, high] = [Math.min(move.from.y, move.to.y), Math.max(move.from.y, move.to.y)]
      .map((y, side) => Math.floor((y - stock.minY + (side ? 1 : -1) * tool.radius) / CELL))
    const rows = Array.from({ length: high - low + 1 }, (_, row) => {
      const start = (low + row) * stock.width + left
      return { start, before: stock.stockZ.slice(start, start + right - left + 1) }
    })
    applyToolpathToSurfaceStockMap(stock, inner, [move], 0)
    for (const { start, before } of rows) {
      before.forEach((z, column) => { deepest = Math.max(deepest, z - stock.stockZ[start + column]) })
    }
    applyToolpathToSurfaceStockMap(stock, tool, [move], 0)
  }
  return deepest
}

/** The most any cut since `before` passes the shape grown by its stock to leave. */
function cutPastLeave(stock: SurfaceInProcessStockMap, before: Float32Array, shape: Shape, radial = 0, axial = 0): number {
  const reach = Math.max(0, radial - CELL)
  const around = [[0, 0], ...Array.from({ length: 16 }, (_, i) => [Math.cos(i * Math.PI / 8) * reach, Math.sin(i * Math.PI / 8) * reach])]
  let most = 0
  stock.stockZ.forEach((z, cell) => {
    if (z >= before[cell]) return
    const x = stock.minX + (cell % stock.width + 0.5) * CELL
    const y = stock.minY + (Math.floor(cell / stock.width) + 0.5) * CELL
    for (const [dx, dy] of around) {
      if (x + dx < 0 || x + dx > WIDTH || y + dy < 0 || y + dy > DEPTH) continue
      most = Math.max(most, shape.heightAt(x + dx, y + dy) + axial - z)
    }
  })
  return most
}

const isCut = (move: ToolpathMove): boolean => move.kind === 'cut' && move.source !== STAY_DOWN_SOURCE
/** Cuts whose centre passes through the box. */
const cutsIn = (moves: readonly ToolpathMove[], x0: number, x1: number, y0 = 0, y1 = DEPTH): number => (
  moves.filter((move) => isCut(move) && Array.from({ length: 41 }, (_, i) => i / 40).some((t) => {
    const { from, to } = move
    const x = from.x + (to.x - from.x) * t
    const y = from.y + (to.y - from.y) * t
    return x > x0 && x < x1 && y > y0 && y < y1
  })).length
)

/** Slots and a square pocket 8 deep. Only the pocket takes a 6 mm cutter. */
function slots(...ranges: [number, number, number, number][]): Shape {
  const across = (index: number, end: number) => (
    [...new Set([0, end, ...ranges.flatMap((range) => [range[index], range[index + 1]]).flatMap(wall)])].sort((a, b) => a - b)
  )
  return {
    xs: across(0, WIDTH),
    ys: across(2, DEPTH),
    heightAt: (x, y) => (ranges.some(([x0, x1, y0, y1]) => x > x0 && x < x1 && y > y0 && y < y1) ? 4 : TOP),
  }
}

const GROOVE: [number, number, number, number] = [10, 14, 5, 35]
const POCKET: [number, number, number, number] = [24, 44, 8, 32]
const grooveAndPocket = slots(GROOVE, POCKET)
/** Inside a corner of the pocket: a 3 mm cutter reaches it, a 6 mm one does not. */
const CORNER = { x: 24.6, y: 8.6 }

/** Falls evenly along its length, open at both sides. */
const slope: Shape = { xs: [0, 5, 55, WIDTH], ys: [0, DEPTH], heightAt: (x) => TOP - Math.max(0, Math.min(1, (x - 5) / 50)) * 10 }

/** 16 wide at the top and 4 at the floor, so the first pass leaves steps down its sides. */
const valley: Shape = {
  xs: [0, 20, 26, 30, 36, WIDTH],
  ys: [0, DEPTH],
  heightAt: (x) => TOP - Math.max(0, Math.min(1, (8 - Math.abs(x - 28)) / 6)) * 10,
}

const FOLLOW = [false, true]

for (const follow of FOLLOW) {
  test(`clears a groove and an inside corner the bigger cutter cannot enter, first rough follow ${follow}`, () => {
    const project = fixture(grooveAndPocket, [6, 3], {}, [{ followModelSurface: follow }, { stepdown: 2 }])
    const [first, rest] = generate(project)
    const { stock, before } = stockAfter(project, first)
    assert.equal(stock.sampleStockZ(12, 20), TOP, 'the first cutter does not enter the groove')
    assert(stock.sampleStockZ(CORNER.x, CORNER.y) > 4, 'the first cutter does not reach the corner')
    assert(deepestBite(stock, project, 1, rest.moves) <= 2 + 1e-6)
    assert(Math.abs(stock.sampleStockZ(12, 20) - 4) < 1e-3, 'the groove is cleared to its floor')
    assert(Math.abs(stock.sampleStockZ(CORNER.x, CORNER.y) - 4) < 1e-3, 'the corner is cleared to the floor')
    assert.equal(cutsIn(rest.moves, 30, 38, 14, 26), 0, 'the middle of the pocket is left alone')
    assert(cutPastLeave(stock, before, grooveAndPocket) < 1e-3)
  })

  for (const restFollow of FOLLOW) {
    test(`an open slope gets no rest cuts, follow ${follow} then ${restFollow}`, () => {
      const project = fixture(slope, [6, 3], {}, [{ followModelSurface: follow }, { stepdown: 1, followModelSurface: restFollow }])
      const [first, rest] = generate(project)
      assert(first.moves.length > 0)
      assert.equal(rest.moves.length, 0)
    })
  }
}

test('takes no bite over its stepdown where the first rough left steps in a spot', () => {
  const project = fixture(valley, [6, 3], {}, [{ stepdown: 4.5 }, { stepdown: 1 }])
  const [first, rest] = generate(project)
  const { stock, before } = stockAfter(project, first)
  assert(Math.abs(stock.sampleStockZ(28, 20) - 7.5) < 1e-3, 'the first cutter stops one layer down')
  assert(deepestBite(stock, project, 1, rest.moves) <= 1 + 1e-6)
  assert(Math.abs(stock.sampleStockZ(28, 20) - 2) < 1e-3, 'the floor of the valley is reached')
  assert(cutPastLeave(stock, before, valley) < 1e-3)
})

test('keeps its stock to leave, which never drops below the first rough\'s', () => {
  const leave = { stockToLeaveRadial: 0.3, stockToLeaveAxial: 0.4 }
  const project = fixture(grooveAndPocket, [6, 3], {}, [leave, { stepdown: 2 }])
  const [first, rest] = generate(project)
  const { stock, before } = stockAfter(project, first)
  assert(deepestBite(stock, project, 1, rest.moves) <= 2 + 1e-6)
  assert(Math.abs(stock.sampleStockZ(12, 20) - 4.4) < 1e-3)
  assert(cutPastLeave(stock, before, grooveAndPocket, 0.3, 0.4) < 1e-3)
})

test('stock left on the walls is not a spot, whichever pass leaves more', () => {
  // Outside corners only: a block standing on a plate.
  const block: Shape = {
    xs: [0, ...wall(20), ...wall(40), WIDTH], ys: [0, ...wall(12), ...wall(28), DEPTH],
    heightAt: (x, y) => (x > 20 && x < 40 && y > 12 && y < 28 ? TOP : 3),
  }
  for (const [first, second] of [[0, 0], [0.5, 0.5], [0, 0.5], [0.5, 0]]) {
    const project = fixture(block, [6, 3], {}, [{ stockToLeaveRadial: first }, { stockToLeaveRadial: second, stepdown: 1.5 }])
    assert.equal(generate(project)[1].moves.length, 0, `${first} then ${second}`)
  }
})

test('stock a rest pass left on the walls is not a spot for the next one', () => {
  const project = fixture(grooveAndPocket, [6, 3, 1.5], {}, [{}, { stepdown: 2, stockToLeaveRadial: 0.4 }, { stepdown: 1 }])
  const [, middle, last] = generate(project)
  assert(cutsIn(middle.moves, 10, 14, 10, 30) > 0)
  assert.equal(cutsIn(last.moves, 10, 14, 10, 30), 0)
})

test('a second rest pass cuts only what the first one left', () => {
  // The first rest pass clears the valley to its floor and leaves steps on its sides.
  const slot = slots([50, 52, 5, 35])
  const shape: Shape = {
    xs: [...valley.xs, ...slot.xs.filter((x) => x > 36 && x < WIDTH)].sort((a, b) => a - b),
    ys: slot.ys,
    heightAt: (x, y) => Math.min(valley.heightAt(x, y), slot.heightAt(x, y)),
  }
  const project = fixture(shape, [6, 3, 1.5], {}, [{ stepdown: 4.5 }, { stepdown: 2 }, { stepdown: 1 }])
  const [first, middle, last] = generate(project)
  assert(cutsIn(middle.moves, 20, 36) > 0)
  assert.equal(cutsIn(middle.moves, 48, 54), 0)
  assert(cutsIn(last.moves, 50, 52) > 0)
  assert.equal(cutsIn(last.moves, 18, 38), 0, 'the valley the first rest pass reached is left alone')
  const { stock, before } = stockAfter(project, first)
  assert(deepestBite(stock, project, 1, middle.moves) <= 2 + 1e-6)
  assert(deepestBite(stock, project, 2, last.moves) <= 1 + 1e-6)
  assert(Math.abs(stock.sampleStockZ(51, 20) - 4) < 1e-3)
  assert(cutPastLeave(stock, before, shape) < 1e-3)
})

test('follows a change of the first cutter', () => {
  const project = fixture(grooveAndPocket, [3.8, 3], {}, [{}, { stepdown: 2 }])
  assert.equal(cutsIn(generate(project)[1].moves, 10, 14, 10, 30), 0, 'a first cutter that fits the groove leaves no spot in it')
})

for (const pocketPattern of ['parallel', 'seeded_offset'] as const) {
  test(`${pocketPattern} rest pass clears the groove without a deeper bite`, () => {
    const project = fixture(grooveAndPocket, [6, 3], {}, [{}, { stepdown: 2, pocketPattern }])
    const [first, rest] = generate(project)
    const { stock, before } = stockAfter(project, first)
    const bite = deepestBite(stock, project, 1, rest.moves)
    assert(Math.abs(stock.sampleStockZ(12, 20) - 4) < 1e-3, JSON.stringify(rest.warnings))
    assert(bite <= 2 + 1e-6, 'bite ' + bite)
    assert(cutPastLeave(stock, before, grooveAndPocket) < 1e-3)
  })
}

test('a rest pass that follows the surface cuts only the spots', () => {
  for (const [shape, floor, at] of [[grooveAndPocket, 4, 12], [valley, 2, 28]] as const) {
    const project = fixture(shape, [6, 3], {}, [{}, { stepdown: 2, followModelSurface: true }])
    const [first, rest] = generate(project)
    const { stock, before } = stockAfter(project, first)
    const bite = deepestBite(stock, project, 1, rest.moves)
    assert(Math.abs(stock.sampleStockZ(at, 20) - floor) < 0.02, 'reaches the floor')
    assert(bite <= 2 + 0.02, 'bite ' + bite)
    assert(cutPastLeave(stock, before, shape) < 0.02)
    assert.equal(cutsIn(rest.moves, 46, WIDTH), 0)
    if (shape === valley) {
      const inAir = rest.moves.filter((move) => isCut(move) && Math.abs(move.from.x - at) < 0.5 && move.from.z > 4.1)
      assert.equal(inAir.length, 0, 'does not cut again what the first rough cut')
    }
    if (shape === grooveAndPocket) assert.equal(cutsIn(rest.moves, 30, 38, 14, 26), 0)
  }
})
