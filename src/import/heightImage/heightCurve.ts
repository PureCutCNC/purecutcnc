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
 * The height curve of a height image (issue #1508): how a grey level, 0 to 1,
 * becomes a height, 0 to 1.
 *
 * It is a monotone cubic (Fritsch–Carlson) through the points: smooth, and
 * between two points it never leaves their range, so a surface cannot rise
 * above the relief height or dip under the base. Left of the first point and
 * right of the last it is flat, which clips black and white.
 */

export type HeightCurvePoint = readonly [level: number, height: number]
export type HeightCurve = readonly HeightCurvePoint[]

export const LINEAR_HEIGHT_CURVE: HeightCurve = [[0, 0], [1, 1]]
export const MAX_CURVE_POINTS = 16
/** Closest two points may stand along the level axis. */
export const MIN_CURVE_GAP = 0.01

const TABLE_SIZE = 4096

export function isHeightCurve(value: unknown): value is HeightCurve {
  return Array.isArray(value)
    && value.length >= 2 && value.length <= MAX_CURVE_POINTS
    && value.every((point: unknown) => Array.isArray(point) && point.length === 2
      && point.every((part: unknown) => typeof part === 'number' && part >= 0 && part <= 1))
    && value.every((point: number[], i) => i === 0 || point[0] > value[i - 1][0])
}

export function isLinearHeightCurve(curve: HeightCurve): boolean {
  return curve[0][0] === 0 && curve[curve.length - 1][0] === 1 && curve.every(([level, height]) => level === height)
}

/** The curve as a function; exact at its points. */
export function heightCurveFunction(curve: HeightCurve): (level: number) => number {
  const count = curve.length
  const slopes = Array.from({ length: count - 1 }, (_, i) => (
    (curve[i + 1][1] - curve[i][1]) / (curve[i + 1][0] - curve[i][0])
  ))
  const tangents = curve.map((_, i) => {
    if (i === 0) return slopes[0]
    if (i === count - 1) return slopes[count - 2]
    return slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2
  })
  slopes.forEach((slope, i) => {
    if (slope === 0) {
      tangents[i] = 0
      tangents[i + 1] = 0
      return
    }
    const steepness = Math.hypot(tangents[i] / slope, tangents[i + 1] / slope)
    if (steepness > 3) {
      tangents[i] *= 3 / steepness
      tangents[i + 1] *= 3 / steepness
    }
  })
  return (level) => {
    if (level <= curve[0][0]) return curve[0][1]
    if (level >= curve[count - 1][0]) return curve[count - 1][1]
    let i = 0
    while (level > curve[i + 1][0]) i += 1
    const width = curve[i + 1][0] - curve[i][0]
    const t = (level - curve[i][0]) / width
    const s = 1 - t
    return curve[i][1] * (1 + 2 * t) * s * s + tangents[i] * width * t * s * s
      + curve[i + 1][1] * t * t * (3 - 2 * t) - tangents[i + 1] * width * t * t * s
  }
}

/** The curve as a table read, for millions of samples. */
export function heightCurveLookup(curve: HeightCurve): (level: number) => number {
  const exact = heightCurveFunction(curve)
  const table = Float32Array.from({ length: TABLE_SIZE + 1 }, (_, i) => exact(i / TABLE_SIZE))
  return (level) => {
    const at = Math.min(1, Math.max(0, level)) * TABLE_SIZE
    const i = Math.min(TABLE_SIZE - 1, Math.floor(at))
    return table[i] + (table[i + 1] - table[i]) * (at - i)
  }
}

/** Moves one point, keeping it between its neighbours and inside the graph. */
export function moveCurvePoint(curve: HeightCurve, index: number, level: number, height: number): HeightCurve {
  const low = index === 0 ? 0 : curve[index - 1][0] + MIN_CURVE_GAP
  const high = index === curve.length - 1 ? 1 : curve[index + 1][0] - MIN_CURVE_GAP
  const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
  const moved: HeightCurvePoint = [clamp(level, low, high), clamp(height, 0, 1)]
  return curve.map((point, i) => (i === index ? moved : point))
}

/** Adds a point and returns its index, or null when it is too close to another or there is no room. */
export function addCurvePoint(curve: HeightCurve, level: number, height: number): { curve: HeightCurve; index: number } | null {
  if (curve.length >= MAX_CURVE_POINTS || level < 0 || level > 1) return null
  if (curve.some((point) => Math.abs(point[0] - level) < MIN_CURVE_GAP)) return null
  const found = curve.findIndex((point) => point[0] > level)
  const index = found < 0 ? curve.length : found
  const point: HeightCurvePoint = [level, Math.min(1, Math.max(0, height))]
  return { curve: [...curve.slice(0, index), point, ...curve.slice(index)], index }
}

/** Removes a point; the two ends stay. */
export function removeCurvePoint(curve: HeightCurve, index: number): HeightCurve {
  return index <= 0 || index >= curve.length - 1 ? curve : curve.filter((_, i) => i !== index)
}
