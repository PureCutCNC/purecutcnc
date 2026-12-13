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
  if (bands.layerTabs !== undefined && (!Array.isArray(bands.layerTabs)
    || bands.layerTabs.length !== bands.splits.length + 1
    || !bands.layerTabs.every(layer => Array.isArray(layer) && layer.every(t => t && typeof t.id === 'string'
      && [t.x, t.y, t.w, t.h, t.z_top, t.z_bottom].every(Number.isFinite))))) return false
  return setups.every(s => s.kind === 'band' && s.band !== undefined && Number.isInteger(s.band)
    && s.band >= 0 && s.band <= bands.splits.length)
}

export function bandFrame(project: Project, setup: MachiningSetup) {
  const index = setup.band ?? 0
  const thickness = project.stock.thickness
  const low = project.bands?.splits[index - 1] ?? 0
  const high = project.bands?.splits[index] ?? thickness
  const bottom = setup.orientation.angleDeg === 180
  const glued = !!project.bands?.layerTabs
  // Subtracting base after the full-stock flip gives the individual blank frame.
  const base = bottom ? thickness - high : low
  const height = high - low
  const zero = glued ? base + height : project.origin.z
  const tabs = project.bands?.layerTabs?.[index] ?? project.tabs
  return { index, low, high, bottom, glued, base, height, zero, tabs,
    canonicalZero: bottom ? thickness - zero : zero }
}

export function bandDescription(project: Project, setup: MachiningSetup): string {
  const { index, low, high, bottom, canonicalZero, glued } = bandFrame(project, setup)
  const fmt = (n: number) => Number(n.toFixed(6))
  return 'Band ' + (index + 1) + ' · Z ' + fmt(low) + '–' + fmt(high) + ' ' + project.meta.units
    + (bottom ? ' · Bottom / ' + setup.orientation.axis.toUpperCase() : ' · Top')
    + ' · Z0 = ' + fmt(canonicalZero) + ' (' + (glued ? 'blank surface' : 'project datum') + ')'
}

export function priorSetups(project: Project, setup: MachiningSetup): MachiningSetup[] {
  if (isBarStock(project.stock) || project.meta.projectType !== 'milling') return []
  const index = project.setups?.findIndex(s => s.id === setup.id) ?? -1
  if (index <= 0) return []
  return project.setups.slice(0, index).filter(s => s.kind !== 'around'
    && (!project.bands?.layerTabs || s.band === setup.band))
}

export function bandProblem(project: Project, operation: Operation, available?: ReadonlySet<string>): string | null {
  if (!project.bands) return null
  const setup = project.setups.find(s => s.id === operation.setupId)
  if (!setup || !validBandProject(project)) return 'Check the stock thickness, milling type and Z splits.'
  if (!['rough_surface', 'finish_surface', 'finish_surface_cleanup', 'edge_route_inside', 'edge_route_outside'].includes(operation.kind)) {
    return 'Z bands support Surface Rough, Cleanup, Finish and inside or outside Edge Route.'
  }
  const { index, glued, bottom } = bandFrame(project, setup)
  if (!glued) {
    const prior = priorSetups(project, setup)
    const target = operation.target
    const models = target.source === 'features' ? target.featureIds.filter(id => {
      const feature = project.features.find(f => f.id === id)
      return feature && project.featureDefinitions[feature.definitionId]?.operation === 'model'
    }) : []
    const clearsTarget = (op: Operation) => {
      if (op.kind !== 'rough_surface' || !op.enabled || !op.toolRef || (available && !available.has(op.id))) return false
      const candidate = op.target
      return candidate.source === 'features' && models.every(id => candidate.featureIds.includes(id))
    }
    const step = bottom ? -1 : 1
    for (let i = index + step; i >= 0 && i <= project.bands.splits.length; i += step) {
      if (!prior.some(s => s.band === i && s.orientation.angleDeg === setup.orientation.angleDeg
        && project.operations.some(op => op.setupId === s.id && clearsTarget(op)))) {
        return 'Rough band ' + (i + 1) + ' from this face first, or use separate blanks.'
      }
    }
  }
  return null
}

/** Programs keep project XYZ. Only their setup-local touch-off changes. */
export function bandProgram(project: Project, operation: Operation): Project {
  if (!project.bands?.layerTabs) return project
  const setup = project.setups.find(s => s.id === operation.setupId)
  if (!setup) return project
  const { zero, tabs } = bandFrame(project, setup)
  return { ...project, origin: { ...project.origin, z: zero }, tabs }
}
