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
import { expect, test } from './fixtures'
import { createNewProject } from './helpers'
import { seedMachineProject } from './machineLibrary.helpers'
import { properties } from './selectors'

async function checkColumns(page: Page, columns: 1 | 2) {
  const group = (name: 'identity' | 'machine' | 'clearances') =>
    properties.projectGroup(page, name).evaluate(el => {
      const { left, top, bottom, right } = el.getBoundingClientRect()
      return { left, top, bottom, right }
    })
  await expect.poll(async () => {
    const [identity, machine, clearances] = await Promise.all([group('identity'), group('machine'), group('clearances')])
    if (machine.left !== identity.left || machine.top < identity.bottom) return 'machine separated'
    if (clearances.left === machine.left && clearances.top >= machine.bottom) return 1
    if (clearances.left > machine.right && clearances.top === identity.top) return 2
    return 'unexpected break'
  }).toBe(columns)
}

test('Project keeps machine feedback together and tabs into clearances (#1437)', async ({ app, ui }) => {
  const { page } = app
  await createNewProject(page, ui, { type: 'Plasma', template: 'Blank imperial' })
  await ui.tree.projectRow(page).click()
  await checkColumns(page, 1)
  await ui.properties.expandButton(page).click()
  await ui.properties.machineTrigger(page).click()
  await ui.properties.machineOption(page, 'GRBL 1.1').click()
  await checkColumns(page, 2)
  const machine = ui.properties.projectGroup(page, 'machine')
  await expect(machine).toContainText('GRBL 1.1')
  await expect(machine).toContainText('Built-in')
  await expect(machine.filter({ has: ui.properties.machineTypeMismatch(page) })).toBeVisible()
  await expect(ui.properties.modelAboveStock(page)).toHaveCount(0)
  const manage = ui.properties.manageMachines(page)
  await manage.click()
  await ui.machineManager.doneButton(page).click()
  await expect(ui.properties.expandedDialog(page)).toBeVisible()
  await manage.press('Tab')
  const safeZ = ui.properties.projectSafeZ(page)
  await expect(safeZ).toBeFocused()
  const initial = await safeZ.inputValue()
  await safeZ.fill('1.23')
  await page.setViewportSize({ width: 620, height: 820 })
  await checkColumns(page, 1)
  await expect(safeZ).toBeFocused()
  await expect(safeZ).toHaveValue('1.23')
  await safeZ.press('Escape')
  await expect(safeZ).toHaveValue(initial)
})

test.describe('Project on a tablet', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 } })

  test('moving a Safe Z draft keeps the caret and only Enter commits one edit (#1437)', async ({ app, ui }) => {
    const { page } = app
    await seedMachineProject(page)
    await ui.tree.openProjectPanelButton(page).tap()
    await ui.tree.projectRow(page).tap()
    const clearances = ui.properties.projectGroup(page, 'clearances')
    await expect(clearances.filter({ has: ui.properties.modelAboveStock(page) })).toBeVisible()
    const safeZ = ui.properties.projectSafeZ(page)
    // Compare the live project by identity. Serializing would stamp a fresh modified date.
    const state = await page.evaluateHandle(async () => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      const before = useProjectStore.getState()
      return () => {
        const { project, history } = useProjectStore.getState()
        return {
          same: project === before.project,
          edits: history.past.length - before.history.past.length,
          z: project.meta.maxTravelZ,
        }
      }
    })
    await safeZ.tap()
    await safeZ.fill('12.')
    await safeZ.press('ArrowLeft')
    const checkDraft = async () => {
      await expect(safeZ).toBeFocused()
      await expect(safeZ).toHaveValue('12.')
      expect(await safeZ.evaluate(el => (el as HTMLInputElement).selectionStart)).toBe(2)
      expect(await state.evaluate(read => read())).toMatchObject({ same: true, edits: 0 })
    }
    await ui.properties.expandButton(page).tap()
    const dialog = ui.properties.expandedDialog(page)
    await expect(dialog).toBeVisible()
    await checkDraft()
    await dialog.getByRole('button', { name: 'Close', exact: true }).tap()
    await expect(dialog).toHaveCount(0)
    await checkDraft()
    await safeZ.press('Enter')
    expect(await state.evaluate(read => read())).toEqual({ same: false, edits: 1, z: 12 })
    await state.dispose()
  })
})
