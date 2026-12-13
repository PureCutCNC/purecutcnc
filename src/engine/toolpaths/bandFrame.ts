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
import { bandFrame } from '../zBands'
import { bandClearance, getOperationSafeZ, resolveDimensionRef, modelClearanceTopZ } from './geometry'
import type { ToolpathPoint, ToolpathResult } from './types'

/** Work in a transient slab. Keep the entire mesh span so a split never rescales the model. */
export function localBandProject(project: Project, setup: MachiningSetup, local: Project, contour = false): Project {
  const { base, height, glued } = bandFrame(project, setup)
  const shift = (z: number) => z - base
  const bound = (z: number) => contour ? Math.min(height, Math.max(0, z)) : z
  const clearanceTop = glued ? height : modelClearanceTopZ(local) - base
  const projected = {
    ...local,
    meta: { ...local.meta, maxTravelZ: local.meta.maxTravelZ - (glued ? 0 : base),
      modelAboveStock: glued ? 'not_cut_yet' : local.meta.modelAboveStock },
    stock: { ...local.stock, thickness: height },
    origin: { ...local.origin, z: glued ? height : shift(local.origin.z) },
    features: local.features.map(feature => {
      const limit = local.featureDefinitions[feature.definitionId]?.operation === 'model' ? shift : (z: number) => bound(shift(z))
      return { ...feature, z_top: limit(resolveDimensionRef(local, feature.z_top)),
        z_bottom: limit(resolveDimensionRef(local, feature.z_bottom)) }
    }),
    tabs: local.tabs.map(t => ({ ...t, z_top: shift(t.z_top), z_bottom: shift(t.z_bottom) }))
      .filter(t => t.z_top > 0 && (!glued || t.z_bottom < height)),
    clamps: glued ? local.clamps : local.clamps.map(c => ({ ...c, height: shift(c.height) })),
    [bandClearance]: clearanceTop,
  } satisfies Project & { [bandClearance]: number }
  return projected
}


export function bandSafeZ(project: Project, operation: Operation, local: Project): number {
  if (!project.bands) return getOperationSafeZ(local)
  const setup = project.setups.find(s => s.id === operation.setupId)!
  const { base, height, glued } = bandFrame(project, setup)
  if (!glued) return getOperationSafeZ(local)
  return base + getOperationSafeZ({ ...local, stock: { ...local.stock, thickness: height },
    meta: { ...local.meta, modelAboveStock: 'not_cut_yet' } })
}

export function translatePathZ(path: ToolpathResult, delta: number): ToolpathResult {
  if (!delta) return path
  const shift = (p: ToolpathPoint) => ({ ...p, z: p.z + delta })
  const { bounds } = path
  const levels = (path as { stepLevels?: number[] }).stepLevels
  return { ...path, moves: path.moves.map(m => ({ ...m, from: shift(m.from), to: shift(m.to) })),
    ...(levels && { stepLevels: levels.map(z => z + delta) }),
    bounds: bounds && { ...bounds, minZ: bounds.minZ + delta, maxZ: bounds.maxZ + delta } }
}

/** A ramp may start in air above an exposed face. Inside a one-piece
 * blank, the same lateral motion could cross uncut stock in another band. */
export function cutsOutsideBand(result: ToolpathResult, height: number, exposed: boolean): boolean {
  return result.moves.some(m => m.kind !== 'rapid' && (
    Math.min(m.from.z, m.to.z) < -1e-6 ||
    (m.kind !== 'plunge' && Math.max(m.from.z, m.to.z) > height + 1e-6
      && !(exposed && (m.kind === 'lead_in' || m.kind === 'lead_out')))))
}
