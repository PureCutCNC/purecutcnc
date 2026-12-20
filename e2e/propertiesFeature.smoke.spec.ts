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
 * One selected feature uses the shared Properties layout (#1456): the shape and
 * its constraints first, then Instance in the second column, with warnings above
 * both and Delete apart. Around shapes are covered in `aroundFace`
 * and an imported solid model's own actions in `findCavities`.
 */

import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'
import { camQuickOperationProjectJson } from './camOperations.helpers'
import { getProject, seedProject } from './helpers'
import { readPropertyGroups } from './propertiesGroups.helpers'

const line = (x: number, y: number) => ({ type: 'line', to: { x, y } })
const square = { start: { x: 0, y: 0 }, segments: [line(10, 0), line(10, 10), line(0, 10), line(0, 0)], closed: true }
const bowtie = { start: { x: 0, y: 0 }, segments: [line(10, 10), line(10, 0), line(0, 10), line(0, 0)], closed: true }
const open = { start: { x: 0, y: 0 }, segments: [line(10, 0), line(10, 10)], closed: false }

interface Case {
  name: string
  definition?: Record<string, unknown>
  row?: Record<string, unknown>
  /** Another feature's definition, for a linked copy. */
  linkTo?: string
  titles?: string[]
  /** Text the panel must keep showing. */
  shows: (string | RegExp)[]
  warning?: RegExp
}

const cases: Case[] = [
  { name: 'Plain pocket', shows: ['Edit sketch', 'Z top', 'Z bottom', 'Folder', 'Locked'] },
  { name: 'Locked pocket', row: { locked: true }, shows: ['Edit sketch', 'Locked'] },
  { name: 'Open path', definition: { profile: open, kind: 'composite', operation: 'line' }, shows: ['Edit sketch', 'Z top'] },
  { name: 'Guide', definition: { operation: 'construction' }, shows: ['Edit sketch', 'Z range'] },
  { name: 'Mask', definition: { operation: 'region' }, shows: ['Mask mode', 'Edit sketch', 'Z range'] },
  { name: 'Label', definition: { kind: 'text', text: { text: 'OAK', style: 'skeleton', fontId: 'simple_stroke', size: 10 } },
    shows: [/OAK/, 'Edit text…', 'Z top'] },
  { name: 'Path label', definition: { kind: 'text', text: { text: 'ELM', style: 'skeleton', fontId: 'simple_stroke', size: 10 } },
    row: { textLayout: { kind: 'path', path: open, startOffset: 0, endOffset: 0, anchor: 'start', fit: 'natural', reversed: false,
      orientation: 'follow', sourceFeatureId: 'gone' } }, shows: [/ELM/, 'Refresh path', /source path no longer exists/] },
  { name: 'Shared one', shows: ['Make unique', 'Edit sketch'], titles: ['Shape (shared with 2 instances)', 'Instance'] },
  { name: 'Shared two', linkTo: 'Shared one', shows: ['Make unique', 'Edit sketch'], titles: ['Shape (shared with 2 instances)', 'Instance'] },
  { name: 'Placed pocket', titles: ['Shape', 'Constraints', 'Instance'], shows: [/5 → Plain pocket/],
    row: { constraints: [{ id: 'c1', type: 'fixed_distance', segment_ids: ['plain-pocket'], value: 5, anchor_index: 0,
      reference_feature_id: 'plain-pocket', reference_type: 'anchor', reference_index: 0 }] } },
  { name: 'Crossed pocket', definition: { profile: bowtie, kind: 'polygon' }, shows: ['Edit sketch'], warning: /intersect/i },
  { name: 'Stray pocket', row: { transform: { a: 1, b: 0, c: 0, d: 1, e: 175, f: 100 } }, shows: ['Edit sketch'], warning: /stock/i },
  { name: 'Underside', row: { authoringFace: 'bottom' }, shows: ['Edit sketch', 'Folder'] },
]

const id = (name: string) => name.toLowerCase().replaceAll(' ', '-')

async function seedFeatures(page: Page) {
  const project = JSON.parse(camQuickOperationProjectJson)
  cases.forEach(({ name, definition, row, linkTo }, i) => {
    if (!linkTo) {
      project.featureDefinitions[`def-${id(name)}`] = { id: `def-${id(name)}`, kind: 'polygon', profile: square,
        dimensions: [], text: null, stl: null, operation: 'subtract', ...definition }
    }
    project.features.push({ id: id(name), name, definitionId: `def-${id(linkTo ?? name)}`,
      transform: { a: 1, b: 0, c: 0, d: 1, e: 5 + (i % 11) * 15, f: 5 }, constraints: [], folderId: null,
      z_top: 2, z_bottom: 1, visible: true, locked: false, ...row })
  })
  await seedProject(page, JSON.stringify(project))
}

const select = (page: Page, featureId: string) => page.evaluate(async featureId => {
  const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
  useProjectStore.getState().selectFeature(featureId)
}, featureId)

// The test seam serializes the project, which stamps a fresh modified date.
async function projectData(page: Page) {
  const project = await getProject(page)
  return { ...project, meta: { ...(project.meta as object), modified: null } }
}

test('every kind of feature keeps Shape and Instance whole, docked, expanded and narrow (#1456)', async ({ app, ui }) => {
  test.setTimeout(120_000)
  const { page } = app
  await seedFeatures(page)
  const panel = page.getByTestId('feature-properties')
  const dialog = ui.properties.expandedDialog(page)
  const before = await projectData(page)
  const checked: Pick<Case, 'name' | 'titles' | 'shows' | 'warning' | 'row'>[] = [...cases,
    { name: 'f-imported-model', shows: ['Folder'] }]
  for (const { name, titles = ['Shape', 'Instance'], shows, warning, row } of checked) {
    const face = row?.authoringFace ?? 'top'
    await test.step(name, async () => {
      // A feature can only be selected on the face in view.
      if ((await ui.face.current(page).getAttribute('data-face')) !== face) await ui.face.switchTo(page, face === 'bottom' ? 'Bottom' : 'Top')
      await select(page, id(name))
      await expect(panel).toBeVisible()
      const closed = panel.locator('.disclosure-section__header[aria-expanded="false"]')
      while (await closed.count()) await closed.first().click()
      const stacked = async () => {
        const groups = await readPropertyGroups(panel)
        expect(groups.map(group => group.title)).toEqual(titles)
        return groups.every(group => group.column === 'left' && group.whole)
      }
      await expect.poll(stacked).toBe(true)
      for (const text of shows) await expect(panel.getByText(text, typeof text === 'string' ? { exact: true } : undefined).first()).toBeVisible()

      await ui.properties.expandButton(page).click()
      await expect(dialog).toBeVisible()
      const expanded = await readPropertyGroups(panel)
      expect(expanded.every(group => group.whole)).toBe(true)
      expect(expanded.map(group => group.column)).toEqual(titles.map(title => title === 'Instance' ? 'right' : 'left'))
      await expect(panel.locator('.properties-warning')).toHaveCount(warning ? 1 : 0)
      if (warning) await expect(panel.locator('.properties-warning')).toHaveText(warning)
      // Warnings sit above both columns and Delete below them.
      expect(await panel.evaluate(root => {
        const flow = root.querySelector('.properties-layout-flow')!.getBoundingClientRect()
        return [...root.querySelectorAll('.properties-warning')].every(el => el.getBoundingClientRect().bottom <= flow.top + 1)
          && root.querySelector('.feat-btn--delete')!.getBoundingClientRect().top >= flow.bottom - 1
      })).toBe(true)

      await page.setViewportSize({ width: 620, height: 820 })
      await expect.poll(stacked).toBe(true)
      await page.setViewportSize({ width: 1440, height: 900 })
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    })
  }
  expect(await projectData(page)).toEqual(before)
})

for (const { label, draft, final } of [{ label: 'Name', draft: 'Dra', final: 'Drain' }, { label: 'Z top', draft: '1.', final: '1.5' }]) {
  test(`an unfinished ${label} survives the layout change and commits once (#1456)`, async ({ app, ui }) => {
    const { page } = app
    await seedFeatures(page)
    await select(page, 'plain-pocket')
    const instance = page.getByTestId('feature-properties').getByRole('button', { name: 'Instance', exact: true })
    if (await instance.getAttribute('aria-expanded') === 'false') await instance.click()
    const before = await projectData(page)
    const panel = page.getByTestId('feature-properties')
    const input = label === 'Name' ? panel.locator('.properties-field').filter({ hasText: label }).locator('input')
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
    await page.locator('.tree-row--feature[data-feature-id="plain-pocket"]').focus()
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(async () => projectData(page)).toEqual(before)
  })
}

test.describe('translated tablet features', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 },
    preferences: { 'purecutcnc.i18n.locale': 'de', 'purecutcnc.appearance.theme': 'light' } })

  test('long German labels fit every feature group (#1456)', async ({ app, ui }) => {
    const { page } = app
    await seedFeatures(page)
    await page.getByRole('button', { name: 'Projektbereich öffnen' }).tap()
    for (const name of ['Shared two', 'Placed pocket', 'f-imported-model']) {
      await select(page, id(name))
      await page.getByRole('button', { name: 'Eigenschaftenbereich ausklappen' }).tap()
      const dialog = ui.properties.expandedDialog(page)
      await expect(dialog).toBeVisible()
      const closed = dialog.locator('.disclosure-section__header[aria-expanded="false"]')
      while (await closed.count()) await closed.first().tap()
      expect((await readPropertyGroups(page.getByTestId('feature-properties'))).every(group => group.whole)).toBe(true)
      await dialog.locator('.dialog-close').tap()
    }
  })
})
