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
 * Height-image dialog defaults and parsing (issue #1506).
 *
 * Run with: npx tsx src/components/project/heightImageForm.test.ts
 */

import { getStockBounds, newProject } from '../../types/project'
import { defaultHeightImageForm, formFromSettings, parseHeightImageForm } from './heightImageForm'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const stock = newProject('defaults', 'mm').stock
const bounds = getStockBounds(stock)
const stockWidth = bounds.maxX - bounds.minX
const stockLength = bounds.maxY - bounds.minY

for (const [width, height] of [[400, 100], [100, 400], [300, 300], [1000, 3]]) {
  for (const thickness of [3, 20, 80]) {
    const parsed = parseHeightImageForm(defaultHeightImageForm({ width, height }, { ...stock, thickness }, 'mm'))
    const length = (parsed.width * height) / width
    const label = `${width} × ${height} px in ${thickness} mm: ${JSON.stringify(parsed)}`
    assert(parsed.width <= stockWidth + 1e-9 && length <= stockLength + 1e-9, `fits the stock: ${label}`)
    assert(parsed.relief + parsed.base <= thickness + 1e-9, `is no taller than the stock: ${label}`)
    assert(parsed.relief + parsed.base > thickness - 0.03, `fills the thickness: ${label}`)
    assert(parsed.relief > 0 && parsed.base >= thickness * 0.24, `keeps a base: ${label}`)
    assert(parsed.relief <= Math.min(parsed.width, length) / 10 + 0.01, `is not stretched: ${label}`)
  }
}

const typed = parseHeightImageForm({ width: ' ', relief: '1.5', base: 'x', smoothing: '0', invert: true, curve: [[0, 0], [1, 1]] })
assert(Number.isNaN(typed.width) && Number.isNaN(typed.base), 'blank and malformed numbers are refused, not read as zero')
assert(typed.relief === 1.5 && typed.smoothing === 0 && typed.invert, 'valid entries are kept')

const settings = { width: 60 / 25.4, relief: 0.25, base: 0.1, smoothing: 0, invert: true, curve: [[0, 0.1], [1, 1]] as const }
const back = parseHeightImageForm(formFromSettings(settings))
assert(Math.abs(back.width - settings.width) < 1e-5 && back.invert && back.curve === settings.curve, 'saved settings come back as fields')

console.log('heightImageForm.test.ts: all tests passed')
