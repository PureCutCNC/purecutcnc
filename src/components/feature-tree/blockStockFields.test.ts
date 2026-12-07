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
 * Editing a block stock's colour, visibility or size in Properties keeps the
 * stock where it is (issue #1324). The panel used to rebuild the stock with
 * `defaultStock`, which always starts at (0, 0), so after a driving-dimension
 * resize with the held point flipped, a colour change snapped the stock back
 * and it shifted against the drawing.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const panel = readFileSync(resolve(here, 'PropertiesPanel.tsx'), 'utf8')

assert.ok(!/defaultStock\(/.test(panel), 'the Properties panel must never rebuild the stock with defaultStock')

for (const field of ['color: event.target.value', 'visible: event.target.checked', 'thickness: next']) {
  assert.ok(
    panel.includes(`setStock({ ...project.stock, ${field} })`),
    `the stock ${field.split(':')[0]} edit keeps the rest of the stock`,
  )
}

for (const size of ['next, height', 'width, next']) {
  assert.ok(
    panel.includes(`setStock({ ...project.stock, profile: rectProfile(bounds.minX, bounds.minY, ${size}) })`),
    `a block width/height edit keeps the stock's corner (${size})`,
  )
}

console.log('blockStockFields: ok')
