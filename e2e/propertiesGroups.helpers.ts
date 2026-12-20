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

import type { Locator } from '@playwright/test'

/** Each shared-layout group's heading, what it says while collapsed, and its
 * column. `whole` is false for a group that is split or clipped. Groups that
 * are not drawn are left out. */
export const readPropertyGroups = (panel: Locator) => panel.evaluate(root => {
  const groups = [...root.querySelectorAll('.properties-layout-group')].filter(group => group.getClientRects().length)
  const right = root.getBoundingClientRect().right
  const left = groups[0].getBoundingClientRect().left
  return groups.map(group => {
    const box = group.getBoundingClientRect()
    return {
      title: group.querySelector('.disclosure-section__title, .properties-layout-title')?.textContent ?? '',
      summary: group.querySelector('.disclosure-section__suffix')?.textContent ?? null,
      column: box.left - left < 1 ? 'left' : 'right',
      whole: group.getClientRects().length === 1 && box.right <= right + 1 && group.scrollWidth <= group.clientWidth + 1,
    }
  })
})
