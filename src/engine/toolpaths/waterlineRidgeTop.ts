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

import type { ClipperPath } from './types'
import { intersectClipperPaths, offsetClipperPaths } from './modelProtection'

/**
 * Whether what a waterline ring surrounds narrows to an edge above the ring,
 * rather than ending in a flat top (#1473).
 *
 * The caller has established that no ring above covers this one. A steep, long
 * ridge keeps almost the same area from one level to the next, so the area test
 * that finds a peak misses it, and it has no flat for the floor test to find.
 * A flat top too small for the cutter looks the same from its rings alone and
 * must stay uncut (#699), so this looks just under the top itself: an edge is
 * thinner there than `8 * lengthEpsilon` either side, a flat top is not.
 *
 * `topZ` is the height nothing of the ring's own material reaches: the next
 * level up, or the top of the model. `ceilingZ` is the highest the operation may
 * cut: a ridge that goes on above it, out of the stock, has no top to finish.
 */
export function narrowsToARidge(
  path: ClipperPath,
  ringZ: number,
  topZ: number,
  lengthEpsilon: number,
  materialAtZ: (z: number) => ClipperPath[],
  ceilingZ = Infinity,
): boolean {
  const inside = (z: number): ClipperPath[] => {
    const material = materialAtZ(z)
    return material.length === 0 ? [] : intersectClipperPaths(material, [path])
  }
  let found = inside(ringZ)
  if (found.length === 0) return false
  if (ceilingZ < topZ && inside(ceilingZ).length > 0) return false
  let low = ringZ
  let high = topZ
  while (high - low > lengthEpsilon) {
    const middle = (low + high) / 2
    const material = inside(middle)
    if (material.length === 0) {
      high = middle
    } else {
      low = middle
      found = material
    }
  }
  return offsetClipperPaths(found, -8 * lengthEpsilon).length === 0
}
