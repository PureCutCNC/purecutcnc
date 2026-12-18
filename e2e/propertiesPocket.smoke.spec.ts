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

import { test, expect } from './fixtures'
import type { Locator, Page } from '@playwright/test'
import { defaultTool } from '../src/types/project'
import { seedCamQuickOperationProjectWithLowTab, seedCamQuickOperationProjectWithSmallCarveTarget } from './camOperations.helpers'
import { clickMenuItem, getProject, openRowContextMenu, rowByName, seedProject, selectFeatures } from './helpers'

// The test seam serializes the project, which stamps a fresh modified date.
async function projectData(page: Page) {
  const project = await getProject(page)
  return { ...project, meta: { ...(project.meta as object), modified: null } }
}

async function bounds(locator: Locator) {
  return locator.evaluate(el => {
    const { left, top, bottom, right } = el.getBoundingClientRect()
    return { left, top, bottom, right }
  })
}

test('Pocket keeps one draft, breaks after Tool and keeps warnings above both columns (#1435)', async ({ app, ui }) => {
  const { page } = app
  await seedCamQuickOperationProjectWithLowTab(page)
  const project = await getProject(page)
  const cutter = defaultTool('inch')
  cutter.presets = [{ name: 'Maple', stepdown: 0.125, feed: 24, plungeFeed: 10, rpm: 17000, stepover: 0.35 }]
  await seedProject(page, JSON.stringify({ ...project, tools: [cutter] }))
  const menu = await openRowContextMenu(page, rowByName(page, 'Carve Target'))
  await ui.contextMenu.item(menu, 'Create operation').hover()
  await clickMenuItem(ui.contextMenu.submenu(page), 'Create pocket')

  const group = (title: string) => ui.cam.operationGroup(page, title)
  const target = group('What it cuts')
  const tool = group('Tool')
  const preset = page.getByRole('combobox', { name: 'Preset', exact: true })
  const depth = group('Depth')
  const stepdown = ui.cam.operationField(page, 'Stepdown').locator('input')
  const warning = group('Toolpath warnings')
  const dialog = ui.properties.expandedDialog(page)
  await expect(warning).toBeVisible()
  await expect(preset).toBeVisible()
  await group('Speeds & feeds').click()
  await expect(group('Speeds & feeds')).toContainText('RPM')
  const before = await projectData(page)

  const stacked = async () => {
    const first = await bounds(tool)
    const next = await bounds(depth)
    return Math.abs(next.left - first.left) < 1 && next.top >= first.bottom
  }
  await expect.poll(stacked).toBe(true)
  // A valid but uncommitted edit would be written on blur. Expanding and
  // narrowing must neither commit it nor replace the active input.
  await stepdown.fill('0.177')
  await page.getByRole('button', { name: 'Expand operation properties' }).click()
  await expect(dialog).toBeVisible()
  await expect(stepdown).toHaveCount(1)
  await expect(stepdown).toBeFocused()
  await expect(group('Speeds & feeds')).toHaveAttribute('aria-expanded', 'false')
  await expect.poll(async () => (await bounds(depth)).left > (await bounds(tool)).right).toBe(true)
  const left = await bounds(tool)
  const right = await bounds(depth)
  const status = await bounds(warning)
  expect((await bounds(target)).left).toBeCloseTo(left.left, 0)
  expect((await bounds(preset)).right).toBeLessThanOrEqual(left.right + 1)
  expect(status.bottom).toBeLessThanOrEqual(right.top)
  expect(status.right).toBeGreaterThan(right.left)
  await page.setViewportSize({ width: 620, height: 820 })
  await expect.poll(stacked).toBe(true)
  await expect(stepdown).toBeFocused()
  await expect(stepdown).toHaveValue('0.177')
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect.poll(stacked).toBe(false)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(stepdown).toBeFocused()
  await expect(stepdown).toHaveValue('0.177')
  expect(await projectData(page)).toEqual(before)
  await stepdown.press('Escape')
  expect(await projectData(page)).toEqual(before)
  await preset.selectOption({ label: 'Maple' })
  await expect(stepdown).toHaveValue('0.125')
  await expect(group('Speeds & feeds')).toContainText('17000')
})

test('properties fade the edge that has more content, docked and expanded (#1435)', async ({ app, ui }) => {
  const { page } = app
  await page.setViewportSize({ width: 1280, height: 720 })
  await seedCamQuickOperationProjectWithLowTab(page)
  const menu = await openRowContextMenu(page, rowByName(page, 'Carve Target'))
  await ui.contextMenu.item(menu, 'Create operation').hover()
  await clickMenuItem(ui.contextMenu.submenu(page), 'Create pocket')
  const docked = page.locator('.cam-section-body:has(.cam-operation-properties)')
  await expect(docked).toHaveAttribute('data-scroll-fade', 'bottom')
  await docked.evaluate(box => { box.scrollTop = box.scrollHeight })
  await expect(docked).toHaveAttribute('data-scroll-fade', 'top')
  await docked.evaluate(box => { box.scrollTop = 40 })
  await expect(docked).toHaveAttribute('data-scroll-fade', 'top bottom')

  await page.getByRole('button', { name: 'Expand operation properties' }).click()
  const body = ui.properties.expandedDialog(page).locator('.dialog-body--panel-expand')
  await expect(body).toHaveAttribute('data-scroll-edges', '')
  const overflows = await body.evaluate(box => box.scrollHeight > box.clientHeight + 1)
  if (overflows) await expect(body).toHaveAttribute('data-scroll-fade', 'bottom')
  else await expect(body).not.toHaveAttribute('data-scroll-fade')
  // Opening every group makes the dialog overflow; the fade follows the new height.
  const closed = body.locator('.disclosure-section__header[aria-expanded="false"]')
  while (await closed.count() > 0) await closed.first().click()
  await expect(body).toHaveAttribute('data-scroll-fade', /bottom/)
  await body.evaluate(box => { box.scrollTop = box.scrollHeight })
  await expect(body).toHaveAttribute('data-scroll-fade', 'top')
})

test.describe('Touch CAM properties', () => {
  test.use({ hasTouch: true, viewport: { width: 1180, height: 820 } })

  test('Pocket entry summary follows conditional fields and survives docking (#1435)', async ({ app, ui }) => {
    const { page } = app
    await seedCamQuickOperationProjectWithSmallCarveTarget(page)
    await selectFeatures(page, ['f-carve-target'])
    await ui.operations.openPanelButton(page).tap()
    await ui.operations.headerAddButton(page).tap()
    const pocket = ui.operations.addMenuAvailableRows(page)
      .filter({ has: page.getByRole('button', { name: 'Pocket', exact: true }) })
    await pocket.getByRole('button', { name: 'Rough', exact: true }).tap()
    await page.getByRole('button', { name: 'Expand operation properties' }).tap()

    const entry = ui.cam.operationGroup(page, 'Entry & retract')
    const dialog = ui.properties.expandedDialog(page)
    await expect(dialog).toBeVisible()
    await entry.tap()
    const method = ui.cam.operationField(page, 'Entry strategy')
    await method.locator('.ui-select__trigger').tap()
    await page.getByRole('option', { name: 'Ramp', exact: true }).tap()
    await expect(ui.cam.operationField(page, 'Ramp angle (°)')).toBeVisible()
    await expect(ui.cam.operationField(page, 'Helix diameter (%)')).toHaveCount(0)
    await entry.tap()
    await expect(entry).toContainText('Ramp')
    await dialog.getByRole('button', { name: 'Close', exact: true }).tap()
    await expect(dialog).toHaveCount(0)
    await expect(entry).toContainText('Ramp')
    await expect(entry).toHaveAttribute('aria-expanded', 'false')
  })
})
