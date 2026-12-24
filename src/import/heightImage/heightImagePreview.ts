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

/** Fast stand-ins for the real mesh while settings change (issue #1508): a small shaded relief and a histogram. */

import { heightImageLevels, type HeightImage, type HeightImageSettings } from './heightImage'

/** Averages a picture down so its longer side has at most `maxSide` samples. */
export function reduceHeightImage(image: HeightImage, maxSide: number): HeightImage {
  const step = Math.ceil(Math.max(image.cols, image.rows) / maxSide)
  if (step <= 1) return image
  const cols = Math.ceil(image.cols / step)
  const rows = Math.ceil(image.rows / step)
  const reduce = (source: Float32Array): Float32Array => {
    const out = new Float32Array(cols * rows)
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        let sum = 0
        let count = 0
        for (let sy = y * step; sy < Math.min(image.rows, (y + 1) * step); sy += 1) {
          for (let sx = x * step; sx < Math.min(image.cols, (x + 1) * step); sx += 1) {
            sum += source[sy * image.cols + sx]
            count += 1
          }
        }
        out[y * cols + x] = sum / count
      }
    }
    return out
  }
  return { ...image, cols, rows, gray: reduce(image.gray), alpha: image.alpha ? reduce(image.alpha) : null }
}

/** Share of the picture at each grey level, scaled so the tallest bin is 1. Transparent samples are left out. */
export function heightImageHistogram(image: HeightImage, invert: boolean, bins: number): number[] {
  const counts = new Array<number>(bins).fill(0)
  image.gray.forEach((value, i) => {
    const alpha = image.alpha ? image.alpha[i] : 1
    if (alpha < 0.5) return
    const level = invert ? 1 - value / alpha : value / alpha
    counts[Math.min(bins - 1, Math.max(0, Math.floor(level * bins)))] += 1
  })
  const top = Math.max(...counts)
  return counts.map((count) => (top > 0 ? count / top : 0))
}

/**
 * Brightness, 0 to 1, of the relief lit from the top left at its true
 * proportions, with a little height shading so flat areas stay readable.
 */
export function shadeHeightImage(image: HeightImage, settings: HeightImageSettings): Float32Array {
  const { cols, rows } = image
  const levels = heightImageLevels(image, settings)
  const rise = settings.relief / (settings.width / cols) / 2
  const out = new Float32Array(levels.length)
  const at = (x: number, y: number): number => (
    levels[Math.min(rows - 1, Math.max(0, y)) * cols + Math.min(cols - 1, Math.max(0, x))]
  )
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * rise
      const dy = (at(x, y + 1) - at(x, y - 1)) * rise
      const light = Math.max(0, (0.5 * dx + 0.5 * dy + 0.7071) / Math.sqrt(dx * dx + dy * dy + 1))
      out[y * cols + x] = Math.min(1, 0.1 + 0.8 * light + 0.15 * at(x, y))
    }
  }
  return out
}
