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

import { projectFormatVersion } from './projectFormat'
import { validBandProject, validSplits } from '../../engine/zBands'
import { defaultTopSetup, type Project, type MachiningSetup } from '../../types/project'

export interface LayerRow {
  id: string
  name: string
  /** Existing layers explicitly assigned to this destination. */
  sources: number[]
}

export type BandEdit =
  | { action: 'split'; splits: number[] }
  | { action: 'apply'; splits: number[]; layers: LayerRow[]; datum: 'surface' | 'table'; confirmed: boolean }
  | { action: 'datum'; datum: 'surface' | 'table' }
  | { action: 'order'; id: string; direction: 1 | -1 }

export function layerRows(project: Project): LayerRow[] {
  return (project.bands?.layers ?? [{ id: 'layer-1', name: 'Layer 1' }])
    .map((layer, index) => ({ ...layer, sources: [index] }))
}

function occupied(project: Project, setup: MachiningSetup) {
  return setup.registration.length || setup.notes || project.operations.some(o => o.setupId === setup.id)
}

export function editBands(project: Project, edit: BandEdit): Project | null {
  if (edit.action === 'datum') {
    if (!project.bands || project.bands.datum === edit.datum) return null
    return { ...project, bands: { ...project.bands, datum: edit.datum } }
  }
  if (edit.action === 'order') {
    const setups = project.setups.slice()
    const i = setups.findIndex(s => s.id === edit.id)
    let j = i + edit.direction
    while (setups[j] && !setups[j].operationIds.length) j += edit.direction
    if (!project.bands || !setups[i] || !setups[j]) return null
    setups.splice(j, 0, ...setups.splice(i, 1))
    return { ...project, setups }
  }
  const result = previewBandEdit(project, edit)
  return result && !('conflict' in result) ? result : null
}

type SetupField = 'axis' | 'notes' | 'registration'
export type BandConflict =
  | { conflict: 'name'; layer: number }
  | { conflict: 'height' }
  | { conflict: 'sameFace'; bottom: boolean; names: string }
  | { conflict: 'tabs'; first: string; second: string }
  | { conflict: 'setup'; first: string; second: string; fields: SetupField[] }

/** Preview and Apply run the same conversion. A blocked draft identifies
 * the original blanks and settings to correct before retrying. */
export function previewBandEdit(project: Project, edit: Extract<BandEdit, { action: 'apply' | 'split' }>): Project | BandConflict | null {
  if (project.stock.shaped) return null
  const { splits } = edit
  const old = project.bands
  const rows = edit.action === 'apply' ? edit.layers : layerRows(project)
  if (edit.action === 'split' && !old) {
    for (let i = 1; i <= splits.length; i++) rows.push({ id: 'layer-' + (i + 1), name: 'Layer ' + (i + 1), sources: [] })
  }
  const last = splits.length
  if (rows.length !== last + 1 || (last && !validSplits(project.stock.thickness, splits))) return { conflict: 'height' }
  if (last) {
    const names = rows.map(row => row.name.trim().toLowerCase())
    const invalid = names.findIndex((name, i) => !name || names.indexOf(name) !== i)
    if (invalid >= 0) return { conflict: 'name', layer: invalid + 1 }
  }
  // Each face has one setup per blank. Never collapse existing programs
  // into one setup implicitly when first splitting the stock.
  if (!old && last) {
    for (const angle of [0, 180]) {
      const sameFace = project.setups.filter(s => s.orientation.angleDeg === angle)
      if (sameFace.length > 1) return { conflict: 'sameFace', bottom: angle === 180,
        names: sameFace.map(s => s.name).join(', ') }
    }
  }
  const sources = rows.flatMap(r => r.sources).sort((a, b) => a - b)
  if (sources.length !== (old?.layers.length ?? 1) || sources.some((v, i) => v !== i)) return null
  const merging = rows.some(row => row.sources.length > 1)
  if (merging && (edit.action !== 'apply' || !edit.confirmed)) return null
  const layerTabs = rows.map(({ sources }) => sources.flatMap(i => {
    const previous = old?.layerTabs[i] ?? project.tabs
    const dest = rows.findIndex(r => r.sources.includes(i))
    const delta = (splits[dest - 1] ?? 0) - (old?.splits[i - 1] ?? 0)
    // When combining stock preserve the physical placement, including manual tabs.
    return delta && sources.length === 1 ? previous.map(t => ({ ...t, z_bottom: t.z_bottom + delta, z_top: t.z_top + delta })) : previous
  }))
  // Compare only tabs from different source blanks. Touching at a
  // boundary is allowed, intersecting in all three dimensions is not.
  if (old && merging) {
    for (const { sources } of rows) {
      for (const [i, a] of sources.entries()) {
        for (const b of sources.slice(i + 1)) {
          for (const t of old.layerTabs[a]) {
            const overlap = old.layerTabs[b].find(u => t.x < u.x + u.w && u.x < t.x + t.w
              && t.y < u.y + u.h && u.y < t.y + t.h && t.z_bottom < u.z_top && u.z_bottom < t.z_top)
            if (overlap) return { conflict: 'tabs', first: old.layers[a].name + ' · ' + t.name,
              second: old.layers[b].name + ' · ' + overlap.name }
          }
        }
      }
    }
  }
  if (layerTabs.some(tabs => new Set(tabs.map(tab => tab.id)).size !== tabs.length)) return null
  // The retained setup ID may have been empty. Compare subsequent sources
  // with the first occupied original, including when only operations use it.
  const owners = new Map<string, MachiningSetup>()
  const setups: MachiningSetup[] = []
  const disabled = new Set<string>()
  const redirects = new Map<string, string>()
  for (const setup of project.setups) {
    const band = old ? rows.findIndex(r => r.sources.includes(setup.band!)) : setup.orientation.angleDeg ? 0 : last
    const row = rows[band]
    if (!row) return null
    const face = setup.orientation.angleDeg ? 'Bottom' : 'Top'
    const { kind: _kind, band: _band, ...rest } = setup
    const next: MachiningSetup = last
      ? { ...rest, kind: 'band', band, name: row.name.trim() + ' · ' + face }
      : { ...rest, name: face }
    if (row.sources.length > 1) {
      disabled.add(setup.id)
      const other = setups.find(s => s.band === next.band && s.orientation.angleDeg === setup.orientation.angleDeg)
      const key = other?.id ?? setup.id
      const owner = owners.get(key)
      if (occupied(project, setup)) {
        if (!owner) owners.set(key, setup)
        else {
          const fields: SetupField[] = []
          if (owner.orientation.axis !== setup.orientation.axis) fields.push('axis')
          if (owner.notes !== setup.notes) fields.push('notes')
          if (JSON.stringify(owner.registration) !== JSON.stringify(setup.registration)) fields.push('registration')
          if (fields.length) return { conflict: 'setup', first: owner.name, second: setup.name, fields }
        }
      }
      if (other) {
        if (!owner && occupied(project, setup)) {
          Object.assign(other, { orientation: next.orientation, notes: next.notes, registration: next.registration })
        }
        redirects.set(setup.id, other.id)
        continue
      }
    }
    setups.push(next)
  }
  const active = redirects.get(project.activeSetupId) ?? project.activeSetupId
  const operations = merging ? project.operations.map(op => op.setupId && disabled.has(op.setupId)
    ? { ...op, enabled: false, setupId: redirects.get(op.setupId) ?? op.setupId } : op) : project.operations
  if (!last) {
    const { bands: _bands, ...plain } = project
    const used = setups.filter(s => s.registration.length || s.notes || operations.some(o => o.setupId === s.id))
    const keep = used.length ? used : [setups.find(s => s.id === active) ?? setups[0]]
    return { ...plain, activeSetupId: keep.some(s => s.id === active) ? active : keep[0].id,
      operations, tabs: layerTabs[0], setups: keep,
      version: projectFormatVersion({ ...plain, operations }) }
  }
  for (let band = 0; band <= last; band++) {
    for (const angleDeg of [0, 180]) {
      if (setups.some(s => s.band === band && s.orientation.angleDeg === angleDeg)) continue
      let id = 'band-' + band + '-' + angleDeg
      while (setups.some(s => s.id === id)) id += '-'
      setups.push({ ...defaultTopSetup(), id, kind: 'band', band, orientation: { axis: 'x', angleDeg },
        name: rows[band].name.trim() + (angleDeg ? ' · Bottom' : ' · Top') })
    }
  }
  if (!old) setups.sort((a, b) => a.orientation.angleDeg - b.orientation.angleDeg
    || (a.orientation.angleDeg ? 1 : -1) * (a.band! - b.band!))
  const layers = rows.map(({ id, name }) => ({ id, name: name.trim() }))
  const datum = edit.action === 'apply' ? edit.datum : old?.datum ?? 'surface'
  const bands = { splits: [...splits], layers, layerTabs, datum }
  const next: Project = { ...project, setups, operations, activeSetupId: active, bands,
    version: projectFormatVersion({ operations, tools: project.tools, bands, stock: project.stock,
      featureDefinitions: project.featureDefinitions }) }
  return validBandProject(next) ? next : null
}

/** The active blank's tab list is the projection seen by existing editing tools. */
export function syncBandTabs(previous: Project, next: Project): Project {
  const layers = next.bands?.layerTabs
  if (!layers || !next.bands) return next
  const index = next.setups.find(s => s.id === next.activeSetupId)?.band ?? 0
  if (previous.bands === next.bands && previous.activeSetupId === next.activeSetupId && previous.tabs !== next.tabs) {
    const layerTabs = layers.slice()
    const tabs = next.tabs
    layerTabs[index] = tabs
    return { ...next, tabs, bands: { ...next.bands, layerTabs } }
  }
  return layers[index] && next.tabs !== layers[index] ? { ...next, tabs: layers[index] } : next
}
