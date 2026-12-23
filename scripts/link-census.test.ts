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
import type { ToolpathMove, ToolpathMoveKind } from '../src/engine/toolpaths/types'
import { LINK_CENSUS_FIXTURES } from '../src/test/linkCensusFixtures'
import {
  cutterAt, distinctOperations, measureLinks, measureProject, pairRuns, StockGrid, totalsByType,
  type Census, type LinkCounts, type OperationCensus,
} from './link-census'

type XYZ = [x: number, y: number, z: number]

/** A 100 x 40 blank, 10 high, cut with a 6 mm flat cutter. */
const cutter = cutterAt({ type: 'flat_endmill', radius: 3, vBitAngle: null, taperedBall: null }, 10)
const speeds = { rapidXY: 3000, rapidZ: 1000, cut: 600, plunge: 100 }
const blank = (): StockGrid => new StockGrid({ minX: 0, minY: 0, maxX: 100, maxY: 40 }, 0.25, () => 10)

function path(start: XYZ, ...steps: [ToolpathMoveKind, XYZ][]): ToolpathMove[] {
  let at = start
  return steps.map(([kind, to]) => {
    const point = ([x, y, z]: XYZ) => ({ x, y, z })
    const move = { kind, from: point(at), to: point(to) }
    at = to
    return move
  })
}

function measure(moves: ToolpathMove[], earlier: ToolpathMove[] = []): LinkCounts {
  const real = blank()
  for (const move of earlier) if (move.kind !== 'rapid') real.cut(move.from, move.to, cutter)
  return measureLinks(moves, cutter, blank(), real, speeds)
}

function check(actual: LinkCounts, expected: Partial<LinkCounts>, message: string): void {
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key as keyof LinkCounts], value, `${message}: ${key}`)
}

// Out and back along one slot: the lift back to its start is avoidable, and the
// second plunge goes down through the slot. The last retract is not a lift.
check(measure(path([10, 20, 15],
  ['plunge', [10, 20, 8]], ['cut', [50, 20, 8]],
  ['rapid', [50, 20, 15]], ['rapid', [10, 20, 15]], ['plunge', [10, 20, 8]], ['cut', [10, 30, 8]],
  ['rapid', [10, 30, 15]],
)), { lifts: 1, avoidableOwn: 1, avoidable: 1, plungesIntoStock: 1, plungesThroughAir: 1 }, 'clear link')

// Two separate slots: the stock between them blocks the link.
const twoSlots = path([20, 5, 15],
  ['plunge', [20, 5, 8]], ['cut', [20, 35, 8]],
  ['rapid', [20, 35, 15]], ['rapid', [60, 35, 15]], ['plunge', [60, 35, 8]], ['cut', [60, 5, 8]],
)
check(measure(twoSlots), { lifts: 1, avoidableOwn: 0, avoidable: 0, plungesIntoStock: 2, plungesThroughAir: 0 }, 'blocked link')

// An earlier operation joined the slots at the same depth.
const joining = path([20, 35, 8], ['cut', [60, 35, 8]])
check(measure(twoSlots, joining), { lifts: 1, avoidableOwn: 0, avoidable: 1, plungesIntoStock: 1, plungesThroughAir: 1 }, 'link cleared earlier')
// A shallower earlier cut does not clear it.
check(measure(twoSlots, path([20, 35, 9], ['cut', [60, 35, 9]])), { avoidable: 0, plungesIntoStock: 2 }, 'earlier cut too shallow')

// A ramped entry is not a straight plunge, and the link is judged at its foot.
check(measure(path([20, 5, 15],
  ['plunge', [20, 5, 8]], ['cut', [20, 35, 8]],
  ['rapid', [20, 35, 15]], ['rapid', [60, 35, 15]], ['rapid', [60, 35, 10]], ['lead_in', [60, 20, 8]], ['cut', [60, 5, 8]],
)), { lifts: 1, avoidableOwn: 0, plungesIntoStock: 1, plungesThroughAir: 0 }, 'ramped entry')

// A descent in two steps is one plunge; a level rapid and a marker are no lift.
check(measure(path([20, 5, 15],
  ['plunge', [20, 5, 9]], ['plunge', [20, 5, 8]], ['cut', [20, 35, 8]], ['rapid', [20, 35, 8]], ['rapid', [20, 30, 8]], ['cut', [20, 25, 8]],
)), { lifts: 0, plungesIntoStock: 1 }, 'split plunge')

// A 0.3 mm deep line with a wide V-bit still plunges into stock: only its tip counts.
const vBit = cutterAt({ type: 'v_bit', radius: 12, vBitAngle: 60, taperedBall: null }, 0.3)
assert.ok(Math.abs(vBit.reach - 0.3 * Math.tan(Math.PI / 6)) < 1e-6, `V-bit reach ${vBit.reach}`)
const lines = path([20, 5, 15],
  ['plunge', [20, 5, 9.7]], ['cut', [20, 35, 9.7]],
  ['rapid', [20, 35, 15]], ['rapid', [30, 35, 15]], ['plunge', [30, 35, 9.7]], ['cut', [30, 5, 9.7]],
)
const fine = () => new StockGrid({ minX: 15, minY: 0, maxX: 35, maxY: 40 }, 0.05, () => 10)
check(measureLinks(lines, vBit, fine(), fine(), speeds), { lifts: 1, avoidable: 0, plungesIntoStock: 2, plungesThroughAir: 0 }, 'shallow V-bit')

// Off the blank there is no stock.
check(measure(path([-10, 5, 15], ['plunge', [-10, 5, 0]], ['cut', [-10, 35, 0]])), { plungesIntoStock: 0, plungesThroughAir: 1 }, 'plunge beside the stock')

// 30 mm along X at 3000 is 0.6 s, with 5 mm of Z (0.3 s) hidden in it; 5 mm of Z alone is
// 0.3 s; 5 mm of plunge at 100 is 3 s; 10 mm of cut at half of 600 is 2 s.
const timed = path([0, 0, 20], ['rapid', [30, 10, 15]], ['rapid', [30, 10, 10]], ['plunge', [30, 10, 5]], ['cut', [40, 10, 5]])
timed[3].feedScale = 0.5
const time = measure(timed)
assert.ok(Math.abs(time.rapidSeconds - 0.9) < 1e-9 && Math.abs(time.seconds - 5.9) < 1e-9, `time ${time.rapidSeconds} ${time.seconds}`)
assert.ok(Math.abs(time.rapidXY - Math.hypot(30, 10)) < 1e-9 && Math.abs(time.rapidZ - 10) < 1e-9, 'air distance')

// Both built-in rest projects cut in the rest pass, in three areas over four depths.
const settings = { rapidXY: 3000, rapidZ: 1000, maxCells: 1500 }
for (const [name, build] of Object.entries(LINK_CENSUS_FIXTURES)) {
  const project = build()
  const { meta } = project
  const census = measureProject(name, { ...project, meta: { ...meta, movesBetweenCuts: 'full_retract' } }, settings)
  assert.deepEqual(census.skipped, [], `${name} measures every operation`)
  const rest = census.operations.find((operation) => operation.id === 'rest')
  assert.ok(rest, `${name} has a rest pass that cuts`)
  assert.ok(rest.type.endsWith('(rest)'))
  assert.ok(rest.lifts >= 11, `${name}: the rest pass visits three areas at four depths, got ${rest.lifts} lifts`)
}

// Totals count a copied operation once, and two runs pair the same operations.
const operation = (id: string, digest: string, lifts: number, cell = 0.5): OperationCensus => ({
  id, digest, lifts, cell, coarse: false, type: 'pocket rough', enabled: true, avoidableOwn: 0, avoidable: 0, plungesIntoStock: 0,
  plungesThroughAir: 0, rapidXY: 0, rapidZ: 0, seconds: 0, rapidSeconds: 0, generationMs: 0,
})
const run = (...operations: OperationCensus[]): Census => ({
  settings, failures: [], projects: operations.map((entry, index) => ({ project: `p${index}`, operations: [entry], skipped: [] })),
})
const before = run(operation('a', 'same', 5), operation('a', 'same', 5), operation('a', 'other', 2), operation('a', 'coarse', 9))
const after = run(operation('a', 'x', 1), operation('a', 'y', 1), operation('a', 'z', 2), operation('a', 'w', 0, 1))
assert.equal(totalsByType(distinctOperations(before)).get('pocket rough')?.lifts, 16)
const pairs = pairRuns(before, after)
assert.equal(totalsByType(pairs.before).get('pocket rough')?.lifts, 7)
assert.equal(totalsByType(pairs.after).get('pocket rough')?.lifts, 3)
assert.equal(pairs.unpaired.length, 1, 'a different cell size is reported, not compared')
assert.throws(() => pairRuns(before, { ...after, settings: { ...settings, rapidXY: 5000 } }))

console.log('link-census.test.ts: ok')
