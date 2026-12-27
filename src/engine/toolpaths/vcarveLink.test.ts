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

/** Tool-down links between V-bit cuts stay inside the outline (issues #1567, #1568). */

import assert from 'node:assert/strict'
import type { Point } from '../../types/project'
import { letteringProject } from '../../test/vcarveLettering'
import { computeOperationToolpath } from './generateOperation'
import { linkWaypoints, straightLinkFits, vcarveLink, type VCarveLinkSpace } from './vcarveLink'

const rect = (x: number, y: number, w: number, h: number): Point[] => [
  { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h },
]
const at = (x: number, y: number, depth: number) => ({ x, y, z: -depth })
const spaceOf = (outer: Point[], islands: Point[][] = [], slope = 1): VCarveLinkSpace => (
  { topZ: 0, slope, region: { outer, islands }, tolerance: 0.001 }
)

// A 20 x 10 bar: anything up to the distance from the edge fits.
const bar = spaceOf(rect(0, 0, 20, 10))
assert.ok(straightLinkFits(at(3, 3, 3), at(15, 5, 5), bar), 'a ramp towards the middle fits')
assert.ok(!straightLinkFits(at(3, 3, 3), at(15, 3, 3.1), bar), 'a ramp that ends too deep does not')
assert.deepEqual(vcarveLink(at(3, 3, 3), at(15, 5, 5), bar), [at(15, 5, 5)], 'and is taken straight')
assert.ok(!straightLinkFits(at(3, 3, 3), at(15, 5, 5), { ...bar, slope: 1.2 }), 'a wider bit needs more room')

// An L: its inner corner at (10, 10) stands beside the straight way round.
const corner = spaceOf([{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 30 }, { x: 0, y: 30 }])
assert.ok(!straightLinkFits(at(5, 13, 5), at(13, 5, 4.9), corner), 'the inner corner is in the way')

// A hole in the middle: both ends fit, the way between them does not.
const holed = spaceOf(rect(0, 0, 20, 10), [rect(9.5, 4.5, 1, 1)])
assert.ok(!straightLinkFits(at(6, 5, 3), at(14, 5, 3.2), holed), 'the hole is in the way')
assert.equal(vcarveLink(at(6, 5, 3), at(14, 5, 3.2), holed), null, 'cones that do not overlap retract')

// Where the cones overlap the bit rises between them, at its flank angle.
const slope = Math.tan(Math.PI / 6)
const tight = spaceOf(corner.region.outer, [], slope)
const from = at(5, 13, 5 / slope)
const to = at(10, 6.5, 3.5 / slope)
const risen = vcarveLink(from, to, tight)
assert.equal(risen?.length, 2, 'the bit rises once on the way')
assert.deepEqual(risen, linkWaypoints(from, to, 0, slope))
const [peak] = risen ?? []
assert.ok(peak.z > to.z && peak.z < 0, 'above both ends, still in the cut')
assert.ok(straightLinkFits(from, peak, tight) && straightLinkFits(peak, to, tight), 'and both halves fit')

// The real operation, on the letter from #1568.
for (const stepover of [0.5, 1]) {
  const { project, loops, topZ } = letteringProject({
    operation: 'offset', source: 'text', glyph: { char: 'W', fontId: 'droid_sans_regular' }, bitAngle: 90,
  })
  const toolpath = computeOperationToolpath(project, { ...project.operations[0], stepover })?.result
  const links = (toolpath?.moves ?? []).filter(({ kind, from: a, to: b }) => (
    kind === 'cut' && a.z !== b.z
  ))
  assert.ok(links.length > 0, `stepover ${stepover}: the letter is cut with links between depths`)
  const room = (x: number, y: number): number => Math.min(...loops.flatMap((loop) => loop.map((b, i) => {
    const a = loop[(i || loop.length) - 1]
    const [ex, ey] = [b.x - a.x, b.y - a.y]
    const u = Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / (ex * ex + ey * ey || 1)))
    return Math.hypot(x - a.x - u * ex, y - a.y - u * ey)
  })))
  const worst = Math.max(...links.flatMap(({ from: a, to: b }) => Array.from({ length: 21 }, (_, i) => {
    const t = i / 20
    return topZ - a.z - (b.z - a.z) * t - room(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)
  })))
  assert.ok(worst < 0.05, `stepover ${stepover}: a link cuts ${worst.toFixed(2)} mm past the outline`)
}

console.log('vcarveLink: all passed')
