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
import { sampleProfilePoints } from '../../types/project'
import { exportGeometryTolerance } from '../../utils/units'
import { sectionStrips } from '../shapedStock'
import { projectInSetupFrame, toolpathInSetupFrame } from '../setupFrameProject'
import { setupFrameForOperation } from '../setupOrientation'
import { localBandFrame } from './bandFrame'
import { resolveFeatureZSpan, resolveOperationTool, toClipperPath } from './geometry'
import { intersectClipperPaths, offsetClipperPaths } from './modelProtection'
import { segmentAvoidsPaths, splitFeatureTargets } from './regions'
import type { ToolpathResult } from './types'
import type { ToolpathWarning } from './warningCodes'

function assumesPreparedSurface(op: Operation) {
  return op.kind === 'drilling'
    ? op.drillType === 'countersink'
    : ['edge_route_inside', 'edge_route_outside', 'pocket', 'v_carve', 'v_carve_medial', 'follow_line'].includes(
        op.kind,
      )
}

/** Only the original blank can prove clearance. No dependency on other
 * operations, enabled flags, simulation, or the order of files. */
export function preparationWarning(
  local: Project,
  op: Operation,
  path: ToolpathResult,
  toolRadius?: number,
): ToolpathWarning | null {
  const { stock } = local
  if (!stock.shaped || !assumesPreparedSurface(op) || !path.moves.length) return null
  const radius = toolRadius ?? resolveOperationTool(local, op).tool?.radius
  const unknown: ToolpathWarning = { code: 'surfacePreparationMultiple' }
  if (op.target.source !== 'features' || !radius || !Number.isFinite(radius)) return unknown
  const targets = splitFeatureTargets(local, op.target.featureIds)
  if (targets.missingFeatureIds.length || !targets.machiningFeatures.length) return unknown
  const tops = targets.machiningFeatures.map((f) => resolveFeatureZSpan(local, f).top)
  const plane = Math.min(...tops)
  if (!Number.isFinite(plane)) return unknown
  // The lowest target plane is a conservative test for a shared toolpath.
  // Dilate excess material, then intersect complete segments, including leads.
  const strips = sectionStrips(stock, plane, stock.thickness)
  if (!strips.length) return null
  const extra = exportGeometryTolerance(local.meta.units)
  const excess = intersectClipperPaths(
    [toClipperPath(sampleProfilePoints(stock.profile))],
    strips.map((points) => toClipperPath(points)),
  )
  const forbidden = offsetClipperPaths(excess, radius + extra)
  if (forbidden.length && path.moves.every((m) => m.kind === 'rapid' || segmentAvoidsPaths(m.from, m.to, forbidden)))
    return null
  if (tops.some((z) => z !== plane)) return unknown
  return {
    code: 'surfacePreparation',
    params: {
      z: Number((plane - local.origin.z).toFixed(6)),
      units: local.meta.units === 'inch' ? 'in' : 'mm',
    },
  }
}

/** Recheck the supplied motion even when a cached path has no advisories.
 * A half turn is its own inverse. Only XY is needed from the moves. */
export function postedPreparation(project: Project, op: Operation, path: ToolpathResult, radius: number) {
  if (!project.stock.shaped || !assumesPreparedSurface(op)) return null
  const frame = setupFrameForOperation(project, op)
  const turned = projectInSetupFrame(project, frame)
  const setup = project.bands && project.setups.find((s) => s.id === op.setupId)
  const local = setup ? localBandFrame(project, setup, turned, op.kind.startsWith('edge_route')) : turned
  return preparationWarning(local, op, toolpathInSetupFrame(path, frame), radius)
}

export function preparationComment(path: ToolpathResult): string | null {
  const warning = path.warnings.find((w) => w.code === 'surfacePreparation' || w.code === 'surfacePreparationMultiple')
  if (!warning) return null
  const plane =
    warning.code === 'surfacePreparation'
      ? 'Z ' + warning.params?.z + ' ' + warning.params?.units
      : 'each target surface'
  return (
    'Surface preparation required. Remove stock above ' +
    plane +
    ' throughout the cutting area. Verify clearance before machining.'
  )
}
