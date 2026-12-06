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

import ClipperLib from 'clipper-lib'
import type { Point } from '../../types/project'
import { DEFAULT_CLIPPER_SCALE, fromClipperPath, normalizeWinding, toClipperPath } from './geometry'
import { differenceClipperPaths, unionClipperPaths } from './modelProtection'
import type { FlatBottomAround } from './flatBottomVCarveAround'
import type { ClipperPath } from './types'

export interface FlatBottomWall {
  points: readonly Point[]
  bevel: boolean
}

export function scaleAcross<T extends Point>(point: T, axis: FlatBottomAround['axis'], scale: number): T {
  return axis === 'x' ? { ...point, y: point.y * scale } : { ...point, x: point.x * scale }
}

export function scaleAroundPaths(paths: ClipperPath[], axis: FlatBottomAround['axis'], scale: number): ClipperPath[] {
  return paths.map((path) => path.map(({ X, Y }) => (
    axis === 'x' ? { X, Y: Math.round(Y * scale) } : { X: Math.round(X * scale), Y }
  )))
}

const GRID = 1 / DEFAULT_CLIPPER_SCALE
// Keep the integer rounding and the inscribed Clipper arc chords on the
// material-safe side of the specified contour.
export const FLAT_BOTTOM_OFFSET_MARGIN = GRID * 4

function offset(paths: ClipperPath[], distance: number): ClipperPath[] {
  if (paths.length === 0) return []
  if (distance === 0) return paths
  const clipper = new ClipperLib.ClipperOffset(2, 1)
  clipper.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon)
  const output: ClipperPath[] = []
  clipper.Execute(output, distance * DEFAULT_CLIPPER_SCALE)
  return output
}

function wallBand(wall: FlatBottomWall, width: number): ClipperPath[] {
  if (wall.points.length < 3) return []
  const path = toClipperPath(normalizeWinding([...wall.points], false))
  const outside = offset([path], width)
  const inside = offset([path], -width)
  return differenceClipperPaths(outside, inside)
}

/**
 * Reserve material for the V-bit on the void side of each selected contour.
 * Applying these bands to the already resolved opening preserves topology:
 * an island expands into the cut, while its enclosed opening shrinks.
 */
export function flatBottomFloor(
  opening: ClipperPath[],
  walls: readonly FlatBottomWall[],
  bevelWidth: number,
): ClipperPath[] {
  if (bevelWidth === 0) return opening
  const reserved = unionClipperPaths(walls.flatMap((wall) => (
    wall.bevel ? wallBand(wall, bevelWidth + FLAT_BOTTOM_OFFSET_MARGIN) : []
  )))
  return differenceClipperPaths(opening, reserved)
}

/** Constant-depth loci where the V-bit fits at the opening surface. */
export function flatBottomWallCentrelines(opening: ClipperPath[], radius: number): Point[][] {
  return offset(opening, -radius - FLAT_BOTTOM_OFFSET_MARGIN).map((path) => fromClipperPath(path))
}
