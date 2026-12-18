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

import type { MachiningSetup, Operation, Project } from '../types/project'
import { isBarStock } from '../types/barStock'

export function validSplits(thickness: number, splits: number[]): boolean {
  return Array.isArray(splits) && splits.length > 0 && Number.isFinite(thickness)
    && splits.every((z, i) => Number.isFinite(z) && z > (splits[i - 1] ?? 0) && z < thickness)
}

export function validBandProject(project: Project): boolean {
  const { bands, setups, stock } = project
  if (bands === undefined) return setups.every(s => s.kind !== 'band')
  if (!bands || isBarStock(stock) || project.meta.projectType !== 'milling'
    || !validSplits(stock.thickness, bands.splits)) return false
  if (!Array.isArray(bands.layers) || bands.layers.length !== bands.splits.length + 1
    || !bands.layers.every(l => l && typeof l.name === 'string' && l.name.trim() && typeof l.id === 'string' && l.id)
    || new Set(bands.layers.map(l => l.name.trim().toLowerCase())).size !== bands.layers.length
    || new Set(bands.layers.map(l => l.id)).size !== bands.layers.length
    || !['surface', 'table'].includes(bands.datum)) return false
  if (!Array.isArray(bands.layerTabs)
    || bands.layerTabs.length !== bands.splits.length + 1
    || !bands.layerTabs.every(layer => Array.isArray(layer) && layer.every(t => t && typeof t.id === 'string'
      && [t.x, t.y, t.w, t.h, t.z_top, t.z_bottom].every(Number.isFinite)))) return false
  const ids = bands.layerTabs.flat().map(t => t.id)
  if (new Set(ids).size !== ids.length || setups.length !== 2 * bands.layers.length
    || !bands.layers.every((_, index) => [0, 180].every(angle =>
      setups.some(s => s.band === index && s.orientation.angleDeg === angle)))) return false
  return setups.every(s => s.kind === 'band' && s.band !== undefined && Number.isInteger(s.band)
    && s.band >= 0 && s.band <= bands.splits.length)
}

export function bandFrame(project: Project, setup: Pick<MachiningSetup, 'band' | 'orientation'>) {
  const index = setup.band ?? 0
  const thickness = project.stock.thickness
  const low = project.bands?.splits[index - 1] ?? 0
  const high = project.bands?.splits[index] ?? thickness
  const bottom = setup.orientation.angleDeg === 180
  const name = project.bands?.layers[index].name
  // Subtracting base after the full-stock flip gives the individual blank frame.
  const base = bottom ? thickness - high : low
  const height = high - low
  const datum = project.bands ? (project.bands.datum === 'table' ? 0 : height) : project.origin.z
  const zero = base + datum
  const tabs = project.bands?.layerTabs?.[index] ?? project.tabs
  return { index, low, high, bottom, name, datum, base, height, zero, tabs,
    canonicalZero: bottom ? thickness - zero : zero }
}

export function bandDescription(project: Project, setup: MachiningSetup): string {
  const { name, low, high, height, bottom, canonicalZero, datum } = bandFrame(project, setup)
  const fmt = (n: number) => Number(n.toFixed(6))
  return name + (bottom ? ' · Bottom / ' + setup.orientation.axis.toUpperCase() : ' · Top')
    + ' · Z ' + fmt(low) + '–' + fmt(high) + ' · H ' + fmt(height) + ' ' + project.meta.units
    + ' · table 0 · local Z0 = ' + fmt(datum) + (datum ? ' (surface)' : ' (table)')
    + ' · assembly Z0 = ' + fmt(canonicalZero)
}

export function priorSetups(project: Project, setup: MachiningSetup): MachiningSetup[] {
  if (isBarStock(project.stock) || project.meta.projectType !== 'milling') return []
  const index = project.setups?.findIndex(s => s.id === setup.id) ?? -1
  if (index <= 0) return []
  return project.setups.slice(0, index).filter(s => s.kind !== 'around'
    && (!project.bands || s.band === setup.band))
}

export function bandProblem(project: Project, operation: Operation): string | null {
  if (project.stock.shaped) {
    if (project.meta.projectType !== 'milling' || project.features.some(f =>
      f.id === project.stock.sourceFeatureId || f.id === project.stock.shaped?.side.id)) return 'Finish or cancel the stock sketch edit before machining.'
    if (!['rough_surface', 'finish_surface', 'finish_surface_cleanup', 'edge_route_inside', 'edge_route_outside',
      'surface_clean', 'drilling', 'pocket', 'v_carve', 'v_carve_medial', 'follow_line'].includes(operation.kind))
      return 'Shaped stock requires a milling operation.'
  }
  if (!project.bands) return null
  const setup = project.setups.find(s => s.id === operation.setupId)
  if (!setup || !validBandProject(project)) return 'Check the stock thickness, milling type and Z splits.'
  if (!project.stock.shaped && !['rough_surface', 'finish_surface', 'finish_surface_cleanup', 'edge_route_inside', 'edge_route_outside'].includes(operation.kind)) {
    return 'Layers support Surface Rough, Cleanup, Finish and inside or outside Edge Route.'
  }
  return null
}

/** Programs keep project XYZ. Only their setup-local touch-off changes. */
export function bandProgram(project: Project, operation: Operation): Project {
  if (!project.bands) return project
  const setup = project.setups.find(s => s.id === operation.setupId)
  if (!setup) return project
  const { zero, tabs } = bandFrame(project, setup)
  return { ...project, origin: { ...project.origin, z: zero }, tabs }
}
