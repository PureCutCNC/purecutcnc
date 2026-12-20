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

import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { getProject } from './helpers'
import * as selectors from './selectors'

// Exercise the production stylesheet with deliberately uneven
// content. This exercises the browser's column balancer without app test seams.
test('whole groups balance unless a visible group requests a break (#1435)', async ({ page }) => {
  async function layout(width: number, expanded: boolean, marker?: number, omit?: number) {
    const groups = [65, 65, 65, 65, 460].map((height, index) => index === omit ? '' :
      `<div class="properties-layout-group" ${index === marker ? 'data-start-column' : ''}>
        <h3>Heading ${index}</h3><div style="height:${height}px">Field and validation</div>
      </div>`)
    await page.setContent(`<div class="properties-panel properties-layout" style="width:${width}px"
      data-expanded="${expanded}"><p>Warning</p><div class="properties-layout-flow">${groups.join('')}</div></div>`)
    await page.addStyleTag({ path: 'src/styles/properties.css' })
    return page.locator('.properties-layout').evaluate(root => {
      const groups = [...root.querySelectorAll('.properties-layout-group')]
      const left = groups[0].getBoundingClientRect().left
      const right = root.getBoundingClientRect().right
      return groups.map(group => {
        const box = group.getBoundingClientRect()
        if (group.getClientRects().length !== 1 || box.right > right + 1) return 'split or clipped'
        return box.left === left ? 'left' : 'right'
      })
    })
  }
  const stack = Array(5).fill('left')
  expect(await layout(880, false, 2)).toEqual(stack)
  expect(await layout(420, true, 2)).toEqual(stack)
  expect(await layout(880, true, 2)).toEqual(['left', 'left', 'right', 'right', 'right'])
  expect(await layout(880, true)).toEqual(['left', 'left', 'left', 'left', 'right'])
  expect(await layout(880, true, 2, 2)).toEqual(['left', 'left', 'left', 'right'])
  expect(await layout(880, true, 0)).toEqual(['left', 'left', 'left', 'left', 'right'])
})

async function checkStockDraft(page: Page, action: 'click' | 'tap') {
  if (action === 'tap') await selectors.tree.openProjectPanelButton(page).tap()
  await selectors.tree.stockRow(page)[action]()
  // Inspect object identity directly. Serialized project snapshots stamp a fresh modified date.
  const initial = await page.evaluateHandle(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { project, history } = useProjectStore.getState()
    return { project, edits: history.past.length }
  })
  const unchanged = () => initial.evaluate(async before => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { project, history } = useProjectStore.getState()
    return project === before.project && history.past.length === before.edits
  })
  const stock = page.getByTestId('stock-properties')
  const width = stock.getByRole('textbox', { name: 'Width', exact: true })
  await width[action]()
  await width.fill('123.')
  await width.press('ArrowLeft')
  const checkDraft = async () => {
    await expect(stock).toHaveCount(1)
    await expect(width).toBeFocused()
    await expect(width).toHaveValue('123.')
    expect(await width.evaluate(el => (el as HTMLInputElement).selectionStart)).toBe(3)
    expect(await unchanged()).toBe(true)
  }
  await selectors.properties.expandButton(page)[action]()
  const dialog = selectors.properties.expandedDialog(page)
  await expect(dialog).toBeVisible()
  await checkDraft()
  await dialog.getByRole('button', { name: 'Close', exact: true })[action]()
  await expect(dialog).toHaveCount(0)
  await checkDraft()
  await width.press('Escape')
  expect(await unchanged()).toBe(true)
  await initial.dispose()
}

test('a half-typed Stock width follows its editor, with no project write (#1435)', async ({ app }) => {
  await checkStockDraft(app.page, 'click')
})

test('Stock keeps layer drafts and decisions together through filtering and resizing (#1451)', async ({ app, ui }) => {
  const { page } = app
  await ui.tree.stockRow(page).click()
  const layers = page.getByRole('region', { name: 'Layers', exact: true })
  const button = (name: string) => layers.getByRole('button', { name, exact: true })
  const dock = ui.liveFilter(page, 'left')
  const expanded = ui.liveFilter(page, 'expanded')
  const dialog = ui.properties.expandedDialog(page)
  const resize = (width: number) => page.setViewportSize({ width, height: 820 })
  await button('Split into layers').click()
  const upper = layers.getByLabel('Layer 2')
  const split = layers.getByLabel('Split Z 1')
  await upper.fill('Cap')
  const initial = await split.inputValue()
  await split.fill('0')
  await split.press('Enter')
  await expect(split).toHaveValue(initial)

  // Searching is navigation. A blur here would reject the unfinished value.
  await split.fill('0.')
  await dock.toggle.click()
  await dock.input.fill('unmatched')
  await expect(dock.status).toHaveText('No matching properties')
  await ui.properties.expandButton(page).click()
  await resize(620)
  await expect(expanded.input).toHaveValue('unmatched')
  await expect(upper).toHaveValue('Cap')
  await expect(split).toHaveValue('0.')
  await expect(button('Apply')).toBeVisible()
  await expect(button('Cancel')).toBeVisible()
  expect((await getProject(page)).bands).toBeUndefined()
  await expanded.toggle.click()
  await split.fill('0.25')
  await split.press('Enter')
  await button('Apply').click()
  const saved = (await getProject(page)).bands
  expect(saved).toMatchObject({ splits: [0.25], layers: [{}, { name: 'Cap' }] })

  await button('Edit layers').click()
  await button('Merge with next').click()
  await expect(button('Apply')).toBeDisabled()
  const confirm = layers.getByRole('checkbox', { name: /Combine these setups/ })
  await confirm.check()
  await expanded.toggle.click()
  await expanded.input.fill('unmatched')
  await resize(1440)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dock.status).toHaveText('No matching properties')
  await expect(layers.getByText('Cap → One blank')).toBeVisible()
  await expect(confirm).toBeChecked()
  await expect(button('Apply')).toBeEnabled()
  await button('Cancel').click()
  await dock.toggle.click()
  expect((await getProject(page)).bands).toEqual(saved)
  // Focus is on the filter button, which keeps keys to itself. Return to the
  // tree, then one Undo must undo the split: navigation added no edits.
  await ui.tree.stockRow(page).click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(async () => (await getProject(page)).bands).toBeUndefined()
})

test.describe('tablet Properties drafts', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 } })

  test('tapping Expand and Close preserves the Stock width, caret and undo history (#1435)', async ({ app }) => {
    await checkStockDraft(app.page, 'tap')
  })
})

test.describe('translated tablet Properties', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 },
    preferences: { 'purecutcnc.i18n.locale': 'de', 'purecutcnc.appearance.theme': 'light' } })

  test('expanded Stock escapes the drawer and fits long labels (#1435)', async ({ app, ui }) => {
    const { page } = app
    await page.getByRole('button', { name: 'Projektbereich öffnen' }).tap()
    await ui.tree.stockRow(page).tap()
    await page.getByRole('button', { name: 'Eigenschaftenbereich ausklappen' }).tap()
    const dialog = ui.properties.expandedDialog(page)
    await expect(dialog).toBeVisible()
    const start = dialog.getByTestId('shaped-start')
    await start.tap()
    await expect(dialog.getByTestId('shaped-apply')).toBeDisabled()
    expect(await dialog.evaluate(el => {
      const bounds = el.getBoundingClientRect()
      return bounds.left >= 0 && bounds.right <= innerWidth &&
        [...el.querySelectorAll('.dialog-body, .properties-layout-group, .feat-btn')].every(
          child => child.scrollWidth <= child.clientWidth + 1)
    })).toBe(true)
  })
})
