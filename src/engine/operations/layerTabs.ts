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

import type { Operation, Point, Project, Tab } from '../../types/project'
import { bandFrame } from '../zBands'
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

/** Author in assembly XY on either face. Cutting order and remaining stock
 * belong to the separate support check, never to the placement decision. */
export function suggestLayerTabs(project: Project, selected: Operation): Tab[] {
  const setup = project.setups.find(s => s.id === selected.setupId)
  if (!setup || setup.id !== project.activeSetupId) return []
  const { low, height, tabs, name } = bandFrame(project, setup)
  const base = layerPieces(project, [selected], low)
  const layout = (outlines: Point[][]) => {
    const created: Tab[] = []
    for (const points of outlines) {
      const draft = buildOutlineTabs(points, name ?? selected.name, project, selected, [...tabs, ...created])
      for (const tab of draft) {
        if (tabs.some(t => overlaps(t, tab)) || created.some(t => overlaps(t, tab))) continue
        created.push({ ...tab, z_bottom: low, z_top: low + Math.min(tab.z_top, height / 3) })
      }
    }
    return created
  }
  if (!project.bands) {
    // An overhanging silhouette can put tabs in air. Use the actual foot
    // instead when a tab would miss it or several feet share one silhouette.
    const whole = layerPieces(project, [selected])
    const draft = layout(whole)
    if (whole.length === base.length && draft.every(tab => touchesBase(tab, base))) return draft
  }
  return layout(base)
}
