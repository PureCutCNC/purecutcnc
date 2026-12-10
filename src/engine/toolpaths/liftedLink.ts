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
import type { NormalizedTool, ToolpathMove, ToolpathPoint } from './types'
import type { RetainedMaterialCheck } from './retainedMaterial'
import type { ExactCutterSupport } from './exactCutterSupport'
import { smoothToolTipZAt, type HeightMap } from './finishSurfaceParallel'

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
      if (z >= safeZ) return null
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

/** `points` as tagged cut moves. */
export function liftedLinkMoves(points: ToolpathPoint[]): ToolpathMove[] {
  const moves: ToolpathMove[] = []
  for (let i = 1; i < points.length; i += 1) moves.push({ kind: 'cut', from: points[i - 1], to: points[i], source: LIFTED_LINK_SOURCE })
  return moves
}

export interface StraightSurfaceLinkCheckOptions {
  heightMap: HeightMap
  tool: NormalizedTool
  axialLeave: number
  linkInside: (from: Point, to: Point) => boolean
  retainedCheck: RetainedMaterialCheck | null
  support: ExactCutterSupport | null
  minCutZAtPoint?: (point: Point) => number
}

/**
 * Whether a straight 3D keep-down link between two finishing passes may stay
 * down (issues #773, #1295, #1301, #1354, #1377).
 *
 * Shared by the parallel and constant-scallop strategies so both enforce:
 * - machinable domain (`linkInside`) and retained-material clearance,
 * - at least one interior sample (`steps >= 2`) so sub-half-cell links left by
 *   {@link buildLiftedLink} are still checked at their midpoint,
 * - `minCutZAtPoint` before mesh finiteness so sloped 3D links bridging an
 *   off-mesh gap over a holding tab cannot sever the tab, and
 * - `smoothToolTipZAt` + exact cliff `support` + `axialLeave` with exact `<`
 *   (no cushion).
 */
export function buildStraightSurfaceLinkCheck(
  options: StraightSurfaceLinkCheckOptions,
): (from: ToolpathPoint, to: ToolpathPoint) => boolean {
  const { heightMap, tool, axialLeave, linkInside, retainedCheck, support, minCutZAtPoint } = options
  const spacing = heightMap.cellSize / 2
  return (from: ToolpathPoint, to: ToolpathPoint): boolean => {
    if (!linkInside(from, to)) return false
    // Exact: a link that dips half a height-map cell into a pocket wall or a
    // plate is a gouge, not sampling noise (issue #773).
    if (retainedCheck !== null && !retainedCheck.segmentIsClear(from, to)) return false
    const dx = to.x - from.x
    const dy = to.y - from.y
    const dz = to.z - from.z
    const length = Math.hypot(dx, dy)
    if (length === 0) return true
    const steps = Math.max(2, Math.ceil(length / spacing))
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps
      const x = from.x + dx * t
      const y = from.y + dy * t
      const chordZ = from.z + dz * t
      if (minCutZAtPoint !== undefined) {
        const floorZ = minCutZAtPoint({ x, y })
        if (Number.isFinite(floorZ) && chordZ < floorZ) return false
      }
      const mapped = smoothToolTipZAt(x, y, heightMap, tool)
      if (!Number.isFinite(mapped)) continue
      const required = support ? support.tipZAt(x, y, mapped) : mapped
      if (Number.isFinite(required) && chordZ < required + axialLeave) return false
    }
    return true
  }
}
