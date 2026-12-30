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

/** The order a 3D finish Rest pass cuts its pieces in (#1588). */

import type { Point } from '../../types/project'
import type { ToolpathPoint } from './types'

export interface WaitingRun<T extends Point> {
  points: T[]
  /** The height of a point that has none of its own. */
  z?: number
  closed: boolean
  /** Cut the run in the order given. */
  emit: (points: T[]) => void
}

/**
 * Emit each run from its point nearest the cutter, the nearest run first. A
 * closed run may start anywhere, an open one at either end.
 */
export function emitNearestFirst<T extends Point & { z?: number }>(
  waiting: readonly WaitingRun<T>[],
  position: () => ToolpathPoint | null,
): void {
  const left = waiting.filter(({ points }) => points.length >= 2).map((run) => {
    const starts = run.closed ? run.points.map((_, i) => i) : [0, run.points.length - 1]
    const xs = starts.map((i) => run.points[i].x)
    const ys = starts.map((i) => run.points[i].y)
    return {
      run, starts,
      minX: xs.reduce((a, b) => Math.min(a, b)), maxX: xs.reduce((a, b) => Math.max(a, b)),
      minY: ys.reduce((a, b) => Math.min(a, b)), maxY: ys.reduce((a, b) => Math.max(a, b)),
    }
  })
  while (left.length > 0) {
    const from = position()
    let next = 0
    let start = 0
    let nearest = Infinity
    for (let k = 0; from !== null && k < left.length; k += 1) {
      const { run, starts, minX, maxX, minY, maxY } = left[k]
      const dx = Math.max(minX - from.x, 0, from.x - maxX)
      const dy = Math.max(minY - from.y, 0, from.y - maxY)
      if (dx * dx + dy * dy >= nearest) continue
      for (const i of starts) {
        const point = run.points[i]
        const distance = (point.x - from.x) ** 2 + (point.y - from.y) ** 2 + ((point.z ?? run.z ?? from.z) - from.z) ** 2
        if (distance < nearest) { nearest = distance; next = k; start = i }
      }
    }
    const [{ run }] = left.splice(next, 1)
    const { points, closed } = run
    run.emit(closed ? [...points.slice(start), ...points.slice(0, start)] : start > 0 ? [...points].reverse() : points)
  }
}
