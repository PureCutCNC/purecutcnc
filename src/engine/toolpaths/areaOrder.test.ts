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
 * One area is finished before the next, without a cut deeper than the stepdown
 * (#1491).
 *
 * Run with: npx tsx src/engine/toolpaths/areaOrder.test.ts
 */

import assert from 'node:assert/strict'
import { restPocketProject, restProfileProject } from '../../test/linkCensusFixtures'
import { projectWithFeatures } from '../../test/projectFixtures'
import { polygonProfile, rectProfile } from '../../types/project'
import type { MachiningOrder, Operation, Point, Project, SketchFeature } from '../../types/project'
import { areaFootprint, groupAreas, movesFootprint, takeNearest, type CutArea } from './areaOrder'
import { computeOperationToolpath } from './generateOperation'
import { toClipperPath } from './geometry'
import { cutClosedContours } from './pocket'
import { STAY_DOWN_SOURCE } from './stayDown'
import type { ToolpathMove } from './types'

const TOP = 12

function box(x: number, y: number, w: number, h: number): Point[] {
  return [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]
}

function area(x: number, w: number): CutArea {
  const loop = box(x, 0, w, 10)
  return { footprint: areaFootprint([toClipperPath(loop)], 1), starts: loop }
}

function moves(project: Project, operationId: string): ToolpathMove[] {
  const operation = project.operations.find((candidate) => candidate.id === operationId)
  assert(operation)
  const result = computeOperationToolpath(project, operation)?.result
  assert(result && result.moves.some((move) => move.kind === 'cut'), `${operationId} generates cuts`)
  return result.moves
}

/** Which third of the part each level cut is in, with its height, in cutting order. */
function visits(path: ToolpathMove[], edges: [number, number]): { part: number; z: number }[] {
  const found: { part: number; z: number }[] = []
  for (const { kind, from, to } of path) {
    if (kind !== 'cut') continue
    const x = (from.x + to.x) / 2
    const part = x < edges[0] ? 0 : x < edges[1] ? 1 : 2
    const last = found.at(-1)
    if (last?.part !== part || last.z !== to.z) found.push({ part, z: to.z })
  }
  return found
}

function returnsToAPart(order: { part: number }[]): boolean {
  const parts = order.map(({ part }) => part).filter((part, index, all) => part !== all[index - 1])
  return new Set(parts).size !== parts.length
}

/** The most stock any level cut takes off below what stood there before. */
function deepestCut(path: ToolpathMove[], radius: number): number {
  const cell = 0.5
  const columns = 200
  const stock = new Float64Array(columns * columns).fill(TOP)
  let deepest = 0
  for (const { kind, from, to } of path) {
    if (kind === 'rapid') continue
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / cell))
    for (let step = 0; step <= steps; step += 1) {
      const at = (a: number, b: number): number => a + ((b - a) * step) / steps
      const [x, y, z] = [at(from.x, to.x), at(from.y, to.y), at(from.z, to.z)]
      for (let row = Math.max(0, Math.floor((y - radius) / cell)); row <= Math.min(columns - 1, (y + radius) / cell); row += 1) {
        for (let column = Math.max(0, Math.floor((x - radius) / cell)); column <= Math.min(columns - 1, (x + radius) / cell); column += 1) {
          if (Math.hypot((column + 0.5) * cell - x, (row + 0.5) * cell - y) > radius - cell) continue
          const index = row * columns + column
          if (kind === 'cut') deepest = Math.max(deepest, stock[index] - z)
          stock[index] = Math.min(stock[index], z)
        }
      }
    }
  }
  return deepest
}

interface Shape { id: string; outline: Point[]; top: number; bottom: number; island?: boolean }

/** The rough pass of the Rest pocket project, aimed at other features. */
function pocketProject(features: Shape[], order: MachiningOrder, overrides: Partial<Operation> = {}): Project {
  const base = restPocketProject()
  const project = projectWithFeatures(base, features.map(({ id, outline, top, bottom, island }): SketchFeature => ({
    id, name: id, kind: 'polygon', folderId: null, operation: island ? 'add' : 'subtract',
    z_top: top, z_bottom: bottom, visible: true, locked: false,
    sketch: { profile: polygonProfile(outline), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  })))
  return {
    ...project,
    stock: { ...project.stock, profile: rectProfile(0, 0, 100, 80) },
    operations: [{
      ...base.operations[0], toolRef: 'cutter-4', machiningOrder: order,
      target: { source: 'features', featureIds: features.filter(({ island }) => !island).map(({ id }) => id) }, ...overrides,
    }],
  }
}

// Grouping: ground shared at any level keeps areas together.
const [left, right] = [area(0, 10), area(30, 10)]
assert.deepEqual(groupAreas([{ areas: [left, right] }, { areas: [left, right] }]), [
  new Map([[0, new Set([0])], [1, new Set([0])]]),
  new Map([[0, new Set([1])], [1, new Set([1])]]),
], 'separate areas each get their own group')
assert.equal(groupAreas([{ areas: [left, right] }, { areas: [area(0, 40)] }]).length, 1, 'areas that join deeper stay together')
assert.equal(groupAreas([{ areas: [area(0, 10), area(11.5, 10)] }]).length, 1, 'areas whose cuts overlap stay together')
assert.equal(groupAreas([{ areas: [area(0, 10), area(12.5, 10)] }]).length, 2, 'areas whose cuts do not meet are separate')

// An entry beside a cut counts as ground it touches; a rapid does not.
const at = (x: number, y: number, z = 0) => ({ x, y, z })
const beside = movesFootprint([
  { kind: 'plunge', from: at(20, 5, 5), to: at(20, 5) }, { kind: 'lead_in', from: at(20, 5), to: at(35, 5) },
], 1)
const over = movesFootprint([
  { kind: 'rapid', from: at(35, 5, 5), to: at(20, 5, 5) }, { kind: 'cut', from: at(20, 5), to: at(22, 5) },
], 1)
assert.equal(groupAreas([{ areas: [right, { footprint: beside, starts: [] }] }]).length, 1, 'entry reaches the area')
assert.equal(groupAreas([{ areas: [right, { footprint: over, starts: [] }] }]).length, 2, 'rapid passes over the area')

const items = [[at(9, 0)], [at(2, 0)], [at(5, 0)]]
assert.deepEqual([0, 0, 0].map(() => takeNearest(items, (item) => item, at(0, 0))[0].x), [2, 5, 9], 'closest first')

// Rest passes finish each leftover area, whatever the Machining order.
for (const [name, build] of [['pocket', restPocketProject], ['profile', restProfileProject]] as const) {
  for (const machiningOrder of ['level_first', 'feature_first'] as const) {
    for (const entryStrategy of ['plunge', 'helix', 'ramp'] as const) {
      const label = `rest ${name}, ${machiningOrder}, ${entryStrategy}`
      const project = build()
      const path = moves({
        ...project,
        operations: project.operations.map((operation) => operation.id === 'rest'
          ? { ...operation, machiningOrder, entryStrategy }
          : operation),
      }, 'rest')
      // The large cutter also leaves the pocket's corners. Look at the arms only.
      const order = visits(path.filter(({ from, to }) => name === 'profile' || Math.min(from.y, to.y) > 47), [35, 65])
      assert.equal(new Set(order.map(({ part }) => part)).size, 3, `${label}: all three areas are cut`)
      assert(!returnsToAPart(order), `${label}: never returns to a finished area`)
      for (const part of [0, 1, 2]) {
        const heights = order.filter((visit) => visit.part === part).map(({ z }) => z)
        assert.deepEqual(heights, [...heights].sort((a, b) => b - a), `${label}: area ${part} goes down level by level`)
        assert.equal(heights.at(-1), 2, `${label}: area ${part} reaches the floor`)
      }
    }
  }
}

// A lone loop starts at the corner closest to the tool, with no empty move.
const loop = [...box(0, 0, 20, 12), { x: 0, y: 0 }]
for (const start of [at(19, 11), at(1, 11)]) {
  const path: ToolpathMove[] = []
  cutClosedContours(path, [loop], 0, 10, 4, { ...start, z: 10 })
  const cuts = path.filter(({ kind }) => kind === 'cut')
  assert.deepEqual([cuts[0].from.x, cuts[0].from.y], [start.x > 10 ? 20 : 0, 12], 'lone loop starts closest')
  assert.equal(cuts.length, 4, 'four sides, four moves')
}

// A wall span is cut the same way round at every level. A move back along it
// takes no stock, so it may go either way (#1495).
const direction = new Map<string, boolean>()
for (const { kind, from, to, source } of moves(restProfileProject(), 'rest')) {
  if (kind !== 'cut' || source === STAY_DOWN_SOURCE || (from.x === to.x && from.y === to.y)) continue
  const forward = from.x < to.x || (from.x === to.x && from.y < to.y)
  const [a, b] = forward ? [from, to] : [to, from]
  const key = [a.x, a.y, b.x, b.y].map((value) => value.toFixed(4)).join()
  assert.equal(direction.get(key) ?? forward, forward, 'climb or conventional is kept')
  direction.set(key, forward)
}

// Two wide ends with a neck the cutter does not fit: one pocket, two areas.
const twoEnds = [{
  id: 'ends', top: TOP, bottom: 2,
  outline: [...box(10, 10, 25, 25).slice(0, 2), { x: 35, y: 21 }, { x: 65, y: 21 }, ...box(65, 10, 25, 25),
    { x: 65, y: 24 }, { x: 35, y: 24 }, ...box(10, 10, 25, 25).slice(2)],
}]
for (const pocketPattern of ['offset', 'parallel', 'seeded_offset'] as const) {
  const featureFirst = moves(pocketProject(twoEnds, 'feature_first', { pocketPattern }), 'rough')
  const levelFirst = moves(pocketProject(twoEnds, 'level_first', { pocketPattern }), 'rough')
  assert(!returnsToAPart(visits(featureFirst, [50, 100])), `${pocketPattern}: Feature first finishes one end first`)
  assert(returnsToAPart(visits(levelFirst, [50, 100])), `${pocketPattern}: Level first still cuts both ends per level`)
  for (const path of [featureFirst, levelFirst]) assert(deepestCut(path, 2) <= 2.5 + 1e-9, `${pocketPattern}: stepdown holds`)
}

// An island lower than the pocket top splits the pocket into two depth bands.
const lowIsland = (outline: Point[]): Shape => ({ id: 'island', outline, top: 7, bottom: 2, island: true })
const banded = moves(pocketProject([...twoEnds, lowIsland(box(19, 19, 6, 6))], 'feature_first'), 'rough')
assert(!returnsToAPart(visits(banded, [50, 100])), 'an end is finished through both bands')
assert(deepestCut(banded, 2) <= 2.5 + 1e-9, 'two bands: stepdown holds')

// Here the island crosses the pocket, so two deep areas share the ground above.
const crossed = moves(pocketProject([
  { id: 'pocket', outline: box(10, 10, 80, 30), top: TOP, bottom: 2 }, lowIsland(box(45, 5, 10, 40)),
], 'feature_first'), 'rough')
// A move between cuts may step up over ground already cut (#1501).
const crossedLevels = crossed.filter(({ kind, source }) => kind === 'cut' && source !== STAY_DOWN_SOURCE).map(({ to }) => to.z)
assert.deepEqual(crossedLevels, [...crossedLevels].sort((a, b) => b - a), 'areas joined above go level by level')
assert(deepestCut(crossed, 2) <= 2.5 + 1e-9, 'joined areas: stepdown holds')

console.log('areaOrder.test.ts passed')
