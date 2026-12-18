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

import { computeOperationToolpath } from '../toolpaths/generateOperation'
import { assessLayer } from '../simulation/layerSupport'

import { columnAt } from '../shapedStock'

import type { Operation, Point, Project, Tab } from '../../types/project'
import { bandFrame } from '../zBands'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { loadSTLTransformedGeometry } from '../csg'
import { getMeshSliceIndex } from '../toolpaths/meshSlicing'
import { layerPieces } from '../toolpaths/layerProjection'
import { buildOutlineTabs, nearestPerimeterPoint } from './autoTabs'

function overlaps(a: Tab, b: Tab) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function touchesBase(tab: Tab, base: Point[][]) {
  const centre = { x: tab.x + tab.w / 2, y: tab.y + tab.h / 2 }
  return base.some(points => {
    const p = nearestPerimeterPoint(points, centre)
    return p && Math.abs(p.x - centre.x) < tab.w / 2 && Math.abs(p.y - centre.y) < tab.h / 2
  })
}

// Group targets by their actual first contact in this blank. One model may
// stand on the table while its neighbour starts higher in the same stock.
function tabContacts(project: Project, operation: Operation, low: number, high: number) {
  const groups = new Map<number, string[]>()
  const target = operation.target
  if (target.source !== 'features') return groups
  for (const feature of resolvedProjectFeatures(project)) {
    if (!target.featureIds.includes(feature.id) || feature.operation === 'subtract') continue
    let z = low
    if (feature.kind === 'stl') {
      const mesh = loadSTLTransformedGeometry(feature, project)
      if (!mesh) continue
      const { minZ, maxZ } = getMeshSliceIndex(mesh)
      z = Math.max(low, minZ)
      if (z >= Math.min(maxZ, high)) continue
    }
    const ids = groups.get(z) ?? []
    ids.push(feature.id)
    groups.set(z, ids)
  }
  return groups
}

/** Author in assembly XY on either face. For shaped stock the local
 * underside and simulated connection also gate each suggestion. */
export function suggestLayerTabs(project: Project, selected: Operation): Tab[] {
  const setup = selected.setupId === undefined ? project.setups[0] : project.setups.find(s => s.id === selected.setupId)
  if (!setup || selected.target.source !== 'features') return []
  const { low, high, tabs, name } = bandFrame(project, setup)
  const placed: Tab[] = []
  for (const [bottom, featureIds] of tabContacts(project, selected, low, high)) {
    const operation = { ...selected, target: { ...selected.target, featureIds } }
    const base = layerPieces(project, [operation], bottom)
    const layout = (outlines: Point[][]) => {
      const created: Tab[] = []
      for (const points of outlines) {
        const existing = [...tabs, ...placed, ...created]
        const draft = buildOutlineTabs(points, name ?? selected.name, project, selected, existing)
        for (const tab of draft) {
          if (existing.some(t => overlaps(t, tab))) continue
          if (project.stock.shaped) {
            const contact = columnAt(project.stock, { x: tab.x + tab.w / 2, y: tab.y + tab.h / 2 })
            if (!contact) continue
            const floor = Math.max(bottom, contact.low)
            const ceiling = Math.min(high, contact.high)
            if (ceiling <= floor + 1e-6) continue
            if (floor > bottom && !touchesBase(tab, layerPieces(project, [operation], floor))) continue
            created.push({ ...tab, z_bottom: Math.max(low, contact.low),
              z_top: floor + Math.min(tab.z_top, (ceiling - floor) / 3) })
            existing.push(tab)
            continue
          }
          // A split blank supports a raised foot from its physical floor.
          // The top must extend into the piece, even when its foot is higher.
          created.push({ ...tab, z_bottom: project.bands ? low : bottom,
            z_top: bottom + Math.min(tab.z_top, (high - bottom) / 3) })
          existing.push(tab)
        }
      }
      return created
    }
    if (!project.bands) {
      // Use the silhouette only where it meets the model at the tab elevation.
      const whole = layerPieces(project, [operation])
      const draft = layout(whole)
      if (whole.length === base.length && draft.length && draft.every(tab => touchesBase(tab, base))) {
        placed.push(...draft)
        continue
      }
    }
    placed.push(...layout(base))
  }
  if (!project.stock.shaped || !placed.length) return placed
  // Recompute only on explicit placement. Removing an invalid bridge can
  // uncover another one, so test the remaining proposals together again.
  const index = setup.band ?? 0
  const programs = new Set(project.setups.filter(s => (s.band ?? 0) === index).map(s => s.id))
  const operations = project.operations.filter(op => op.enabled && programs.has(op.setupId ?? ''))
  let candidates = placed
  while (candidates.length) {
    const trial = [...tabs, ...candidates]
    const bands = project.bands && { ...project.bands,
      layerTabs: project.bands.layerTabs.map((rows,i) => i === index ? trial : rows) }
    const preview = { ...project, tabs: trial, bands }
    const cuts = []
    for (const operation of operations) {
      const path = computeOperationToolpath(preview, operation)?.result
      if (!path || path.warnings.some(w => w.code === 'bandBlocked')) return []
      cuts.push({ operation, toolpath: path })
    }
    const support = assessLayer(preview, index, cuts)
    if (!support) return []
    const kept = candidates.filter(t => support.liveTabs.has(t.id))
    if (kept.length === candidates.length) return kept
    candidates = kept
  }
  return []
}
