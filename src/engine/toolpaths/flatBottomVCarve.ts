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

import type { Operation, Project } from '../../types/project'
import { findOperationTool } from '../../toolPolicy'
import { buildExpandedTabFootprints, differenceClipperPaths, pointInClipperPaths, unionClipperPaths } from './modelProtection'
import { flatBottomFloorForSection, flatBottomTarget, pocketWithBevelReservation, regionsForPaths } from './flatBottomVCarveTarget'
import type { FlatBottomAround } from './flatBottomVCarveAround'
import { generateFlatBottomWallFinish } from './flatBottomVCarveFinish'
import { fromClipperPath, normalizeToolForProject, normalizeWinding, toClipperPath } from './geometry'
import { generateLinkedRest, type LinkedRestDomain } from './linkedRest'
import type { ResolvedPocketResult, ToolpathResult } from './types'
import type { SurfaceClearanceBoundary } from './surface'
import { warningSeverity, type ToolpathWarning } from './warningCodes'

export type FlatBottomClearance =
  | { kind: 'pocket'; resolved: ResolvedPocketResult }
  | { kind: 'surface'; boundary: SurfaceClearanceBoundary }

type GenerateClearance = (
  operation: Operation,
  boundary: FlatBottomClearance,
  restDomain?: LinkedRestDomain,
) => ToolpathResult | null

function invalidPass(result: ToolpathResult): boolean {
  return !!result.collidingMoveIndices?.length || result.warnings.some(({ code }) => (
    warningSeverity(code) === 'error' || code === 'stepdownPositive' || code === 'operationStepoverRatioRange'
  ))
}

export function generateFlatBottomVCarve(
  project: Project,
  operation: Operation,
  chain: readonly Operation[],
  generateClearance: GenerateClearance,
  around?: FlatBottomAround,
  validatedClearance?: Set<string>,
): ToolpathResult {
  let flatBottomPreview: ToolpathResult['flatBottomPreview']
  const blocked = (warning?: ToolpathWarning): ToolpathResult => ({
    ...(flatBottomPreview ? { flatBottomPreview } : {}),
    operationId: operation.id,
    moves: [],
    bounds: null,
    warnings: warning ? [warning] : [],
  })
  const root = chain[0]
  const finish = chain.at(-1)
  if (!root || !finish || finish === root) return blocked({ code: 'restChainInvalidLink' })
  const resolved = flatBottomTarget(project, root, around)
  if ('warning' in resolved) return blocked(resolved.warning)
  const target = resolved.target
  const floorDepth = target.topZ - target.floorZ
  if (operation === root) flatBottomPreview = { walls: target.walls, floorDepth }
  const finishToolRecord = findOperationTool(project, finish)
  if (!finishToolRecord || finishToolRecord.type !== 'v_bit') return blocked({ code: 'flatBottomNeedsVBit' })
  const tool = normalizeToolForProject(finishToolRecord, project)
  const angle = tool.vBitAngle ?? 0
  const slope = Math.tan(angle * Math.PI / 360)
  if (!(angle > 0 && angle < 180 && slope > 0 && Number.isFinite(slope))
    || !(tool.radius > 0 && Number.isFinite(tool.radius))) return blocked({ code: 'flatBottomNeedsVBit' })
  const requestedWidth = target.walls.some((wall) => wall.bevel) ? floorDepth * slope : 0
  if (!Number.isFinite(requestedWidth)) return blocked({ code: 'flatBottomWallDepthInvalid' })
  const work = chain.slice(0, chain.indexOf(operation) + 1)
  const clearancePasses = operation === finish ? work.slice(0, -1) : work
  const last = clearancePasses.at(-1)
  if (!last) return blocked({ code: 'restChainInvalidLink' })
  if (operation === finish && validatedClearance?.has(last.id)) {
    return generateFlatBottomWallFinish(project, operation, target, tool, slope, around)
  }
  // A width spanning the whole blank already reserves all of an opening.
  // Clamping that redundant offset keeps extreme but finite angles bounded.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const { points } of target.walls) {
    for (const { x, y } of points) {
      minX = Math.min(x, minX)
      minY = Math.min(y, minY)
      maxX = Math.max(x, maxX)
      maxY = Math.max(y, maxY)
    }
  }
  const maxWidth = Math.hypot(maxX - minX, maxY - minY)
  const reservations = target.wallSections.map((section) => {
    const width = Math.min((section.topZ - section.floorZ) * slope, maxWidth)
    const cleared = flatBottomFloorForSection(section, width, slope, around)
    return {
      topZ: section.topZ,
      floorZ: section.floorZ,
      paths: differenceClipperPaths(section.opening, cleared),
    }
  })

  const tabs = buildExpandedTabFootprints(project, 0)
    .filter(({ topZ }) => topZ > target.floorZ)
    .flatMap(({ paths }) => paths)
  const reservedPaths = unionClipperPaths(reservations
    .filter(({ floorZ }) => floorZ === target.floorZ).flatMap(({ paths }) => paths))
  const floor = differenceClipperPaths(target.opening, [...reservedPaths, ...tabs])
  const boundary: FlatBottomClearance = target.clearance.kind === 'pocket'
    ? { kind: 'pocket', resolved: pocketWithBevelReservation(target.clearance.resolved, reservations) }
    : { kind: 'surface', boundary: {
      paths: target.clearance.paths,
      floorZ: target.floorZ,
      supportFeatureIds: target.clearance.supportFeatureIds,
      reservedPaths: [...reservedPaths, ...(around?.surface?.shoulders ?? [])],
    } }
  for (const pass of clearancePasses) {
    const cutter = findOperationTool(project, pass)
    if (cutter?.type !== 'flat_endmill') return blocked({ code: 'flatBottomNeedsFlatTool', params: { operation: pass.name } })
    const flat = normalizeToolForProject(cutter, project)
    if (!Number.isFinite(flat.radius) || flat.radius <= 0
      || (flat.maxCutDepth > 0 && floorDepth > flat.maxCutDepth)) {
      return blocked({ code: 'flatBottomClearanceToolDepth', params: { operation: pass.name } })
    }
  }
  const clearance = (pass: Operation, restDomain?: LinkedRestDomain): ToolpathResult | null => (
    generateClearance({
      ...pass,
      kind: boundary.kind === 'pocket' ? 'pocket' : 'surface_clean',
      pass: 'rough',
      machiningOrder: 'level_first',
      stockToLeaveAxial: 0,
      stockToLeaveRadial: 0,
      xyLeadStrategy: undefined,
      cornerRelief: 'none',
    }, boundary, restDomain)
  )
  const noClearance = boundary.kind === 'pocket' ? boundary.resolved.bands.length === 0 : floor.length === 0
  const clearanceResult = noClearance ? blocked({ code: 'flatBottomFloorUnreachable' })
    : last === root ? clearance(root) : generateLinkedRest(project, last, clearancePasses.slice(0, -1), clearance)
  if (!clearanceResult) return blocked({ code: 'restChainInvalidLink' })

  if (operation === finish) {
    if (invalidPass(clearanceResult)) return blocked({ code: 'restChainInvalidPass', params: { operation: last.name } })
    return generateFlatBottomWallFinish(project, operation, target, tool, slope, around)
  }
  // A successful Rest result already checked its entire clearance prefix.
  if (validatedClearance && !noClearance && !invalidPass(clearanceResult)) validatedClearance.add(last.id)
  if (operation !== root) return clearanceResult
  const warnings = [...clearanceResult.warnings]
  const floorCuts = clearanceResult.moves.filter(({ kind, to }) => kind === 'cut' && to.z <= target.floorZ + 1e-9)
  const subareas = regionsForPaths(floor)
  if (subareas.some(({ outer, islands }) => {
    const area = [toClipperPath(normalizeWinding(outer, false)),
      ...islands.map((loop) => toClipperPath(normalizeWinding(loop, true)))]
    return !floorCuts.some(({ to }) => pointInClipperPaths(area, to))
  })) warnings.push({ code: 'flatBottomFloorUnreachable' })
  return {
    ...clearanceResult,
    warnings,
    flatBottomPreview,
    generatedRestRegions: floor.length > 0
      ? [{ z: target.floorZ, loops: floor.map((path) => fromClipperPath(path)) }]
      : [],
  }
}
