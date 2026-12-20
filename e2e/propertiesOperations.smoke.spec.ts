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
 * Every operation kind uses the shared Properties layout (#1455): what it cuts
 * and the tool stay in the first column, cutting settings start the second, and
 * a collapsed group only reports a setting that the operation uses.
 */

import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'
import { defaultTool, type Operation, type Tool } from '../src/types/project'
import { camQuickOperationProjectJson } from './camOperations.helpers'
import { getProject, seedProject } from './helpers'
import { readPropertyGroups } from './propertiesGroups.helpers'

const cutter = (type: Tool['type']): Tool => ({
  ...defaultTool('inch'), id: type, name: type, type, diameter: 2, vBitAngle: type === 'v_bit' ? 60 : null,
  defaultRpm: 12000, maxCutDepth: 3,
})

const base = {
  description: '', enabled: true, showToolpath: false, debugToolpath: false, stepdown: 0.5, stepover: 0.4,
  feed: 40, plungeFeed: 12, rpm: 12000, pocketPattern: 'offset', pocketAngle: 0, entryStrategy: 'helix',
  roundOutsideCorners: true, stockToLeaveRadial: 0, stockToLeaveAxial: 0, finishWalls: true, finishFloor: true,
  carveDepth: 0.1, maxCarveDepth: 0.2, cutDirection: 'conventional', machiningOrder: 'feature_first',
}

interface Case {
  name: string
  kind: Operation['kind']
  tool: Tool['type']
  target?: string
  patch?: Partial<Operation>
  /** The heading that starts the cutting column. */
  first?: string
  /** What the collapsed groups say. Groups left out must say nothing. */
  summary: Record<string, string>
}

const carve = 'f-carve-target'
const model = 'f-imported-model'
const feeds = { 'Speeds & feeds': '12000 RPM' }
// The 3.0 fixture opens contour edge routes with Plunge (#891), whatever it stored.
const cases: Case[] = [
  { name: 'Inside rough', kind: 'edge_route_inside', tool: 'flat_endmill', patch: { edgeStrategy: 'trochoidal' },
    summary: { ...feeds, Depth: 'Stepdown · 0.5 in', Strategy: 'Trochoidal', 'Entry & retract': 'Helix' } },
  { name: 'Inside finish', kind: 'edge_route_inside', tool: 'flat_endmill', patch: { pass: 'finish', enabled: false },
    summary: { ...feeds, 'Entry & retract': 'Plunge' } },
  { name: 'Outside rough', kind: 'edge_route_outside', tool: 'flat_endmill', target: 'f-machinable-add',
    summary: { ...feeds, Depth: 'Stepdown · 0.5 in', Strategy: 'Contour', 'Entry & retract': 'Plunge' } },
  { name: 'Engrave', kind: 'follow_line', tool: 'flat_endmill',
    summary: { ...feeds, Depth: 'Stepdown · 0.5 in', Strategy: 'Direct' } },
  { name: 'Offset carve', kind: 'v_carve', tool: 'v_bit',
    summary: { ...feeds, Depth: 'Max carve depth · 0.2 in' } },
  { name: 'Medial carve', kind: 'v_carve_medial', tool: 'v_bit',
    summary: { ...feeds, Depth: 'Max carve depth · 0.2 in' } },
  { name: 'Facing', kind: 'surface_clean', tool: 'flat_endmill', target: 'f-machinable-add',
    summary: { ...feeds, Depth: 'Stepdown · 0.5 in', Strategy: 'Offset', 'Entry & retract': 'Helix' } },
  { name: 'Peck holes', kind: 'drilling', tool: 'drill', target: 'f-drill-target', patch: { drillType: 'peck', peckDepth: 0.1 },
    first: 'Speeds & feeds', summary: { ...feeds, Drilling: 'Peck (G83)' } },
  { name: 'Screw heads', kind: 'drilling', tool: 'v_bit', target: 'f-drill-target', patch: { drillType: 'countersink', countersinkDiameter: 1 },
    first: 'Speeds & feeds', summary: { ...feeds, Drilling: 'Countersink' } },
  { name: 'Model rough', kind: 'rough_surface', tool: 'flat_endmill', target: model,
    summary: { ...feeds, Depth: 'Stepdown · 0.5 in', Strategy: 'Offset', 'Entry & retract': 'Helix' } },
  { name: 'Model cleanup', kind: 'finish_surface_cleanup', tool: 'flat_endmill', target: model,
    summary: { ...feeds, Strategy: 'Offset' } },
  { name: 'Model finish', kind: 'finish_surface', tool: 'ball_endmill', target: model,
    patch: { pocketPattern: 'waterline', finishScallopHeight: 0.01 }, summary: { ...feeds, Strategy: 'Waterline' } },
  // These two don't fit a milling project. Kept work stays listed and editable.
  { name: 'Bar rough', kind: 'rotary_rough', tool: 'flat_endmill', target: model,
    summary: { ...feeds, Depth: 'Stepdown · 0.5 in', Strategy: 'Along the bar' } },
  { name: 'Bar finish', kind: 'rotary_finish', tool: 'ball_endmill', target: model,
    patch: { rotaryPassDirection: 'around' }, summary: { ...feeds, Strategy: 'Around the bar' } },
  { name: 'Torch cut', kind: 'plasma_profile', tool: 'plasma', target: 'f-machinable-add',
    first: 'Plasma through-cut', summary: { 'Speeds & feeds': 'Feed · 40' } },
]

// A row's middle can hold its On/Off switch, and a badge can squeeze out its name.
const rowStart = { position: { x: 8, y: 12 } }

async function seedOperations(page: Page) {
  const project = JSON.parse(camQuickOperationProjectJson)
  project.tools = [...new Set(cases.map(c => c.tool))].map(cutter)
  project.operations = cases.map(({ name, kind, tool, target = carve, patch }, i) => ({
    ...base, id: `op${i + 1}`, name, kind, pass: kind === 'rotary_finish' ? 'finish' : 'rough', toolRef: tool,
    target: { source: 'features', featureIds: [target] }, ...patch,
  }))
  await seedProject(page, JSON.stringify(project))
}

// The test seam serializes the project, which stamps a fresh modified date.
async function projectData(page: Page) {
  const project = await getProject(page)
  return { ...project, meta: { ...(project.meta as object), modified: null } }
}

test('every operation keeps target and tool together and starts cutting settings in the second column (#1455)', async ({ app, ui }) => {
  test.setTimeout(120_000)
  const { page } = app
  await seedOperations(page)
  const panel = page.locator('.cam-operation-properties')
  const dialog = ui.properties.expandedDialog(page)
  const before = await projectData(page)
  for (const { name, first = 'Depth', summary } of cases) {
    await test.step(name, async () => {
      await ui.operations.rowByName(page, name).click(rowStart)
      await expect(ui.cam.operationField(page, 'Name').locator('input')).toHaveValue(name)
      // Collapse every group after Tool; the app remembers that for the next operation.
      const open = panel.locator('.disclosure-section__header[aria-expanded="true"]')
        .filter({ hasNotText: /Identity|What it cuts|Tool|warnings/ })
      while (await open.count()) await open.first().click()

      const docked = await readPropertyGroups(panel)
      expect(docked.every(group => group.whole && group.column === 'left')).toBe(true)
      const titles = docked.map(group => group.title)
      expect(titles.slice(0, 4)).toEqual(['Identity', 'What it cuts', 'Tool', first])
      expect(Object.fromEntries(docked.filter(g => g.summary !== null).map(g => [g.title, g.summary]))).toEqual(summary)

      await page.getByRole('button', { name: 'Expand operation properties' }).click()
      await expect(dialog).toBeVisible()
      const expanded = await readPropertyGroups(panel)
      expect(expanded.map(group => group.title)).toEqual(titles)
      expect(expanded.every(group => group.whole)).toBe(true)
      expect(expanded.map(group => group.column)).toEqual(titles.map((_, i) => i < 3 ? 'left' : 'right'))
      // Warnings and the kept-but-uncut note span the top, above both columns.
      expect(await panel.evaluate(root => {
        const top = root.querySelector('.properties-layout-flow')!.getBoundingClientRect().top
        return [...root.querySelectorAll('.cam-operation-status, [data-uncut-work]')]
          .every(el => el.getBoundingClientRect().bottom <= top + 1)
      })).toBe(true)

      await page.setViewportSize({ width: 620, height: 820 })
      await expect.poll(async () => (await readPropertyGroups(panel)).every(g => g.column === 'left' && g.whole)).toBe(true)
      await page.setViewportSize({ width: 1440, height: 900 })
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    })
  }
  await ui.operations.rowByName(page, 'Bar rough').click(rowStart)
  await expect(panel.locator('[data-uncut-work]')).toBeVisible()
  expect(await projectData(page)).toEqual(before)
})

test('an unfinished plasma lead length survives the layout change (#1455)', async ({ app, ui }) => {
  const { page } = app
  await seedOperations(page)
  await ui.operations.rowByName(page, 'Torch cut').click(rowStart)
  const before = await projectData(page)
  const length = page.getByTestId('plasma-cut-fields').locator('.properties-field')
    .filter({ hasText: 'Lead-in length' }).locator('input')
  await length.fill('0.37')
  await page.getByRole('button', { name: 'Expand operation properties' }).click()
  const dialog = ui.properties.expandedDialog(page)
  await expect(dialog).toBeVisible()
  await page.setViewportSize({ width: 620, height: 820 })
  await expect(length).toBeFocused()
  await expect(length).toHaveValue('0.37')
  await page.setViewportSize({ width: 1440, height: 900 })
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(length).toBeFocused()
  await expect(length).toHaveValue('0.37')
  expect(await projectData(page)).toEqual(before)
  await length.press('Enter')
  await expect.poll(async () => ((await getProject(page)).operations as Operation[]).at(-1)?.plasmaLeadInLength).toBe(0.37)
})

test.describe('translated tablet operations', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 },
    preferences: { 'purecutcnc.i18n.locale': 'de', 'purecutcnc.appearance.theme': 'light' } })

  test('long German labels fit the stacked groups (#1455)', async ({ app, ui }) => {
    const { page } = app
    await seedOperations(page)
    await page.getByRole('button', { name: 'Operationsbereich öffnen' }).tap()
    for (const name of ['Torch cut', 'Inside rough']) {
      await ui.operations.rowByName(page, name).tap({ position: { x: 120, y: 22 } })
      await page.locator('.cam-section--properties:visible [data-properties-expand]').tap()
      const dialog = ui.properties.expandedDialog(page)
      await expect(dialog).toBeVisible()
      await expect(dialog.locator('.cam-operation-properties input').first()).toHaveValue(name)
      const closed = dialog.locator('.disclosure-section__header[aria-expanded="false"]')
      while (await closed.count()) await closed.first().tap()
      const groups = await readPropertyGroups(dialog.locator('.cam-operation-properties'))
      expect(groups.every(group => group.whole)).toBe(true)
      // The dialog is too narrow for two columns here, so the groups stack.
      expect(groups.every(group => group.column === 'left')).toBe(true)
      await dialog.locator('.dialog-close').tap()
    }
  })
})
