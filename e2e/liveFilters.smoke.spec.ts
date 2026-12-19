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
import { defaultTool, type Project } from '../src/types/project'
import { seedCamQuickOperationProjectWithLowTab } from './camOperations.helpers'
import { buildLinkedProjectJson } from './featureReferences.helpers'
import { test, expect } from './fixtures'
import { clickMenuItem, createNewProject, getProject, openRowContextMenu, rowByName, seedProject } from './helpers'
import { seedMachineProject } from './machineLibrary.helpers'

// Keep the original object in the browser. Serialized projects stamp a new modified date.
async function trackEdits(page: Page) {
  return page.evaluateHandle(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const before = useProjectStore.getState()
    return () => {
      const { project, history } = useProjectStore.getState()
      return { same: project === before.project, edits: history.past.length - before.history.past.length }
    }
  })
}

function treeProject(longSection?: 'features' | 'regions') {
  const source: Project = JSON.parse(buildLinkedProjectJson())
  const [bolt, rib, inside, outside] = source.features
  source.featureFolders = [
    { id: 'holes', name: 'Holes', collapsed: true },
    { id: 'masks', name: 'Masks', collapsed: true, section: 'regions' },
  ]
  bolt.folderId = 'holes'
  bolt.name = 'Bolt hole'
  const copy = { ...bolt, id: 'copy', visible: false, locked: true }
  source.features.push(copy)
  rib.name = 'Support rib'
  inside.folderId = 'masks'
  inside.name = 'Inner mask'
  outside.name = 'Outer mask'
  source.featureDefinitions[inside.definitionId].operation = 'region'
  source.featureDefinitions[outside.definitionId].operation = 'region'
  source.featureTree = [
    { type: 'folder', folderId: 'holes' }, { type: 'feature', featureId: rib.id },
    { type: 'folder', folderId: 'masks' }, { type: 'feature', featureId: outside.id },
  ]
  if (longSection) {
    // Restoring the pre-search scroll position would leave the result offscreen.
    const sibling = longSection === 'features' ? rib : outside
    for (let i = 0; i < 24; i++) {
      const id = `sibling-${i}`
      source.features.push({ ...sibling, id, name: `Sibling ${i}`, visible: false })
      source.featureTree.unshift({ type: 'feature', featureId: id })
    }
  }
  return JSON.stringify(source)
}

test('Features and Regions reveal collapsed matches independently and restore folds without selection (#1439)', async ({ app, ui }) => {
  const { page } = app
  await seedProject(page, treeProject())
  await ui.tree.projectRow(page).click()
  const state = await trackEdits(page)
  const features = ui.liveFilter(page, 'features')
  const regions = ui.liveFilter(page, 'regions')
  const bolts = ui.tree.rowByName(page, 'Bolt hole')
  const rib = ui.tree.rowByName(page, 'Support rib')
  const inner = ui.tree.rowByName(page, 'Inner mask')
  const outer = ui.tree.rowByName(page, 'Outer mask')
  await expect(bolts).toHaveCount(0)
  await expect(inner).toBeHidden()
  await expect(features.toggle).toHaveAccessibleName('Filter features')
  await features.toggle.press('Enter')
  await expect(features.input).toBeFocused()
  await features.input.fill(' hoLE   BoLt ')
  await expect(ui.tree.folderRowByName(page, 'Holes')).toBeVisible()
  await expect(ui.badge.linkedInRow(bolts)).toHaveCount(2)
  await expect(features.status).toHaveText('2 matches')
  await expect(bolts.first()).toHaveJSProperty('draggable', false)
  await expect(rib).toBeHidden()
  await expect(outer).toBeVisible()
  await regions.toggle.click()
  await regions.input.fill('innerx')
  await expect(regions.status).toHaveText('No matching regions')
  await regions.input.press('Backspace')
  await expect(inner).toBeVisible()
  await expect(outer).toBeHidden()
  await expect(ui.tree.projectRow(page)).toHaveClass(/tree-row--selected/)
  await features.clear.click()
  await expect(features.input).toBeFocused()
  await expect(features.input).toHaveValue('')
  await features.toggle.click()
  await expect(features.input).toBeHidden()
  await expect(rib).toBeVisible()
  await expect(bolts).toHaveCount(0)
  await regions.toggle.click()
  await expect(inner).toBeHidden()
  await expect(outer).toBeVisible()
  expect(await state.evaluate(read => read())).toEqual({ same: true, edits: 0 })
  await state.dispose()
})

for (const scope of ['features', 'regions'] as const) {
  test(`selecting a filtered result in ${scope} keeps its folder open and row in view (#1439)`, async ({ app, ui }) => {
    const { page } = app
    await seedProject(page, treeProject(scope))
    await ui.tree.projectRow(page).click()
    const state = await trackEdits(page)
    const filter = ui.liveFilter(page, scope)
    const other = ui.liveFilter(page, scope === 'features' ? 'regions' : 'features')
    const name = scope === 'features' ? 'Bolt hole' : 'Inner mask'
    const otherName = scope === 'features' ? 'Inner mask' : 'Bolt hole'
    const result = ui.tree.rowByName(page, name).first()
    const untouched = ui.tree.rowByName(page, otherName).first()
    await expect(result).toBeHidden()
    await other.toggle.click()
    await other.input.fill(otherName)
    await filter.toggle.click()
    await filter.input.fill(name)
    await result.click()
    await expect(result).toHaveClass(/tree-row--selected/)
    await expect(filter.input).toHaveValue(name)
    if (scope === 'features') {
      // The selection survives even a subsequent query that hides it.
      await filter.input.fill('missing')
      await expect(filter.status).toHaveText('No matching features')
      await expect(untouched).toBeVisible()
      await filter.clear.click()
      await expect(result).toHaveClass(/tree-row--selected/)
      await expect(result).toBeInViewport()
    }
    await filter.toggle.click()
    await expect(filter.input).toBeHidden()
    await expect(result).toHaveClass(/tree-row--selected/)
    await expect(result).toBeInViewport()
    await expect(other.input).toHaveValue(otherName)
    await other.toggle.click()
    await expect(untouched).toBeHidden()
    await expect(result).toHaveClass(/tree-row--selected/)
    expect(await state.evaluate(read => read().edits)).toBe(0)
    await state.dispose()
  })
}

test('tree filters reset on replacement and Hide all still covers nonmatches (#1439)', async ({ app, ui }) => {
  const { page } = app
  await seedProject(page, treeProject())
  const features = ui.liveFilter(page, 'features')
  const regions = ui.liveFilter(page, 'regions')
  await features.toggle.click()
  await features.input.fill('rib')
  await features.toggle.click()
  await features.toggle.click()
  await expect(features.input).toHaveValue('')
  await features.input.fill('bolt')
  await regions.toggle.click()
  await regions.input.fill('inner')
  await page.getByRole('button', { name: 'Hide all features', exact: true }).click()
  const project = await getProject(page) as unknown as Project
  expect(project.features.find(f => f.name === 'Support rib')?.visible).toBe(false)
  expect(project.features.find(f => f.name === 'Outer mask')?.visible).toBe(true)
  await seedProject(page, buildLinkedProjectJson())
  await expect(ui.tree.rowByName(page, 'Linked A')).toBeVisible()
  await expect(features.toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(regions.toggle).toHaveAttribute('aria-expanded', 'false')
})

test('Project filters fields, groups and applicable settings across dialog changes (#1439)', async ({ app, ui }) => {
  const { page } = app
  await createNewProject(page, ui, { type: 'Plasma', template: 'Blank imperial' })
  await ui.tree.projectRow(page).click()
  const dock = ui.liveFilter(page, 'left')
  const expanded = ui.liveFilter(page, 'expanded')
  await expect(dock.toggle).toHaveAccessibleName('Filter properties')
  await dock.toggle.press('Space')
  await expect(dock.input).toBeFocused()
  await dock.input.fill('clamp')
  const clearances = ui.properties.projectGroup(page, 'clearances')
  await expect(clearances.getByRole('textbox')).toHaveCount(2)
  await expect(clearances.getByRole('textbox', { name: 'Clamp clear XY' })).toBeVisible()
  await expect(clearances.getByRole('textbox', { name: 'Clamp clear Z' })).toBeVisible()
  await expect(ui.properties.projectSafeZ(page)).toBeHidden()
  await expect(ui.properties.projectGroup(page, 'identity')).toBeHidden()
  await ui.properties.expandButton(page).click()
  await expect(expanded.input).toHaveValue('clamp')
  await expanded.input.fill('machine')
  await ui.properties.machineTrigger(page).click()
  await ui.properties.machineOption(page, 'GRBL 1.1').click()
  await expect(ui.properties.machineStatus(page)).toBeVisible()
  await expect(ui.properties.machineTypeMismatch(page)).toBeVisible()
  await expect(ui.properties.manageMachines(page)).toBeVisible()
  await expect(clearances).toBeHidden()
  await page.setViewportSize({ width: 620, height: 820 })
  await expect(expanded.input).toHaveValue('machine')
  await expanded.input.fill('model above stock')
  await expect(expanded.status).toHaveText('No matching properties')
  await expect(ui.properties.modelAboveStock(page)).toBeHidden()
  await expanded.input.press('Escape')
  await expect(expanded.input).toHaveValue('')
  await expanded.input.press('Escape')
  await expect(expanded.toggle).toBeFocused()
  await expanded.toggle.click()
  await expanded.input.fill('clamp')
  await ui.properties.expandedDialog(page).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dock.input).toHaveValue('clamp')
  await page.setViewportSize({ width: 1440, height: 900 })
  await ui.tree.stockRow(page).click()
  await expect(dock.toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('textbox', { name: 'Width', exact: true })).toBeVisible()
})

test.describe('tablet Properties filter', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 } })

  test('hiding Safe Z preserves a draft and caret, editing the result commits once (#1439)', async ({ app, ui }) => {
    const { page } = app
    await seedMachineProject(page)
    await ui.tree.openProjectPanelButton(page).tap()
    await ui.tree.projectRow(page).tap()
    const filter = ui.liveFilter(page, 'left')
    const safeZ = ui.properties.projectSafeZ(page)
    const initial = await safeZ.inputValue()
    const state = await trackEdits(page)
    await safeZ.tap()
    await safeZ.fill('12.')
    await safeZ.press('ArrowLeft')
    await filter.toggle.tap()
    await expect(filter.input).toBeFocused()
    await filter.input.fill('clamp')
    await expect(safeZ).toBeHidden()
    await filter.toggle.tap()
    await expect(safeZ).toHaveValue('12.')
    expect(await safeZ.evaluate(el => (el as HTMLInputElement).selectionStart)).toBe(2)
    expect(await state.evaluate(read => read())).toEqual({ same: true, edits: 0 })
    await filter.toggle.tap()
    await filter.input.fill('safe')
    await safeZ.fill('12.5')
    await safeZ.press('Enter')
    expect(await state.evaluate(read => read())).toEqual({ same: false, edits: 1 })
    expect((await getProject(page)).meta).toMatchObject({ maxTravelZ: 12.5 })
    await state.dispose()
    await page.evaluate(async () => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      useProjectStore.getState().undo()
    })
    await expect(safeZ).toHaveValue(initial)
  })
})

test('Pocket temporarily reveals folded stepover and keeps warnings for zero matches (#1439)', async ({ app, ui }) => {
  const { page } = app
  await seedCamQuickOperationProjectWithLowTab(page)
  const project = await getProject(page)
  await seedProject(page, JSON.stringify({ ...project, tools: [defaultTool('inch')] }))
  const menu = await openRowContextMenu(page, rowByName(page, 'Carve Target'))
  await ui.contextMenu.item(menu, 'Create operation').hover()
  await clickMenuItem(ui.contextMenu.submenu(page), 'Create pocket')
  const strategy = ui.cam.operationGroup(page, 'Strategy')
  const warning = ui.cam.operationGroup(page, 'Toolpath warnings')
  const stepover = ui.cam.operationField(page, 'Stepover ratio')
  await expect(warning).toBeVisible()
  await expect(strategy).toHaveAttribute('aria-expanded', 'false')
  const filter = ui.liveFilter(page, 'cam')
  await filter.toggle.click()
  await filter.input.fill('stepover')
  await expect(stepover).toBeVisible()
  await expect(ui.cam.operationField(page, 'Stepdown')).toBeHidden()
  await filter.input.fill('no such parameter')
  await expect(filter.status).toHaveText('No matching properties')
  await expect(warning).toBeVisible()
  await filter.input.press('Escape')
  await expect(strategy).toHaveAttribute('aria-expanded', 'false')
  await expect(stepover).toBeHidden()
})

test('Tool and Project filters are independent (#1439)', async ({ app, ui }) => {
  const { page } = app
  const source: Project = JSON.parse(buildLinkedProjectJson())
  source.tools = [defaultTool('inch')]
  await seedProject(page, JSON.stringify(source))
  await page.getByRole('tab', { name: 'Tools' }).click()
  await ui.tree.rowByName(page, source.tools[0].name).click()
  await ui.tree.projectRow(page).click()
  const left = ui.liveFilter(page, 'left')
  const right = ui.liveFilter(page, 'cam')
  await left.toggle.click()
  await left.input.fill('safe')
  await right.toggle.click()
  await right.input.fill('diameter')
  await expect(page.getByRole('textbox', { name: 'Diameter', exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Name', exact: true })).toBeHidden()
  await expect(left.input).toHaveValue('safe')
  await expect(ui.properties.projectSafeZ(page)).toBeVisible()
})
