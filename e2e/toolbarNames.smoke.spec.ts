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
 * The expanded left toolbar (issue #1594): a short name beside each icon on
 * the desktop toolbar and the tablet tool rail. It shows the same tools as the
 * icon-only toolbar, is remembered on the device, and never touches the project.
 */

import { readFileSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { cancelPendingAdd, getProject, reloadWhenIdle, seedProject, selectFeatures } from './helpers'
import { seedOverlapFeatureProject } from './overlapFeatureSelection.helpers'
import { leftToolbar, panelHandles } from './selectors'
import { newProject, roundStock } from '../src/types/project'

const LOCALES = ['en', 'de', 'es', 'fr', 'zh-CN'] as const
const EXPANDED = { 'left-toolbar:expanded': 'true' }
const FEATURES = ['f-overlap-1', 'f-overlap-2']

async function width(target: Locator): Promise<number> {
  const box = await target.boundingBox()
  if (!box) throw new Error('target has no bounding box')
  return box.width
}

/** The project as saved, minus the time stamp that every read refreshes. */
async function projectContent(page: Page): Promise<Record<string, unknown>> {
  const project = await getProject(page)
  return { ...project, meta: { ...(project.meta as Record<string, unknown>), modified: null } }
}

async function accessibleNames(page: Page): Promise<string[]> {
  return leftToolbar.buttons(page).evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label') ?? ''))
}

/** Every button in `root` carries a name, drawn whole inside the button. */
async function expectNamesFit(root: Locator): Promise<void> {
  const problems = await root.evaluate((element) => {
    const buttons = Array.from(element.querySelectorAll('button'))
    if (buttons.length === 0) return ['no buttons']
    return buttons.flatMap((button) => {
      const name = button.querySelector<HTMLElement>('.toolbar-name')
      if (!name?.textContent) return [`${button.getAttribute('aria-label')}: no name`]
      const outer = button.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(name)
      const text = range.getBoundingClientRect()
      const fits = text.left >= outer.left && text.right <= outer.right
        && text.top >= outer.top && text.bottom <= outer.bottom
        && outer.left >= 0 && outer.right <= window.innerWidth
      return fits ? [] : [`${name.textContent}: cut off`]
    })
  })
  expect(problems).toEqual([])
}

/** The open menu starts past the button that opened it and is on screen. */
async function expectMenuBeside(page: Page, trigger: Locator): Promise<void> {
  const menu = leftToolbar.menu(page)
  await expect(menu).toBeVisible()
  const [m, b] = [await menu.boundingBox(), await trigger.boundingBox()]
  const viewport = page.viewportSize()
  if (!m || !b || !viewport) throw new Error('menu or trigger has no bounding box')
  expect(m.x).toBeGreaterThanOrEqual(b.x + b.width)
  expect(m.x + m.width).toBeLessThanOrEqual(viewport.width)
  expect(m.y).toBeGreaterThanOrEqual(0)
  expect(m.y + m.height).toBeLessThanOrEqual(viewport.height)
}

async function expectMenusNamed(page: Page): Promise<void> {
  for (const trigger of [leftToolbar.shapesButton(page), leftToolbar.alignButton(page), leftToolbar.distributeButton(page)]) {
    await trigger.click()
    await expectMenuBeside(page, trigger)
    await expectNamesFit(leftToolbar.menu(page))
    await trigger.click()
    await expect(leftToolbar.menu(page)).toHaveCount(0)
  }
}

/** The last-used shape sits in the toolbar, so each shape's name must fit. */
async function expectEveryShapeNameFits(page: Page): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await leftToolbar.shapesButton(page).click()
    await leftToolbar.menu(page).locator('button').nth(index).click()
    await expectNamesFit(leftToolbar.rail(page))
    // Put the tool down: Text opens a dialog, the others arm a drawing panel.
    await cancelPendingAdd(page)
    await page.keyboard.press('Escape')
    await expect(page.locator('.dialog-backdrop')).toHaveCount(0)
  }
}

async function seedRotaryOnAround(page: Page): Promise<void> {
  const machine = {
    ...JSON.parse(readFileSync(new URL('../src/engine/gcode/definitions/grbl.json', import.meta.url), 'utf8')),
    rotary: { about: 'x', drive: 'own' },
  }
  const project = newProject('Toolbar names', 'mm')
  project.stock = roundStock(25, 120, 'x')
  project.meta = { ...project.meta, projectType: 'rotary', machineDefinitions: [machine], selectedMachineId: machine.id }
  await seedProject(page, JSON.stringify(project))
  expect(await page.evaluate(async () => {
    const url = '/src/store/workspaceFace.ts'
    const { switchWorkspaceFace } = await window.__pcImport(url) as typeof import('../src/store/workspaceFace')
    return switchWorkspaceFace('around')
  })).toBe(true)
}

test('expands and collapses, is remembered, and leaves the project alone', async ({ app }) => {
  const page = app.page
  const stage = panelHandles.sketchStage(page)
  await expect(leftToolbar.expandButton(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(leftToolbar.names(page)).toHaveCount(0)
  const project = await projectContent(page)
  const collapsedNames = await accessibleNames(page)
  const collapsedStage = await width(stage)

  await leftToolbar.expandButton(page).click()
  await expect(leftToolbar.collapseButton(page)).toHaveAttribute('aria-expanded', 'true')
  await expectNamesFit(leftToolbar.rail(page))
  expect(await width(leftToolbar.rail(page))).toBe(138)
  const rows = await leftToolbar.buttons(page).evaluateAll((all) => all.map((b) => b.getBoundingClientRect().height))
  expect(rows).toEqual(rows.map(() => 34))
  await expect.poll(() => width(stage)).toBeLessThan(collapsedStage)
  // Only the toggle's own name changes; every tool keeps its longer one.
  expect((await accessibleNames(page)).slice(1)).toEqual(collapsedNames.slice(1))
  expect(await projectContent(page)).toEqual(project)

  await reloadWhenIdle(page)
  await expect(leftToolbar.collapseButton(page)).toBeVisible()
  await leftToolbar.collapseButton(page).click()
  await expect(leftToolbar.names(page)).toHaveCount(0)
  await expect.poll(() => width(stage)).toBe(collapsedStage)
  await reloadWhenIdle(page)
  await expect(leftToolbar.expandButton(page)).toBeVisible()
})

test('works from the keyboard and keeps the focus', async ({ app }) => {
  const page = app.page
  await leftToolbar.expandButton(page).focus()
  await page.keyboard.press('Enter')
  await expect(leftToolbar.collapseButton(page)).toBeFocused()
  await page.keyboard.press('Space')
  await expect(leftToolbar.expandButton(page)).toBeFocused()
})

test.describe('expanded', () => {
  test.use({ preferences: EXPANDED })

  test('edit tools still follow the selection', async ({ app }) => {
    const page = app.page
    const move = leftToolbar.names(page).filter({ hasText: /^Move$/ })
    await seedOverlapFeatureProject(page, 2)
    await expect(leftToolbar.names(page).first()).toBeVisible()
    await expect(move).toHaveCount(0)
    await selectFeatures(page, [FEATURES[0]])
    await expect(move).toBeVisible()
    await expect(leftToolbar.alignButton(page)).toHaveCount(0)
    await selectFeatures(page, FEATURES)
    await expect(leftToolbar.alignButton(page)).toBeVisible()
    await selectFeatures(page, [])
    await expect(move).toHaveCount(0)
  })
})

for (const locale of LOCALES) {
  test.describe(`names in ${locale}`, () => {
    test.use({ preferences: { ...EXPANDED, 'purecutcnc.i18n.locale': locale } })

    test('fit the desktop toolbar and its menus', async ({ app }) => {
      await seedOverlapFeatureProject(app.page, 2)
      await selectFeatures(app.page, FEATURES)
      await expectNamesFit(leftToolbar.rail(app.page))
      await expectMenusNamed(app.page)
      await expectEveryShapeNameFits(app.page)
    })

    test.describe('tablet', () => {
      test.use({ hasTouch: true, viewport: { width: 1180, height: 820 } })

      test('fit the tool rail, its menus and the rotary tools', async ({ app }) => {
        await seedOverlapFeatureProject(app.page, 2)
        await selectFeatures(app.page, FEATURES)
        await expectNamesFit(leftToolbar.rail(app.page))
        await expectMenusNamed(app.page)
        await expectEveryShapeNameFits(app.page)
        await seedRotaryOnAround(app.page)
        await expect(leftToolbar.rail(app.page).locator('[data-command="rotary-turn"]')).toBeVisible()
        await expectNamesFit(leftToolbar.rail(app.page))
      })
    })
  })
}

test.describe('tablet widths', () => {
  test.use({ hasTouch: true, viewport: { width: 1180, height: 820 } })

  test('a full-size tablet gives the toolbar room, with the same row height', async ({ app }) => {
    const page = app.page
    const stage = panelHandles.sketchStage(page)
    const before = await width(stage)
    const rowHeights = () => leftToolbar.buttons(page).evaluateAll((all) => all.map((b) => b.getBoundingClientRect().height))
    const collapsedRows = await rowHeights()
    await leftToolbar.expandButton(page).tap()
    await expect.poll(() => width(stage)).toBeLessThan(before)
    expect(await rowHeights()).toEqual(collapsedRows)
  })

  test.describe('compact', () => {
    test.use({ viewport: { width: 880, height: 620 } })

    test('the toolbar opens over the sketch without shrinking it', async ({ app }) => {
      const page = app.page
      const stage = panelHandles.sketchStage(page)
      const before = await stage.boundingBox()
      await leftToolbar.expandButton(page).tap()
      await expect(leftToolbar.names(page).first()).toBeVisible()
      expect(await stage.boundingBox()).toEqual(before)
      expect(await width(leftToolbar.rail(page))).toBeGreaterThan(before?.x ?? 0)

      // The part that lies over the sketch takes the taps.
      const covered = await leftToolbar.buttons(page).evaluateAll((buttons) => buttons.flatMap((button) => {
        const box = button.getBoundingClientRect()
        if (box.bottom > window.innerHeight) return []
        const top = document.elementFromPoint(box.right - 6, box.top + box.height / 2)
        return button.contains(top) ? [] : [button.getAttribute('aria-label')]
      }))
      expect(covered).toEqual([])
      await leftToolbar.shapesButton(page).tap()
      await expectMenuBeside(page, leftToolbar.shapesButton(page))

      // The drawing panel a tool opens stays clear of the toolbar, and the
      // menu opens above that panel.
      await leftToolbar.menu(page).getByRole('button').first().tap()
      const panel = page.locator('.canvas-workflow-panel--creation')
      await expect(panel).toBeVisible()
      expect((await panel.boundingBox())?.x).toBeGreaterThanOrEqual(await width(leftToolbar.rail(page)))
      await leftToolbar.shapesButton(page).tap()
      await leftToolbar.menu(page).getByRole('button').nth(1).tap()
      await cancelPendingAdd(page)
      await leftToolbar.collapseButton(page).tap()
      await expect(leftToolbar.names(page)).toHaveCount(0)
    })
  })
})
