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
 * The selected tool uses the shared Properties layout (#1522): identity and
 * cutter geometry first, then cutting defaults and presets. A plasma torch
 * keeps its cutting fields together. What each field writes is covered in
 * `toolLibraryDialog`.
 */

import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'
import { defaultPlasmaTool } from '../src/toolPolicy'
import { defaultTool, type Tool } from '../src/types/project'
import { getProject, seedProject } from './helpers'
import { readPropertyGroups } from './propertiesGroups.helpers'

const cutters: { tool: Partial<Tool> & Pick<Tool, 'type'>; geometry: string[] }[] = [
  { tool: { type: 'flat_endmill' }, geometry: ['Diameter', 'Flutes', 'Material'] },
  { tool: { type: 'ball_endmill' }, geometry: ['Diameter', 'Flutes'] },
  { tool: { type: 'tapered_ball_endmill', tipRadius: 0.5, taperAngle: 5, cuttingLength: 20 }, geometry: ['Shank diameter', 'Tip radius', 'Cutter section'] },
  { tool: { type: 'bowl_tray', cornerRadius: 1.5, cuttingLength: 6 }, geometry: ['Corner radius', 'Cutting length', 'Cutter section'] },
  { tool: { type: 'point_roundover', cuttingLength: 6 }, geometry: ['Cutting length', 'Cutter section'] },
  { tool: { type: 'v_bit', vBitAngle: 60 }, geometry: ['V angle'] },
  { tool: { type: 'drill' }, geometry: ['Diameter'] },
]

async function seedTools(page: Page, tools: Tool[], projectType: 'milling' | 'plasma' = 'milling') {
  const project = await getProject(page)
  await seedProject(page, JSON.stringify({ ...project, meta: { ...(project.meta as object), projectType }, tools }))
}

const milling = () => cutters.map(({ tool }, i): Tool => ({ ...defaultTool('mm', i + 1), name: `Cutter ${tool.type}`, ...tool }))

// The test seam serializes the project, which stamps a fresh modified date.
async function projectData(page: Page) {
  const project = await getProject(page)
  return { ...project, meta: { ...(project.meta as object), modified: null } }
}

const pick = (page: Page, name: string) => page.locator('.cam-panel .tree-row').filter({ hasText: name }).click()

test('every tool keeps its geometry beside its cutting defaults, docked, expanded and narrow (#1522)', async ({ app, ui }) => {
  test.setTimeout(90_000)
  const { page } = app
  await seedTools(page, milling())
  await page.getByRole('tab', { name: 'Tools' }).click()
  const panel = page.locator('.cam-tool-properties')
  const dialog = ui.properties.expandedDialog(page)
  const before = await projectData(page)
  for (const { tool, geometry } of cutters) {
    await test.step(tool.type, async () => {
      await pick(page, `Cutter ${tool.type}`)
      await expect(panel.getByLabel('Name', { exact: true })).toHaveValue(`Cutter ${tool.type}`)
      const stacked = async () => {
        const groups = await readPropertyGroups(panel)
        return groups.length === 3 && groups.every(group => group.column === 'left' && group.whole)
      }
      await expect.poll(stacked).toBe(true)
      await page.getByRole('button', { name: 'Expand tool properties' }).click()
      await expect(dialog).toBeVisible()
      const expanded = await readPropertyGroups(panel)
      expect(expanded.map(group => group.column)).toEqual(['left', 'right', 'right'])
      expect(expanded.every(group => group.whole)).toBe(true)
      const groups = panel.locator('.properties-layout-group')
      for (const label of geometry) await expect(groups.nth(0).getByText(label, { exact: true })).toBeVisible()
      for (const label of ['Default RPM', 'Stepdown', 'Stepover ratio']) await expect(groups.nth(1).getByText(label, { exact: true })).toBeVisible()
      await expect(groups.nth(2).getByText('Material presets', { exact: true })).toBeVisible()
      await page.setViewportSize({ width: 620, height: 820 })
      await expect.poll(stacked).toBe(true)
      await page.setViewportSize({ width: 1440, height: 900 })
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    })
  }
  expect(await projectData(page)).toEqual(before)
})

test('a plasma torch keeps its cutting fields together (#1522)', async ({ app, ui }) => {
  const { page } = app
  await seedTools(page, [{ ...defaultPlasmaTool('mm'), id: 't1', name: 'Torch' }], 'plasma')
  await page.getByRole('tab', { name: 'Tools' }).click()
  await pick(page, 'Torch')
  const panel = page.locator('.cam-tool-properties')
  await page.getByRole('button', { name: 'Expand tool properties' }).click()
  await expect(ui.properties.expandedDialog(page)).toBeVisible()
  await expect.poll(async () => (await readPropertyGroups(panel)).map(({ column, whole }) => ({ column, whole })))
    .toEqual([{ column: 'left', whole: true }, { column: 'right', whole: true }])
  const cut = panel.locator('.properties-layout-group').nth(1)
  for (const label of ['Kerf width', 'Cut feed', 'Plunge feed', 'Pierce height', 'Cut height', 'Pierce delay (s)', 'QtPlasmaC material number (optional)']) {
    await expect(cut.getByLabel(label, { exact: true })).toBeVisible()
  }
})

test('a number collision and an unfinished preset survive the layout change (#1522)', async ({ app, ui }) => {
  const { page } = app
  const [first, second] = milling()
  await seedTools(page, [{ ...first, number: 4 }, second])
  await page.getByRole('tab', { name: 'Tools' }).click()
  await pick(page, second.name)
  const before = await projectData(page)
  const panel = page.locator('.cam-tool-properties')
  const dialog = ui.properties.expandedDialog(page)
  await panel.getByRole('button', { name: 'Add preset' }).click()
  const presets = panel.locator('.cam-preset-editor')
  await presets.getByLabel('Preset name').fill('Map')
  const number = panel.getByLabel('T-number', { exact: true })
  await number.fill('4')
  const collision = panel.locator('.properties-layout-group').first().getByRole('status')
  await expect(collision).toContainText('T4 is used by')
  await page.getByRole('button', { name: 'Expand tool properties' }).click()
  await expect(dialog).toBeVisible()
  await page.setViewportSize({ width: 620, height: 820 })
  await expect(number).toBeFocused()
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(collision).toBeVisible()
  await expect(presets.getByLabel('Preset name')).toHaveValue('Map')
  expect((await readPropertyGroups(panel)).map(group => group.column)).toEqual(['left', 'right', 'right'])
  await number.fill('')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(presets.getByLabel('Preset name')).toHaveValue('Map')
  expect(await projectData(page)).toEqual(before)
})

test.describe('translated tablet tools', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 },
    preferences: { 'purecutcnc.i18n.locale': 'de', 'purecutcnc.appearance.theme': 'light' } })

  test('long German labels fit every tool group (#1522)', async ({ app, ui }) => {
    const { page } = app
    await seedTools(page, milling())
    await page.getByRole('button', { name: 'Operationsbereich öffnen' }).tap()
    await page.getByRole('tab', { name: 'Werkzeuge' }).tap()
    for (const type of ['flat_endmill', 'tapered_ball_endmill', 'point_roundover']) {
      await page.locator('.cam-panel .tree-row').filter({ hasText: `Cutter ${type}` }).tap()
      await page.getByRole('button', { name: 'Werkzeugeigenschaften ausklappen' }).tap()
      const dialog = ui.properties.expandedDialog(page)
      await expect(dialog).toBeVisible()
      expect((await readPropertyGroups(page.locator('.cam-tool-properties'))).every(group => group.whole)).toBe(true)
      await dialog.locator('.dialog-close').tap()
    }
  })
})
