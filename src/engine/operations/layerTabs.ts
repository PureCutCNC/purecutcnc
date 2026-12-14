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

import type { Project, Operation, Tab } from '../../types/project'
import { nextUniqueGeneratedId } from '../../store/helpers/ids'
import { convertLength } from '../../utils/units'
import { bandFrame } from '../zBands'
import { findOperationTool } from '../../toolPolicy'
import { normalizeToolForProject } from '../toolpaths/geometry'
import { computeOperationToolpath } from '../toolpaths/generateOperation'
import { warningSeverity } from '../toolpaths/warningCodes'
import { assessLayer, type LayerCut } from '../simulation/layerSupport'
import { tabRectsAt } from './autoTabs'

/** Called only by the explicit Auto place tabs action. Recompute the physical
 * sequence with the proposed tabs because a tab changes the actual motion. */
export function suggestLayerTabs(project: Project, selected: Operation): { tabs: Tab[]; supported: boolean } {
  const unavailable = { tabs: [], supported: false }
  const setup = project.setups.find(s => s.id === selected.setupId)
  const bands = project.bands
  if (!bands || !setup || setup.id !== project.activeSetupId) return unavailable
  const { index, low, height, tabs, name } = bandFrame(project, setup)
  const ids = new Set(project.setups.filter(s => s.band === index).map(s => s.id))
  const work = project.operations.filter(op => op.enabled && op.setupId && ids.has(op.setupId))
  const tool = findOperationTool(project, selected)
  if (!tool || !work.length) return unavailable
  const diameter = normalizeToolForProject(tool, project).diameter
  const size = Math.max(convertLength(3, 'mm', project.meta.units), diameter * 1.5)
  const check = (extra: Tab[]) => {
    const layerTabs = bands.layerTabs.slice()
    layerTabs[index] = [...tabs, ...extra]
    const trial = { ...project, bands: { ...bands, layerTabs }, tabs: layerTabs[index] }
    const cuts: LayerCut[] = []
    for (const operation of work) {
      const path = computeOperationToolpath(trial, operation)?.result
      if (!path || path.warnings.some(w => warningSeverity(w.code) === 'error')) return null
      cuts.push({ operation, toolpath: path })
    }
    return cuts.some(c => c.toolpath.moves.length) ? assessLayer(trial, index, cuts) : null
  }
  const before = check([])
  if (!before) return unavailable
  if (!before.released.size) return { tabs: [], supported: true }
  const proposed: Tab[] = []
  const owners = new Map<string, number>()
  for (const part of before.released.keys()) {
    const points = before.pieces[part]
    const bounds = points.reduce((b, p) => ({
      minX: Math.min(p.x, b.minX), minY: Math.min(p.y, b.minY),
      maxX: Math.max(p.x, b.maxX), maxY: Math.max(p.y, b.maxY),
    }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity })
    const { minX, minY, maxX, maxY } = bounds
    const candidates = tabRectsAt(4, size, points, bounds, (minX + maxX) / 2, (minY + maxY) / 2, maxX - minX >= maxY - minY)
    for (const rect of candidates) {
      if ([...tabs, ...proposed].some(t => t.x < rect.x + size && t.x + t.w > rect.x && t.y < rect.y + size && t.y + t.h > rect.y)) continue
      const id = nextUniqueGeneratedId({ ...project, tabs: [...bands.layerTabs.flat(), ...proposed] }, 'tb')
      owners.set(id, part)
      proposed.push({ ...rect, id, name: name + ' · ' + (tabs.length + proposed.length + 1),
        z_bottom: low, z_top: low + Math.min(height / 3, convertLength(3, 'mm', project.meta.units)),
        visible: true, shape: 'rect' })
    }
  }
  let candidates = proposed
  while (candidates.length) {
    const after = check(candidates)
    if (!after) return unavailable
    const viable = candidates.filter(t => after.liveTabs.has(t.id) && !after.released.has(owners.get(t.id)!))
    if (viable.length === candidates.length) return { tabs: viable, supported: false }
    candidates = viable
  }
  return unavailable
}
