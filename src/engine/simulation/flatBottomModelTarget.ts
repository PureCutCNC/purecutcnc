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

import type { Project, SetupFace } from '../../types/project'
import { findOperationTool } from '../../toolPolicy'
import { flatBottomVCarveChain } from '../operations/operationChains'
import { withoutUnreachableSubtracts } from '../setupTargets'
import { flatBottomTarget, pathsForRegions, type FlatBottomWallSection } from '../toolpaths/flatBottomVCarveTarget'
import { flatBottomFloor, FLAT_BOTTOM_OFFSET_MARGIN, type FlatBottomWall } from '../toolpaths/flatBottomVCarveGeometry'
import { differenceClipperPaths, pointInClipperPaths } from '../toolpaths/modelProtection'
import { resolveRegionDomainCentre } from '../toolpaths/regionDomain'
import { buildRegionMask } from '../toolpaths/regions'
import type { ClipperPath } from '../toolpaths/types'
import type { SimulationGrid } from './types'

interface WallTarget {
  topZ: number
  width: number
  slope: number
  finished: boolean
}

/** Sample the planned wall on the void side. The replayed moves are not an input. */
function rasterWallTarget(
  grid: SimulationGrid, target: Float32Array, wall: FlatBottomWall, domain: ClipperPath[],
  membership: Uint8Array, { topZ, width, slope, finished }: WallTarget,
) {
  const { rows, cols, originX, originY, cellSize } = grid
  const reach = width + FLAT_BOTTOM_OFFSET_MARGIN
  const half = cellSize / 2
  for (const [index, a] of wall.points.entries()) {
    const b = wall.points[(index + 1) % wall.points.length]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lengthSq = dx * dx + dy * dy
    if (lengthSq === 0) continue
    const firstRow = Math.max(0, Math.floor((Math.min(a.y, b.y) - reach - originY) / cellSize))
    const lastRow = Math.min(rows - 1, Math.floor((Math.max(a.y, b.y) + reach - originY) / cellSize))
    const firstCol = Math.max(0, Math.floor((Math.min(a.x, b.x) - reach - originX) / cellSize))
    const lastCol = Math.min(cols - 1, Math.floor((Math.max(a.x, b.x) + reach - originX) / cellSize))
    for (let row = firstRow; row <= lastRow; row += 1) {
      const y = originY + row * cellSize + half
      for (let col = firstCol; col <= lastCol; col += 1) {
        const cell = row * cols + col
        if (membership[cell] === 1 || target[cell] >= topZ) continue
        const x = originX + col * cellSize + half
        const u = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSq))
        const distance = Math.hypot(x - a.x - u * dx, y - a.y - u * dy)
        if (distance > reach) continue
        const bevelZ = finished ? topZ - Math.max(0, distance - FLAT_BOTTOM_OFFSET_MARGIN) / slope : topZ
        const height = Math.min(grid.initialTopZ?.[cell] ?? grid.stockTopZ, bevelZ)
        if (height <= target[cell]) continue
        if (membership[cell] === 0) membership[cell] = pointInClipperPaths(domain, { x, y }) ? 2 : 1
        if (membership[cell] === 2) target[cell] = height
      }
    }
  }
}

function rasterSection(
  grid: SimulationGrid, target: Float32Array, section: FlatBottomWallSection,
  regionMask: ReturnType<typeof buildRegionMask>, slope: number, finished: boolean,
) {
  const byLoop = new Map(section.walls.filter(({ bevel }) => bevel).map((wall) => [wall.points, wall]))
  const stockDiagonal = Math.hypot(grid.cols * grid.cellSize, grid.rows * grid.cellSize)
  const width = Math.min((section.topZ - section.floorZ) * slope, stockDiagonal)
  if (!Number.isFinite(width) || width <= 0) return
  for (const region of section.regions) {
    const walls = [region.outer, ...region.islands].flatMap((loop) => byLoop.get(loop) ?? [])
    if (walls.length === 0) continue
    const opening = pathsForRegions([region])
    const domain = resolveRegionDomainCentre(opening, regionMask, 0)
    if (domain.length === 0) continue
    const reserved = differenceClipperPaths(domain, flatBottomFloor(opening, walls, width))
    const membership = new Uint8Array(target.length)
    for (const wall of walls) {
      rasterWallTarget(grid, target, wall, reserved, membership, { topZ: section.topZ, width, slope, finished })
    }
  }
}

/** Add the linked pass's intended bevel stock to the CAD height target. */
export function applyFlatBottomModelTarget(
  grid: SimulationGrid, target: Float32Array, localProject: Project, face: Exclude<SetupFace, 'around'>,
  operationIds: readonly string[],
): ReadonlySet<string> {
  const included = new Set(operationIds)
  const passes = new Set<string>()
  const roots = localProject.operations.filter((operation) => operation.flatBottomVCarve)
  if (roots.length === 0) return passes
  const project = withoutUnreachableSubtracts(localProject, face)
  for (const root of roots) {
    const chain = flatBottomVCarveChain(project.operations, root)
    const finish = chain?.at(-1)
    if (!chain || !finish || !chain.some(({ id }) => included.has(id))) continue
    const tool = findOperationTool(project, finish)
    const angle = tool?.type === 'v_bit' ? tool.vBitAngle ?? 0 : 0
    if (!(angle > 0 && angle < 180)) continue
    const plan = flatBottomTarget(project, root)
    if (!('target' in plan)) continue
    const slope = Math.tan(angle * Math.PI / 360)
    const regionMask = buildRegionMask(plan.target.regionFeatures)
    for (const { id } of chain) if (included.has(id)) passes.add(id)
    for (const section of plan.target.wallSections) {
      rasterSection(grid, target, section, regionMask, slope, included.has(finish.id))
    }
  }
  return passes
}
