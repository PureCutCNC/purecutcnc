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

import { matchesFilter } from './filterMatch'

// All editors, including the older single-column forms, render the same field
// rows. Use their localized labels before paint, keeping inputs mounted and
// omitting controls the current project or operation hasn't offered.
const containers = [
  '.properties-group', '.properties-layout-flow', '.properties-layout-appearance',
  '.properties-actions', '.cam-preset-actions', '.cam-preset-editor form', '.disclosure-section', '.disclosure-section__body',
].join(',')
const heading = '.properties-layout-title, .properties-section-title, .disclosure-section__header, h4'
const important = [
  '[role="alert"]', '[aria-invalid="true"]', '.properties-warning', '.cam-field-message',
  '.cam-operation-status', '.cam-operation-uncut', '.cam-operation-warnings',
  '.properties-layout-actions [role="status"]', '.layer-actions .btn-primary', '.cam-preset-actions [type="submit"]',
].join(',')

function labelText(row: Element) {
  // Do not match user input, the current select value or an open listbox.
  const fragments = [row.getAttribute('aria-label')]
  if (row.matches('.properties-field, .properties-check, label')) {
    fragments.push(row.querySelector('span')?.textContent ?? '')
    for (const child of row.childNodes) {
      if (child.nodeType === 3) fragments.push(child.textContent)
    }
  } else if (row.matches('button, .properties-constraint-row')) {
    fragments.push(row.textContent)
  } else {
    // Composite controls (Z ranges, layer editors and source pickers) stay
    // together. They can be located by either their fields or actions.
    // Marked guidance is searchable too, but not hints in general: they can
    // hold calculated sizes and project values.
    for (const label of row.querySelectorAll('label, .properties-field, .z-range-slider__label, [data-filter-label]')) {
      if (label.closest('.ui-select')) continue
      fragments.push(label.matches('label, .properties-field') ? label.querySelector('span')?.textContent ?? '' : label.textContent)
    }
  }
  for (const action of row.querySelectorAll('button:not(.ui-select__trigger)')) {
    if (!action.closest('.ui-select')) fragments.push(action.getAttribute('aria-label'), action.textContent)
  }
  return fragments.join(' ').trim()
}

export function clearPropertyResults(panel: Element) {
  for (const row of panel.querySelectorAll('[data-filter-hidden]')) row.removeAttribute('data-filter-hidden')
}

/** Filter whole rows, never the inputs, suffixes, help or actions within a row.
 * Pinned warnings and draft actions don't inflate the number of search hits. */
export function filterPropertyRows(panel: Element, query: string) {
  let count = 0
  function visit(group: Element, parentMatch: boolean): boolean {
    const rows = Array.from(group.children)
    const title = rows.find(row => row.matches(heading))
    const titleText = title?.querySelector('.disclosure-section__title') ?? title
    const showGroup = parentMatch || (!!titleText && matchesFilter(titleText.textContent ?? '', query))
    let visible = showGroup
    let previous = showGroup
    const before = count
    for (const row of rows) {
      if (row === title) {
        row.removeAttribute('data-filter-hidden')
        continue
      }
      let show: boolean
      if (row.matches('.cam-operation-status, .cam-operation-uncut, .cam-operation-warnings, .properties-warning')) {
        show = true
      } else if (row.matches(containers)) {
        show = visit(row, showGroup)
        previous = show
      } else if (row.matches('.properties-hint, .properties-machine-status, .properties-note, .cam-field-note')) {
        show = previous || row.matches(important) || group === panel
      } else {
        const text = labelText(row)
        const matched = !!text && (showGroup || matchesFilter(text, query))
        if (matched) count++
        show = showGroup || matched || row.matches(important) || !!row.querySelector(important)
        previous = show
      }
      row.toggleAttribute('data-filter-hidden', !show)
      visible ||= show
    }
    if (title && showGroup && before === count) count++
    return visible
  }
  visit(panel, false)
  return count
}
