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

/** Height image to watertight mesh: the pure core the worker and the tests share (issue #1506). */

import type { Units } from '../../utils/units'
import { VectricImportError } from '../vectric/errors'
import { triangulateReliefGrid } from '../vectric/heightfieldMesh'
import { HeightImageError } from './errors'
import { heightImageGrid, type HeightImage, type HeightImageSettings } from './heightImage'

/**
 * Half of a STEP import's cap: the mesh is saved in the project, and 3D
 * finishing samples a model at about a million cells whatever it is given.
 */
export const MAX_HEIGHT_IMAGE_TRIANGLES = 1_000_000

/**
 * Surface errors to try, finest first, in mm. The mesher's own relaxation goes
 * on to a whole unit, which would quietly flatten a relief; past 0.1 mm the
 * user is asked to smooth the picture instead.
 */
const TOLERANCES_MM = [0.01, 0.02, 0.03, 0.05, 0.1] as const

export interface HeightImageMesh {
  positions: Float32Array
  index: Uint32Array
  /** The surface error the mesh was built with, in project units. */
  tolerance: number
}

export function meshHeightImage(
  image: HeightImage,
  settings: HeightImageSettings,
  units: Units,
  maxTriangles = MAX_HEIGHT_IMAGE_TRIANGLES,
): HeightImageMesh {
  const grid = heightImageGrid(image, settings, units)
  for (const toleranceMm of TOLERANCES_MM) {
    const surfaceTolerance = units === 'inch' ? toleranceMm / 25.4 : toleranceMm
    try {
      const mesh = triangulateReliefGrid(grid, { surfaceTolerance, maxTriangles })
      return { positions: mesh.positions, index: mesh.index, tolerance: surfaceTolerance }
    } catch (error: unknown) {
      if (!(error instanceof VectricImportError && error.code === 'too-many-triangles')) throw error
    }
  }
  throw new HeightImageError({ code: 'too-detailed', limit: maxTriangles })
}
