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
 * The height curve (issue #1508): exact at its points, never past them, and
 * applied to a picture without lifting its transparent areas.
 *
 * Run with: npx tsx src/import/heightImage/heightCurve.test.ts
 */

import {
  LINEAR_HEIGHT_CURVE, addCurvePoint, heightCurveFunction, heightCurveLookup, isHeightCurve, isLinearHeightCurve,
  moveCurvePoint, removeCurvePoint, type HeightCurve,
} from './heightCurve'
import { heightImageLevels, type HeightImage, type HeightImageSettings } from './heightImage'
import { heightImageHistogram, reduceHeightImage, shadeHeightImage } from './heightImagePreview'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function near(actual: number, expected: number, tolerance: number, message: string): void {
  assert(Math.abs(actual - expected) <= tolerance, `${message}: expected ${expected}, got ${actual}`)
}

const CURVES: HeightCurve[] = [
  LINEAR_HEIGHT_CURVE,
  [[0, 0], [0.3, 0.7], [1, 1]],
  [[0.2, 0], [0.8, 1]],
  [[0, 1], [1, 0]],
  [[0, 0], [0.01, 1], [0.02, 0], [0.5, 0.5], [0.51, 0.5], [1, 1]],
  [[0, 0.2], [0.4, 0.2], [0.41, 0.9], [1, 0.9]],
]

for (const curve of CURVES) {
  const label = JSON.stringify(curve)
  const exact = heightCurveFunction(curve)
  const table = heightCurveLookup(curve)
  for (const [level, height] of curve) near(exact(level), height, 1e-12, `${label} passes through ${level}`)
  let segment = 0
  for (let i = 0; i <= 5000; i += 1) {
    const level = i / 5000
    while (segment < curve.length - 2 && level > curve[segment + 1][0]) segment += 1
    const [low, high] = [curve[segment][1], curve[segment + 1][1]].sort((a, b) => a - b)
    const height = exact(level)
    assert(height >= low - 1e-9 && height <= high + 1e-9, `${label} overshoots at ${level}: ${height}`)
    near(table(level), height, 0.02, `${label} table at ${level}`)
  }
}
near(heightCurveFunction(LINEAR_HEIGHT_CURVE)(0.37), 0.37, 1e-12, 'a straight line changes nothing')
assert(heightCurveFunction([[0.2, 0], [0.8, 1]])(0.1) === 0, 'levels below the first point are clipped')
assert(heightCurveFunction([[0.2, 0], [0.8, 1]])(0.9) === 1, 'levels above the last point are clipped')

// ── Editing ─────────────────────────────────────────────────────────────
{
  const added = addCurvePoint(LINEAR_HEIGHT_CURVE, 0.5, 0.8)
  assert(added && added.index === 1 && added.curve.length === 3, 'a point is added in order')
  assert(!isLinearHeightCurve(added.curve) && isHeightCurve(added.curve), 'the new curve is valid and not straight')
  assert(addCurvePoint(added.curve, 0.505, 0.1) === null, 'a point on top of another is refused')
  const pushed = moveCurvePoint(added.curve, 1, 5, -3)
  near(pushed[1][0], 0.99, 1e-12, 'a point stops short of its neighbour')
  assert(pushed[1][1] === 0 && isHeightCurve(pushed), 'a point stays inside the graph')
  assert(isLinearHeightCurve(removeCurvePoint(added.curve, 1)), 'a point can be removed')
  assert(removeCurvePoint(added.curve, 0) === added.curve, 'an end cannot')
  let full: HeightCurve = LINEAR_HEIGHT_CURVE
  for (let i = 1; i < 40; i += 1) full = addCurvePoint(full, i / 40, 0.5)?.curve ?? full
  assert(full.length === 16 && isHeightCurve(full), `the number of points is limited: ${full.length}`)
}
for (const bad of [null, [], [[0, 0]], [[0, 0], [0, 1]], [[0, 0], [1, 2]], [[0, 0], [1, Number.NaN]], [[0, 0, 0], [1, 1]]]) {
  assert(!isHeightCurve(bad), `${JSON.stringify(bad)} is not a curve`)
}

// ── On a picture ────────────────────────────────────────────────────────
{
  const cols = 100
  const rows = 40
  const alpha = Float32Array.from({ length: cols * rows }, (_, i) => (i % cols < 80 ? 1 : 0))
  const image: HeightImage = {
    width: cols, height: rows, bitDepth: 16, colored: false, cols, rows, alpha,
    gray: alpha.map((a, i) => (a * (i % cols)) / (cols - 1)),
  }
  const settings: HeightImageSettings = { width: 100, relief: 10, base: 2, smoothing: 0, invert: false, curve: [[0, 0.5], [0.4, 0.5], [1, 1]] }
  const levels = heightImageLevels(image, settings)
  near(levels[0], 0.5, 1e-6, 'black takes the first point\'s height')
  near(levels[30], 0.5, 1e-6, 'a flat stretch is flat')
  assert(levels[90] === 0, 'transparent stays bare base even when black is raised')
  const inverted = heightImageLevels(image, { ...settings, invert: true })
  near(inverted[0], 1, 1e-6, 'the curve reads the inverted level')
  assert(inverted[90] === 0, 'transparent stays bare base when inverted')
  assert(heightImageLevels(image, { ...settings, curve: undefined }) === image.gray, 'no curve costs nothing')

  const small = reduceHeightImage(image, 25)
  assert(small.cols === 25 && small.rows === 10, `reduced to ${small.cols} × ${small.rows}`)
  near(small.gray[1], 5.5 / 99, 1e-6, 'samples are averaged')
  const histogram = heightImageHistogram(image, false, 10)
  assert(Math.max(...histogram) === 1 && histogram[9] === 0, 'the histogram leaves transparent samples out')
  const shaded = shadeHeightImage(image, settings)
  assert(shaded.length === cols * rows && shaded.every((v) => v >= 0 && v <= 1), 'the shaded preview is in range')
}

console.log('heightCurve.test.ts: all tests passed')
