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
 * Tabs, clamps, chucks and tailstocks use the shared Properties layout (#1521).
 * A bulk selection keeps size beside the Z range, a chuck keeps its size, capacity,
 * jaws and warning together, and the shorter single editors stay compact.
 * What each field writes is covered in `bulkProperties` and `roundStock`.
 */

import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'
import { camQuickOperationProjectJson } from './camOperations.helpers'
import { createNewProject, getProject, seedProject } from './helpers'
import { readPropertyGroups } from './propertiesGroups.helpers'

async function seedHolding(page: Page) {
  const project = JSON.parse(camQuickOperationProjectJson)
  project.tabs = [
    { id: 'tab-a', name: 'Tab A', x: 20, y: 20, w: 8, h: 6, z_top: 1, z_bottom: 0, visible: true },
    { id: 'tab-b', name: 'Tab B', x: 60, y: 20, w: 10, h: 6, z_top: 1.5, z_bottom: 0, visible: false, shape: 'smooth' },
  ]
  project.clamps = [
    { id: 'clamp-a', name: 'Clamp A', type: 'step_clamp', x: 20, y: 60, w: 12, h: 12, height: 5, visible: true },
    { id: 'clamp-b', name: 'Clamp B', type: 'step_clamp', x: 60, y: 60, w: 14, h: 12, height: 8, visible: true },
  ]
  await seedProject(page, JSON.stringify(project))
}

const select = (page: Page, kind: 'tabs' | 'clamps', ids: string[]) => page.evaluate(async ([kind, ids]) => {
  const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
  const store = useProjectStore.getState()
  if (kind === 'tabs') { if (ids.length > 1) store.selectTabs(ids); else store.selectTab(ids[0]) }
  else if (ids.length > 1) store.selectClamps(ids)
  else store.selectClamp(ids[0])
}, [kind, ids] as const)

// The test seam serializes the project, which stamps a fresh modified date.
async function projectData(page: Page) {
  const project = await getProject(page)
  return { ...project, meta: { ...(project.meta as object), modified: null } }
}

test('tabs and clamps keep whole groups docked, expanded and narrow (#1521)', async ({ app, ui }) => {
  const { page } = app
  await seedHolding(page)
  const dialog = ui.properties.expandedDialog(page)
  const before = await projectData(page)
  for (const { panel: id, kind, ids, columns, action } of [
    { panel: 'bulk-tabs-properties', kind: 'tabs', ids: ['tab-a', 'tab-b'], columns: ['left', 'right'], action: 'Delete selected (2)' },
    { panel: 'bulk-clamps-properties', kind: 'clamps', ids: ['clamp-a', 'clamp-b'], columns: ['left', 'right'], action: 'Delete selected (2)' },
    { panel: 'tab-properties', kind: 'tabs', ids: ['tab-a'], columns: ['left'], action: 'Delete tab' },
    { panel: 'clamp-properties', kind: 'clamps', ids: ['clamp-a'], columns: ['left', 'left'], action: 'Delete clamp' },
  ] as const) {
    await test.step(id, async () => {
      await select(page, kind, [...ids])
      const panel = page.getByTestId(id)
      const stacked = async () => {
        const groups = await readPropertyGroups(panel)
        return groups.length === columns.length && groups.every(group => group.column === 'left' && group.whole)
      }
      await expect(panel).toBeVisible()
      await expect.poll(stacked).toBe(true)
      await ui.properties.expandButton(page).click()
      await expect(dialog).toBeVisible()
      const expanded = await readPropertyGroups(panel)
      expect(expanded.map(group => group.column)).toEqual(columns)
      expect(expanded.every(group => group.whole)).toBe(true)
      if (ids.length === 1) expect((await dialog.boundingBox())!.width).toBeLessThanOrEqual(480)
      // Delete sits below the groups and says how many items it removes.
      expect(await panel.getByRole('button', { name: action, exact: true }).evaluate(el => el.getBoundingClientRect().top
        >= el.closest('.properties-layout')!.querySelector('.properties-layout-flow')!.getBoundingClientRect().bottom - 1)).toBe(true)
      await page.setViewportSize({ width: 620, height: 820 })
      await expect.poll(stacked).toBe(true)
      await page.setViewportSize({ width: 1440, height: 900 })
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    })
  }
  expect(await projectData(page)).toEqual(before)
})

test('an unfinished bulk width survives the layout change and changes only the width (#1521)', async ({ app, ui }) => {
  const { page } = app
  await seedHolding(page)
  await select(page, 'tabs', ['tab-a', 'tab-b'])
  const before = await projectData(page)
  const input = page.getByTestId('bulk-tabs-properties').locator('.properties-field').filter({ hasText: 'Width' }).locator('input')
  await expect(input).toHaveAttribute('placeholder', 'Mixed values')
  await input.fill('9.')
  await ui.properties.expandButton(page).click()
  const dialog = ui.properties.expandedDialog(page)
  await expect(dialog).toBeVisible()
  await page.setViewportSize({ width: 620, height: 820 })
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('9.')
  await page.setViewportSize({ width: 1440, height: 900 })
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('9.')
  expect(await projectData(page)).toEqual(before)
  await input.fill('9.5')
  await input.press('Enter')
  // A resized tab stays centred, so x moves by half the change.
  const tabs = (before as unknown as { tabs: { x: number; w: number }[] }).tabs
  await expect.poll(async () => projectData(page)).toEqual({ ...before, tabs: tabs.map(tab => ({ ...tab, w: 9.5, x: tab.x + (tab.w - 9.5) / 2 })) })
})

test('a chuck keeps its size, capacity, jaws and warning in one column (#1521)', async ({ app, ui }) => {
  const { page } = app
  await createNewProject(page, ui, { type: 'Rotary' })
  await ui.tree.clampRows(page).filter({ hasText: 'Chuck' }).click()
  const panel = page.getByTestId('clamp-properties')
  const dialog = ui.properties.expandedDialog(page)
  const chuck = panel.locator('.properties-layout-group').nth(1)
  // A capacity below the bar's diameter raises the out-of-range warning.
  await chuck.locator('input').nth(1).fill('5')
  await chuck.locator('input').nth(1).press('Enter')
  await expect(chuck.getByRole('alert')).toBeVisible()
  await ui.properties.expandButton(page).click()
  await expect(dialog).toBeVisible()
  await expect.poll(async () => (await readPropertyGroups(panel)).map(({ column, whole }) => ({ column, whole })))
    .toEqual([{ column: 'left', whole: true }, { column: 'right', whole: true }])
  await expect(chuck.getByTestId('chuck-size')).toBeVisible()
  await expect(chuck.getByTestId('chuck-jaws')).toBeVisible()
  await expect(chuck.getByRole('alert')).toBeVisible()

  // A tailstock has one field of its own, so the open dialog turns compact.
  await ui.properties.clampType(page).locator('.ui-select__trigger').click()
  await ui.properties.clampTypeOption(page, 'Tailstock').click()
  await expect(ui.properties.clampDiameter(page)).toBeVisible()
  await expect.poll(async () => (await dialog.boundingBox())!.width).toBeLessThanOrEqual(480)
  expect((await readPropertyGroups(panel)).map(group => group.column)).toEqual(['left', 'left'])
})

test.describe('translated tablet workholding', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 },
    preferences: { 'purecutcnc.i18n.locale': 'de', 'purecutcnc.appearance.theme': 'light' } })

  test('long German labels fit tabs and clamps (#1521)', async ({ app, ui }) => {
    const { page } = app
    await seedHolding(page)
    await page.getByRole('button', { name: 'Projektbereich öffnen' }).tap()
    for (const [kind, ids] of [['tabs', ['tab-a', 'tab-b']], ['clamps', ['clamp-a', 'clamp-b']], ['tabs', ['tab-a']], ['clamps', ['clamp-a']]] as const) {
      await select(page, kind, [...ids])
      await page.getByRole('button', { name: 'Eigenschaftenbereich ausklappen' }).tap()
      const dialog = ui.properties.expandedDialog(page)
      await expect(dialog).toBeVisible()
      expect((await readPropertyGroups(dialog.locator('.properties-layout'))).every(group => group.whole)).toBe(true)
      await dialog.locator('.dialog-close').tap()
    }
  })
})
