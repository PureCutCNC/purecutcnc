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
import { defaultTool, newProject, polygonProfile, rectProfile, roundStock, type Operation, type Point, type Project, type SketchFeature, type Stock } from '../../types/project'
import { isBarStock } from '../../types/barStock'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { projectWithFeatures } from '../../test/projectFixtures'
import { columnAt, shapeFromProfiles } from '../shapedStock'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import { STAY_DOWN_SOURCE } from './stayDown'
import { applyToolpathToSurfaceStockMap, createSurfaceStockMap, type SurfaceInProcessStockMap } from './surfaceStockMap'
import type { ToolpathMove, ToolpathResult } from './types'
import { warningSeverity } from './warningCodes'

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

/** The part as an imported model, over the rectangle its grid lines span. */
function modelFeature(id: string, shape: Shape): SketchFeature {
  const [left, right] = [shape.xs[0], shape.xs[shape.xs.length - 1]]
  const outline = rectProfile(left, 0, right - left, DEPTH)
  return {
    id, name: id, kind: 'stl', folderId: null, operation: 'model',
    z_top: TOP, z_bottom: 0, visible: true, locked: false,
    sketch: { profile: outline, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    stl: {
      format: 'stl', fileData: modelStl(shape), scale: 1, axisSwap: 'none',
      silhouettePaths: [[{ x: left, y: 0 }, { x: right, y: 0 }, { x: right, y: DEPTH }, { x: left, y: DEPTH }]],
    },
  }
}

const region = (id: string, x: number, y: number, w: number, h: number): SketchFeature => ({
  id, name: id, kind: 'rect', folderId: null, operation: 'region',
  z_top: TOP, z_bottom: 0, visible: true, locked: false,
  sketch: { profile: rectProfile(x, y, w, h), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
})

/** A 3D rough with the first diameter, then a Rest pass for each of the others. */
function fixture(
  shapes: Shape | Shape[],
  diameters: number[],
  settings: Partial<Operation> = {},
  passes: Partial<Operation>[] = [],
  regions: SketchFeature[] = [],
): Project {
  const blank = newProject('Rough rest', 'mm')
  const features = [...[shapes].flat().map((shape, index) => modelFeature('model-' + index, shape)), ...regions]
  const project = projectWithFeatures({
    ...blank,
    stock: { ...blank.stock, shape: 'block', profile: rectProfile(0, 0, WIDTH, DEPTH), thickness: TOP },
    tools: diameters.map((diameter, index) => ({
      ...defaultTool('mm', index + 1), id: 'tool-' + index, type: 'flat_endmill', diameter, maxCutDepth: 40,
    })),
    operations: [],
  }, features)
  const target = { source: 'features' as const, featureIds: features.map(({ id }) => id) }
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

const cellCentre = (stock: SurfaceInProcessStockMap, cell: number): Point => ({
  x: stock.minX + (cell % stock.width + 0.5) * CELL, y: stock.minY + (Math.floor(cell / stock.width) + 0.5) * CELL,
})

/** The top of a round bar along x or of shaped stock; nothing outside it. */
function blankTop(stock: Stock, at: Point): number {
  if (!isBarStock(stock)) return columnAt(stock, at)?.high ?? 0
  const radius = stock.thickness / 2
  const across = Math.abs(at.y - DEPTH / 2)
  return across < radius && at.x > 0 && at.x < WIDTH ? radius + Math.sqrt(radius ** 2 - across ** 2) : 0
}

/** The blank once the first rough has cut it, and a copy to compare with. */
function stockAfter(project: Project, first: ToolpathResult): { stock: SurfaceInProcessStockMap; before: Float32Array } {
  const stock = createSurfaceStockMap({
    width: (WIDTH + 20) / CELL, height: (DEPTH + 20) / CELL, minX: -10, minY: -10, cellSize: CELL, initialStockZ: TOP,
  })
  if (project.stock.shaped || isBarStock(project.stock)) {
    stock.stockZ.forEach((_, cell) => { stock.stockZ[cell] = Math.max(0, blankTop(project.stock, cellCentre(stock, cell))) })
  }
  applyToolpathToSurfaceStockMap(stock, toolOf(project, 0), first.moves, 0)
  return { stock, before: stock.stockZ.slice() }
}

/** Cut the moves and return the deepest bite any one of them took. */
function deepestBite(stock: SurfaceInProcessStockMap, project: Project, index: number, moves: readonly ToolpathMove[], graze = 0.02): number {
  const tool = toolOf(project, index)
  // Points the cutter's edge only grazes do not count as a bite.
  const inner = { ...tool, radius: tool.radius - graze }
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
  const around = [[0, 0], ...Array.from({ length: reach > 0 ? 16 : 0 }, (_, i) => [Math.cos(i * Math.PI / 8) * reach, Math.sin(i * Math.PI / 8) * reach])]
  let most = 0
  stock.stockZ.forEach((z, cell) => {
    if (z >= before[cell]) return
    const { x, y } = cellCentre(stock, cell)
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
  // The floor is 4 wide. Either first cutter leaves steps on the sides, which are no spot.
  const passes = [{ stepdown: 4.5 }, { stepdown: 1 }]
  assert(cutsIn(generate(fixture(valley, [6, 3], {}, passes))[1].moves, 26, 30) > 0)
  assert.equal(generate(fixture(valley, [3.8, 3], {}, passes))[1].moves.length, 0, 'a first cutter that fits leaves no spot')
  const leave = { stockToLeaveRadial: 0.3 }
  assert(generate(fixture(valley, [3.8, 3], leave, passes))[1].moves.length > 0, 'with stock to leave it no longer fits')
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

test('a rest pass that follows a rolling surface sees the steps at the edge of its cutter', () => {
  const lines = (end: number) => Array.from({ length: end * 2 + 1 }, (_, i) => i / 2)
  const rolling: Shape = {
    xs: [...lines(18), WIDTH], ys: [...lines(20), DEPTH],
    heightAt: (x, y) => (x > 17.5 || y > 19.5 ? 7 : 7 + 2.4 * Math.sin(x / 2.1) + 2.4 * Math.cos(y / 2.3 + x / 7)),
  }
  const project = fixture(rolling, [6, 3], {}, [{ stepdown: 3 }, { stepdown: 1.5, followModelSurface: true }])
  const [first, rest] = generate(project)
  assert(deepestBite(stockAfter(project, first).stock, project, 1, rest.moves, 0.05) <= 1.5 + 0.02)
})

test('a trochoidal rest pass clears a wide groove and gets into the corners of a pocket', () => {
  const shape = slots([10, 15.2, 5, 35], POCKET)
  const project = fixture(shape, [6, 3], {}, [{}, { stepdown: 2, pocketPattern: 'trochoidal' }])
  const [first, rest] = generate(project)
  const { stock, before } = stockAfter(project, first)
  // Inside the round the circles leave, outside the one the 6 mm cutter leaves.
  const [x, y] = [24.75, 8.75]
  assert.equal(stock.sampleStockZ(x, y), TOP)
  applyToolpathToSurfaceStockMap(stock, toolOf(project, 1), rest.moves, 0)
  assert(Math.abs(stock.sampleStockZ(12.6, 20) - 4) < 1e-3)
  assert(Math.abs(stock.sampleStockZ(x, y) - 4) < 1e-3)
  assert.equal(cutsIn(rest.moves, 32, 36, 16, 24), 0, 'the middle of the pocket is left alone')
  assert(cutPastLeave(stock, before, shape) < 1e-3)
  assert.deepEqual(rest.warnings, [])
})

/** Each case with the option on or off in both passes: spots cleared, bites within the stepdown, model intact. */
function checkBothWays(
  shapes: Shape | Shape[],
  part: Shape,
  change: (project: Project) => Project,
  check: (rest: ToolpathResult, stock: SurfaceInProcessStockMap, follow: boolean) => void,
  regions: SketchFeature[] = [],
): void {
  for (const followModelSurface of FOLLOW) {
    const project = change(fixture(shapes, [6, 3], { followModelSurface }, [{}, { stepdown: 2 }], regions))
    const [first, rest] = generate(project)
    const { stock, before } = stockAfter(project, first)
    assert(rest.moves.length > 0)
    const bite = deepestBite(stock, project, 1, rest.moves)
    assert(bite <= 2 + 0.02, `follow ${followModelSurface}, bite ${bite}`)
    assert(cutPastLeave(stock, before, part) < 1e-3)
    check(rest, stock, followModelSurface)
  }
}

const grooveFloor = (stock: SurfaceInProcessStockMap, y: number): number => stock.sampleStockZ(12, y)

for (const [name, types] of [['both', ['ball_endmill', 'ball_endmill']], ['the first', ['ball_endmill', 'flat_endmill']]] as const) {
  test(`with a ball cutter in ${name}, the full diameter decides what fits`, () => {
    const withBalls = (project: Project): Project => ({
      ...project, tools: project.tools.map((tool, index) => ({ ...tool, type: types[index] })),
    })
    checkBothWays(grooveAndPocket, grooveAndPocket, withBalls, (rest, stock) => {
      assert(grooveFloor(stock, 20) < 4.1)
      assert.equal(cutsIn(rest.moves, 30, 38, 14, 26), 0)
    })
    for (const followModelSurface of FOLLOW) {
      const project = withBalls(fixture(slope, [6, 3], { followModelSurface }, [{}, { stepdown: 1 }]))
      assert.equal(generate(project)[1].moves.length, 0)
    }
  })
}

test('does not cut again what an earlier flat or ball cutter cut above a spot', () => {
  // The first cutter goes down to 4. A ball is only wide enough somewhat above its tip.
  for (const [type, cleared] of [['flat_endmill', 4.5], ['ball_endmill', 5.5]] as const) {
    const project = fixture(valley, [6, 3], {}, [{}, { stepdown: 1 }])
    const [, rest] = generate({ ...project, tools: [{ ...project.tools[0], type }, project.tools[1]] })
    assert(cutsIn(rest.moves, 27, 29) > 0)
    const again = rest.moves.filter((move) => move.from.z > cleared && isCut(move) && cutsIn([move], 26, 30) > 0)
    assert.equal(again.length, 0, type)
  }
})

test('stays inside a region', () => {
  checkBothWays(grooveAndPocket, grooveAndPocket, (project) => project, (rest, stock) => {
    assert(Math.abs(grooveFloor(stock, 12) - 4) < 1e-3)
    assert.equal(grooveFloor(stock, 28), TOP)
    assert.equal(cutsIn(rest.moves, 0, WIDTH, 20.01, DEPTH), 0)
  }, [region('mask', 5, 0, 43, 20)])
})

test('keeps clear of a clamp over a spot', () => {
  const clamp = { id: 'clamp', name: 'clamp', type: 'step_clamp' as const, x: 11, y: 24, w: 2, h: 4, height: 20, visible: true }
  checkBothWays(grooveAndPocket, grooveAndPocket, (project) => ({ ...project, clamps: [clamp] }), (rest, stock) => {
    assert.equal(rest.collidingMoveIndices?.length ?? 0, 0)
    assert(rest.moves.every(({ from, to }) => Math.min(from.z, to.z) >= clamp.height
      || Math.max(from.y, to.y) <= clamp.y - 1.5 || Math.min(from.y, to.y) >= clamp.y + clamp.h + 1.5
      || Math.min(from.x, to.x) >= clamp.x + clamp.w + 1.5))
    assert(Math.abs(grooveFloor(stock, 12) - 4) < 1e-3)
  })
})

test('leaves a tab standing in a spot', () => {
  const tab = { id: 'tab', name: 'tab', x: 8, y: 18, w: 8, h: 6, z_top: 8, z_bottom: 0, visible: true }
  checkBothWays(grooveAndPocket, grooveAndPocket, (project) => ({ ...project, tabs: [tab] }), (_rest, stock) => {
    assert(grooveFloor(stock, 21) >= 8 - 1e-6)
    assert(Math.abs(grooveFloor(stock, 10) - 4) < 1e-3)
  })
})

test('cuts down from the top of a round bar', () => {
  for (const followModelSurface of FOLLOW) {
    const project = {
      ...fixture(grooveAndPocket, [6, 3], {}, [{}, { stepdown: 2, followModelSurface }]),
      stock: roundStock(DEPTH, WIDTH),
    }
    const [first, rest] = generate(project)
    const { stock, before } = stockAfter(project, first)
    assert(deepestBite(stock, project, 1, rest.moves) <= 2 + 0.02)
    assert(Math.abs(grooveFloor(stock, 20) - 4) < 1e-3)
    assert(cutPastLeave(stock, before, grooveAndPocket) < 1e-3)
  }
})

test('works on shaped stock, higher at one end', () => {
  const side = polygonProfile([[0, 0], [18, 0], [18, 3], [WIDTH, 3], [WIDTH, TOP], [0, TOP]].map(([x, y]) => ({ x, y })))
  const shape: Shape = { ...grooveAndPocket, heightAt: (x, y) => (x > 18 ? Math.min(9, grooveAndPocket.heightAt(x, y)) : grooveAndPocket.heightAt(x, y)) }
  checkBothWays({ ...shape, xs: [...shape.xs, ...wall(18)].sort((a, b) => a - b) }, shape, (project) => {
    const stepped = shapeFromProfiles(rectProfile(0, 0, WIDTH, DEPTH), side, { ...project.features[0], id: 'side' }, { axis: 'x', reverse: false, offset: 0 })
    assert(typeof stepped !== 'string')
    return { ...project, stock: { ...project.stock, ...stepped } }
  }, (_rest, stock) => {
    assert(Math.abs(grooveFloor(stock, 20) - 4) < 1e-3)
    assert(Math.abs(stock.sampleStockZ(CORNER.x, CORNER.y) - 4) < 1e-3)
  })
})

for (const machiningOrder of ['level_first', 'feature_first'] as const) {
  test(`clears the spots of two models, ${machiningOrder}`, () => {
    const cuts = slots([4, 8, 5, 35], [12, 22, 8, 32], [38, 42, 5, 35], [46, 56, 8, 32])
    const parts = [[0, 26], [34, WIDTH]].map(([left, right]): Shape => (
      { ...cuts, xs: [left, ...cuts.xs.filter((x) => x > left && x < right), right] }
    ))
    const both: Shape = { ...cuts, heightAt: (x, y) => (x > 26 && x < 34 ? 0 : cuts.heightAt(x, y)) }
    checkBothWays(parts, both, (project) => ({
      ...project, operations: project.operations.map((operation) => ({ ...operation, machiningOrder })),
    }), (rest, stock) => {
      for (const x of [6, 40]) assert(Math.abs(stock.sampleStockZ(x, 20) - 4) < 1e-3)
      for (const x of [12.6, 46.6]) assert(Math.abs(stock.sampleStockZ(x, 8.6) - 4) < 1e-3)
      assert.equal(cutsIn(rest.moves, 26.5, 33.5), 0, 'the ground between the models is no spot')
    })
  })
}

const NOTHING = 'restNothingToCut'
const warnsNothingToCut = ({ warnings }: ToolpathResult): boolean => warnings.some(({ code }) => code === NOTHING)

for (const follow of FOLLOW) {
  test(`says so when there is nothing to cut, follow ${follow}`, () => {
    const project = fixture(slope, [6, 3, 1.5], { followModelSurface: follow })
    const [first, middle, last] = generate(project)
    assert(!warnsNothingToCut(first))
    for (const rest of [middle, last]) {
      assert.equal(rest.moves.length, 0)
      assert.deepEqual(rest.generatedRestRegions, [])
      assert.equal(rest.warnings.filter(({ code }) => code === NOTHING).length, 1)
    }
    assert.equal(warningSeverity(NOTHING), 'warning', 'an empty pass does not block the export of the others')
  })
}

test('an empty pass before it does not add the message to a pass that cuts', () => {
  // 3.5 mm does not fit the 3 mm slot either; 1.5 mm does.
  const project = fixture(slots([10, 13, 5, 35]), [6, 3.5, 1.5])
  const [, middle, last] = generate(project)
  assert(warnsNothingToCut(middle))
  assert(last.moves.length > 0)
  assert(!warnsNothingToCut(last))
})

test('a rest pass whose own settings stop it keeps the real reason', () => {
  const [, rest] = generate(fixture(grooveAndPocket, [6, 3], {}, [{}, { stockToLeaveAxial: 20 }]))
  assert.equal(rest.moves.length, 0)
  assert.deepEqual(rest.warnings.map(({ code }) => code), ['surface3dStockToLeaveTooLarge'])
})
