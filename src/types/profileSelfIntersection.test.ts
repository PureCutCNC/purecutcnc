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
import { profileHasSelfIntersection, sampleProfilePoints, type Point, type SketchProfile } from './project'

// Independent all-pairs reference for the pre-#1443 warning, including its
// absolute tolerances. Keep this quadratic check on small generated rings.
function reference(profile: SketchProfile): boolean {
  if (!profile.closed) return false
  const pts = sampleProfilePoints(profile, 24)
  const n = pts.length
  const epsilon = 1e-9
  function side(a: Point, b: Point, p: Point) {
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)
    return Math.abs(cross) <= epsilon ? 0 : Math.sign(cross)
  }
  function inside(a: Point, b: Point, p: Point) {
    return p.x >= Math.min(a.x, b.x) - epsilon && p.x <= Math.max(a.x, b.x) + epsilon
      && p.y >= Math.min(a.y, b.y) - epsilon && p.y <= Math.max(a.y, b.y) + epsilon
  }
  for (let i = 0; i < n; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % n]
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      const c = pts[j]
      const d = pts[(j + 1) % n]
      const ac = side(a, b, c)
      const ad = side(a, b, d)
      const ca = side(c, d, a)
      const cb = side(c, d, b)
      if (ac * ad < 0 && ca * cb < 0) return true
      if ((ac === 0 && inside(a, b, c)) || (ad === 0 && inside(a, b, d))
        || (ca === 0 && inside(c, d, a)) || (cb === 0 && inside(c, d, b))) return true
    }
  }
  return false
}

function loop([start, ...remaining]: Point[]): SketchProfile {
  return { start, closed: true, segments: remaining.map(to => ({ type: 'line', to })) }
}

function check(name: string, profile: SketchProfile, expected = reference(profile)) {
  assert.equal(profileHasSelfIntersection(profile), expected, name)
}

const point = (x: number, y: number) => ({ x, y })
const origin = point(0, 0)
const bow = loop([origin, point(2, 2), point(2, 0), point(0, 2)])
check('crossing', bow, true)
check('open path', { ...bow, closed: false }, false)
check('adjacent edges including closure', loop([origin, point(1, 0), point(1, 1), point(0, 1), origin]), false)
check('closing edge crosses', loop([point(2, 2), point(2, 0), point(0, 2), origin]), true)
check('overlap', loop([origin, point(3, 0), point(2, 0), point(1, 0)]), true)
check('nonadjacent endpoint', loop([origin, point(2, 0), point(2, 2), point(1, 0), point(0, 2)]), true)
for (const gap of [0.9e-9, 1.1e-9]) {
  const points = [origin, point(1, 0), point(1, 1), point(0.5, gap), point(0, 1)]
  check('near touch in y', loop(points), gap < 1e-9)
  check('near touch in x', loop(points.map(({ x, y }) => point(y, x))), gap < 1e-9)
}
check('circle', {
  start: point(1, 0), closed: true,
  segments: [{ type: 'circle', to: point(1, 0), center: origin, clockwise: false }],
}, false)
check('arc', {
  start: point(1, 0), closed: true,
  segments: [
    { type: 'arc', to: point(-1, 0), center: origin, clockwise: false },
    { type: 'line', to: point(0, 2) },
    { type: 'line', to: point(0, -2) },
  ],
}, true)

// Compare simple and tangled rings, with repeated coordinates and ties.
let seed = 1443
function random() {
  seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
  return seed / 2 ** 32
}
function polar(angle: number, radius: number) {
  return point(radius * Math.cos(angle), radius * Math.sin(angle))
}
for (let i = 0; i < 240; i++) {
  const n = 4 + (i % 21)
  const profile = loop(Array.from({ length: n }, (_, j) => i % 2
    ? polar(2 * Math.PI * j / n, random() + 0.1)
    : point(Math.floor(random() * 10), Math.floor(random() * 10))))
  if (i % 3 === 0) {
    const to = profile.segments[0].to
    profile.segments[0] = { type: 'bezier', control1: point(random(), random()), control2: origin, to }
  }
  check(`ring ${i}`, profile)
}

// A dense simple path forces an exhaustive search. Each cubic contributes
// the usual 24 chords, approximating the size of the reported contour.
const count = 1200
const step = 2 * Math.PI / count
check('dense closed cubic ring', {
  closed: true, start: point(100, 0),
  segments: Array.from({ length: count }, (_, i) => ({
    type: 'bezier', control1: polar((i + 1 / 3) * step, 100),
    control2: polar((i + 2 / 3) * step, 100), to: polar((i + 1) * step, 100),
  })),
}, false)
console.log('Profile self-intersection checks passed')
