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

import { validBandProject, validSplits } from '../../engine/zBands'
import { defaultTopSetup, type Project, type MachiningSetup } from '../../types/project'

export type BandEdit =
  | { action: 'split'; splits: number[]; glued: boolean }
  | { action: 'order'; id: string; direction: 1 | -1 }

export function editBands(project: Project, edit: BandEdit): Project | null {
  if (edit.action === 'order') {
    const setups = project.setups.slice()
    const i = setups.findIndex(s => s.id === edit.id)
    const j = i + edit.direction
    if (!project.bands || !setups[i] || !setups[j]) return null
    setups.splice(j, 0, ...setups.splice(i, 1))
    return { ...project, setups }
  }
  const { splits, glued } = edit
  if (!validSplits(project.stock.thickness, splits)) return null
  const old = project.bands
  const last = splits.length
  // Never drop an assigned operation or discard a layer's workholding.
  if (old && (last < old.splits.length || glued !== !!old.layerTabs)) return null
  const layerTabs = glued ? Array.from({ length: last + 1 }, (_, i) => {
    const previous = old?.layerTabs?.[i] ?? (i === 0 ? project.tabs : [])
    const delta = (splits[i - 1] ?? 0) - (old?.splits[i - 1] ?? 0)
    // A glued layer's tabs stay at their height above that blank's base.
    return delta ? previous.map(tab => ({ ...tab, z_bottom: tab.z_bottom + delta, z_top: tab.z_top + delta })) : previous
  }) : undefined
  const setups: MachiningSetup[] = project.setups.map(setup => ({
    ...setup, kind: 'band', band: setup.band ?? (setup.orientation.angleDeg === 180 ? 0 : last),
  }))
  // Default to outside-in machining from each face. Empty setups emit no file.
  for (let i = 0; i <= last; i++) {
    for (const angleDeg of [0, 180]) {
      const band = angleDeg === 0 ? last - i : i
      if (setups.some(s => s.band === band && s.orientation.angleDeg === angleDeg)) continue
      let id = 'band-' + band + '-' + angleDeg
      while (setups.some(s => s.id === id)) id += '-'
      setups.push({ ...defaultTopSetup(), id, kind: 'band', band, orientation: { axis: 'x', angleDeg },
        name: 'Band ' + (band + 1) + (angleDeg ? ' Bottom' : ' Top') })
    }
  }
  if (!old || last !== old.splits.length) {
    setups.sort((a, b) => a.orientation.angleDeg - b.orientation.angleDeg
      || (a.orientation.angleDeg ? 1 : -1) * ((a.band ?? 0) - (b.band ?? 0)))
  }
  const next: Project = { ...project, setups, version: '3.6', bands: { splits: [...splits], ...(layerTabs && { layerTabs }) } }
  return validBandProject(next) ? next : null
}

/** The active blank's tab list is the projection seen by existing editing tools. */
export function syncBandTabs(previous: Project, next: Project): Project {
  const layers = next.bands?.layerTabs
  if (!layers || !next.bands) return next
  const index = next.setups.find(s => s.id === next.activeSetupId)?.band ?? 0
  if (previous.bands === next.bands && previous.activeSetupId === next.activeSetupId && previous.tabs !== next.tabs) {
    const layerTabs = layers.slice()
    const low = next.bands.splits[index - 1] ?? 0
    const tabs = next.tabs.map(tab => low > 0 && tab.z_top <= low && !previous.tabs.some(t => t.id === tab.id)
      ? { ...tab, z_bottom: tab.z_bottom + low, z_top: tab.z_top + low } : tab)
    layerTabs[index] = tabs
    return { ...next, tabs, bands: { ...next.bands, layerTabs } }
  }
  return layers[index] && next.tabs !== layers[index] ? { ...next, tabs: layers[index] } : next
}
