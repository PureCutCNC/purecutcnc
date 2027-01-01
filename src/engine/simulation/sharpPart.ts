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

/**
 * Draws only a part of a sharp window (issue #1600, step 3). The windows of a
 * tilted view lie inside each other: each leaves the middle to the finer one
 * inside it, and its own outermost cells to the coarser one around it.
 */

import * as THREE from 'three'
import type { CellRect, SharpWindow } from './sharpWindow'

/** `outsideSharpPart(positionInCells)`: whether a fragment belongs to another window. Always false without one. */
export const SHARP_PART_GLSL = /* glsl */ `
#ifdef SHARP_PART
  // Min x, min y, max x, max y, in this window's cells.
  uniform vec4 uDrawnCells;
  uniform vec4 uLeftOutCells;
  bool outsideSharpPart(vec2 p) {
    return any(lessThan(p, uDrawnCells.xy)) || any(greaterThan(p, uDrawnCells.zw))
      || (all(greaterThan(p, uLeftOutCells.xy)) && all(lessThan(p, uLeftOutCells.zw)));
  }
#else
  bool outsideSharpPart(vec2 p) {
    return false;
  }
#endif
`

/** What surrounds a window: the next coarser one, or the ordinary stock. */
export interface SharpSurroundings {
  window: SharpWindow
  relief: THREE.Texture
}

/**
 * Let every stock material in `object`, which draws `window`, keep to `drawn`
 * less `leftOut`. `depth` counts the finer windows inside: where two overlap,
 * the finer one is in front.
 */
export function applySharpPart(
  object: THREE.Object3D, window: SharpWindow, drawn: CellRect, leftOut: CellRect | null, around: SharpSurroundings, depth: number,
): void {
  const width = around.window.cols * around.window.cellSize
  const height = around.window.rows * around.window.cellSize
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh) || !(child.material instanceof THREE.ShaderMaterial)) return
    const { material } = child
    material.defines = { ...material.defines, SHARP_PART: 1 }
    material.uniforms.uDrawnCells = { value: new THREE.Vector4(...drawn) }
    material.uniforms.uLeftOutCells = { value: new THREE.Vector4(...(leftOut ?? [0, 0, 0, 0])) }
    material.uniforms.uReliefAround = { value: around.relief }
    material.uniforms.uToReliefAround = {
      value: new THREE.Vector4(
        window.cellSize / width, window.cellSize / height,
        (window.originX - around.window.originX) / width, (window.originY - around.window.originY) / height,
      ),
    }
    // The same small step back for every face. One that grows with a face's tilt
    // would put a level face behind the walls that end on it.
    material.polygonOffset = depth > 0
    material.polygonOffsetFactor = 0
    material.polygonOffsetUnits = 4 * depth
  })
}
