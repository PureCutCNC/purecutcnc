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
 *
 * Surface-following 3D roughing generator (`rough_surface` with
 * `followModelSurface: true`, #1486).
 *
 * Each stepdown layer removes remaining stock above its floor while continuing
 * over the model surface (Parallel lines ride up and over the model; Offset
 * rings climb its side like a waterline within the layer).
 *
 * Every cut is capped against the highest remaining stock under the entire
 * cutter footprint (never exceeding `stepdown` on slopes), and every polyline
 * is sampled at `<= cellSize` and refined at cliffs against exact cutter
 * support so ridges between cells are never nicked.
 */

import { taperedBallGeometry } from '../../taperedBallGeometry'
import type { NormalizedTool } from './types'

/**
 * Adjust a cutter horizontally by signed `radialDelta` for drop-cutter /
 * exact-support queries (positive inflates for `radialLeave`; negative shrinks
 * by decimation/chord tolerance along tangent walls). Keep the unadjusted
 * cutter for stock sweeps.
 */
export function inflateToolForRadialLeave(tool: NormalizedTool, radialDelta: number): NormalizedTool {
  if (Math.abs(radialDelta) <= 1e-9) return tool
  const radius = Math.max(1e-6, tool.radius + radialDelta)
  const diameter = 2 * radius
  if (tool.type === 'tapered_ball_endmill' && tool.taperedBall) {
    const tb = tool.taperedBall
    const profile = taperedBallGeometry({
      type: 'tapered_ball_endmill',
      diameter,
      tipRadius: Math.max(1e-6, tb.tipRadius + radialDelta),
      taperAngle: tb.taperAngle,
      cuttingLength: tb.cuttingLength,
    })
    if (profile) return { ...tool, diameter, radius, taperedBall: profile }
  }
  return { ...tool, diameter, radius }
}
