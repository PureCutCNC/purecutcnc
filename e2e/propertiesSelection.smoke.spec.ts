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
 * Several selected features, folders and the tree roots use the shared
 * Properties layout (#1520): what is selected and its group first, the shared
 * settings in the second column, and Delete apart. Folders and roots stay
 * compact. One selected feature is covered in `propertiesFeature`.
 */

import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'
import { camQuickOperationProjectJson } from './camOperations.helpers'
import { getProject, seedProject } from './helpers'
import { readPropertyGroups } from './propertiesGroups.helpers'

const line = (x: number, y: number) => ({ type: 'line', to: { x, y } })
const square = { start: { x: 0, y: 0 }, segments: [line(10, 0), line(10, 10), line(0, 10), line(0, 0)], closed: true }
const open = { start: { x: 0, y: 0 }, segments: [line(10, 0), line(10, 10)], closed: false }

type Row = Record<string, unknown>
const rows: { id: string; definition?: Row; row?: Row }[] = [
  { id: 'pocket-a', row: { folderId: 'loose' } },
  { id: 'pocket-b', row: { z_top: 1.5 } },
  { id: 'open-a', definition: { profile: open, kind: 'composite', operation: 'line' } },
  { id: 'open-b', definition: { profile: open, kind: 'composite', operation: 'line' } },
  { id: 'mask-a', definition: { operation: 'region' } },
  { id: 'mask-b', definition: { operation: 'region', regionMaskMode: 'exclude' } },
  { id: 'member-a', row: { folderId: 'bolted' } },
  { id: 'member-b', row: { folderId: 'bolted' } },
  { id: 'under-a', row: { authoringFace: 'bottom' } },
  { id: 'under-b', row: { authoringFace: 'bottom' } },
]

async function seedSelections(page: Page) {
  const project = JSON.parse(camQuickOperationProjectJson)
  rows.forEach(({ id, definition, row }, i) => {
    project.featureDefinitions[`def-${id}`] = { id: `def-${id}`, kind: 'polygon', profile: square,
      dimensions: [], text: null, stl: null, operation: 'subtract', ...definition }
    project.features.push({ id, name: id, definitionId: `def-${id}`, transform: { a: 1, b: 0, c: 0, d: 1, e: 5 + i * 15, f: 5 },
      constraints: [], folderId: null, z_top: 2, z_bottom: 1, visible: true, locked: false, ...row })
  })
  project.featureFolders = [
    { id: 'loose', name: 'Loose', collapsed: false },
    { id: 'bolted', name: 'Bolted', collapsed: false, grouped: true },
  ]
  await seedProject(page, JSON.stringify(project))
}

type Selection = { features: string[] } | { group: string } | { folder: string } | { root: 'features' | 'clamps' | 'tabs' }

const select = (page: Page, selection: Selection) => page.evaluate(async selection => {
  const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
  const store = useProjectStore.getState()
  if ('features' in selection) store.selectFeatures(selection.features)
  else if ('group' in selection) store.selectFolderFeatures(selection.group)
  else if ('folder' in selection) store.selectFeatureFolder(selection.folder)
  else if (selection.root === 'features') store.selectFeaturesRoot()
  else if (selection.root === 'clamps') store.selectClampsRoot()
  else store.selectTabsRoot()
}, selection)

// The test seam serializes the project, which stamps a fresh modified date.
async function projectData(page: Page) {
  const project = await getProject(page)
  return { ...project, meta: { ...(project.meta as object), modified: null } }
}

const cases: { name: string; selection: Selection; grouped?: boolean; bottom?: boolean; shows: string[] }[] = [
  { name: 'mixed folders and depths', selection: { features: ['pocket-a', 'pocket-b'] }, shows: ['Mixed folders', 'Subtract', 'Z top'] },
  { name: 'mixed operations', selection: { features: ['pocket-b', 'mask-a'] }, shows: ['Mixed operations'] },
  { name: 'open profiles', selection: { features: ['open-a', 'open-b'] }, shows: ['Open profiles', 'Z top'] },
  { name: 'mixed masks', selection: { features: ['mask-a', 'mask-b'] }, shows: ['Mask mode', 'Mixed modes', 'Z range'] },
  { name: 'with a model', selection: { features: ['pocket-a', 'f-imported-model'] }, shows: ['Contains model features'] },
  { name: 'a whole group', selection: { group: 'bolted' }, grouped: true, shows: ['Ungroup', 'Delete group'] },
  { name: 'Bottom features', selection: { features: ['under-a', 'under-b'] }, bottom: true, shows: ['Subtract'] },
]

test('several features keep the selection beside its shared settings, docked, expanded and narrow (#1520)', async ({ app, ui }) => {
  test.setTimeout(90_000)
  const { page } = app
  await seedSelections(page)
  const panel = page.getByTestId('multi-feature-properties')
  const dialog = ui.properties.expandedDialog(page)
  const before = await projectData(page)
  for (const { name, selection, grouped, bottom, shows } of cases) {
    await test.step(name, async () => {
      if (bottom) await ui.face.switchTo(page, 'Bottom')
      await select(page, selection)
      await expect(panel).toBeVisible()
      const columns = grouped ? ['left', 'left', 'right'] : ['left', 'right']
      const stacked = async () => {
        const groups = await readPropertyGroups(panel)
        return groups.length === columns.length && groups.every(group => group.column === 'left' && group.whole)
      }
      await expect.poll(stacked).toBe(true)
      await expect(panel.locator('.properties-layout-group input').first()).toHaveValue('2 Features')
      for (const text of shows) await expect(panel.getByText(text, { exact: true }).first()).toBeVisible()

      await ui.properties.expandButton(page).click()
      await expect(dialog).toBeVisible()
      const expanded = await readPropertyGroups(panel)
      expect(expanded.map(group => group.column)).toEqual(columns)
      expect(expanded.every(group => group.whole)).toBe(true)
      // Deleting the features sits below both columns, apart from Delete group.
      const remove = panel.getByRole('button', { name: 'Delete selected', exact: true })
      expect(await remove.evaluate(el => el.getBoundingClientRect().top
        >= el.closest('.properties-layout')!.querySelector('.properties-layout-flow')!.getBoundingClientRect().bottom - 1)).toBe(true)

      await page.setViewportSize({ width: 620, height: 820 })
      await expect.poll(stacked).toBe(true)
      await page.setViewportSize({ width: 1440, height: 900 })
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    })
  }
  expect(await projectData(page)).toEqual(before)
})

test('folders and tree roots stay compact when expanded (#1520)', async ({ app, ui }) => {
  const { page } = app
  await seedSelections(page)
  const dialog = ui.properties.expandedDialog(page)
  const before = await projectData(page)
  const compact: { selection: Selection; panel: string; action: string }[] = [
    { selection: { folder: 'loose' }, panel: 'folder-properties', action: 'Delete folder' },
    { selection: { root: 'features' }, panel: 'features-root-properties', action: 'Add folder' },
    { selection: { root: 'clamps' }, panel: 'clamps-root-properties', action: 'Add clamp' },
    { selection: { root: 'tabs' }, panel: 'tabs-root-properties', action: 'Add tab' },
  ]
  for (const { selection, panel: id, action } of compact) {
    await test.step(id, async () => {
      await select(page, selection)
      const panel = page.getByTestId(id)
      await expect(panel).toBeVisible()
      await ui.properties.expandButton(page).click()
      await expect(dialog).toBeVisible()
      expect((await readPropertyGroups(panel)).map(({ column, whole }) => ({ column, whole }))).toEqual([{ column: 'left', whole: true }])
      expect((await dialog.boundingBox())!.width).toBeLessThanOrEqual(480)
      await expect(panel.getByRole('button', { name: action, exact: true })).toBeEnabled()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    })
  }
  expect(await projectData(page)).toEqual(before)
})

for (const { label, selection, draft, final } of [
  { label: 'group name', selection: { group: 'bolted' }, draft: 'Bra', final: 'Bracket' },
  { label: 'shared Z top', selection: { features: ['pocket-a', 'pocket-b'] }, draft: '1.', final: '1.8' },
]) {
  test(`an unfinished ${label} survives the layout change and commits once (#1520)`, async ({ app, ui }) => {
    const { page } = app
    await seedSelections(page)
    await select(page, selection)
    const before = await projectData(page)
    const panel = page.getByTestId('multi-feature-properties')
    const input = label === 'group name' ? panel.locator('.properties-field').filter({ hasText: 'Name' }).locator('input')
      : panel.locator('.z-range-slider input[inputmode="decimal"]').first()
    await input.fill(draft)
    await ui.properties.expandButton(page).click()
    const dialog = ui.properties.expandedDialog(page)
    await expect(dialog).toBeVisible()
    await page.setViewportSize({ width: 620, height: 820 })
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(draft)
    await page.setViewportSize({ width: 1440, height: 900 })
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(draft)
    expect(await projectData(page)).toEqual(before)
    await input.fill(final)
    await input.press('Enter')
    await expect.poll(async () => projectData(page)).not.toEqual(before)
    await page.locator('.tree-row--feature[data-feature-id="pocket-b"]').focus()
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(async () => projectData(page)).toEqual(before)
  })
}

test.describe('translated tablet selections', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 },
    preferences: { 'purecutcnc.i18n.locale': 'de', 'purecutcnc.appearance.theme': 'light' } })

  test('long German labels fit a group and a mixed selection (#1520)', async ({ app, ui }) => {
    const { page } = app
    await seedSelections(page)
    await page.getByRole('button', { name: 'Projektbereich öffnen' }).tap()
    for (const selection of [{ group: 'bolted' }, { features: ['mask-a', 'mask-b'] }, { features: ['pocket-a', 'f-imported-model'] }]) {
      await select(page, selection)
      await page.getByRole('button', { name: 'Eigenschaftenbereich ausklappen' }).tap()
      const dialog = ui.properties.expandedDialog(page)
      await expect(dialog).toBeVisible()
      expect((await readPropertyGroups(page.getByTestId('multi-feature-properties'))).every(group => group.whole)).toBe(true)
      await dialog.locator('.dialog-close').tap()
    }
  })
})
