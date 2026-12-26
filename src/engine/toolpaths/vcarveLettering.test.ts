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
 * Carve a few real letters with every V-carve operation and compare them with
 * their correct shape (issue #1565). The full alphabet is
 * `npm run test:vcarve-letters`, which runs nightly.
 */

import assert from 'node:assert/strict'
import { checkLetteringCase, compareWithCorrectShape, correctShape, type LetteringOutcome } from '../../test/vcarveLettering'
import { letteringVerdict, smallLetteringCases } from '../../test/vcarveLetteringCases'
import type { Point } from '../../types/project'

// The comparison itself, on a bar 20 x 4 cut with a 90 degree bit: a ridge-shaped groove 2 deep.
const grid = { cols: 96, rows: 32, cellSize: 0.25, originX: 0, originY: 0 }
const bar: Point[] = [{ x: 2, y: 2 }, { x: 22, y: 2 }, { x: 22, y: 6 }, { x: 2, y: 6 }]
const at = (x: number, y: number): number => Math.floor(y / grid.cellSize) * grid.cols + Math.floor(x / grid.cellSize)
const tolerance = { uncut: 0.5, overcut: 0.25 }

const groove = correctShape(grid, [bar], { slope: 1, depth: 10 })
assert.equal(groove.required[at(12, 3.9)], 1.875, 'the middle of the bar is as deep as the nearest edge is far')
assert.equal(groove.required[at(12, 2.6)], 0.625, 'and shallower towards the edge')
assert.equal(groove.allowed[at(1, 4)], 0, 'nothing is cut outside')
assert.equal(correctShape(grid, [bar], { slope: Math.tan(Math.PI / 6), depth: 10 }).required[at(12, 2.6)].toFixed(3), '1.083', 'a 60 degree bit goes deeper')

const compare = (cut: Float32Array) => compareWithCorrectShape(cut, groove, grid.cellSize, 1, tolerance)
const perfect = compare(groove.required)
assert.equal(perfect.uncutArea + perfect.overcutArea, 0)
const halfMissing = groove.required.map((depth, cell) => (cell % grid.cols > 48 ? 0 : depth))
assert.ok(compare(halfMissing).uncutArea > 20, 'a missing half is uncut area')
assert.equal(compare(halfMissing).overcutArea, 0)
const tooDeep = groove.required.map((depth) => (depth > 0 ? depth + 0.5 : 0))
assert.equal(compare(tooDeep).overcutArea, 80, 'a cut that is too deep everywhere is wrong everywhere')
const stray = groove.required.slice()
stray[at(12, 7)] = 1
assert.equal(compare(stray).overcutArea, 0.0625, 'a cut outside the letter counts')

const floor = correctShape(grid, [bar], { slope: 1, depth: 1, clearingRadius: 0.5 })
assert.equal(floor.required[at(12, 4)], 1, 'the endmill clears the floor')
assert.equal(correctShape(grid, [bar], { slope: 1, depth: 1, clearingRadius: 1.5 }).required[at(12, 4)], 0, 'unless it does not fit')
const raised = correctShape(grid, [bar], { slope: 1, depth: 1, raised: true })
assert.equal(raised.allowed[at(12, 4)], 0, 'a raised letter keeps its face')
assert.equal(raised.required[at(12, 1.6)], 0.375, 'and slopes away from it')

// What counts as a known failure.
const outcome = (kind: 'uncut' | 'overcut', area: number): LetteringOutcome => ({ name: 'A', problems: [{ kind, area, text: kind }] })
const known = [{ issue: 1, kind: 'overcut' as const, cases: { A: 5 } }]
const status = (result: LetteringOutcome, list = known) => letteringVerdict(result, list).status
assert.equal(status({ name: 'A', problems: [] }, []), 'correct')
assert.equal(status(outcome('uncut', 0.9), []), 'correct', 'grid noise')
assert.equal(status(outcome('uncut', 1.1), []), 'wrong')
assert.equal(status(outcome('overcut', 5)), 'known')
assert.equal(status(outcome('overcut', 7)), 'wrong', 'a known failure may not grow')
assert.equal(status({ name: 'A', problems: [...outcome('overcut', 5).problems, ...outcome('uncut', 9).problems] }), 'wrong', 'nor hide another kind')
assert.equal(status({ name: 'A', problems: [] }), 'wrong', 'a fixed letter has to leave the list')

const started = performance.now()
const wrong: string[] = []
for (const testCase of smallLetteringCases()) {
  const letterStarted = performance.now()
  const result = checkLetteringCase(testCase)
  const { status: verdict, messages } = letteringVerdict(result)
  console.log(`  ${verdict} ${result.name} (${Math.round(performance.now() - letterStarted)} ms)`)
  if (verdict === 'wrong') wrong.push(`${result.name}: ${messages.join('; ')}`)
}
assert.deepEqual(wrong, [])
console.log(`V-carve lettering checks passed in ${((performance.now() - started) / 1000).toFixed(1)} s`)
