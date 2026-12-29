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
 * Where a 3D rough Rest pass cuts (#1580): the spots an earlier, bigger cutter
 * does not fit into.
 *
 * A spot is found from the shape alone, at the Rest pass's own depths: ground
 * its cutter reaches that no earlier cutter can cover from any legal position.
 * Stock left standing plays no part in finding it, so the steps a layered rough
 * leaves on an open slope are not spots.
 */

import ClipperLib from 'clipper-lib'
import type { Operation } from '../../types/project'
import { growAreas, shrinkAreas, SWEEP_TOLERANCE, type LinkedRestDomain } from './linkedRest'
import { DEFAULT_CLIPPER_SCALE } from './geometry'
import { differenceClipperPaths, intersectClipperPaths, unionClipperPaths } from './modelProtection'
import { executeDifference, polyTreeToRegions } from './pocket'
import type { Resolved3DSurfaceLevel, Resolved3DSurfaceStepdown } from './surfaceStepdown3d'
import type { ClipperPath } from './types'

/** A spot narrower than this share of the Rest cutter's diameter is left. */
const LEAST_SPOT_WIDTH = 0.02

/** How far the centre of each earlier cutter stayed from the walls. */
export function earlierInsets(domain: LinkedRestDomain | undefined): number[] | undefined {
  return domain?.earlier.map(({ radius, radialLeave }) => radius + radialLeave)
}

/** Ground the Rest cutter reaches at one level that no earlier cutter fits into. */
function spotsAt(
  level: Resolved3DSurfaceLevel,
  radius: number,
  ownLeave: number,
  earlier: LinkedRestDomain['earlier'],
): ClipperPath[] {
  const sliver = Math.max(radius * LEAST_SPOT_WIDTH, SWEEP_TOLERANCE)
  // A mesh outline has far more points than a spot needs, and offsets slow
  // down faster than the points add up.
  const simplify = (paths: ClipperPath[]): ClipperPath[] => (
    ClipperLib.Clipper.CleanPolygons(paths, sliver * DEFAULT_CLIPPER_SCALE / 4).filter((path) => path.length > 2)
  )
  /** What a cutter covers from everywhere it fits. */
  const coveredBy = (area: ClipperPath[], cutterRadius: number, leave: number): ClipperPath[] => (
    // A pass that left more on the walls counts up to this pass's allowance, so
    // the difference does not show as a spot along every wall.
    growAreas(simplify(shrinkAreas(simplify(area), cutterRadius + leave)), cutterRadius + Math.max(0, leave - ownLeave))
  )
  const reached = coveredBy(level.clearablePaths, radius, ownLeave)
  const covered = earlier.flatMap((pass, index) => (
    coveredBy(level.earlierClearablePaths?.[index] ?? [], pass.radius, pass.radialLeave)
  ))
  return growAreas(shrinkAreas(differenceClipperPaths(reached, covered), sliver), sliver)
}

export interface RoughRest {
  /** Levels with something to cut, narrowed to the cutter centres that cut it. */
  levels: Resolved3DSurfaceLevel[]
  /** Every cutter centre that reaches a spot, over all depths. */
  centres: ClipperPath[]
}

/**
 * Narrow the levels to the spots.
 *
 * A level also takes the centres of every spot below it. Each layer then runs
 * over the whole footprint of the next, so no bite exceeds the stepdown even
 * where the earlier passes left steps. What they already cut is skipped.
 */
export function roughRestLevels(
  operation: Operation,
  { tool, levels }: Resolved3DSurfaceStepdown,
  domain: LinkedRestDomain,
): RoughRest {
  const { radius } = tool
  const ownLeave = Math.max(0, operation.stockToLeaveRadial)
  const reach = radius + SWEEP_TOLERANCE
  const narrowed: Resolved3DSurfaceLevel[] = []
  let below: ClipperPath[] = []
  for (const level of [...levels].reverse()) {
    const spots = spotsAt(level, radius, ownLeave, domain.earlier)
    const near = unionClipperPaths([...growAreas(spots, reach), ...below])
    if (near.length === 0) continue
    // Where the cutter may go, worked out only round the spots. Round joins make
    // what is legal at one depth legal above it. The mitred regions of a plain
    // rough are not quite, and that would leave a thin strip for the next layer
    // to take at double depth.
    const around = intersectClipperPaths(level.clearablePaths, growAreas(near, 2 * (radius + ownLeave)))
    const wanted = intersectClipperPaths(near, shrinkAreas(around, radius + ownLeave))
    if (wanted.length === 0) continue
    below = unionClipperPaths([...below, ...wanted])
    const footprint = growAreas(wanted, radius)
    const cleared = unionClipperPaths(domain.earlier.flatMap((pass) => pass.atDepthNear(level.z, footprint)))
    const standing = differenceClipperPaths(footprint, growAreas(cleared, SWEEP_TOLERANCE))
    const centres = intersectClipperPaths(wanted, growAreas(standing, reach))
    const insetRegions = polyTreeToRegions(executeDifference(centres, []), [], [])
    if (insetRegions.length === 0) continue
    domain.remember(level.z, spots)
    // Links at depth stay on the ground this level clears.
    narrowed.push({ ...level, insetRegions, clearablePaths: growAreas(centres, radius) })
  }
  return { levels: narrowed.reverse(), centres: below }
}
