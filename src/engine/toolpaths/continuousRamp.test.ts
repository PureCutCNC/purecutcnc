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
 * The laps of a continuous ramp, on bare paths (issue #1612).
 * What a route does with them is in `edgeContinuousRamp.test.ts`.
 *
 * Run with: npx tsx src/engine/toolpaths/continuousRamp.test.ts
 */

import type { Point } from '../../types/project'
import { planContinuousRamp, type ContinuousRampLaps, type ContinuousRampSettings } from './continuousRamp'
import { curveChordError, markCurveChord } from './curveChordEvidence'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('Assertion failed: ' + message)
}

const near = (a: number, b: number, within = 1e-9): boolean => Math.abs(a - b) <= within

const SQUARE: Point[] = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }]
const BASE: ContinuousRampSettings = { topZ: 10, bottomZ: 4, stepdown: 2, rampAngle: 5, cutFeed: 800, plungeFeed: 300 }

function plan(loop: Point[], overrides: Partial<ContinuousRampSettings> = {}): ContinuousRampLaps {
  const laps = planContinuousRamp(loop, { ...BASE, ...overrides }, 20_000)
  assert(laps, 'the ramp is planned')
  return laps
}

const run = ({ from, to }: ContinuousRampLaps['descent'][number]): number => Math.hypot(to.x - from.x, to.y - from.y)
const travel = (laps: ContinuousRampLaps): number => laps.descent.reduce((sum, move) => sum + run(move), 0)
const lapLength = (loop: Point[]): number => loop.reduce((sum, point, index) => {
  const next = loop[(index + 1) % loop.length]
  return sum + Math.hypot(next.x - point.x, next.y - point.y)
}, 0)

/** What every ramp has to be, whatever its shape or settings. */
function assertSound(label: string, laps: ContinuousRampLaps, loop: Point[], settings: ContinuousRampSettings): void {
  const { descent, flatLap } = laps
  assert(descent[0].from.z === settings.topZ, `${label}: it starts at the top`)
  assert(descent[descent.length - 1].to.z === settings.bottomZ, `${label}: it ends exactly at full depth`)
  for (const [index, move] of descent.entries()) {
    assert(move.kind === 'cut', `${label}: the laps are cuts, so that tabs stop them`)
    if (index > 0) assert(move.from === descent[index - 1].to, `${label}: the laps are one unbroken path`)
    const fall = move.from.z - move.to.z
    assert(fall > 0, `${label}: every move goes down`)
    const angle = (Math.atan2(fall, run(move)) * 180) / Math.PI
    assert(angle <= settings.rampAngle + 1e-5, `${label}: no steeper than the limit (got ${angle})`)
    const downFeed = settings.cutFeed * (move.feedScale ?? 1) * fall / Math.hypot(run(move), fall)
    assert(downFeed <= settings.plungeFeed * (1 + 1e-5), `${label}: down no faster than the plunge feed (got ${downFeed})`)
  }
  const end = descent[descent.length - 1].to
  assert(end.x === flatLap[0].x && end.y === flatLap[0].y, `${label}: the flat lap starts where the ramp ends`)
  assert(near(lapLength(flatLap), lapLength(loop), 1e-6), `${label}: the flat lap goes all the way round, once`)
}

// Whole laps: 6 deep at 2 per lap is three laps, back at the first corner.
{
  const laps = plan(SQUARE)
  assertSound('whole laps', laps, SQUARE, BASE)
  assert(laps.depthPerLap === 2 && laps.descent.length === 12, 'three laps of four sides')
  for (const [index, move] of laps.descent.entries()) {
    assert(near(move.to.z, 10 - (index + 1) * 0.5), 'each side goes down by a quarter of the stepdown')
  }
  assert(JSON.stringify(laps.flatLap) === JSON.stringify(SQUARE), 'the flat lap is the path itself')
}

// 5 deep is two and a half laps, so full depth comes half way round.
{
  const settings = { ...BASE, bottomZ: 5 }
  const laps = plan(SQUARE, settings)
  assertSound('half a lap', laps, SQUARE, settings)
  assert(near(travel(laps), 100), 'two and a half laps of 40')
  assert(JSON.stringify(laps.flatLap[0]) === '{"x":10,"y":10}' && laps.flatLap.length === 4, 'no corner is added on a corner')
}

// 5.25 deep ends in the middle of a side: 2.625 laps.
{
  const settings = { ...BASE, bottomZ: 4.75 }
  const laps = plan(SQUARE, settings)
  assertSound('mid side', laps, SQUARE, settings)
  assert(laps.depthPerLap === 2, 'the last part lap is no reason to go down less per lap')
  assert(laps.flatLap.length === 5 && near(laps.flatLap[0].x, 5) && near(laps.flatLap[0].y, 10), 'the flat lap starts mid side')
}

// Less than one lap deep.
{
  const settings = { ...BASE, bottomZ: 9.5 }
  const laps = plan(SQUARE, settings)
  assertSound('under one lap', laps, SQUARE, settings)
  assert(near(travel(laps), 10), 'a quarter of the stepdown takes a quarter of the path')
}

// A path too short for the stepdown at this angle goes down less per lap.
{
  const small = SQUARE.map(({ x, y }) => ({ x: x / 5, y: y / 5 }))
  const laps = plan(small)
  assertSound('short path', laps, small, BASE)
  assert(near(laps.depthPerLap, 8 * Math.tan((5 * Math.PI) / 180)), 'the angle decides the depth per lap')
  // The plan's own figure: at 5 degrees and 2 mm per lap the limit is about 23 mm.
  const ring = (length: number): Point[] => SQUARE.map(({ x, y }) => ({ x: x * length / 40, y: y * length / 40 }))
  assert(plan(ring(22.5)).depthPerLap < 2 && plan(ring(23)).depthPerLap === 2, 'the limit is where the plan says')
}

// The feed is held back only where going down at full feed would be too fast.
{
  assert(plan(SQUARE).descent.every((move) => move.feedScale === 1), 'a shallow ramp runs at full feed')
  const settings = { ...BASE, stepdown: 3, plungeFeed: 20 }
  const laps = plan(SQUARE, settings)
  assertSound('slow plunge feed', laps, SQUARE, settings)
  assert((laps.descent[0].feedScale ?? 1) < 0.5, 'a slow plunge feed slows the ramp')
  assert(new Set(laps.descent.map((move) => move.feedScale)).size === 1, 'to one feed for the whole ramp')
}

// A repeated closing point, as some contours carry, changes nothing.
assert(
  JSON.stringify(plan([...SQUARE, { ...SQUARE[0] }])) === JSON.stringify(plan(SQUARE)),
  'a closing point that repeats the first is the same path',
)

// The flat lap can still be exported with arcs, on either side of the split chord.
{
  const count = 48
  const center = { x: 0, y: 0 }
  const circle = Array.from({ length: count }, (_, index) => ({
    x: 20 * Math.cos((index * 2 * Math.PI) / count), y: 20 * Math.sin((index * 2 * Math.PI) / count),
  }))
  circle.forEach((point, index) => markCurveChord(point, circle[(index + 1) % count], center))
  const settings = { ...BASE, bottomZ: 4.99 }
  const { flatLap, ...rest } = plan(circle, settings)
  assertSound('circle', { flatLap, ...rest }, circle, settings)
  assert(flatLap.length === count + 1, 'full depth comes inside a chord here')
  const curved = flatLap.filter((point, index) => curveChordError(point, flatLap[(index + 1) % flatLap.length]) !== undefined)
  // A piece that stops short of the chord's middle bows nowhere beyond its ends.
  assert(curved.length === count, 'every whole chord, and the larger piece of the split one, still knows its curve')
}

// Nothing to ramp, or far too many laps.
for (const [label, loop, overrides, maxMoves] of [
  ['no depth', SQUARE, { bottomZ: 10 }, 20_000],
  ['upward', SQUARE, { bottomZ: 12 }, 20_000],
  ['no length', [{ x: 1, y: 1 }, { x: 1, y: 1 }], {}, 20_000],
  ['a single point', [{ x: 1, y: 1 }], {}, 20_000],
  ['too many laps', SQUARE, {}, 11],
] as const) {
  assert(planContinuousRamp([...loop], { ...BASE, ...overrides }, maxMoves) === null, `${label}: no ramp`)
}
assert(planContinuousRamp(SQUARE, BASE, 12) !== null, 'the budget allows exactly what it says')

console.log('Continuous ramp laps (#1612): PASSED')
