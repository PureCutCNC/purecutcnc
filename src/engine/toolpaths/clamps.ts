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

import { findMillingOperationTool } from '../../toolPolicy'
import type { Clamp, Operation, Project } from '../../types/project'
import type { ToolpathWarning } from './warningCodes'
import type { ToolpathBounds, ToolpathMove, ToolpathPoint, ToolpathResult } from './types'
import { normalizeToolForProject } from './geometry'
import { appendAll } from './appendAll'

/**
 * The footprint a clamp is actually judged against: its rectangle grown by the
 * project's XY clearance **and the tool's radius**, because what must clear the
 * clamp is the cutter body, not the tool-centre point the toolpath stores.
 *
 * Exported because the gap between this and the raw box drawn in the viewport is
 * how issue #458 was first mis-diagnosed — "nothing is anywhere near the clamp"
 * was visibly true and wrong at the same time. The renderer draws *this*, so the
 * picture and the check cannot disagree.
 */
export interface ExpandedClampBounds {
  clamp: Clamp
  minX: number
  maxX: number
  minY: number
  maxY: number
  /** A move at or above this Z clears the clamp; below it the footprint is forbidden. */
  requiredZ: number
}

/** The tool radius `operation` is checked with; `0` when it has no usable tool. */
export function clampCheckToolRadius(project: Project, operation?: Operation | null): number {
  const toolRecord = operation ? findMillingOperationTool(project, operation) : null
  return toolRecord ? Math.max(0, normalizeToolForProject(toolRecord, project).radius) : 0
}

/**
 * The largest radius any enabled operation will be checked with.
 *
 * A clamp's checked footprint is per operation, but a viewport is not: it has to
 * draw one shape. The widest tool in play is the honest one to draw — it is the
 * footprint the user must keep clear for *every* operation to pass, and it does
 * not move as the selection changes.
 */
export function worstCaseClampCheckToolRadius(project: Project): number {
  return project.operations.reduce(
    (widest, operation) => (operation.enabled
      ? Math.max(widest, clampCheckToolRadius(project, operation))
      : widest),
    0,
  )
}

/** {@link ExpandedClampBounds} for every visible clamp, at a given tool radius. */
export function expandedClampBounds(project: Project, toolRadius: number): ExpandedClampBounds[] {
  const clearanceXY = Math.max(0, project.meta.clampClearanceXY)
  const clearanceZ = Math.max(0, project.meta.clampClearanceZ)
  const expandedXY = clearanceXY + Math.max(0, toolRadius)

  return project.clamps
    .filter((clamp) => clamp.visible)
    .map((clamp) => ({
      clamp,
      minX: clamp.x - expandedXY,
      maxX: clamp.x + clamp.w + expandedXY,
      minY: clamp.y - expandedXY,
      maxY: clamp.y + clamp.h + expandedXY,
      requiredZ: clamp.height + clearanceZ,
    }))
}

function buildExpandedClampBounds(project: Project, operation?: Operation | null): ExpandedClampBounds[] {
  return expandedClampBounds(project, clampCheckToolRadius(project, operation))
}

function pointInRect(x: number, y: number, rect: ExpandedClampBounds): boolean {
  return x >= rect.minX && x <= rect.maxX && y >= rect.minY && y <= rect.maxY
}

function segmentIntersectsRect2D(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rect: ExpandedClampBounds,
): boolean {
  if (pointInRect(x0, y0, rect) || pointInRect(x1, y1, rect)) {
    return true
  }

  const dx = x1 - x0
  const dy = y1 - y0
  let t0 = 0
  let t1 = 1

  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) {
      return q >= 0
    }

    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
      return true
    }

    if (r < t0) return false
    if (r < t1) t1 = r
    return true
  }

  return (
    clip(-dx, x0 - rect.minX)
    && clip(dx, rect.maxX - x0)
    && clip(-dy, y0 - rect.minY)
    && clip(dy, rect.maxY - y0)
    && t0 <= t1
  )
}

export function moveIntersectsClamp(move: ToolpathMove, rect: ExpandedClampBounds): boolean {
  return segmentIntersectsRect2D(
    move.from.x,
    move.from.y,
    move.to.x,
    move.to.y,
    rect,
  )
}

function clonePoint(point: ToolpathPoint): ToolpathPoint {
  return { ...point }
}

function moveBoundsUpdate(bounds: ToolpathBounds | null, point: ToolpathPoint): ToolpathBounds {
  if (!bounds) {
    return {
      minX: point.x,
      minY: point.y,
      minZ: point.z,
      maxX: point.x,
      maxY: point.y,
      maxZ: point.z,
    }
  }

  return {
    minX: Math.min(bounds.minX, point.x),
    minY: Math.min(bounds.minY, point.y),
    minZ: Math.min(bounds.minZ, point.z),
    maxX: Math.max(bounds.maxX, point.x),
    maxY: Math.max(bounds.maxY, point.y),
    maxZ: Math.max(bounds.maxZ, point.z),
  }
}

function computeBounds(moves: ToolpathMove[]): ToolpathBounds | null {
  let bounds: ToolpathBounds | null = null
  for (const move of moves) {
    bounds = moveBoundsUpdate(bounds, move.from)
    bounds = moveBoundsUpdate(bounds, move.to)
  }
  return bounds
}

function intersectingClamps(move: ToolpathMove, clamps: ExpandedClampBounds[]): ExpandedClampBounds[] {
  return clamps.filter((rect) => moveIntersectsClamp(move, rect))
}

function canAutoLiftRapid(move: ToolpathMove, clamps: ExpandedClampBounds[]): boolean {
  if (move.kind !== 'rapid') {
    return false
  }

  for (const rect of clamps) {
    if ((pointInRect(move.from.x, move.from.y, rect) && move.from.z < rect.requiredZ)
      || (pointInRect(move.to.x, move.to.y, rect) && move.to.z < rect.requiredZ)) {
      return false
    }
  }

  return true
}

function liftRapidMove(move: ToolpathMove, requiredZ: number): ToolpathMove[] {
  const liftedMoves: ToolpathMove[] = []
  const traverseZ = Math.max(requiredZ, move.from.z, move.to.z)

  let current = clonePoint(move.from)

  if (current.z !== traverseZ) {
    // Lift at the start angle (issue #393): the point keeps `a` only when the
    // move it came from has one, so an angle-free rapid gains no key.
    const lifted: ToolpathPoint = { x: current.x, y: current.y, z: traverseZ }
    if (move.from.a !== undefined) lifted.a = move.from.a
    liftedMoves.push({ kind: 'rapid', from: current, to: lifted })
    current = lifted
  }

  if (current.x !== move.to.x || current.y !== move.to.y) {
    // The stock has turned to the target angle by the time the traverse ends.
    const traverse: ToolpathPoint = { x: move.to.x, y: move.to.y, z: traverseZ }
    if (move.to.a !== undefined) traverse.a = move.to.a
    liftedMoves.push({ kind: 'rapid', from: current, to: traverse })
    current = traverse
  }

  if (current.z !== move.to.z) {
    liftedMoves.push({ kind: 'rapid', from: current, to: clonePoint(move.to) })
  }

  return liftedMoves.length > 0 ? liftedMoves : [move]
}

export function applyClampWarnings(project: Project, result: ToolpathResult, operation?: Operation | null): ToolpathResult {
  if (result.moves.length === 0 || project.clamps.length === 0) {
    return result
  }

  const expandedClamps = buildExpandedClampBounds(project, operation)
  if (expandedClamps.length === 0) {
    return result
  }

  const maxTravelZ = Math.max(0, project.meta.maxTravelZ)
  const adjustedMoves: ToolpathMove[] = []
  const collidingClampIds = new Set<string>()
  const collidingMoveIndices: number[] = []
  const warningCounts = new Map<string, { clamp: Clamp; kind: ToolpathMove['kind']; count: number; minActualZ: number; requiredZ: number }>()
  const travelLimitWarnings = new Map<string, ToolpathWarning>()

  for (const move of result.moves) {
    const intersections = intersectingClamps(move, expandedClamps)
    if (intersections.length === 0) {
      adjustedMoves.push(move)
      continue
    }

    const actualMinZ = Math.min(move.from.z, move.to.z)
    const unsafe = intersections.filter((rect) => actualMinZ < rect.requiredZ)
    if (unsafe.length === 0) {
      adjustedMoves.push(move)
      continue
    }

    for (const rect of unsafe) {
      collidingClampIds.add(rect.clamp.id)
    }

    const requiredZ = unsafe.reduce((max, rect) => Math.max(max, rect.requiredZ), 0)
    if (requiredZ > maxTravelZ) {
      for (const rect of unsafe) {
        if (rect.requiredZ > maxTravelZ) {
          travelLimitWarnings.set(rect.clamp.name, {
            code: 'clampTravelLimitExceeded',
            params: { name: rect.clamp.name, requiredZ: rect.requiredZ.toFixed(3), maxZ: maxTravelZ.toFixed(3) },
          })
        }
      }
    } else if (canAutoLiftRapid(move, unsafe)) {
      appendAll(adjustedMoves, liftRapidMove(move, requiredZ))
      continue
    }

    adjustedMoves.push(move)
    collidingMoveIndices.push(adjustedMoves.length - 1)

    for (const rect of unsafe) {
      const key = `${rect.clamp.id}:${move.kind}`
      const existing = warningCounts.get(key)
      if (existing) {
        existing.count += 1
        existing.minActualZ = Math.min(existing.minActualZ, actualMinZ)
      } else {
        warningCounts.set(key, {
          clamp: rect.clamp,
          kind: move.kind,
          count: 1,
          minActualZ: actualMinZ,
          requiredZ: rect.requiredZ,
        })
      }
    }
  }

  if (warningCounts.size === 0 && adjustedMoves.length === result.moves.length) {
    return result
  }

  const warnings = [...result.warnings]
  appendAll(warnings, travelLimitWarnings.values())
  for (const entry of warningCounts.values()) {
    warnings.push({
      code: entry.count === 1 ? 'clampCrossedOne' : 'clampCrossedMany',
      params: {
        name: entry.clamp.name,
        count: entry.count,
        moveKindId: entry.kind,
        minZ: entry.minActualZ.toFixed(3),
        requiredZ: entry.requiredZ.toFixed(3),
      },
    })
  }

  return {
    ...result,
    moves: adjustedMoves,
    warnings,
    bounds: computeBounds(adjustedMoves),
    collidingClampIds: [...collidingClampIds],
    collidingMoveIndices,
  }
}
