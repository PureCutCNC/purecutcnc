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
 * A keep-down link between two 3D finishing passes that follows the
 * cutter-location surface (issues #1295, #1301).
 *
 * The straight chord between two passes sags below the surface wherever it
 * crosses a crest; on `work/busto-w-ops-2.camj` one cut 0.0025 in into the
 * crown. Refusing it costs a retract; this raises it instead, the way a pass's
 * own vertices are raised. Shared by the constant-scallop and parallel
 * finishes.
 */

import type { Point } from '../../types/project'
import type { ToolpathMove, ToolpathPoint } from './types'
import type { RetainedMaterialCheck } from './retainedMaterial'
import { refineSurfacePathAtCliffs } from './surfacePathCliffs'
import { LIFT_SAVES_SECONDS } from './stayDown'

/** `source` of the pieces of a keep-down link raised over the surface. */
export const LIFTED_LINK_SOURCE = 'lifted-link'

export interface LiftedLinkOptions {
  /**
   * The tip Z a pass would take at (x, y) — the surface drop plus the axial
   * leave and any floor — or a non-finite value where there is no surface.
   */
  surfaceTipZ: (x: number, y: number) => number
  /** Sample spacing along the link: half a height-map cell. */
  spacing: number
  /** Whether the link's plan path stays in the machinable domain. */
  linkInside: (from: Point, to: Point) => boolean
  retainedCheck: RetainedMaterialCheck | null
  safeZ: number
  cutCeiling?: number
  maxDistance: number
}

/**
 * A link from `from` to `to`: the chord sampled every `spacing`, raised
 * wherever the surface is above it. `null` — leaving the straight link and its
 * check to decide — when the link is beyond reach, leaves the domain, meets
 * retained material, has no surface under part of it, would climb to safe Z
 * anyway, or never needs raising.
 */
export function buildLiftedLink(options: LiftedLinkOptions): (from: ToolpathPoint, to: ToolpathPoint) => ToolpathPoint[] | null {
  const { surfaceTipZ, spacing, linkInside, retainedCheck, safeZ, maxDistance } = options
  return (from, to) => {
    const length = Math.hypot(to.x - from.x, to.y - from.y)
    if (length <= spacing || length > maxDistance) return null
    if (!linkInside(from, to)) return null
    const steps = Math.ceil(length / spacing)
    const points: ToolpathPoint[] = [from]
    let raised = false
    for (let step = 1; step < steps; step += 1) {
      const t = step / steps
      const x = from.x + (to.x - from.x) * t
      const y = from.y + (to.y - from.y) * t
      const chordZ = from.z + (to.z - from.z) * t
      const surfaceZ = surfaceTipZ(x, y)
      if (!Number.isFinite(surfaceZ)) return null
      const z = Math.max(chordZ, surfaceZ)
      if (z >= safeZ || z > (options.cutCeiling ?? Infinity)) return null
      if (z > chordZ) raised = true
      points.push({ x, y, z })
    }
    // A link the surface never rises over is the straight one; leave it.
    if (!raised) return null
    points.push(to)
    if (retainedCheck !== null) {
      for (let i = 1; i < points.length; i += 1) {
        if (!retainedCheck.segmentIsClear(points[i - 1], points[i])) return null
      }
    }
    return points
  }
}

/** `points` as tagged cut moves, a straight descent as a plunge. */
export function liftedLinkMoves(points: ToolpathPoint[]): ToolpathMove[] {
  const moves: ToolpathMove[] = []
  for (let i = 1; i < points.length; i += 1) {
    const [from, to] = [points[i - 1], points[i]]
    moves.push({ kind: goesStraightDown(from, to) ? 'plunge' : 'cut', from, to, source: LIFTED_LINK_SOURCE })
  }
  return moves
}

const goesStraightDown = (from: ToolpathPoint, to: ToolpathPoint): boolean => (
  to.z < from.z && from.x === to.x && from.y === to.y
)

/**
 * How far away a cut may start for a surface link to be tried, in cutter
 * diameters. Farther off, stock the pass has not reached yet may be in the way.
 */
const SURFACE_LINK_REACH_DIAMETERS = 2

export const withinSurfaceLinkReach = (from: Point, to: Point, toolRadius: number): boolean => (
  Math.hypot(to.x - from.x, to.y - from.y) <= SURFACE_LINK_REACH_DIAMETERS * 2 * toolRadius
)

export interface SurfaceLinkOptions {
  /** The lowest tip Z that keeps the cutter out of everything at (x, y); not finite where there is no surface. */
  tipZ: (x: number, y: number) => number
  /** Whether the cutter may stand at (x, y); false off the model, where the stock may still be uncut. */
  allowed?: (x: number, y: number) => boolean
  cellSize: number
  retainedCheck: RetainedMaterialCheck | null
  safeZ: number
  /** Top of the stock, or of the layer a split leaves to this setup. */
  cutCeiling?: number
  /** With the plunge a lift would need, these say how long a link is worth following. */
  feed: number
  plungeFeed: number
}

/**
 * The way from one cut to the next over the finished surface (#1519), or
 * `null` when only a lift will do. Beside a wall it goes up before moving over,
 * and over before going down. `via` are the points it goes through on the way.
 */
export function buildSurfaceLink(
  from: ToolpathPoint,
  to: ToolpathPoint,
  options: SurfaceLinkOptions,
  via: readonly Point[] = [],
): ToolpathPoint[] | null {
  const { tipZ, allowed, cellSize, retainedCheck, safeZ, cutCeiling = Infinity, feed } = options
  const plungeFeed = options.plungeFeed > 0 ? options.plungeFeed : feed
  const plungeMinutes = options.plungeFeed > 0 ? (safeZ - to.z) / plungeFeed : 0
  const limit = Math.max(plungeMinutes + LIFT_SAVES_SECONDS / 60, plungeMinutes * 2)
  const way = [from, ...via, to]
  const lengths = way.slice(1).map((point, i) => Math.hypot(point.x - way[i].x, point.y - way[i].y))
  const length = lengths.reduce((sum, part) => sum + part, 0)
  if (!(length <= limit * feed)) return null
  const chord: ToolpathPoint[] = [from]
  let done = 0
  for (const [i, part] of lengths.entries()) {
    const [a, b] = [way[i], way[i + 1]]
    const steps = Math.max(1, Math.ceil(part / (cellSize / 2)))
    // The last point is `to` itself.
    for (let step = 1; step < steps || (step === steps && b !== to); step += 1) {
      const t = step / steps
      const x = a.x + (b.x - a.x) * t
      const y = a.y + (b.y - a.y) * t
      const surfaceZ = tipZ(x, y)
      if (!Number.isFinite(surfaceZ) || allowed?.(x, y) === false) return null
      chord.push({ x, y, z: Math.max(from.z + (to.z - from.z) * ((done + part * t) / length), surfaceZ) })
    }
    done += part
  }
  chord.push(to)

  const path: ToolpathPoint[] = [from]
  let minutes = 0
  const add = (point: ToolpathPoint): void => {
    const last = path[path.length - 1]
    minutes += Math.hypot(point.x - last.x, point.y - last.y, point.z - last.z) / (goesStraightDown(last, point) ? plungeFeed : feed)
    path.push(point)
  }
  for (const point of refineSurfacePathAtCliffs(chord, tipZ, cellSize).slice(1)) {
    const last = path[path.length - 1]
    if (Math.abs(point.z - last.z) > 2 * Math.hypot(point.x - last.x, point.y - last.y)) {
      add(point.z > last.z ? { x: last.x, y: last.y, z: point.z } : { x: point.x, y: point.y, z: last.z })
    }
    add(point)
    if (point.z >= safeZ || point.z > cutCeiling || minutes > limit) return null
  }
  if (retainedCheck !== null) {
    for (let i = 1; i < path.length; i += 1) {
      if (!retainedCheck.segmentIsClear(path[i - 1], path[i])) return null
    }
  }
  return path
}
