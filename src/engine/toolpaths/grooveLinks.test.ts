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

/** Links through carved grooves (#1585). */

import assert from 'node:assert/strict'
import { letteringProject } from '../../test/vcarveLettering'
import type { Operation, Project } from '../../types/project'
import { computeOperationToolpath } from './generateOperation'
import { grooveHeight, stayDownInGrooves } from './grooveLinks'
import { STAY_DOWN_SOURCE } from './stayDown'
import type { ToolpathMove, ToolpathPoint } from './types'

const at = (x: number, y: number, z: number): ToolpathPoint => ({ x, y, z })
const near = (a: number, b: number, message: string): void => assert.ok(Math.abs(a - b) < 1e-6, `${message}: ${a} and ${b}`)

// The height above a cut, against a fine walk along it.
for (const slope of [Math.tan(Math.PI / 6), 1, Math.tan(Math.PI / 12)]) {
  for (const cut of [
    { from: at(0, 0, -2), to: at(10, 0, -2) }, { from: at(0, 0, -4), to: at(10, 3, -1) },
    { from: at(0, 0, -9), to: at(2, 0, 0) }, { from: at(1, 1, 0), to: at(1, 1, -3) },
  ]) {
    for (const [x, y] of [[5, 1], [-1, 2], [12, -1], [1, 0], [3, 3]]) {
      let walked = Infinity
      for (let i = 0; i <= 20000; i += 1) {
        const t = i / 20000
        const p = at(cut.from.x + (cut.to.x - cut.from.x) * t, cut.from.y + (cut.to.y - cut.from.y) * t, cut.from.z + (cut.to.z - cut.from.z) * t)
        walked = Math.min(walked, p.z + Math.hypot(x - p.x, y - p.y) / slope)
      }
      assert.ok(Math.abs(grooveHeight(cut, x, y, slope) - walked) < 1e-3, `height at ${x}, ${y}`)
    }
  }
}

const lettering = (char: string): Project => letteringProject({
  operation: 'medial', source: 'text', glyph: { char, fontId: 'droid_sans_regular' }, bitAngle: 60,
}).project
const base = lettering('W')
const medial = base.operations.find(({ kind }) => kind === 'v_carve_medial')!
const top = base.stock.thickness
const slope = Math.tan(Math.PI / 6)
const safeZ = top + 5

/** Strokes with a lift between each two. */
function strokes(...paths: ToolpathPoint[][]): ToolpathMove[] {
  const moves: ToolpathMove[] = []
  for (const path of paths) {
    const above = { ...path[0], z: safeZ }
    const last = moves.at(-1)?.to
    if (last) {
      const up = { ...last, z: safeZ }
      moves.push({ kind: 'rapid', from: last, to: up }, { kind: 'rapid', from: up, to: above })
    }
    moves.push({ kind: 'plunge', from: above, to: path[0] })
    for (let i = 1; i < path.length; i += 1) moves.push({ kind: 'cut', from: path[i - 1], to: path[i] })
  }
  return moves
}
const run = (moves: ToolpathMove[], operation: Partial<Operation> = {}, project: Project = base): ToolpathMove[] => (
  stayDownInGrooves(project, { ...medial, ...operation }, { operationId: medial.id, moves, warnings: [], bounds: null }).moves
)
const lifts = (moves: ToolpathMove[]): number => moves.filter(({ kind, from, to }, i) => kind === 'rapid' && to.z > from.z && i < moves.length - 1).length

// A second stroke that starts in the first one's groove.
const crossing = strokes([at(5, 5, top - 2), at(15, 5, top - 2)], [at(10, 5, top - 2), at(10, 12, top - 1)])
const linked = run(crossing)
assert.equal(lifts(crossing), 1)
assert.equal(lifts(linked), 0, 'the lift is replaced')
const over = linked.filter(({ source }) => source === STAY_DOWN_SOURCE)
assert.equal(over.length, 2, 'up and across')
near(over[1].from.z, top - 2 + 0.25, 'it crosses just above the groove')
near(over[1].to.z, over[1].from.z, 'and level')
assert.deepEqual(linked.at(-1), crossing.at(-1), 'the next stroke is unchanged')

// Uncut surface in between, or a next stroke that starts beside the groove.
const apart = strokes([at(5, 5, top - 1), at(8, 5, top - 1)], [at(12, 5, top - 1), at(15, 5, top - 1)])
assert.deepEqual(run(apart), apart, 'a lift over uncut surface stays')
const beside = strokes([at(5, 5, top - 1), at(15, 5, top - 1)], [at(10, 5.7, top - 1), at(10, 9, top - 1)])
assert.deepEqual(run(beside), beside, 'a start outside the groove keeps its lift')

// The setting, and an operation it does not cover.
assert.deepEqual(run(crossing, { movesBetweenCuts: 'full_retract' }), crossing)
assert.deepEqual(run(crossing, {}, { ...base, meta: { ...base.meta, movesBetweenCuts: 'full_retract' } }), crossing)
assert.deepEqual(run(crossing, { kind: 'v_carve' }), crossing, 'the offset V-carve is not covered')

// A cut deeper than the flanks reach has the shank in the groove.
const shallowBit = { ...base, tools: base.tools.map((tool) => tool.id === medial.toolRef ? { ...tool, diameter: 2 } : tool) }
assert.deepEqual(run(crossing, {}, shallowBit), crossing, 'a cut deeper than the flanks does not count')

// Real letters: fewer lifts, and no link leaves the grooves carved before it.
for (const char of ['W', 'B', '8']) {
  const project = lettering(char)
  const operation = project.operations.find(({ kind }) => kind === 'v_carve_medial')!
  const generate = (movesBetweenCuts: Operation['movesBetweenCuts']): ToolpathMove[] => (
    computeOperationToolpath(project, { ...operation, movesBetweenCuts })?.result.moves ?? []
  )
  const before = generate('full_retract')
  const after = generate('stay_down')
  assert.ok(lifts(after) <= lifts(before), `${char}: no more lifts than before`)
  if (char === 'W') assert.ok(lifts(after) < lifts(before), 'W: some lifts go')
  const cuts = (moves: ToolpathMove[]): ToolpathMove[] => moves.filter(({ kind, source }) => kind === 'cut' && source !== STAY_DOWN_SOURCE)
  assert.deepEqual(cuts(after), cuts(before), `${char}: the strokes are the same`)
  after.forEach((move, index) => {
    if (move.source !== STAY_DOWN_SOURCE) return
    const earlier = after.slice(0, index).filter(({ kind }) => kind !== 'rapid')
    for (let i = 0; i <= 50; i += 1) {
      const t = i / 50
      const x = move.from.x + (move.to.x - move.from.x) * t
      const y = move.from.y + (move.to.y - move.from.y) * t
      const z = move.from.z + (move.to.z - move.from.z) * t
      assert.ok(Math.min(...earlier.map((cut) => grooveHeight(cut, x, y, slope))) <= z + 1e-6, `${char}: a link stays in the grooves`)
    }
  })
}

console.log('grooveLinks tests passed')
