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

import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures'
import { seedLinkedProject } from './featureReferences.helpers'
import { getPendingAddShape, getPendingMove, getProject } from './helpers'

async function checkFlow(first: Locator, second: Locator, columns: 1 | 2) {
  await expect.poll(async () => {
    const [a, b] = await Promise.all([first.boundingBox(), second.boundingBox()])
    if (!a || !b) return 0
    if (b.x === a.x && b.y >= a.y + a.height) return 1
    if (b.x >= a.x + a.width && b.y === a.y) return 2
    return 0
  }).toBe(columns)
}

test('Grid keeps both spacings together and validates without committing a draft during expansion (#1449)', async ({ app, ui }) => {
  const { page } = app
  await seedLinkedProject(page)
  await ui.tree.settingsRow(page, 'grid').click()
  const grid = ui.properties.gridGroups(page)
  await expect(grid).toHaveCount(1)
  const major = grid.getByRole('textbox', { name: 'Major lines' })
  const minor = grid.getByRole('textbox', { name: 'Minor lines' })
  const before = (await getProject(page)).grid
  await major.fill('12.')
  await major.press('ArrowLeft')
  await ui.properties.expandButton(page).click()
  const dialog = ui.properties.expandedDialog(page)
  await expect(dialog).toBeVisible()
  await expect(grid).toHaveCount(1)
  // Expanding a single settings group should not leave room for a blank second column.
  expect(await dialog.evaluate(el => el.clientWidth)).toBeLessThan(660)
  await expect(major).toBeFocused()
  await expect(major).toHaveValue('12.')
  expect(await major.evaluate(el => (el as HTMLInputElement).selectionStart)).toBe(2)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(major).toHaveValue('12.')
  await major.fill('0.1') // Below Minor lines (0.25), but above the field's minimum.
  await major.press('Enter')
  await minor.fill('2') // Above Major lines (1).
  await minor.press('Enter')
  expect((await getProject(page)).grid).toEqual(before)
  await minor.fill('0.5')
  await minor.press('Enter')
  expect((await getProject(page)).grid).toMatchObject({ minorSpacing: 0.5, majorSpacing: 1 })
})

test('Origin places presets beside settings only when wide and hands placement back to the canvas (#1449)', async ({ app, ui }) => {
  const { page } = app
  await seedLinkedProject(page)
  await ui.tree.settingsRow(page, 'origin').click()
  const settings = ui.properties.settingsGroup(page, 'origin-settings')
  const placement = ui.properties.settingsGroup(page, 'origin-placement')
  await checkFlow(settings, placement, 1)
  await ui.properties.expandButton(page).click()
  await checkFlow(settings, placement, 2)
  await placement.getByRole('button', { name: 'Bottom left' }).click()
  expect((await getProject(page)).origin).toMatchObject({ x: 0, y: 160, z: 0 })
  await page.setViewportSize({ width: 620, height: 820 })
  await checkFlow(settings, placement, 1)
  await placement.getByRole('button', { name: 'Center top' }).click()
  expect((await getProject(page)).origin).toMatchObject({ x: 100, y: 80, z: 2 })
  await placement.getByRole('button', { name: 'Place origin' }).click()
  await expect(ui.properties.expandedDialog(page)).toHaveCount(0)
  expect(await getPendingAddShape(page)).toBe('origin')
})

test('layered Origin presets change XY without replacing shared Z0 or single-blank Z (#1449)', async ({ app, ui }) => {
  const { page } = app
  await ui.tree.settingsRow(page, 'origin').click()
  const settings = ui.properties.settingsGroup(page, 'origin-settings')
  const z = settings.getByRole('textbox', { name: 'Z', exact: true })
  await z.fill('0.5')
  await z.press('Enter')
  await ui.tree.stockRow(page).click()
  const layers = ui.properties.panel(page).getByRole('region', { name: 'Layers', exact: true })
  await layers.getByRole('button', { name: 'Split into layers' }).click()
  await layers.getByRole('button', { name: 'Apply', exact: true }).click()
  await ui.tree.settingsRow(page, 'origin').click()
  await ui.properties.expandButton(page).click()
  await expect(z).toHaveCount(0)
  await expect(settings).toContainText('Z0 for all layers')
  await settings.getByRole('button').click()
  await settings.getByRole('option', { name: 'Table' }).click()
  await ui.properties.settingsGroup(page, 'origin-placement').getByRole('button', { name: 'Bottom left' }).click()
  const project = await getProject(page)
  expect(project.origin).toMatchObject({ z: 0.5 })
  expect(project.bands).toMatchObject({ datum: 'table' })
  await expect(settings).toContainText('Z0 = 0')
  const filter = ui.liveFilter(page, 'expanded')
  await filter.toggle.click()
  await filter.input.fill('presets')
  await expect(settings).toBeHidden()
  await expect(ui.properties.settingsGroup(page, 'origin-placement')).toContainText('XY')
  await expect(page.getByRole('button', { name: 'Top left', exact: true })).toBeVisible()
})

async function chooseImage(page: Page, button: Locator, name: string, buffer: Buffer) {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()])
  await picker.setFiles({ name, mimeType: 'image/png', buffer })
}

test('Backdrop recovers from bad and identical replacements and keeps size and transform controls usable (#1449)', async ({ app, ui }) => {
  const { page } = app
  await ui.tree.settingsRow(page, 'backdrop').click()
  const image = ui.properties.settingsGroup(page, 'backdrop-image')
  const transform = ui.properties.settingsGroup(page, 'backdrop-transform')
  const load = image.getByRole('button', { name: 'Load image' })
  const replace = image.getByRole('button', { name: 'Replace image' })
  const info = image.getByRole('textbox', { name: 'Image', exact: true })
  await expect(info).toHaveValue('No image loaded')
  await expect(transform).toHaveCount(0)
  const png = async (width: number) => Buffer.from(await page.evaluate(w => {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = 2
    return canvas.toDataURL().split(',')[1]
  }, width), 'base64')
  await chooseImage(page, load, 'reference.png', await png(4))
  await expect(info).toHaveValue('reference (4 × 2)')
  await expect(replace).toBeEnabled()
  await checkFlow(image, transform, 1)
  await ui.properties.expandButton(page).click()
  await checkFlow(image, transform, 2)
  const messages: string[] = []
  page.once('dialog', async dialog => {
    messages.push(dialog.message())
    await dialog.accept()
  })
  await chooseImage(page, replace, 'broken.png', Buffer.from('invalid'))
  await expect.poll(() => messages).toEqual(['Failed to decode backdrop image.'])
  await expect(replace).toBeEnabled()
  await expect(info).toHaveValue('reference (4 × 2)')
  const updated = await png(6)
  await chooseImage(page, replace, 'wider.png', updated)
  await expect(info).toHaveValue('wider (6 × 2)')
  await expect(replace).toBeEnabled()
  // The canvas URL stays identical, so no second canvas image-load event fires.
  await chooseImage(page, replace, 'renamed.png', updated)
  await expect(info).toHaveValue('renamed (6 × 2)')
  await expect(replace).toBeEnabled()
  const filter = ui.liveFilter(page, 'expanded')
  await filter.toggle.click()
  await filter.input.fill('width')
  await expect(image).toBeHidden()
  const width = transform.getByRole('textbox', { name: 'Width' })
  await width.fill('3')
  await width.press('Enter')
  expect((await getProject(page)).backdrop).toMatchObject({ width: 3 })
  await filter.toggle.click()
  await checkFlow(image, transform, 2)
  await transform.getByRole('button', { name: 'Move', exact: true }).click()
  await expect(ui.properties.expandedDialog(page)).toHaveCount(0)
  expect(await getPendingMove(page)).toMatchObject({ mode: 'move', entityType: 'backdrop' })
  await page.keyboard.press('Escape')
  await ui.tree.settingsRow(page, 'backdrop').click()
  await ui.properties.panel(page).getByRole('button', { name: 'Delete', exact: true }).click()
  expect((await getProject(page)).backdrop).toBeNull()
  await ui.tree.settingsRow(page, 'backdrop').click()
  await expect(load).toBeEnabled()
  await expect(transform).toHaveCount(0)
})
