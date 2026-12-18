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
import { readFile } from 'node:fs/promises'
import { getProject, seedProject, seedProjectType, openRowContextMenu, rowByName, clickMenuItem } from './helpers'
import { seedCamQuickOperationProject, withShallowMachinableAdd } from './camOperations.helpers'
import { defaultTool, IDENTITY_MATRIX, newProject, rectProfile, type Project, type Tool } from '../src/types/project'
import { defaultPlasmaTool } from '../src/toolPolicy'
import type { ToolLibraryFile } from '../src/toolLibrary'

test.describe('Tool library import dialog smoke', () => {
  test('exports project tools and imports selected rows from that file in one undo', async ({ app }) => {
    const page = app.page
    const project = await getProject(page)
    const preset = { name: 'Aluminium', feed: 19, plungeFeed: 8, rpm: 9300, stepdown: 0.02, stepover: 0.29 }
    const inchTool = { ...defaultTool('inch'), name: 'Shop imperial mill', maxCutDepth: 0.8, number: 6, presets: [preset] }
    const metricTool = { ...defaultTool('mm', 2), name: 'Shop metric mill' }
    const torch = { ...defaultPlasmaTool('mm'), id: 't3', name: 'Shop plasma torch' }
    const unnamedTool = { ...defaultTool('mm', 4), name: '' }
    await seedProject(page, JSON.stringify({ ...project, tools: [inchTool, metricTool, torch, unnamedTool] }))
    await page.getByRole('tab', { name: 'Tools' }).click()
    // Exercise the real browser download adapter without accessing the OS save picker.
    await page.evaluate(() => Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined }))
    const downloadEvent = page.waitForEvent('download')
    await page.getByRole('button', { name: /Export project tools/ }).click()
    const download = await downloadEvent
    const fileName = download.suggestedFilename()
    expect(fileName).toMatch(/-tools\.json$/)
    const exported = await readFile((await download.path())!)
    const library = JSON.parse(exported.toString('utf8')) as ToolLibraryFile
    expect(library.tools).toHaveLength(4)
    expect(library.tools[3]?.name).toBe('')
    expect(library.tools[0]?.presets).toEqual([preset])

    const existingTool = { ...inchTool, maxCutDepth: 0.4, name: 'Existing imperial mill' }
    await seedProject(page, JSON.stringify({ ...project, tools: [existingTool] }))
    const toolsTab = page.getByRole('tab', { name: 'Tools' })
    if (await toolsTab.getAttribute('aria-selected') !== 'true') await toolsTab.click()
    await page.getByRole('button', { name: /Import from library/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Import tools from library' })
    const load = dialog.getByRole('button', { name: /Load library file/ })
    const openFile = async (name: string, buffer: Buffer) => {
      const fileEvent = page.waitForEvent('filechooser')
      await load.click()
      await (await fileEvent).setFiles({ name, mimeType: 'application/json', buffer })
    }
    await openFile('broken.json', Buffer.from('{'))
    await expect(dialog.getByRole('alert')).toHaveText('The file is not valid JSON.')
    await expect(dialog.getByText('Bundled tool library', { exact: true })).toBeVisible()
    expect((await getProject(page)).tools).toEqual([existingTool])

    const incomplete = {
      ...library,
      tools: library.tools.map((tool) => tool.type === 'plasma' ? { ...tool, pierceHeight: undefined } : tool),
    }
    await openFile('missing-height.json', Buffer.from(JSON.stringify(incomplete)))
    await expect(dialog.getByRole('alert')).toHaveText(/pierceHeight.*tool row 3/)
    await expect(dialog.getByText('Bundled tool library', { exact: true })).toBeVisible()
    expect((await getProject(page)).tools).toEqual([existingTool])

    await openFile(fileName, exported)
    const imperialRow = dialog.getByRole('checkbox', { name: /Shop imperial mill/ })
    const metricRow = dialog.getByRole('checkbox', { name: /Shop metric mill/ })
    await expect(imperialRow).toBeEnabled()
    await expect(metricRow).toBeVisible()
    await expect(dialog.getByText('Shop plasma torch')).toHaveCount(0)
    await imperialRow.check()
    await openFile(fileName, exported)
    await expect(imperialRow).not.toBeChecked()
    await imperialRow.check()
    await metricRow.check()
    await expect(dialog.getByText(/T6.*Existing imperial mill.*Shop imperial mill/)).toBeVisible()
    await dialog.getByRole('button', { name: 'Import 2 tools' }).click()
    await expect(dialog).not.toBeVisible()
    const imported = (await getProject(page)).tools as Tool[]
    expect(imported).toHaveLength(3)
    expect(imported[0]).toEqual(existingTool)
    expect(imported[1]).toMatchObject({ name: inchTool.name, units: 'inch', maxCutDepth: 0.8, number: 6 })
    expect(imported[1].presets).toEqual([preset])
    expect(imported[1]).not.toHaveProperty('alreadyImported')
    expect(imported[2]).toMatchObject({ name: metricTool.name, units: 'mm' })
    expect(new Set(imported.map((tool) => tool.id)).size).toBe(3)
    await page.keyboard.press('Control+z')
    await expect.poll(async () => (await getProject(page)).tools).toEqual([existingTool])
  })

  test('opens and closes by button, Escape and backdrop without mutation', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    const trigger = app.page.getByRole('button', { name: /Import from library/ })
    await expect(trigger).toBeVisible()
    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    const initialToolCount = await app.page.locator('.cam-tool-tree .tree-row--feature').count()

    await trigger.click()
    await expect(dialog).toBeVisible()
    const closeXButton = dialog.locator('.dialog-close')
    await expect(closeXButton).toBeVisible()
    const searchInput = dialog.getByRole('searchbox')
    await expect(searchInput).toBeVisible()
    await expect(searchInput).toBeFocused()

    await closeXButton.click()
    await expect(dialog).not.toBeVisible()
    expect(await app.page.locator('.cam-tool-tree .tree-row--feature').count()).toBe(initialToolCount)

    await trigger.click()
    await expect(dialog).toBeVisible()
    await app.page.keyboard.press('Escape')
    await expect(dialog).not.toBeVisible()
    await expect(trigger).toBeFocused()

    await trigger.click()
    await expect(dialog).toBeVisible()
    await app.page.locator('.dialog-backdrop').click({ position: { x: 2, y: 2 } })
    await expect(dialog).not.toBeVisible()
  })

  test('search filters library tools', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    await app.page.getByRole('button', { name: /Import from library/ }).click()

    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()

    const searchInput = dialog.getByRole('searchbox')
    await searchInput.fill('nonexistent-tool-xyz')

    await expect(dialog.getByText(/No library tools match the current filters/)).toBeVisible()

    const clearButton = dialog.getByRole('button', { name: 'Clear filters' })
    await expect(clearButton).toBeVisible()

    await clearButton.click()
    await expect(dialog.locator('.tl-row')).not.toHaveCount(0)
  })

  test('selects and imports a new tool', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()

    const initialCount = await app.page.locator('.cam-tool-tree .tree-row--feature').count()

    await app.page.getByRole('button', { name: /Import from library/ }).click()
    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()

    // Wait for rows to render (either imported or importable).
    await expect(dialog.locator('.tl-row').first()).toBeVisible()

    const importableCheckboxes = dialog.locator('.tl-row:not(.tl-row--imported) .tl-row__check')
    const firstCheckboxCount = await importableCheckboxes.count()
    if (firstCheckboxCount === 0) {
      // Every visible row is already imported — the all-imported banner must be
      // visible AND the imported rows must still be rendered (not replaced).
      await expect(dialog.locator('.tl-banner')).toBeVisible()
      await expect(dialog.locator('.tl-row--imported')).not.toHaveCount(0)
      await app.page.keyboard.press('Escape')
      return
    }

    // Click the first importable row's label area to select
    await importableCheckboxes.first().check()

    // Footer should show selection count and enabled import button
    await expect(dialog.locator('.tl-footer-count')).toContainText('1 tool selected')
    await expect(dialog.getByRole('button', { name: 'Import tool' })).toBeEnabled()

    await dialog.getByRole('button', { name: 'Import tool' }).click()

    // Dialog should close on success
    await expect(dialog).not.toBeVisible()

    const finalCount = await app.page.locator('.cam-tool-tree .tree-row--feature').count()
    expect(finalCount).toBe(initialCount + 1)
  })

  test('imported rows render alongside all-imported banner', async ({ app }) => {
    // Regression: when every filtered entry is already imported the dialog
    // must show a compact banner AND still render each imported row with its
    // disabled checkbox and In-project label — not replace the rows.
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    await app.page.getByRole('button', { name: /Import from library/ }).click()

    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()

    // Wait for rows to render before counting.
    await expect(dialog.locator('.tl-row').first()).toBeVisible()

    // Import every visible importable tool so the next open sees all-imported.
    // A project that already has every tool imported skips this block naturally.
    const importableChecks = dialog.locator('.tl-row:not(.tl-row--imported) .tl-row__check')
    const importCount = await importableChecks.count()
    if (importCount > 0) {
      for (let i = 0; i < importCount; i++) {
        await importableChecks.nth(i).check()
      }
      await dialog.locator('.dialog-footer .btn-primary').click()
      await expect(dialog).not.toBeVisible()

      // Re-open: now every row visible under the current filter should be imported.
      await app.page.getByRole('button', { name: /Import from library/ }).click()
      // Wait for the re-opened dialog's rows to fully render.
      await expect(
        app.page.getByRole('dialog', { name: 'Import tools from library' }).locator('.tl-row').first(),
      ).toBeVisible()
    }

    // Re-query the dialog — this is either the re-opened dialog (import path)
    // or the still-open initial dialog (already-all-imported path).
    const currentDialog = app.page.getByRole('dialog', {
      name: 'Import tools from library',
    })

    // 1. Every visible row must be imported — zero non-imported rows remain.
    await expect(currentDialog.locator('.tl-row:not(.tl-row--imported)')).toHaveCount(0)

    // 2. The compact all-imported banner must be visible with its localized copy.
    await expect(currentDialog.locator('.tl-banner')).toBeVisible()
    await expect(currentDialog.locator('.tl-banner')).toContainText(/already in the project/)

    // 3. Imported rows must remain rendered with a disabled checkbox and
    //    an "In project" status label — the banner augments, not replaces them.
    const importedRows = currentDialog.locator('.tl-row--imported')
    await expect(importedRows.first()).toBeVisible()
    await expect(importedRows.first().locator('.tl-row__check')).toBeDisabled()
    await expect(importedRows.first().locator('.tl-row__status')).toContainText(/In project/)
  })

  test('disables already-imported tools', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()

    // First import a tool
    await app.page.getByRole('button', { name: /Import from library/ }).click()
    let dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    const firstCheckbox = dialog.locator('.tl-row:not(.tl-row--imported) .tl-row__check').first()
    await firstCheckbox.check()
    await dialog.getByRole('button', { name: 'Import tool' }).click()
    await expect(dialog).not.toBeVisible()

    // Re-open the dialog
    await app.page.getByRole('button', { name: /Import from library/ }).click()
    dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })

    // The imported row should now show "In project" with disabled checkbox
    await expect(dialog.locator('.tl-row--imported')).not.toHaveCount(0)
    await expect(dialog.locator('.tl-row--imported .tl-row__status').first()).toContainText(/In project/)
    await expect(dialog.locator('.tl-row--imported .tl-row__check').first()).toBeDisabled()
  })

  test('import button is disabled with no new tools selected', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    await app.page.getByRole('button', { name: /Import from library/ }).click()

    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()

    const importButton = dialog.locator('.dialog-footer .btn-primary')
    await expect(importButton).toBeDisabled()
  })

  test('selected tool remains counted and importable after search hides it', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    await app.page.getByRole('button', { name: /Import from library/ }).click()

    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()

    // Note the name of the first importable entry
    const firstRow = dialog.locator('.tl-row:not(.tl-row--imported)').first()
    const firstName = await firstRow.locator('.tl-row__name').textContent()

    // Select it
    await firstRow.locator('.tl-row__check').check()
    await expect(dialog.locator('.tl-footer-count')).toContainText('1 tool selected')

    // Search for something that hides the selected tool
    await dialog.getByRole('searchbox').fill('nonexistent-tool-xyz')

    // Footer count must still show 1 tool selected (selection survives filter)
    await expect(dialog.locator('.tl-footer-count')).toContainText('1 tool selected')

    // Clear search
    await dialog.getByRole('button', { name: 'Clear filters' }).click()

    // Selected tool reappears and is still selected
    const restoredRow = dialog.locator('.tl-row--selected').first()
    await expect(restoredRow.locator('.tl-row__name')).toContainText(firstName ?? '')

    // Import button should still be enabled with correct count
    await expect(dialog.locator('.tl-footer-count')).toContainText('1 tool selected')
    await expect(dialog.getByRole('button', { name: 'Import tool' })).toBeEnabled()
  })

  test('Tab and Shift+Tab cannot escape the dialog focus trap', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    await app.page.getByRole('button', { name: /Import from library/ }).click()

    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()

    // Start in the search input
    const searchInput = dialog.getByRole('searchbox')
    await expect(searchInput).toBeFocused()

    // Tab forward until we've cycled several times; focus must stay in the dialog
    for (let i = 0; i < 20; i++) {
      await app.page.keyboard.press('Tab')
      // After each Tab, the activeElement must be within the dialog
      const isInDialog = await dialog.evaluate((el, doc) => {
        return el.contains(doc.activeElement)
      }, await app.page.evaluateHandle(() => document))
      expect(isInDialog, `Tab ${i + 1}: focus escaped the dialog`).toBe(true)
    }

    // Shift+Tab backward several times; focus must stay in the dialog
    for (let i = 0; i < 20; i++) {
      await app.page.keyboard.press('Shift+Tab')
      const isInDialog = await dialog.evaluate((el, doc) => {
        return el.contains(doc.activeElement)
      }, await app.page.evaluateHandle(() => document))
      expect(isInDialog, `Shift+Tab ${i + 1}: focus escaped the dialog`).toBe(true)
    }
  })

  test('shows loading state while tool-library.json response is pending', async ({ app }) => {
    // Gate the bundled library response behind a promise so we can observe
    // the loading state before any rows appear.
    let releaseResponse: () => void
    const gate = new Promise<void>((resolve) => {
      releaseResponse = resolve
    })

    await app.page.route('**/tool-library.json', async (route) => {
      await gate
      await route.continue()
    })

    try {
      await app.page.getByRole('tab', { name: 'Tools' }).click()
      await app.page.getByRole('button', { name: /Import from library/ }).click()

      const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
      await expect(dialog).toBeVisible()

      // The loading status must be visible while the response is held.
      await expect(dialog.locator('.tl-status')).toBeVisible()
      await expect(dialog.locator('.tl-spinner')).toBeVisible()
      await expect(dialog.getByText(/Loading tool library/)).toBeVisible()

      // Rows must NOT be present yet.
      await expect(dialog.locator('.tl-row')).toHaveCount(0)

      // Release the response.
      releaseResponse!()

      // Rows must appear after the response resolves.
      await expect(dialog.locator('.tl-row')).not.toHaveCount(0)
    } finally {
      // Always unroute so subsequent tests are not affected.
      await app.page.unroute('**/tool-library.json')
      // If the test failed before releasing, release now so the route
      // handler can exit and the page can continue.
      releaseResponse!()
    }
  })

  test('filter bar and results span the full dialog width', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    await app.page.getByRole('button', { name: /Import from library/ }).click()

    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('.tl-row').first()).toBeVisible()

    // The shared `.dialog-body` is a two-column (320px 1fr) form grid. The
    // tool-library body must override that to a single column, or the filter
    // bar is stranded in a dead 320px column beside a half-width result list.
    const layout = await app.page.evaluate(() => {
      const width = (selector: string) =>
        Math.round(document.querySelector(selector)!.getBoundingClientRect().width)
      return {
        body: width('.dialog-body--tool-library'),
        filters: width('.tl-filters'),
        results: width('.tl-results'),
      }
    })

    expect(layout.filters).toBe(layout.body)
    expect(layout.results).toBe(layout.body)
  })

  test('Escape closes an open filter dropdown before the dialog', async ({ app }) => {
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    await app.page.getByRole('button', { name: /Import from library/ }).click()

    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()

    const typeSelect = dialog.locator('.tl-filter-selects .ui-select').first()
    await typeSelect.locator('.ui-select__trigger').click()
    const dropdown = typeSelect.locator('.ui-select__dropdown')
    await expect(dropdown).toBeVisible()

    // The dropdown must not be clipped by the dialog body's overflow.
    const clipped = await app.page.evaluate(() => {
      const dd = document.querySelector('.dialog--tool-library .ui-select__dropdown')!
      const body = document.querySelector('.dialog-body--tool-library')!
      return dd.getBoundingClientRect().bottom > body.getBoundingClientRect().bottom + 1
        && getComputedStyle(body).overflow !== 'visible'
    })
    expect(clipped).toBe(false)

    // First Escape dismisses the dropdown only.
    await app.page.keyboard.press('Escape')
    await expect(dropdown).toHaveCount(0)
    await expect(dialog).toBeVisible()

    // Second Escape closes the dialog.
    await app.page.keyboard.press('Escape')
    await expect(dialog).not.toBeVisible()
  })

  test('result list scrolls when the library is larger than the dialog', async ({ app }) => {
    // Serve a library big enough to overflow any supported dialog height so
    // the assertion cannot pass by accident on a short bundled list.
    await app.page.route('**/tool-library.json', async (route) => {
      const tools = Array.from({ length: 60 }, (_, i) => ({
        key: `scroll_probe_${i}`,
        name: `Scroll Probe ${i}`,
        units: 'inch',
        type: 'flat_endmill',
        diameter: 0.1 + i * 0.01,
        flutes: 2,
        material: 'carbide',
        defaultRpm: 18000,
        defaultFeed: 30,
        defaultPlungeFeed: 12,
        defaultStepdown: 0.1,
        defaultStepover: 0.4,
        maxCutDepth: 1,
      }))
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ name: 'Scroll Probe', version: '1', tools }),
      })
    })

    try {
      await app.page.getByRole('tab', { name: 'Tools' }).click()
      await app.page.getByRole('button', { name: /Import from library/ }).click()

      const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
      await expect(dialog).toBeVisible()
      await expect(dialog.locator('.tl-row')).toHaveCount(60)

      const results = dialog.locator('.tl-results')
      const scroll = await results.evaluate((el) => {
        el.scrollTop = el.scrollHeight
        return {
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          scrollTop: el.scrollTop,
        }
      })

      // The list overflows and the results region — not the page — absorbs it.
      expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight)
      expect(scroll.scrollTop).toBeGreaterThan(0)

      // The last row is reachable, and the footer stays put while scrolling.
      await expect(dialog.locator('.tl-row').last()).toBeInViewport()
      await expect(dialog.locator('.dialog-footer')).toBeInViewport()
      await expect(dialog.locator('.tl-filters')).toBeInViewport()
    } finally {
      await app.page.unroute('**/tool-library.json')
    }
  })
})

test.describe('Tool library import dialog — tablet', () => {
  test.use({
    viewport: { width: 1024, height: 768 },
    hasTouch: true,
  })

  test('enters tablet shell mode with touch targets and scrolling results', async ({ app }) => {
    // The app shell must reflect tablet mode (width >= 900 + pointer: coarse).
    const shell = app.page.locator('.app-shell')
    await expect(shell).toHaveAttribute('data-shell-mode', 'tablet')

    // On tablet the right panel is a hidden slide-in drawer — open it first.
    await app.page.getByRole('button', { name: 'Open operations panel' }).click()
    await app.page.getByRole('tab', { name: 'Tools' }).click()
    const toolActions = [
      ['Add tool', 'tool-add'],
      ['Import from library…', 'tool-library-import'],
      ['Export project tools…', 'tool-library-export'],
    ]
    const actionRows: number[] = []
    for (const [name, icon] of toolActions) {
      const action = app.page.getByRole('button', { name, exact: true })
      await expect(action).toBeInViewport()
      await expect(action).toHaveAttribute('title', name)
      await expect(action).toHaveText('')
      await expect(action.locator('svg use')).toHaveAttribute('href', new RegExp('#' + icon + '$'))
      const box = (await action.boundingBox())!
      expect(box.width).toBeGreaterThanOrEqual(44)
      expect(box.height).toBeGreaterThanOrEqual(44)
      actionRows.push(box.y)
    }
    expect(new Set(actionRows).size).toBe(1)
    await app.page.getByRole('button', { name: /Import from library/ }).click()

    const dialog = app.page.getByRole('dialog', { name: 'Import tools from library' })
    await expect(dialog).toBeVisible()
    const loadAction = dialog.getByRole('button', { name: /Load library file/ })
    await expect(loadAction).toBeInViewport()
    expect((await loadAction.boundingBox())!.height).toBeGreaterThanOrEqual(44)

    // Footer must be visible and in the viewport.
    const footer = dialog.locator('.dialog-footer')
    await expect(footer).toBeVisible()
    await expect(footer).toBeInViewport()

    // The results region must be configured as the vertical overflow owner.
    const results = dialog.locator('.tl-results')
    const overflowY = await results.evaluate((el) => window.getComputedStyle(el).overflowY)
    expect(['auto', 'scroll']).toContain(overflowY)

    // #527: rows render after the dialog opens, and under parallel workers
    // the measurements below raced that render — both heights read 140, the
    // empty list's min-height — so the scroll assertion silently tested
    // nothing. Wait until the populated list actually overflows before
    // measuring it; a timeout here is the regression this test guards
    // against, not a product bug it should paper over.
    await expect.poll(
      () => results.evaluate((el) => el.scrollHeight > el.clientHeight),
      { message: 'results list should overflow its container once rows render' },
    ).toBe(true)

    // The results region must be the element that actually overflows —
    // never the dialog body, the form, or the page. `scrollHeight >=
    // clientHeight` is true of every element and would pass even if the
    // rows were silently clipped, so assert the region is strictly taller
    // than its box and that scrolling it moves.
    const scrollHeight = await results.evaluate((el) => el.scrollHeight)
    const clientHeight = await results.evaluate((el) => el.clientHeight)
    expect(scrollHeight).toBeGreaterThan(clientHeight)

    const scrollTop = await results.evaluate((el) => {
      el.scrollTop = el.scrollHeight
      return el.scrollTop
    })
    expect(scrollTop).toBeGreaterThan(0)

    // Representative interactive targets must be >= 44 CSS px.
    // Search input — touch-sized on tablet.
    const searchInput = dialog.getByRole('searchbox')
    const searchBox = await searchInput.boundingBox()
    expect(searchBox).not.toBeNull()
    expect(searchBox!.height).toBeGreaterThanOrEqual(44)

    // Footer action buttons.
    const cancelBtn = dialog.locator('.dialog-footer .btn-secondary')
    const cancelBox = await cancelBtn.boundingBox()
    expect(cancelBox).not.toBeNull()
    expect(cancelBox!.height).toBeGreaterThanOrEqual(44)

    const importBtn = dialog.locator('.dialog-footer .btn-primary')
    const importBox = await importBtn.boundingBox()
    expect(importBox).not.toBeNull()
    expect(importBox!.height).toBeGreaterThanOrEqual(44)

    // Both footer buttons must be in the viewport.
    await expect(cancelBtn).toBeInViewport()
    await expect(importBtn).toBeInViewport()
  })
})


test('plasma tool editor persists consumable fields and hides milling controls (#955)', async ({ app }) => {
  // Plasma is only a tool type in a plasma project (#1028); the type is chosen
  // when a project is created (issue #1046), so this one is seeded with it.
  await seedProjectType(app.page, 'plasma')
  await app.page.getByRole('tab', { name: 'Tools' }).click()
  await app.page.getByRole('button', { name: 'Add tool', exact: true }).click()
  const panel = app.page.locator('.cam-tool-properties')
  const field = (label: string) => panel.locator('.properties-field').filter({ has: app.page.getByText(label, { exact: true }) })
  await field('Units').locator('.ui-select__trigger').click()
  await field('Units').getByRole('option', { name: 'Millimeters', exact: true }).click()
  await field('Type').locator('.ui-select__trigger').click()
  await field('Type').getByRole('option', { name: 'Plasma', exact: true }).click()
  // A torch keeps a Plunge feed: its drop feed from pierce height to cut height
  // (#983). The label carries no unit, like every other field of the tool.
  for (const label of ['Kerf width', 'Cut feed', 'Plunge feed', 'Pierce height', 'Cut height', 'Pierce delay (s)', 'QtPlasmaC material number (optional)']) {
    await expect(panel.getByLabel(label, { exact: true })).toBeVisible()
  }
  for (const label of ['Diameter', 'Flutes', 'Material', 'Default RPM', 'Default feed', 'Stepdown', 'Max cut depth', 'Stepover ratio']) {
    await expect(panel.getByText(label, { exact: true })).toHaveCount(0)
  }
  // The example's values, the drop feed of 300 mm/min among them.
  for (const [label, value] of [['Kerf width', '1.4'], ['Cut feed', '5560'], ['Plunge feed', '300'], ['Pierce height', '3.8'],
    ['Cut height', '1.5'], ['Pierce delay (s)', '0.2']]) {
    await expect(panel.getByLabel(label, { exact: true })).toHaveValue(value)
  }
  await expect(panel.getByLabel('QtPlasmaC material number (optional)')).toHaveValue('')
  for (const [label, value] of [['Name', 'Plasma 45 A'], ['Kerf width', '1.2'], ['Cut feed', '2200'],
    ['Pierce height', '3.8'], ['Cut height', '1.5'], ['Pierce delay (s)', '0.65']]) {
    await panel.getByLabel(label, { exact: true }).fill(value)
    await panel.getByLabel(label, { exact: true }).press('Tab')
  }
  await panel.getByLabel('QtPlasmaC material number (optional)').fill('12')
  const project = await getProject(app.page)
  const tools = project.tools as Array<Record<string, unknown>>
  const plasma = tools.find((tool) => tool.name === 'Plasma 45 A')!
  expect(plasma).toMatchObject({ type: 'plasma', diameter: 1.2, defaultFeed: 2200,
    pierceHeight: 3.8, cutHeight: 1.5, pierceDelay: 0.65, qtplasmacMaterialNumber: 12 })
  await field('Units').locator('.ui-select__trigger').click()
  await field('Units').getByRole('option', { name: 'Inches', exact: true }).click()
  const inchProject = await getProject(app.page)
  const inch = (inchProject.tools as Array<Record<string, unknown>>).find((tool) => tool.id === plasma.id)!
  expect(inch.cutHeight as number).toBeCloseTo(1.5 / 25.4, 9)
  expect(inch.pierceDelay).toBe(0.65)
  expect(inch.qtplasmacMaterialNumber).toBe(12)
  await seedProject(app.page, JSON.stringify(inchProject))
  await app.page.locator('.cam-tool-tree .tree-row--feature').filter({ hasText: 'Plasma 45 A' }).click()
  await expect(panel.getByLabel('Pierce delay (s)')).toHaveValue('0.65')
  await expect(panel.getByLabel('QtPlasmaC material number (optional)')).toHaveValue('12')
  await panel.getByLabel('QtPlasmaC material number (optional)').fill('')
  const cleared = await getProject(app.page)
  expect((cleared.tools as Array<Record<string, unknown>>).find((tool) => tool.id === plasma.id)!.qtplasmacMaterialNumber).toBeUndefined()
})

test('creates a bowl/tray bit and runs one shallow Pocket through simulation and export', async ({ app, ui }) => {
  const { page } = app
  const base = newProject('Shallow tray', 'inch')
  base.featureDefinitions.tray = {
    id: 'tray',
    kind: 'rect',
    profile: rectProfile(0.75, 0.75, 2.5, 1.5),
    dimensions: [],
    operation: 'subtract',
    text: null,
    stl: null,
  }
  base.features = [{
    id: 'tray',
    name: 'Tray',
    definitionId: 'tray',
    transform: IDENTITY_MATRIX,
    constraints: [],
    folderId: null,
    authoringFace: 'top',
    z_top: 0.75, z_bottom: 0.25,
    visible: true, locked: false,
  }]
  base.featureTree = [{ type: 'feature', featureId: 'tray' }]
  await seedProject(page, JSON.stringify({
    ...base, meta: { ...base.meta, machineDefinitions: undefined, machineId: 'grbl' },
  }))
  await page.getByRole('tab', { name: 'Tools' }).click()
  await page.getByRole('button', { name: 'Add tool', exact: true }).click()
  const toolPanel = page.locator('.cam-tool-properties')
  const type = toolPanel.locator('.properties-field').filter({ has: page.getByText('Type', { exact: true }) })
  await type.locator('.ui-select__trigger').click()
  await type.getByRole('option', { name: 'Bowl / tray', exact: true }).click()
  await expect(toolPanel.getByRole('img', { name: 'Cutter section' })).toBeVisible()
  for (const [label, value] of [['Name', 'Tray cutter'], ['Diameter', '0.75'], ['Cutting length', '0.625'],
    ['Corner radius', '0.25'], ['Stepover ratio', '0.29']]) {
    const field = toolPanel.getByLabel(label, { exact: true })
    await field.fill(value)
    await field.press('Tab')
  }
  const editorSave = await getProject(page) as unknown as Project
  const cutter = editorSave.tools.find(({ name }) => name === 'Tray cutter')!
  expect(cutter).toMatchObject({ type: 'bowl_tray', diameter: 0.75, cornerRadius: 0.25, cuttingLength: 0.625 })

  const menu = await openRowContextMenu(page, page.locator('[data-feature-id=tray]'))
  await ui.contextMenu.item(menu, 'Create operation').hover()
  await clickMenuItem(ui.contextMenu.submenu(page), 'Create pocket')
  const select = ui.cam.operationField(page, 'Tool')
  await select.locator('.ui-select__trigger').click()
  await select.getByRole('option', { name: /^Tray cutter/ }).click()
  await ui.cam.operationGroup(page, 'Strategy').click()
  await expect(page.getByText('Maximum stepover ratio for a flat floor: 0.333')).toBeVisible()
  const save = await getProject(page) as unknown as Project
  expect(save.version).toBe('3.4')
  expect(save.operations).toHaveLength(1)
  expect(save.operations[0]).toMatchObject({
    kind: 'pocket', toolRef: null, enabled: false,
    bowlTrayToolState: { toolRef: cutter.id, enabled: true },
  })

  await seedProject(page, JSON.stringify(save))
  const row = ui.operations.rowByName(page, 'Pocket Rough')
  if (!(await row.evaluate((element) => element.classList.contains('tree-row--selected')))) await row.click()
  await expect(ui.cam.operationField(page, 'Tool')).toContainText('Tray cutter')
  await expect(ui.generation.gearStatus(page)).toHaveAttribute('aria-label', /up to date/, { timeout: 30_000 })
  await ui.viewMenu.tabSimulation(page).click()
  await ui.simSetup.modeSelected(page).click()
  await expect(ui.simSetup.playTool(page)).toBeEnabled({ timeout: 30_000 })
  await ui.simSetup.playTool(page).click()
  await expect(ui.simSetup.viewport(page)).toHaveAttribute('data-simulation-playback-surface', 'heightfield')

  await ui.operations.headerExportButton(page).click()
  await expect(ui.exportDialog.exportButton(page)).toBeEnabled()
  await ui.exportDialog.root(page).getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(ui.exportDialog.root(page)).toBeHidden()

  const strategy = ui.cam.operationGroup(page, 'Strategy')
  if (await strategy.getAttribute('aria-expanded') === 'false') await strategy.click()
  const stepover = ui.cam.operationField(page, 'Stepover ratio').locator('input')
  await stepover.fill('0.8')
  await stepover.press('Tab')
  await expect(page.getByText(/This stepover may leave ridges on the floor/).first()).toBeVisible()
  await ui.operations.headerExportButton(page).click()
  await expect(ui.exportDialog.exportButton(page)).toBeEnabled()
})

test('shows explicit and automatic cutter numbers in the Tools editor and operation picker', async ({ app, ui }) => {
  const page = app.page
  await seedCamQuickOperationProject(page)
  const project = await getProject(page)
  const rough = { ...defaultTool('mm'), name: 'Rough cutter' }
  const finish = { ...defaultTool('mm', 2), name: 'Finish cutter' }
  await seedProject(page, JSON.stringify({ ...project, tools: [rough, finish] }))

  await page.getByRole('tab', { name: 'Tools' }).click()
  await page.locator('.cam-tool-tree .tree-row').filter({ hasText: 'Rough cutter' }).click()
  const number = page.getByRole('textbox', { name: 'T-number' })
  await expect(number).toHaveAttribute('placeholder', 'T1 (automatic)')
  await number.fill('2.5')
  await number.press('Enter')
  await expect(page.getByText(/Enter a positive whole number/)).toBeVisible()
  expect((await getProject(page)).tools[0]?.number).toBeUndefined()
  await number.fill('2')
  await expect(page.getByText(/T2.*Rough cutter.*Finish cutter.*export them together/)).toBeVisible()
  await number.fill('6')
  await number.press('Enter')
  await expect.poll(async () => (await getProject(page)).tools[0]?.number).toBe(6)

  const menu = await openRowContextMenu(page, rowByName(page, 'Machinable Add'))
  await ui.contextMenu.item(menu, 'Create operation').hover()
  await clickMenuItem(ui.contextMenu.submenu(page), 'Create outside route')
  const selector = ui.cam.operationField(page, 'Tool')
  await selector.locator('.ui-select__trigger').click()
  await expect(selector.getByRole('option', { name: 'Rough cutter · T6', exact: true })).toBeVisible()
  await expect(selector.getByRole('option', { name: 'Finish cutter · T2 (automatic)', exact: true })).toBeVisible()
})

test('applies presets on selection and returns to the cutter defaults', async ({ app, ui }) => {
  const page = app.page
  await seedCamQuickOperationProject(page)
  const base = await getProject(page)
  const tool = { ...defaultTool('mm'), name: '6 mm endmill', diameter: 6 }
  await seedProject(page, JSON.stringify({ ...withShallowMachinableAdd(base), tools: [tool] }))
  await page.getByRole('tab', { name: 'Tools' }).click()
  const editor = page.getByRole('region', { name: 'Material presets' })

  await editor.getByRole('button', { name: 'Add preset' }).click()
  await expect(editor.getByLabel('Feed (mm/min)', { exact: true })).toHaveValue(String(tool.defaultFeed))
  await editor.getByLabel('Preset name').fill('Wood')
  await editor.getByLabel('Stepdown (mm)').fill('3')
  await editor.getByLabel('RPM', { exact: true }).fill('16000')
  await editor.getByRole('button', { name: 'Save preset' }).click()

  await editor.getByRole('button', { name: 'Add preset' }).click()
  await editor.getByLabel('Preset name').fill('wood')
  await editor.getByRole('button', { name: 'Save preset' }).click()
  await expect(editor.getByRole('alert')).toHaveText('This tool already has a preset with that name.')
  await editor.getByLabel('Preset name').fill('Aluminium')
  await editor.getByLabel('Stepdown (mm)').fill('0.4')
  await editor.getByLabel('RPM', { exact: true }).fill('9000')
  await editor.getByRole('button', { name: 'Save preset' }).click()

  const menu = await openRowContextMenu(page, rowByName(page, 'Machinable Add'))
  await ui.contextMenu.item(menu, 'Create operation').hover()
  await clickMenuItem(ui.contextMenu.submenu(page), 'Create outside route')
  const properties = page.locator('.cam-operation-properties')
  const cutterField = ui.cam.operationField(page, 'Tool')
  await cutterField.locator('.ui-select__trigger').click()
  await cutterField.getByRole('option', { name: /^6 mm endmill/ }).click()
  const picker = properties.getByRole('combobox', { name: 'Preset', exact: true })
  const currentOperation = async () => (await getProject(page)).operations[0]
  const defaults = (await currentOperation())!
  await expect(picker.locator('option').first()).toHaveText('No preset')
  await picker.selectOption({ label: 'Aluminium' })
  expect(await currentOperation()).toMatchObject({ toolRef: tool.id, rpm: 9000 })
  expect((await currentOperation())?.stepdown).toBeCloseTo(0.4 / 25.4, 9)
  await page.keyboard.press('Control+z')
  await expect.poll(async () => (await currentOperation())?.rpm).toBe(defaults.rpm)
  await picker.selectOption({ label: 'Aluminium' })
  await picker.selectOption({ label: 'No preset' })
  expect(await currentOperation()).toMatchObject({
    toolRef: tool.id, rpm: defaults.rpm, feed: defaults.feed, stepdown: defaults.stepdown,
  })
  await picker.selectOption({ label: 'Aluminium' })

  await page.getByRole('tab', { name: 'Tools' }).click()
  await editor.getByRole('combobox', { name: 'Preset', exact: true }).selectOption('Aluminium')
  await editor.getByRole('button', { name: 'Edit preset' }).click()
  await editor.getByLabel('RPM', { exact: true }).fill('8200')
  await editor.getByRole('button', { name: 'Save preset' }).click()
  expect((await currentOperation())?.rpm).toBe(9000)
  const saved = await getProject(page)
  await seedProject(page, JSON.stringify(saved))
  expect((await currentOperation())?.rpm).toBe(9000)
  expect((await getProject(page)).tools[0]?.presets).toMatchObject([{ name: 'Wood' }, { name: 'Aluminium', rpm: 8200 }])
  await editor.getByRole('combobox', { name: 'Preset', exact: true }).selectOption('Wood')
  await editor.getByRole('button', { name: 'Remove preset' }).click()
  expect((await getProject(page)).tools[0]?.presets?.map(({ name }: { name: string }) => name)).toEqual(['Aluminium'])
  await page.getByRole('tab', { name: 'Operations' }).click()
  await expect(picker.locator('option:checked')).toHaveText('Custom settings')
  await picker.selectOption({ label: 'Aluminium' })
  expect((await currentOperation())?.rpm).toBe(8200)
  await picker.selectOption({ label: 'No preset' })
  expect((await currentOperation())?.rpm).toBe(defaults.rpm)
})

test('applies a cutter preset to a CAM Plan draft before creating the operation', async ({ app }) => {
  const page = app.page
  await seedCamQuickOperationProject(page)
  const base = await getProject(page)
  const tool = {
    ...defaultTool('inch'), name: 'Shop plan mill', diameter: 0.25,
    presets: [{ name: 'Aluminium', feed: 19, plungeFeed: 8, rpm: 9300, stepdown: 0.02, stepover: 0.29 }],
  }
  await seedProject(page, JSON.stringify({ ...withShallowMachinableAdd(base), tools: [tool] }))
  await page.getByRole('tab', { name: 'Operations' }).click()
  await page.getByRole('button', { name: 'Plan', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'CAM Plan' })
  const editor = dialog.locator('.cam-plan-editor')
  const cutterField = editor.locator('.cam-plan-field').filter({ has: page.getByText('Tool', { exact: true }) })
  await cutterField.locator('.ui-select__trigger').click()
  await cutterField.getByRole('option', { name: /^Shop plan mill/ }).click()
  const picker = editor.getByRole('combobox', { name: 'Preset', exact: true })
  await expect(picker.locator('option').first()).toHaveText('No preset')
  await picker.selectOption({ label: 'Aluminium' })
  await picker.selectOption({ label: 'No preset' })
  await picker.selectOption({ label: 'Aluminium' })
  expect((await getProject(page)).operations).toHaveLength(0)
  await dialog.getByRole('button', { name: /^Create \d+ operations$/ }).click()
  await expect(dialog).not.toBeVisible()
  expect((await getProject(page)).operations).toContainEqual(expect.objectContaining({
    toolRef: tool.id, feed: 19, plungeFeed: 8, rpm: 9300,
  }))
})

test('milling operation selector excludes plasma consumables (#955)', async ({ app, ui }) => {
  await seedCamQuickOperationProject(app.page)
  const project = await getProject(app.page)
  const tools = project.tools as Array<Record<string, unknown>>
  tools.unshift({ ...tools[0], id: 'plasma-ui', name: 'Plasma excluded', type: 'plasma', diameter: 1.2,
    defaultFeed: 2200, pierceHeight: 3.8, cutHeight: 1.5, pierceDelay: 0.65 })
  await seedProject(app.page, JSON.stringify(project))
  // The fixture has geometry; create an operation through its context menu.
  const menu = await openRowContextMenu(app.page, rowByName(app.page, 'Machinable Add'))
  await ui.contextMenu.item(menu, 'Create operation').hover()
  await clickMenuItem(ui.contextMenu.submenu(app.page), 'Create outside route')
  await expect(ui.operations.rows(app.page)).toHaveCount(1)
  const selector = ui.cam.operationField(app.page, 'Tool')
  await expect(selector).toBeVisible()
  await selector.locator('.ui-select__trigger').click()
  await expect(selector.getByRole('option', { name: 'Plasma excluded', exact: true })).toHaveCount(0)
  await expect(selector.getByRole('option')).not.toHaveCount(1)
})


test('bundled plasma consumable filters and imports with starting settings (#955)', async ({ app }) => {
  // The library only offers torches in a plasma project (#1028).
  await seedProjectType(app.page, 'plasma')
  await app.page.getByRole('tab', { name: 'Tools' }).click()
  await app.page.getByRole('button', { name: /Import from library/ }).click()
  const dialog = app.page.getByRole('dialog')
  await dialog.locator('.tl-filter-selects .ui-select__trigger').first().click()
  await dialog.getByRole('option', { name: 'Plasma', exact: true }).click()
  await dialog.locator('.tl-filter-selects .ui-select__trigger').nth(1).click()
  await dialog.getByRole('option', { name: 'mm', exact: true }).click()
  const row = dialog.locator('.tl-row').filter({ hasText: '45 A Plasma' })
  await expect(row).toHaveCount(1)
  await row.getByRole('checkbox').check()
  await dialog.getByRole('button', { name: 'Import tool', exact: true }).click()
  const project = await getProject(app.page)
  expect((project.tools as Array<Record<string, unknown>>).find((tool) => tool.type === 'plasma')).toMatchObject({
    diameter: 1.4, defaultFeed: 5560, defaultPlungeFeed: 300, pierceHeight: 3.8, cutHeight: 1.5, pierceDelay: 0.2,
  })
})

test('milling creation with only plasma tools and no library remains unassigned (#955)', async ({ app, ui }) => {
  await app.page.route('**/tool-library.json', (route) => route.fulfill({ json: { tools: [] } }))
  await seedCamQuickOperationProject(app.page)
  const project = await getProject(app.page)
  const tools = project.tools as Array<Record<string, unknown>>
  project.tools = [{ ...tools[0], id: 'only-plasma', type: 'plasma', defaultFeed: 5560,
    diameter: 1.4, pierceHeight: 3.8, cutHeight: 1.5, pierceDelay: 0.2 }]
  await seedProject(app.page, JSON.stringify(project))
  const menu = await openRowContextMenu(app.page, rowByName(app.page, 'Machinable Add'))
  await ui.contextMenu.item(menu, 'Create operation').hover()
  await clickMenuItem(ui.contextMenu.submenu(app.page), 'Create outside route')
  // The click returns before the store holds the new operation (#1166).
  await expect.poll(
    async () => ((await getProject(app.page)).operations as unknown[]).length,
    { message: 'the outside route should be created' },
  ).toBe(1)
  const current = await getProject(app.page)
  expect((current.operations as Array<Record<string, unknown>>)[0].toolRef).toBeNull()
})

test('imports a point-cutting roundover for Direct Follow Line and verifies its posted stock', async ({ app, ui }, testInfo) => {
  test.setTimeout(120_000)
  const { page } = app
  const project = await page.evaluate(async () => {
    const fixtureUrl = '/src/test/pointRoundoverFixture.ts'
    const { pointRoundoverProject } = await window.__pcImport(fixtureUrl) as typeof import('../src/test/pointRoundoverFixture')
    return pointRoundoverProject()
  })
  const [operation] = project.operations
  await seedProject(page, JSON.stringify({ ...project, tools: [], operations: [{ ...operation, toolRef: null }] }))

  const toolsTab = page.getByRole('tab', { name: 'Tools' })
  if (await toolsTab.getAttribute('aria-selected') !== 'true') await toolsTab.click()
  await page.getByRole('button', { name: /Import from library/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Import tools from library' })
  await dialog.getByRole('checkbox', { name: /Point-cutting Roundover Bit/ }).check()
  await dialog.getByRole('button', { name: 'Import tool', exact: true }).click()
  await expect(dialog).toBeHidden()
  const imported = (await getProject(page) as unknown as Project).tools[0]
  expect(imported).toMatchObject({ type: 'point_roundover', diameter: 0.5, cuttingLength: 0.5 })

  await page.locator('.cam-tool-tree .tree-row--feature').filter({ hasText: 'Point-cutting Roundover Bit' }).click()
  const toolPanel = page.locator('.cam-tool-properties')
  await expect(toolPanel.getByRole('img', { name: 'Cutter section' })).toBeVisible()
  await expect(toolPanel.getByText(/roundover radius is half the cutting diameter/)).toBeVisible()

  const operationsTab = page.getByRole('tab', { name: 'Operations' })
  if (await operationsTab.getAttribute('aria-selected') !== 'true') await operationsTab.click()
  const row = ui.operations.rowByName(page, 'Roundover')
  if (!(await row.evaluate((element) => element.classList.contains('tree-row--selected')))) await row.click()
  const toolField = ui.cam.operationField(page, 'Tool')
  await toolField.locator('.ui-select__trigger').click()
  await toolField.getByRole('option', { name: /Point-cutting Roundover Bit/ }).click()

  const saved = await getProject(page)
  expect(saved.version).toBe('3.5')
  expect((saved.operations as unknown[])[0]).toMatchObject({
    toolRef: null, enabled: false, pointRoundoverToolState: { toolRef: imported.id, enabled: true },
  })
  await seedProject(page, JSON.stringify(saved))
  if (!(await row.evaluate((element) => element.classList.contains('tree-row--selected')))) await row.click()
  await expect(toolField).toContainText('Point-cutting Roundover Bit')
  await ui.viewMenu.tabSimulation(page).click()
  await ui.verify.modeButton(page).click()
  await ui.verify.comparison(page).selectOption('internalExported')
  await expect(ui.verify.tolerance(page)).toHaveValue('0.0005')
  await ui.verify.run(page).click()
  await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'done', { timeout: 60_000 })
  await expect(ui.verify.operation(page, operation.id)).toHaveAttribute('data-verify-verdict', 'verified')
  await expect(ui.simSetup.viewport(page)).toHaveAttribute('data-verify-overlay', 'cells')
  await page.screenshot({ path: testInfo.outputPath('point-roundover-verify.png') })
})

test('filters, imports, and edits a tapered ball endmill with section preview and unit conversion', async ({ app }) => {
  const { page } = app
  await page.getByRole('tab', { name: 'Tools' }).click()
  await page.getByRole('button', { name: /Import from library/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Import tools from library' })
  await expect(dialog).toBeVisible()

  await dialog.locator('.tl-filter-selects .ui-select__trigger').first().click()
  await dialog.getByRole('option', { name: 'Tapered ball endmill', exact: true }).click()
  const row = dialog.locator('.tl-row').filter({ hasText: '1/16" Tip (R1/32") 5° Tapered Ball Endmill' })
  await expect(row).toHaveCount(1)
  await expect(row.locator('.tl-row__meta')).toContainText('R0.0313 in · 5°')
  await row.getByRole('checkbox').check()
  await dialog.getByRole('button', { name: 'Import tool', exact: true }).click()
  await expect(dialog).toBeHidden()

  await page.locator('.cam-tool-tree .tree-row--feature').filter({ hasText: '1/16" Tip (R1/32") 5° Tapered Ball Endmill' }).click()
  const toolPanel = page.locator('.cam-tool-properties')
  await expect(toolPanel.getByRole('img', { name: 'Cutter section' })).toBeVisible()
  await expect(toolPanel.getByLabel('Shank diameter', { exact: true })).toHaveValue('0.25')
  await expect(toolPanel.getByLabel('Tip radius', { exact: true })).toHaveValue('0.0313')
  await expect(toolPanel.getByLabel('Side taper angle (°)', { exact: true })).toHaveValue('5')
  await expect(toolPanel.getByLabel('Cutting length', { exact: true })).toHaveValue('1.25')

  const tipInput = toolPanel.getByLabel('Tip radius', { exact: true })
  await tipInput.fill('0.0625')
  await tipInput.press('Tab')
  await expect.poll(async () => {
    const tools = (await getProject(page)).tools as Array<Record<string, unknown>>
    return tools.find((tool) => tool.type === 'tapered_ball_endmill')?.tipRadius
  }).toBeCloseTo(0.0625, 9)

  const unitsField = toolPanel.locator('.properties-field').filter({ has: page.getByText('Units', { exact: true }) })
  await unitsField.locator('.ui-select__trigger').click()
  await unitsField.getByRole('option', { name: 'Millimeters', exact: true }).click()
  const converted = ((await getProject(page)).tools as Array<Record<string, unknown>>)
    .find((tool) => tool.type === 'tapered_ball_endmill')!
  expect(converted.units).toBe('mm')
  expect(converted.tipRadius as number).toBeCloseTo(0.0625 * 25.4, 6)
  expect(converted.taperAngle).toBe(5)
  expect(converted.cuttingLength as number).toBeCloseTo(1.25 * 25.4, 6)
})
