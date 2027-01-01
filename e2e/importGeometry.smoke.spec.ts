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
 * Import dialog smoke — real user flow through the dialog, file upload,
 * mode selection, classification summary, and import verification.
 *
 * Store-level import/classifier behavior is covered by focused tests.
 * These tests exercise the dialog wiring, DOM, and end-to-end store
 * integration through the real import path.
 */

import { chromium, type Locator } from '@playwright/test'
import { test, expect } from './fixtures'
import { getProject } from './helpers'
import {
  SVG_FILL_AND_STROKE,
  DXF_NESTED_CLASSIFIER,
  selectSourceUnitsMm,
  openImportDialog,
} from './importGeometry.helpers'
import { pngFile } from '../src/test/pngFixtures'
import { stepFile, type StepFixtureSolid } from '../src/test/stepFixtures'

function projectFeatureOperations(project: Record<string, unknown>): Array<string | undefined> {
  const features = project.features as Array<{ definitionId: string }>
  const definitions = project.featureDefinitions as Record<string, { operation?: string }>
  return features.map((feature) => definitions[feature.definitionId]?.operation)
}

const LARGE_PATH_COUNT = 2980
const LARGE_PATH_SEGMENT_COUNT = 38

function largeStrokeOnlySvg(): string {
  const paths = Array.from({ length: LARGE_PATH_COUNT }, (_, index) => {
    const centerX = (index % 60) * 3 + 1.5
    const centerY = Math.floor(index / 60) * 3 + 1.5
    const points = Array.from({ length: LARGE_PATH_SEGMENT_COUNT }, (_, pointIndex) => {
      const angle = (pointIndex / LARGE_PATH_SEGMENT_COUNT) * Math.PI * 2
      return {
        x: (centerX + Math.cos(angle)).toFixed(3),
        y: (centerY + Math.sin(angle)).toFixed(3),
      }
    })
    const [start, ...rest] = points
    if (!start) return ''
    return `<path d="M ${start.x} ${start.y} ${rest.map((point) => `L ${point.x} ${point.y}`).join(' ')} Z" />`
  }).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="180mm" height="150mm" viewBox="0 0 180 150" fill="none" stroke="#000">${paths}</svg>`
}

// ── Dialog wiring ──────────────────────────────────────────────────────

test('empty import dialog opens, gates import and closes', async ({ app }) => {
  const dialog = await openImportDialog(app.page)
  const importBtn = dialog.locator('.dialog-footer .btn-primary')
  await expect(importBtn).toBeDisabled()
  const modeSelect = dialog.locator('[data-testid="import-geometry-mode"]')
  await expect(modeSelect).not.toBeVisible()
  await app.page.locator('.dialog-close').click()
  await expect(dialog).not.toBeVisible({ timeout: 3000 })
})

// ── SVG: Auto mode ─────────────────────────────────────────────────────

test.describe('SVG import', () => {
  test('auto mode classifies filled as Add and stroke-only as closed Line', async ({ app }) => {
    const dialog = await openImportDialog(app.page)

    // Upload the synthetic SVG
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'test.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(SVG_FILL_AND_STROKE),
    })

    // Select source units (parse + classify require units to be set)
    await selectSourceUnitsMm(dialog)

    // Wait for analysis summary to appear
    const summary = dialog.locator('[data-testid="import-analysis-summary"]')
    await expect(summary).toBeVisible({ timeout: 10000 })

    // Auto mode: 2 total, 1 Add, 1 closed Line, 0 Subtract, 0 open Lines
    await expect(summary.locator('[data-testid="import-summary-total"] strong')).toHaveText('2')
    await expect(summary.locator('[data-testid="import-summary-add"] strong')).toHaveText('1')
    await expect(summary.locator('[data-testid="import-summary-closed-line"] strong')).toHaveText('1')
    await expect(summary.locator('[data-testid="import-summary-subtract"]')).not.toBeAttached()
    await expect(summary.locator('[data-testid="import-summary-open-line"]')).not.toBeAttached()
  })

  test('paths mode reclassifies both as closed Lines without re-upload', async ({ app }) => {
    const dialog = await openImportDialog(app.page)

    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'test.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(SVG_FILL_AND_STROKE),
    })

    await selectSourceUnitsMm(dialog)

    const summary = dialog.locator('[data-testid="import-analysis-summary"]')
    await expect(summary).toBeVisible({ timeout: 10000 })

    // Switch to Paths — summary updates without re-upload
    await dialog.locator('#import-geometry-mode').selectOption('paths')

    // Summary updates: 2 total, 2 closed Lines, 0 Add/Subtract/open
    await expect(summary.locator('[data-testid="import-summary-total"] strong')).toHaveText('2')
    await expect(summary.locator('[data-testid="import-summary-closed-line"] strong')).toHaveText('2')
    await expect(summary.locator('[data-testid="import-summary-add"]')).not.toBeAttached()
    await expect(summary.locator('[data-testid="import-summary-subtract"]')).not.toBeAttached()
    await expect(summary.locator('[data-testid="import-summary-open-line"]')).not.toBeAttached()
  })

  test('solid regions mode reclassifies both as Add', async ({ app }) => {
    const dialog = await openImportDialog(app.page)

    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'test.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(SVG_FILL_AND_STROKE),
    })

    await selectSourceUnitsMm(dialog)

    const summary = dialog.locator('[data-testid="import-analysis-summary"]')
    await expect(summary).toBeVisible({ timeout: 10000 })

    await dialog.locator('#import-geometry-mode').selectOption('solid-regions')

    // Summary updates: 2 total, 2 Add, 0 Lines/Subtract
    await expect(summary.locator('[data-testid="import-summary-total"] strong')).toHaveText('2')
    await expect(summary.locator('[data-testid="import-summary-add"] strong')).toHaveText('2')
    await expect(summary.locator('[data-testid="import-summary-closed-line"]')).not.toBeAttached()
    await expect(summary.locator('[data-testid="import-summary-subtract"]')).not.toBeAttached()
    await expect(summary.locator('[data-testid="import-summary-open-line"]')).not.toBeAttached()
  })

  test('import with auto mode creates correct project feature roles', async ({ app }) => {
    const dialog = await openImportDialog(app.page)

    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'test.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(SVG_FILL_AND_STROKE),
    })

    await selectSourceUnitsMm(dialog)

    const summary = dialog.locator('[data-testid="import-analysis-summary"]')
    await expect(summary).toBeVisible({ timeout: 10000 })

    // Switch back to Auto for import
    await dialog.locator('#import-geometry-mode').selectOption('auto')
    await expect(summary.locator('[data-testid="import-summary-add"] strong')).toHaveText('1')

    // Click Import
    await dialog.locator('.dialog-footer .btn-primary').click()

    // Wait for dialog to close
    await expect(dialog).not.toBeVisible({ timeout: 5000 })

    // Verify actual project features via existing test seam
    const project = await getProject(app.page)
    const ops = projectFeatureOperations(project).sort()
    expect(ops).toHaveLength(2)
    expect(ops).toEqual(['add', 'line'])
  })

  test('closed Lines offer Subtract only below an Add (#827)', async ({ app }) => {
    const { page } = app
    const dialog = await openImportDialog(page)
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'test.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(SVG_FILL_AND_STROKE),
    })
    await selectSourceUnitsMm(dialog)
    const summary = dialog.locator('[data-testid="import-analysis-summary"]')
    await expect(summary).toBeVisible({ timeout: 10000 })
    await dialog.locator('#import-geometry-mode').selectOption('paths')
    await expect(summary.locator('[data-testid="import-summary-closed-line"] strong')).toHaveText('2')
    await dialog.locator('.dialog-footer .btn-primary').click()
    await expect(dialog).not.toBeVisible({ timeout: 5000 })

    const rows = page.locator('.tree-row--feature')
    await expect(rows).toHaveCount(2)
    const menuItem = (label: string) =>
      page.locator('.tree-operation-menu__item').filter({ hasText: new RegExp(`^.?${label}$`) })

    // No Add anywhere: Subtract would make either Line the base solid.
    for (const index of [0, 1]) {
      await rows.nth(index).locator('.tree-action-btn--operation').click()
      await expect(menuItem('Subtract')).toBeDisabled()
      await expect(menuItem('Subtract')).toHaveAttribute('title', /first solid/)
      await page.locator('.tree-operation-overlay').click()
    }

    // An Add in the first row unlocks Subtract on the row below it.
    await rows.nth(0).locator('.tree-action-btn--operation').click()
    await menuItem('Add').click()
    await rows.nth(1).locator('.tree-action-btn--operation').click()
    await expect(menuItem('Subtract')).toBeEnabled()
    await menuItem('Subtract').focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('.tree-operation-menu')).not.toBeAttached()

    // The chosen role sticks: nothing was silently turned back into Add.
    const project = await getProject(page)
    expect(projectFeatureOperations(project)).toEqual(['add', 'subtract'])
  })

  test('large path import completes and leaves the app interactive', async ({ baseURL }) => {
    test.setTimeout(60_000)
    const browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors: string[] = []
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })
    page.on('pageerror', (error) => errors.push(error.message))

    try {
      // Manual browser launch bypasses the config's baseURL plumbing, so
      // resolve it from the fixture — a hardcoded port breaks worktree runs.
      await page.goto(baseURL ?? 'http://localhost:1420/')
      await page.waitForSelector('canvas', { timeout: 15_000 })
      const dialog = await openImportDialog(page)

      await dialog.locator('input[type="file"]').setInputFiles({
        name: 'large-path-import.svg',
        mimeType: 'image/svg+xml',
        buffer: Buffer.from(largeStrokeOnlySvg()),
      })
      await selectSourceUnitsMm(dialog)

      const summary = dialog.locator('[data-testid="import-analysis-summary"]')
      await expect(summary).toBeVisible({ timeout: 30_000 })
      await dialog.locator('#import-geometry-mode').selectOption('paths')
      await expect(summary.locator('[data-testid="import-summary-closed-line"] strong')).toHaveText(
        `${LARGE_PATH_COUNT}`,
        { timeout: 30_000 },
      )

      await dialog.locator('.dialog-footer .btn-primary').click()
      await expect(dialog).not.toBeVisible({ timeout: 30_000 })

      const project = await getProject(page)
      expect(project.features as Array<unknown>).toHaveLength(LARGE_PATH_COUNT)
      const followUpDialog = await openImportDialog(page)
      await expect(followUpDialog).toBeVisible()
      await followUpDialog.locator('.dialog-close').click()
      await expect(followUpDialog).not.toBeVisible({ timeout: 3000 })

      expect(errors, `browser errors: ${errors.join(' | ')}`).toHaveLength(0)
    } finally {
      await browser.close()
    }
  })
})

// ── DXF: Auto mode (nesting-aware solids) ──────────────────────────────

test.describe('DXF import', () => {
  test('auto mode classifies outer as Add, inner as Subtract, open as Line', async ({ app }) => {
    const dialog = await openImportDialog(app.page)

    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'test.dxf',
      mimeType: 'application/dxf',
      buffer: Buffer.from(DXF_NESTED_CLASSIFIER),
    })

    await selectSourceUnitsMm(dialog)

    const summary = dialog.locator('[data-testid="import-analysis-summary"]')
    await expect(summary).toBeVisible({ timeout: 10000 })

    // Auto mode: 3 total, 1 Add, 1 Subtract, 1 open Line, 0 closed Lines
    await expect(summary.locator('[data-testid="import-summary-total"] strong')).toHaveText('3')
    await expect(summary.locator('[data-testid="import-summary-add"] strong')).toHaveText('1')
    await expect(summary.locator('[data-testid="import-summary-subtract"] strong')).toHaveText('1')
    await expect(summary.locator('[data-testid="import-summary-open-line"] strong')).toHaveText('1')
    await expect(summary.locator('[data-testid="import-summary-closed-line"]')).not.toBeAttached()
  })

  test('paths mode reclassifies closed contours as Lines', async ({ app }) => {
    const dialog = await openImportDialog(app.page)

    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'test.dxf',
      mimeType: 'application/dxf',
      buffer: Buffer.from(DXF_NESTED_CLASSIFIER),
    })

    await selectSourceUnitsMm(dialog)

    const summary = dialog.locator('[data-testid="import-analysis-summary"]')
    await expect(summary).toBeVisible({ timeout: 10000 })

    await dialog.locator('#import-geometry-mode').selectOption('paths')

    // Paths: 3 total, 2 closed Lines, 1 open Line, 0 Add/Subtract
    await expect(summary.locator('[data-testid="import-summary-total"] strong')).toHaveText('3')
    await expect(summary.locator('[data-testid="import-summary-closed-line"] strong')).toHaveText('2')
    await expect(summary.locator('[data-testid="import-summary-open-line"] strong')).toHaveText('1')
    await expect(summary.locator('[data-testid="import-summary-add"]')).not.toBeAttached()
    await expect(summary.locator('[data-testid="import-summary-subtract"]')).not.toBeAttached()
  })

  test('import with auto mode creates parent-before-child Add/Subtract order', async ({ app }) => {
    const dialog = await openImportDialog(app.page)

    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'test.dxf',
      mimeType: 'application/dxf',
      buffer: Buffer.from(DXF_NESTED_CLASSIFIER),
    })

    await selectSourceUnitsMm(dialog)

    const summary = dialog.locator('[data-testid="import-analysis-summary"]')
    await expect(summary).toBeVisible({ timeout: 10000 })

    // Ensure Auto is selected
    await expect(dialog.locator('#import-geometry-mode')).toHaveValue('auto')

    // Click Import
    await dialog.locator('.dialog-footer .btn-primary').click()
    await expect(dialog).not.toBeVisible({ timeout: 5000 })

    // Verify actual project features
    const project = await getProject(app.page)
    const operations = projectFeatureOperations(project)
    expect(operations.length).toBeGreaterThanOrEqual(3)

    // Add parent must precede Subtract child
    const addIdx = operations.findIndex((operation) => operation === 'add')
    const subIdx = operations.findIndex((operation) => operation === 'subtract')
    expect(addIdx).toBeGreaterThanOrEqual(0)
    expect(subIdx).toBeGreaterThanOrEqual(0)
    expect(addIdx).toBeLessThan(subIdx)

    // An open Line feature exists
    const lineIdx = operations.findIndex((operation) => operation === 'line')
    expect(lineIdx).toBeGreaterThanOrEqual(0)
  })
})

// ── STEP: tessellated by Open CASCADE in the import worker (issue #784) ──

interface ImportedModelProject {
  meta: { units: 'mm' | 'inch' }
  features: Array<{ id: string, definitionId: string, folderId: string | null }>
  featureFolders: Array<{ id: string, name: string }>
  featureDefinitions: Record<string, { operation?: string, stl?: { format?: string, meshAssetId?: string } | null }>
  modelAssets?: Record<string, { sourceFormat?: string, bounds: { minX: number, maxX: number } }>
}

function stepBox(min: [number, number, number], max: [number, number, number]): StepFixtureSolid {
  return { kind: 'box', min, max }
}

test.describe('STEP import', () => {
  test('an inch part imports through the worker at its declared size', async ({ app }) => {
    test.setTimeout(90_000)
    const dialog = await openImportDialog(app.page)
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'bracket.step',
      mimeType: 'application/step',
      buffer: Buffer.from(stepFile([stepBox([0, 0, 0], [2, 1, 0.5])], { unit: 'inch' })),
    })

    // The declared unit is shown and preselected, and the tolerance is a visible input.
    const sourceUnits = dialog.locator('.import-dialog__info-row').filter({ hasText: 'Source units' }).locator('select')
    await expect(sourceUnits).toHaveValue('inch')
    await expect(dialog.locator('[data-testid="import-step-units"]')).toHaveText('Units declared in the file: in')
    await expect(dialog.locator('[data-testid="import-step-tolerance"]')).not.toHaveValue('')

    await dialog.locator('.dialog-footer .btn-primary').click()
    await expect(dialog).not.toBeVisible({ timeout: 60_000 })

    const project = await getProject(app.page) as unknown as ImportedModelProject
    expect(project.features).toHaveLength(1)
    const definition = project.featureDefinitions[project.features[0].definitionId]
    expect(definition.operation).toBe('model')
    expect(definition.stl?.format).toBe('step')
    const asset = project.modelAssets?.[definition.stl?.meshAssetId ?? '']
    expect(asset?.sourceFormat).toBe('step')
    // Two declared inches, in whatever units the project uses.
    const width = project.meta.units === 'inch' ? 2 : 50.8
    expect((asset?.bounds.maxX ?? 0) - (asset?.bounds.minX ?? 0)).toBeCloseTo(width, 3)
  })

  test('a two-solid file becomes a folder of two model features', async ({ app }) => {
    test.setTimeout(90_000)
    const dialog = await openImportDialog(app.page)
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'pair.stp',
      mimeType: 'application/step',
      buffer: Buffer.from(stepFile([stepBox([0, 0, 0], [10, 10, 5]), stepBox([20, 0, 0], [30, 10, 5])])),
    })
    await expect(dialog.locator('.import-dialog__info-row').filter({ hasText: 'Format' }).locator('strong')).toHaveText('STEP')

    await dialog.locator('.dialog-footer .btn-primary').click()
    await expect(dialog).not.toBeVisible({ timeout: 60_000 })

    const project = await getProject(app.page) as unknown as ImportedModelProject
    expect(project.features).toHaveLength(2)
    const folderIds = new Set(project.features.map((feature) => feature.folderId))
    expect(folderIds.size).toBe(1)
    expect(project.featureFolders.find((folder) => folderIds.has(folder.id))?.name).toBe('pair')
    for (const feature of project.features) {
      expect(project.featureDefinitions[feature.definitionId].stl?.format).toBe('step')
    }
  })

  test('a malformed file reports why and leaves the project unchanged', async ({ app }) => {
    test.setTimeout(90_000)
    const before = await getProject(app.page) as unknown as ImportedModelProject
    const dialog = await openImportDialog(app.page)
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'broken.step',
      mimeType: 'application/step',
      buffer: Buffer.from('this is not a STEP file'),
    })

    // Nothing is declared, so the user must choose before importing.
    await expect(dialog.locator('.import-dialog__field-note--warn')).toContainText('Units not detected')
    await selectSourceUnitsMm(dialog)
    await dialog.locator('.dialog-footer .btn-primary').click()

    await expect(dialog.locator('.cam-field-message')).toContainText('The STEP file could not be read.', { timeout: 60_000 })
    await expect(dialog).toBeVisible()
    const after = await getProject(app.page) as unknown as ImportedModelProject
    expect(after.features).toHaveLength(before.features.length)
    expect(Object.keys(after.modelAssets ?? {})).toHaveLength(Object.keys(before.modelAssets ?? {}).length)
  })
})

// ── Tablet landscape layout ────────────────────────────────────────────

test('SVG import dialog usable at landscape tablet viewport', async ({ app }) => {
  await app.page.setViewportSize({ width: 1024, height: 768 })

  const dialog = await openImportDialog(app.page)

  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'test.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(SVG_FILL_AND_STROKE),
  })

  await selectSourceUnitsMm(dialog)

  const summary = dialog.locator('[data-testid="import-analysis-summary"]')
  await expect(summary).toBeVisible({ timeout: 10000 })

  // Mode selector is visible and usable
  const modeSelect = dialog.locator('#import-geometry-mode')
  await expect(modeSelect).toBeVisible()
  await expect(modeSelect).toHaveValue('auto')

  // Switch mode and confirm summary updates
  await modeSelect.selectOption('paths')
  await expect(summary.locator('[data-testid="import-summary-closed-line"] strong')).toHaveText('2')

  // Dialog stays within viewport (no horizontal overflow)
  const dialogBox = await dialog.boundingBox()
  expect(dialogBox).not.toBeNull()
  const viewport = app.page.viewportSize()
  expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(viewport!.width + 1)
  expect(dialogBox!.x).toBeGreaterThanOrEqual(-1)

  // Footer is within viewport
  const footer = dialog.locator('.dialog-footer')
  const footerBox = await footer.boundingBox()
  expect(footerBox).not.toBeNull()
  expect(footerBox!.y + footerBox!.height).toBeLessThanOrEqual(viewport!.height + 1)

  // Close normally
  await app.page.locator('.dialog-close').click()
  await expect(dialog).not.toBeVisible({ timeout: 3000 })
})

test('file type checkboxes narrow the picker, not what can be imported (#1513)', async ({ app }) => {
  const dialog = await openImportDialog(app.page)
  const input = dialog.locator('input[type="file"]')
  const everything = await input.getAttribute('accept')
  const button = dialog.getByRole('button', { name: 'Choose', exact: true })
  expect(await button.evaluate((el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true)

  await dialog.getByRole('checkbox', { name: 'PNG' }).check()
  await expect(input).toHaveAttribute('accept', '.png')
  await dialog.getByRole('checkbox', { name: 'STEP' }).check()
  await expect(input).toHaveAttribute('accept', '.step,.stp,.png')
  await dialog.getByRole('checkbox', { name: 'STEP' }).uncheck()

  await input.setInputFiles({
    name: 'square.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10mm" height="10mm" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'),
  })
  await expect(dialog.locator('.import-dialog__file-name')).toHaveText('square.svg')
  await expect(button).toBeVisible()

  await dialog.getByRole('checkbox', { name: 'PNG' }).uncheck()
  await expect(input).toHaveAttribute('accept', everything ?? '')
})

// ── Height images: decoded and meshed in a worker (issue #1506) ─────────

test.describe('height image import', () => {
  test('a 16-bit PNG becomes a relief of the size typed in the dialog', async ({ app }) => {
    const dialog = await openImportDialog(app.page)
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'dome.png',
      mimeType: 'image/png',
      buffer: Buffer.from(pngFile({
        width: 60, height: 40, bitDepth: 16, colorType: 0,
        pixel: (x, y) => [Math.round(65535 * Math.max(0, 1 - Math.hypot(x - 30, y - 20) / 20))],
      })),
    })

    await expect(dialog.locator('[data-testid="import-image-summary"]')).toContainText('60 × 40 px · 16-bit')
    await expect(dialog.locator('[data-testid="import-image-colored"]')).not.toBeAttached()
    await expect(dialog.locator('[data-testid="import-image-steps"]')).not.toBeAttached()
    // Short enough that the message starts below the scrolled settings.
    await app.page.setViewportSize({ width: 1024, height: 600 })
    await dialog.locator('[data-testid="import-image-width"]').fill('0')
    await dialog.locator('.dialog-footer .btn-primary').click()
    await expect(dialog.locator('.cam-field-message')).toContainText('must be positive numbers')
    await expect(dialog.locator('.cam-field-message')).toBeInViewport()

    await dialog.locator('[data-testid="import-image-width"]').fill('30')
    await dialog.locator('[data-testid="import-image-relief"]').fill('5')
    await dialog.locator('[data-testid="import-image-base"]').fill('2')
    await expect(dialog.locator('[data-testid="import-image-size"]')).toHaveText('30 × 20 × 7 in')
    await dialog.locator('.dialog-footer .btn-primary').click()
    await expect(dialog).not.toBeVisible({ timeout: 30_000 })

    const project = await getProject(app.page)
    const features = project.features as Array<{ name: string; definitionId: string }>
    const definitions = project.featureDefinitions as Record<string, { kind: string; stl?: { format: string } }>
    expect(features.map((feature) => feature.name)).toEqual(['dome'])
    expect(definitions[features[0].definitionId]).toMatchObject({ kind: 'stl', stl: { format: 'stl' } })
  })

  test('the height curve shapes a relief, is saved with it and can be edited again', async ({ app }) => {
    const { page } = app
    const dome = Buffer.from(pngFile({
      width: 60, height: 40, bitDepth: 16, colorType: 0,
      pixel: (x, y) => [Math.round(65535 * Math.max(0, 1 - Math.hypot(x - 30, y - 20) / 20))],
    }))
    const savedCurve = async () => {
      const project = await getProject(page)
      const assets = Object.values(project.modelAssets as Record<string, { heightImage?: { fileName: string; settings: { relief: number; curve?: number[][] } } }>)
      expect(assets).toHaveLength(1)
      return assets[0].heightImage
    }
    const picture = (scope: Locator) => scope.locator('[data-testid="relief-preview"]').evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL())
    const pressGraph = async (scope: Locator, level: number, height: number) => {
      const graph = scope.locator('[data-testid="height-curve"]')
      await graph.scrollIntoViewIfNeeded()
      const box = await graph.boundingBox()
      if (!box) throw new Error('no graph')
      await page.mouse.move(box.x + box.width * (0.05 + 0.9 * level), box.y + box.height * (0.95 - 0.9 * height))
      await page.mouse.down()
    }

    const dialog = await openImportDialog(page)
    await dialog.locator('input[type="file"]').setInputFiles({ name: 'dome.png', mimeType: 'image/png', buffer: dome })
    const straight = await picture(dialog)
    await pressGraph(dialog, 0.5, 0.8)
    await page.mouse.up()
    await expect(dialog.locator('[data-testid="height-curve"] circle')).toHaveCount(3)
    expect(await picture(dialog)).not.toBe(straight)
    // The added point is selected and focused, so keys and fields act on it.
    await dialog.locator('[data-testid="height-curve-level"]').fill('40')
    await dialog.locator('[data-testid="height-curve-height"]').fill('70')
    await dialog.locator('.dialog-footer .btn-primary').click()
    await expect(dialog).not.toBeVisible({ timeout: 30_000 })
    expect((await savedCurve())?.settings.curve).toEqual([[0, 0], [0.4, 0.7], [1, 1]])
    const before = await getProject(page)

    await page.locator('[data-testid="edit-relief-open"]').click()
    const edit = page.locator('[data-testid="edit-relief-dialog"]')
    await expect(edit.locator('[data-testid="height-curve"] circle')).toHaveCount(3)
    await pressGraph(edit, 0.4, 0.7)
    await page.mouse.up()
    await page.keyboard.press('Delete')
    await expect(edit.locator('[data-testid="height-curve"] circle')).toHaveCount(2)
    expect((await getProject(page)).features).toHaveLength(1)
    await edit.locator('[data-testid="import-image-relief"]').fill('0.1')
    await edit.locator('.dialog-footer .btn-primary').click()
    await expect(edit).not.toBeVisible({ timeout: 30_000 })
    expect((await savedCurve())?.settings).toMatchObject({ relief: 0.1 })
    expect((await savedCurve())?.settings.curve).toBeUndefined()

    await page.locator('button[aria-label="Undo"]').click()
    expect(await getProject(page)).toMatchObject({ modelAssets: before.modelAssets as object, features: before.features as object })
  })

  test('a JPG is read by the browser and its height steps are pointed out', async ({ app }) => {
    const dialog = await openImportDialog(app.page)
    const jpeg = await app.page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 48
      canvas.height = 48
      const context = canvas.getContext('2d')
      if (!context) throw new Error('no canvas')
      const gradient = context.createLinearGradient(0, 0, 48, 0)
      gradient.addColorStop(0, 'black')
      gradient.addColorStop(1, 'white')
      context.fillStyle = gradient
      context.fillRect(0, 0, 48, 48)
      return canvas.toDataURL('image/jpeg').split(',')[1]
    })
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'ramp.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(jpeg, 'base64'),
    })
    await expect(dialog.locator('[data-testid="import-image-summary"]')).toContainText('48 × 48 px · 8-bit')
    await expect(dialog.locator('[data-testid="import-image-steps"]')).toBeVisible()
    await dialog.locator('.dialog-footer .btn-primary').click()
    await expect(dialog).not.toBeVisible({ timeout: 30_000 })
    const project = await getProject(app.page)
    expect((project.features as Array<{ name: string }>).map((feature) => feature.name)).toEqual(['ramp'])
  })

  test('a picture being read shows as such and a later choice replaces it (#1606)', async ({ app }) => {
    const { page } = app
    // Holds back read requests, so the loading state lasts as long as the test needs.
    await page.evaluate(() => {
      const scope = window as unknown as { heldReads: Array<() => void>; holdReads: boolean; endedReads: number }
      scope.heldReads = []
      scope.holdReads = true
      scope.endedReads = 0
      window.Worker = class extends Worker {
        private reads = false
        postMessage(message: { kind?: string }) {
          this.reads = message.kind === 'read'
          if (this.reads && scope.holdReads) scope.heldReads.push(() => super.postMessage(message))
          else super.postMessage(message)
        }
        terminate() {
          if (this.reads) scope.endedReads += 1
          super.terminate()
        }
      }
    })
    const hold = (on: boolean) => page.evaluate((value) => {
      const scope = window as unknown as { heldReads: Array<() => void>; holdReads: boolean }
      scope.holdReads = value
      if (!value) scope.heldReads.splice(0).forEach((send) => send())
    }, on)
    const endedReads = () => page.evaluate(() => (window as unknown as { endedReads: number }).endedReads)
    const file = (name: string, width: number) => ({
      name, mimeType: 'image/png', buffer: Buffer.from(pngFile({ width, height: 20, bitDepth: 16, colorType: 0, pixel: (x) => [x * 1000] })),
    })

    const dialog = await openImportDialog(page)
    const input = dialog.locator('input[type="file"]')
    const importButton = dialog.locator('.dialog-footer .btn-primary')
    const reading = dialog.getByText('Reading picture…')
    await input.setInputFiles({
      name: 'square.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10mm" height="10mm" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'),
    })
    await expect(importButton).toBeEnabled()

    await input.setInputFiles(file('first.png', 30))
    await expect(reading).toBeVisible()
    await expect(dialog.locator('.import-dialog__file-name')).toHaveText('first.png')
    await expect(importButton).toBeDisabled()

    await input.setInputFiles(file('second.png', 40))
    await expect(dialog.locator('.import-dialog__file-name')).toHaveText('second.png')
    expect(await endedReads()).toBe(1)
    await hold(false)
    await expect(dialog.locator('[data-testid="import-image-summary"]')).toContainText('40 × 20 px')
    await expect(reading).not.toBeAttached()
    await importButton.click()
    await expect(dialog).not.toBeVisible({ timeout: 30_000 })

    await hold(true)
    await page.locator('[data-testid="edit-relief-open"]').click()
    const edit = page.locator('[data-testid="edit-relief-dialog"]')
    await expect(edit.getByText('Reading picture…')).toBeVisible()
    await expect(edit.locator('.dialog-footer .btn-primary')).toBeDisabled()
    await hold(false)
    await expect(edit.locator('[data-testid="relief-preview"]')).toBeVisible()
    await expect(edit.getByText('Reading picture…')).not.toBeAttached()
    await edit.locator('.dialog-footer .btn-secondary').click()

    // Closing the dialog stops the read.
    await hold(true)
    const again = await openImportDialog(page)
    const ended = await endedReads()
    await again.locator('input[type="file"]').setInputFiles(file('third.png', 50))
    await expect(again.getByText('Reading picture…')).toBeVisible()
    await again.locator('.dialog-footer .btn-secondary').click()
    await expect.poll(endedReads).toBe(ended + 1)
  })

  test('a file that is not a picture is refused', async ({ app }) => {
    const dialog = await openImportDialog(app.page)
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not a picture'),
    })
    await expect(dialog.locator('.cam-field-message')).toContainText('The picture could not be read.')
    await expect(dialog.locator('.dialog-footer .btn-primary')).toBeDisabled()
  })
})
