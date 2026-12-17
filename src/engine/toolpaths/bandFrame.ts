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

import type { Operation, Project, MachiningSetup } from '../../types/project'
import { projectedLayer } from './layerProjection'
import { bandFrame } from '../zBands'
import { bandClearance, getOperationSafeZ, resolveDimensionRef } from './geometry'
import type { ToolpathPoint, ToolpathResult } from './types'

/** Work in a transient slab. Keep the entire mesh span so a split never rescales the model. */
export function localBandFrame(project: Project, setup: Pick<MachiningSetup, 'band' | 'orientation'>, local: Project, contour = false) {
  const { base, height, datum } = bandFrame(project, setup)
  const shift = (z: number) => z - base
  const bound = (z: number) => contour ? Math.min(height, Math.max(0, z)) : z
  return {
    ...local,
    meta: { ...local.meta, modelAboveStock: 'not_cut_yet' },
    stock: { ...local.stock, thickness: height,
      ...(local.stock.shaped && { shaped: { ...local.stock.shaped,
        section: local.stock.shaped.section.map(p => ({ ...p, y: shift(p.y) })) } }),
    },
    origin: { ...local.origin, z: datum },
    features: local.features.map(feature => {
      const limit = local.featureDefinitions[feature.definitionId]?.operation === 'model' ? shift : (z: number) => bound(shift(z))
      return { ...feature, z_top: limit(resolveDimensionRef(local, feature.z_top)),
        z_bottom: limit(resolveDimensionRef(local, feature.z_bottom)) }
    }),
    tabs: local.tabs.map(t => ({ ...t, z_top: shift(t.z_top), z_bottom: shift(t.z_bottom) }))
      .filter(t => t.z_top > 0 && t.z_bottom < height),
    [bandClearance]: height,
  } satisfies Project & { [bandClearance]: number }
}

/** CAM and Verify need the intersected mesh. Simulation uses the cuts
 * directly and the isolated viewport clips the model in the renderer. */
export function localBandProject(project: Project, setup: Pick<MachiningSetup, 'band' | 'orientation'>, local: Project, contour = false): Project {
  const result = projectedLayer(localBandFrame(project, setup, local, contour))
  const bound = (z: number) => Math.min(result.stock.thickness, Math.max(0, z))
  // Contouring reads the instance span. Bound it after projection so the
  // original model is never rescaled to the layer.
  if (contour) result.features = result.features.map(f => ({
    ...f, z_bottom: bound(resolveDimensionRef(result, f.z_bottom)), z_top: bound(resolveDimensionRef(result, f.z_top)),
  }))
  return result
}


export function bandSafeZ(project: Project, operation: Operation, local: Project): number {
  if (!project.bands) return getOperationSafeZ(local)
  const setup = project.setups.find(s => s.id === operation.setupId)!
  const { base, height } = bandFrame(project, setup)
  return base + getOperationSafeZ({ ...local, stock: { ...local.stock, thickness: height },
    meta: { ...local.meta, modelAboveStock: 'not_cut_yet' } })
}

export function translatePathZ(path: ToolpathResult, delta: number): ToolpathResult {
  if (!delta) return path
  const shift = (p: ToolpathPoint) => ({ ...p, z: p.z + delta })
  const { bounds } = path
  const levels = (path as { stepLevels?: number[] }).stepLevels
  return { ...path, moves: path.moves.map(m => ({ ...m, from: shift(m.from), to: shift(m.to) })),
    ...(path.drillCycles && { drillCycles: path.drillCycles.map(cycle => ({
      ...cycle, clearZ: cycle.clearZ + delta, bottomZ: cycle.bottomZ + delta, retractZ: cycle.retractZ + delta,
    })) }),
    ...(levels && { stepLevels: levels.map(z => z + delta) }),
    bounds: bounds && { ...bounds, minZ: bounds.minZ + delta, maxZ: bounds.maxZ + delta } }
}

export function cutsOutsideBand(result: ToolpathResult, height: number, overcut = 0): boolean {
  return result.moves.some(m => m.kind !== 'rapid' && (
    Math.min(m.from.z, m.to.z) < -overcut - 1e-6 ||
    (m.kind === 'cut' && Math.max(m.from.z, m.to.z) > height + 1e-6)))
}
