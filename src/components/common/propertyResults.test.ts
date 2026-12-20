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

import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'
import { clearPropertyResults, filterPropertyRows } from './propertyResults'

const { document } = parseHTML(`<html><body>
  <div class="properties-panel">
    <section class="properties-group">
      <h3 class="properties-layout-title">Dimensions</h3>
      <label class="properties-field"><span>Width</span><input value="foo"></label>
      <span class="properties-hint">Offset from origin</span>
      <label class="properties-field"><span>Height</span>
        <button class="ui-select__trigger">Unrelated value</button>
      </label>
    </section>
    <div class="properties-group">
      <div class="disclosure-section">
        <button class="disclosure-section__header"><span class="disclosure-section__title">Strategy</span></button>
        <div class="disclosure-section__body">
          <label class="properties-field"><span>Stepover ratio</span><input></label>
        </div>
      </div>
    </div>
    <div class="properties-group">
      <div class="properties-layout-actions"><span role="status">Pending</span><button>Apply</button></div>
      <div role="alert">Check offsets</div>
    </div>
    <div class="properties-group">
      <div class="stock-actions"><span class="properties-hint" data-filter-label>Uses one blank</span><button>Reset</button></div>
      <div class="sizes"><span class="properties-hint">Computed 12.5</span><button>Edit</button></div>
    </div>
  </div>
</body></html>`)
const panel = document.querySelector('.properties-panel')!
const width = panel.querySelector('input')!
const shown = (selector: string) => !panel.querySelector(selector)!.closest('[data-filter-hidden]')

assert.equal(filterPropertyRows(panel, 'WIDTH'), 1)
assert(shown('input') && shown('.properties-hint') && !shown('.ui-select__trigger'))
assert.equal(filterPropertyRows(panel, 'Dimensions'), 2)
assert(shown('input') && shown('.ui-select__trigger'))
assert.equal(filterPropertyRows(panel, 'ratio step'), 1)
assert(shown('.disclosure-section__header') && !shown('h3') && !shown('.properties-hint'))
// Marked guidance (#1451) finds its row and stays with the action, from either side.
for (const query of ['one blank', 'Reset']) {
  assert.equal(filterPropertyRows(panel, query), 1)
  assert(shown('.stock-actions [data-filter-label]') && shown('.stock-actions button') && !shown('.sizes'))
}
for (const query of ['Computed', 'foo', 'Unrelated value', 'nonsense']) {
  assert.equal(filterPropertyRows(panel, query), 0)
  assert(!shown('h3') && !shown('.disclosure-section__header'))
  assert(shown('.properties-layout-actions') && shown('[role="alert"]'))
}
clearPropertyResults(panel)
assert.equal(panel.querySelector('[data-filter-hidden]'), null)
assert.equal(panel.querySelector('input'), width)
