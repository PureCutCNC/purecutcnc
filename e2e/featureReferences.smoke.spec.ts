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
 *
 * ─────────────────────────────────────────────────────────────────────
 * Phase 4 Browser Smoke — Feature References wiring + DOM integrity
 *
 * Built on the shared fixture + selectors + helpers scaffolding.
 * Contains NO inline DOM selectors — every selector comes from the
 * `ui` module (e2e/selectors.ts).
 *
 * NON-GOALS: no geometry assertions, no pixel/screenshot diffing,
 * no WebGL canvas-content checks, no Tauri file dialogs.
 * ─────────────────────────────────────────────────────────────────────
 */

import { BASE_PROJECT_VERSION, type Project } from '../src/types/project'
import { test, expect } from './fixtures'
import { buildLinkedProjectJson, seedLinkedProject } from './featureReferences.helpers'
import {
  seedProject,
  getProject,
  getPendingMove,
  completePendingMove,
  openRowContextMenu,
  clickMenuItem,
  rowByName,
  featureRowCount,
} from './helpers'

// ── Spec ────────────────────────────────────────────────────────────

test.describe('Feature references browser smoke', () => {
  test('self-intersection warning follows linked geometry through edit, selection and undo (#1443)', async ({ app, ui }) => {
    const { page } = app
    await seedLinkedProject(page)
    const a = ui.tree.rowByName(page, 'Linked A')
    const b = ui.tree.rowByName(page, 'Linked B')
    const warning = ui.properties.text(page, /This profile self-intersects/)
    await a.click()
    await expect(a).toHaveClass(/tree-row--selected/)
    await expect(warning).toBeHidden()
    await page.evaluate(async () => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      const { project, updateFeature } = useProjectStore.getState()
      const { profile, dimensions } = project.featureDefinitions['def-linked']
      // Swap the first two corners of the rectangle to make a bow tie.
      const [first, second, ...rest] = profile.segments
      updateFeature('f-linked-a', {
        kind: 'composite',
        sketch: {
          profile: { ...profile, segments: [second, first, ...rest] },
          origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions, constraints: [],
        },
      })
    })
    await expect(warning).toBeVisible()
    await b.click()
    await expect(b).toHaveClass(/tree-row--selected/)
    await expect(warning).toBeVisible()
    await page.evaluate(async () => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      useProjectStore.getState().undo()
    })
    await b.click()
    await expect(b).toHaveClass(/tree-row--selected/)
    await expect(warning).toBeHidden()
  })

  // ── 1. Boots clean and feature-tree drag ──────────────────────

  test('HTML5 drag reorders project features and folders', async ({ app, ui }) => {
    // The default project must boot with a canvas and feature tree before seeding.
    await expect(ui.canvas.any(app.page)).toBeAttached()
    await expect(ui.tree.rows(app.page).first()).toBeAttached()
    await seedLinkedProject(app.page)

    await rowByName(app.page, 'Linked B').dragTo(rowByName(app.page, 'Linked A'))
    await expect(ui.tree.featureRows(app.page).nth(0)).toContainText('Linked B')
    await expect(ui.tree.featureRows(app.page).nth(1)).toContainText('Linked A')

    await ui.tree.addFolderButton(app.page).click()
    await ui.tree.addFolderButton(app.page).click()
    await expect(ui.tree.folderRows(app.page)).toHaveCount(2)

    await ui.tree.folderRowByName(app.page, 'Folder 2')
      .dragTo(ui.tree.folderRowByName(app.page, 'Folder 1'))
    await expect(ui.tree.folderRows(app.page).nth(0)).toContainText('Folder 2')
    await expect(ui.tree.folderRows(app.page).nth(1)).toContainText('Folder 1')
  })

  // ── 2. Linked badge renders on the right rows ──────────────────

  test('linked badge visible on linked rows, absent on independent/unique', async ({ app, ui }) => {
    await seedLinkedProject(app.page)
    await expect(ui.tree.featureRows(app.page)).toHaveCount(4)

    // 2 badges: Linked A + Linked B sharing def-linked
    await expect(ui.badge.linked(app.page)).toHaveCount(2)

    for (const b of await ui.badge.linked(app.page).all()) {
      // Badge is visible (not zero-size, not blank)
      const box = await b.boundingBox()
      expect(box, 'linked badge should have non-zero bounding box').not.toBeNull()
      expect(box!.width, 'badge width > 0').toBeGreaterThan(0)
      expect(box!.height, 'badge height > 0').toBeGreaterThan(0)

      // The #link glyph resolves (SVG <use> element with href to icons.svg#link)
      const useEl = ui.badge.icon(b)
      await expect(useEl).toBeAttached()
      const href = await useEl.getAttribute('href')
      expect(href, 'badge icon should reference #link').toContain('#link')
    }

    // Independent and unique rows should NOT have linked badges
    await expect(ui.badge.linkedInRow(rowByName(app.page, 'Independent'))).toHaveCount(0)
    await expect(ui.badge.linkedInRow(rowByName(app.page, 'Former Link'))).toHaveCount(0)
  })

  // ── 3. Row layout intact ───────────────────────────────────────

  test('row layout — actions sit on same row as label, guarding overflow regression', async ({ app, ui }) => {
    await seedLinkedProject(app.page)

    const row = rowByName(app.page, 'Linked A')
    const labelBox = await ui.tree.labelWrap(row).boundingBox()
    const actionsBox = await ui.tree.actions(row).boundingBox()

    expect(labelBox, 'label should have bounding box').not.toBeNull()
    expect(actionsBox, 'actions should have bounding box').not.toBeNull()

    // Vertical centers within 5px → same visual row
    const labelMidY = labelBox!.y + labelBox!.height / 2
    const actionsMidY = actionsBox!.y + actionsBox!.height / 2
    expect(Math.abs(labelMidY - actionsMidY), 'label and actions should be on same row').toBeLessThan(5)
  })

  // ── 4. Make Unique unwires the link ─────────────────────────────

  test('Make Unique removes linked badge reactively', async ({ app, ui }) => {
    await seedLinkedProject(app.page)

    const row = rowByName(app.page, 'Linked A')
    const menu = await openRowContextMenu(app.page, row)

    // "Make unique" and "Select linked instances" at top of linked context menu
    await expect(ui.contextMenu.item(menu, 'Make unique')).toBeVisible()
    await expect(ui.contextMenu.item(menu, 'Select linked instances')).toBeVisible()

    await clickMenuItem(menu, 'Make unique')
    await expect(menu).not.toBeVisible()

    // Badge on the made-unique row cleared reactively
    await expect(ui.badge.linkedInRow(row)).toHaveCount(0)

    // Other row sharing the same def now has only 1 instance → badge gone
    await expect(ui.badge.linkedInRow(rowByName(app.page, 'Linked B'))).toHaveCount(0)

    // P2: verify made-unique geometry is finite and valid (not NaN from broken matrix)
    const project = await getProject(app.page)
    const features = project.features as Array<Record<string, unknown>>
    const linkedA = features.find((f) => f.name === 'Linked A') as Record<string, unknown>
    expect(linkedA, 'Linked A should still exist after Make Unique').toBeDefined()
    const transform = linkedA.transform as Record<string, number>
    const definitionId = linkedA.definitionId as string
    const definitions = project.featureDefinitions as Record<string, Record<string, unknown>>
    const profile = definitions[definitionId].profile as Record<string, unknown>
    const start = profile.start as Record<string, number>
    expect(Number.isFinite(transform.e), `Linked A transform.e should be finite, got ${transform.e}`).toBe(true)
    expect(Number.isFinite(transform.f), `Linked A transform.f should be finite, got ${transform.f}`).toBe(true)
    expect(Number.isFinite(start.x), `Linked A start.x should be finite, got ${start.x}`).toBe(true)
    expect(Number.isFinite(start.y), `Linked A start.y should be finite, got ${start.y}`).toBe(true)
    // Linked A is at (0,0) in the original fixture — should stay near origin
    expect(Math.abs(start.x), `Linked A start.x expected near 0, got ${start.x}`).toBeLessThan(10)
    expect(Math.abs(start.y), `Linked A start.y expected near 0, got ${start.y}`).toBeLessThan(10)
  })

  // ── 5. Select Linked Instances ──────────────────────────────────

  test('Select Linked Instances selects the sibling set', async ({ app, ui }) => {
    await seedLinkedProject(app.page)

    const row = rowByName(app.page, 'Linked A')
    await row.click()
    await expect(row).toHaveClass(/tree-row--selected/)

    const menu = await openRowContextMenu(app.page, row)
    await clickMenuItem(menu, 'Select linked instances')

    const count = await ui.tree.selectedRows(app.page).count()
    expect(count, 'should select at least 2 rows (linked siblings)').toBeGreaterThanOrEqual(2)
  })

  // ── 6. Copy = reference by default ──────────────────────────────

  test('Copy produces a linked instance sharing the definition', async ({ app, ui }) => {
    await seedLinkedProject(app.page)

    const row = rowByName(app.page, 'Independent')
    await row.click()
    const menu = await openRowContextMenu(app.page, row)
    await clickMenuItem(menu, 'Copy')

    // Verify pending copy mode is set (wiring)
    const pending = await getPendingMove(app.page)
    // The seam also reports the points a drag holds (issue #1112 rt6-d); an
    // armed copy has none yet.
    expect(pending).toEqual({
      mode: 'copy',
      entityType: 'feature',
      entityIds: ['f-independent'],
      fromPoint: null,
      toPoint: null,
    })

    // Complete placement — canvas pointer events don't reliably set
    // fromPoint/toPoint in headless Chromium.
    await completePendingMove(app.page, 30, 110)

    // 5 rows: 4 original + 1 copy
    await expect(featureRowCount(app.page)).toHaveCount(5)

    // Before copy: 2 badges (def-linked). After: independent pair → +2 = 4.
    await expect(ui.badge.linked(app.page)).toHaveCount(4)

    // P2: verify copied feature geometry is finite and correctly placed
    const project = await getProject(app.page)
    const features = project.features as Array<Record<string, unknown>>
    // Find the copy — it should have a different id from the originals
    const originalIds = new Set(['f-linked-a', 'f-linked-b', 'f-independent', 'f-unique'])
    const copied = features.find((f) => !originalIds.has(f.id as string)) as Record<string, unknown>
    expect(copied, 'copied feature should exist with a new id').toBeDefined()
    const copiedTransform = copied.transform as Record<string, number>
    expect(Number.isFinite(copiedTransform.e), `copied transform.e should be finite, got ${copiedTransform.e}`).toBe(true)
    expect(Number.isFinite(copiedTransform.f), `copied transform.f should be finite, got ${copiedTransform.f}`).toBe(true)
    // The copy was placed near (30, 110) via completePendingMove
    expect(copiedTransform.e, `copied transform.e should be near 30, got ${copiedTransform.e}`).toBeGreaterThan(0)
    expect(copiedTransform.f, `copied transform.f should be near 110, got ${copiedTransform.f}`).toBeGreaterThan(50)
  })

  // ── 7. Edit Sketch enters/exits ─────────────────────────────────

  test('Edit Sketch enters and cancels cleanly', async ({ app, ui }) => {
    await seedLinkedProject(app.page)

    const row = rowByName(app.page, 'Linked A')
    const menu = await openRowContextMenu(app.page, row)
    await clickMenuItem(menu, 'Edit sketch')

    // The Edit Sketch panel appears; its tools live inside it (issue #556).
    const panel = app.page.locator('.canvas-workflow-panel--edit')
    await expect(panel).toBeVisible()
    await expect(panel.locator('.canvas-workflow-panel__title')).toHaveText('Edit sketch')
    await expect(panel.getByRole('button', { name: 'Add point' })).toBeVisible()

    // The global rail no longer hosts the sketch-edit tools.
    expect(await ui.toolbar.addPointButton(app.page).count()).toBe(0)

    // Escape cancels sketch edit (no tool is active in the base state).
    await app.page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
  })

  // ── 8. Properties grouping ──────────────────────────────────────

  test('Properties panel shows SHAPE vs INSTANCE grouping for linked features', async ({ app, ui }) => {
    await seedLinkedProject(app.page)

    // Select a linked feature
    await rowByName(app.page, 'Linked A').click()

    // Shape section should indicate shared instances
    const shapeHeader = ui.properties.text(app.page, /Shape/)
    await expect(shapeHeader.first()).toBeVisible()
    const shapeTitle = await shapeHeader.first().textContent()
    expect(shapeTitle, 'Shape section should indicate shared instances').toContain('shared with')

    // Instance section (exact match avoids "shared with N instances")
    await expect(ui.properties.exactText(app.page, 'Instance')).toBeVisible()

    // Select independent feature → Shape should NOT show "shared"
    await rowByName(app.page, 'Independent').click()
    await expect(ui.properties.exactText(app.page, 'Shape')).toBeVisible({ timeout: 3000 })
  })

  test('docked and expanded Properties keep the same sections open (#808)', async ({ app, ui }) => {
    await seedLinkedProject(app.page)
    await rowByName(app.page, 'Independent').click()

    const docked = ui.properties.dockedSectionHeaders(app.page)
    const expanded = ui.properties.expandedSectionHeaders(app.page)
    await expect(docked).toHaveCount(2)
    for (const header of await docked.all()) await header.click()
    for (const header of await docked.all()) await expect(header).toHaveAttribute('aria-expanded', 'true')

    // Expanding shows the sections the docked panel had open.
    await ui.properties.expandButton(app.page).click()
    await expect(ui.properties.expandedDialog(app.page)).toBeVisible()
    for (const header of await expanded.all()) await expect(header).toHaveAttribute('aria-expanded', 'true')

    // Only one editor exists. Closing returns the same collapsed sections to the dock.
    await expect(docked).toHaveCount(0)
    await expect(expanded).toHaveCount(2)
    for (const header of await expanded.all()) await header.click()

    await app.page.keyboard.press('Escape')
    await expect(ui.properties.expandedDialog(app.page)).toHaveCount(0)
    await expect(docked).toHaveCount(2)
    for (const header of await docked.all()) await expect(header).toHaveAttribute('aria-expanded', 'false')
    for (const header of await docked.all()) await header.click()
    await ui.properties.expandButton(app.page).click()
    await expect(expanded).toHaveCount(2)
    for (const header of await expanded.all()) await expect(header).toHaveAttribute('aria-expanded', 'true')
  })

  // ── 9. Save→load round-trip ─────────────────────────────────────

  test('save→load round-trip preserves tree structure and badges', async ({ app, ui }) => {
    await seedLinkedProject(app.page)

    const json = JSON.stringify(await getProject(app.page))
    await seedProject(app.page, json)
    await app.page.waitForTimeout(500)

    await expect(ui.tree.featureRows(app.page)).toHaveCount(4)
    await expect(ui.badge.linked(app.page)).toHaveCount(2)
    const saved = await getProject(app.page)
    expect(saved.version).toBe(BASE_PROJECT_VERSION)
    expect((saved.features as Array<Record<string, unknown>>).every((feature) => !('sketch' in feature))).toBe(true)
  })

  test('legacy project warns, becomes unsaved, and saves as strict current format', async ({ app }) => {
    await seedLinkedProject(app.page)
    const current = await getProject(app.page)
    const instance = (current.features as Array<Record<string, unknown>>)[0]
    const definitions = current.featureDefinitions as Record<string, Record<string, unknown>>
    const definition = definitions[instance.definitionId as string]
    const legacyFeature = {
      id: instance.id,
      name: instance.name,
      kind: definition.kind,
      folderId: instance.folderId,
      sketch: {
        profile: definition.profile,
        origin: { x: 0, y: 0 },
        orientationAngle: 0,
        dimensions: definition.dimensions,
        constraints: instance.constraints,
      },
      operation: definition.operation,
      text: definition.text,
      stl: definition.stl,
      z_top: instance.z_top,
      z_bottom: instance.z_bottom,
      visible: instance.visible,
      locked: instance.locked,
    }
    const legacy = {
      ...current,
      version: '2.1',
      featureDefinitions: {},
      features: [legacyFeature],
      featureTree: [{ type: 'feature', featureId: instance.id }],
    }

    let alertMessage = ''
    app.page.on('dialog', async (dialog) => {
      alertMessage = dialog.message()
      await dialog.accept()
    })
    await seedProject(app.page, JSON.stringify(legacy))
    await expect(app.page.getByText('Unsaved', { exact: true })).toBeVisible()
    await expect.poll(() => alertMessage).toContain('converted in memory')
    expect(alertMessage).toContain('not compatible with older')

    const saved = await getProject(app.page)
    expect(saved.version).toBe(BASE_PROJECT_VERSION)
    expect((saved.features as Array<Record<string, unknown>>).every((feature) => !('sketch' in feature))).toBe(true)
  })

  // ── 10. Newer-version warning ────────────────────────────────────

  test('newer-version project fires forward-compat alert and still loads', async ({ app, ui }) => {
    let alertMessage = ''
    app.page.on('dialog', async (dialog) => {
      alertMessage = dialog.message()
      await dialog.accept()
    })

    // Load a project with version newer than this build supports
    const base = await getProject(app.page)
    ;(base as Record<string, unknown>).version = '4.0'
    await seedProject(app.page, JSON.stringify(base))

    expect(alertMessage, 'should show forward-compat warning alert').toContain('newer version')
    await expect(ui.canvas.any(app.page)).toBeAttached()
  })
})

// A tablet drawer and the desktop project panel have different available
// widths and hit targets. Measure actual row contents in each shell.
for (const [mode, width, height, touch] of [
  ['desktop-wide', 2160, 950, false], ['desktop-compact', 1280, 800, false],
  ['tablet', 1024, 768, true], ['tablet-compact', 860, 600, true],
] as const) {
  test.describe('project tree ' + mode, () => {
    test.use({ viewport: { width, height }, hasTouch: touch })
    test('fits project groups and folders to their labels and controls', async ({ app, ui }) => {
      const { page } = app
      const source: Project = JSON.parse(buildLinkedProjectJson())
      source.featureFolders = [{ id: 'group', name: 'Folder with a longer name', collapsed: true, grouped: true }]
      source.features[0].folderId = 'group'
      source.featureTree = [
        { type: 'folder', folderId: 'group' },
        ...source.features.slice(1).map(feature => ({ type: 'feature' as const, featureId: feature.id })),
      ]
      await seedProject(page, JSON.stringify(source))
      if (touch) await ui.tree.openProjectPanelButton(page).tap()
      const sections = ui.tree.sections(page)
      const folder = ui.tree.folderRows(page).first()
      await expect(folder).toBeVisible()
      await page.evaluate(() => document.fonts.ready.then(() => undefined))

      const labels = ui.tree.sectionLabel(sections)
      const clipped = await labels.evaluateAll(nodes => nodes
        .filter(node => !node.clientWidth || node.scrollWidth > node.clientWidth + 1)
        .map(node => node.textContent))
      expect(clipped).toEqual([])
      expect(await sections.evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth + 1))).toBe(true)

      const tabs = sections.filter({ has: page.getByText('Tabs', { exact: true }) })
      await expect(ui.tree.actions(tabs).getByRole('button')).toHaveCount(4)
      for (const [row, wrap] of [[tabs, mode === 'desktop-compact'], [folder, true]] as const) {
        const labelBottom = await ui.tree.sectionLabel(row).evaluate(el => el.getBoundingClientRect().bottom)
        const tops = await ui.tree.actions(row).getByRole('button').evaluateAll(buttons =>
          buttons.map(button => button.getBoundingClientRect().top))
        expect(new Set(tops).size).toBe(1)
        expect(tops[0] >= labelBottom).toBe(wrap)
      }

      const expand = folder.getByRole('button', { name: 'Expand folder' })
      if (touch) {
        await expect(folder.getByRole('button', { name: 'Drag to reorder' })).toBeVisible()
        const targets = await sections.getByRole('button').evaluateAll(buttons =>
          buttons.map(button => button.getBoundingClientRect()).map(rect => Math.min(rect.width, rect.height)))
        // Match tablet1112's tenth-pixel precision. The drawer transform
        // can report a 44px button as 43.99998px in Chromium.
        expect(Math.round(Math.min(...targets) * 10) / 10).toBeGreaterThanOrEqual(44)
        await expand.tap()
      } else {
        await expand.click()
      }
      await expect(folder.getByRole('button', { name: 'Collapse folder' })).toBeVisible()
    })
  })
}
