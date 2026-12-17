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
 * Verify exported path smoke (issue #1269).
 *
 * Opens the G-code export fixture (two outside routes around one add feature,
 * GRBL selected), switches the simulation viewport to Verify, and runs each
 * comparison on demand: every covered operation is listed with a verdict, the
 * model comparisons colour the stock (`data-verify-overlay`), Internal ↔
 * Exported verifies the GRBL program against its toolpaths, a finding frames
 * the viewport, and an edit clears the result without running again.
 */

import { readFileSync } from 'node:fs'
import { test, expect } from './fixtures'
import { seedGcodeExportProject } from './gcodeExport.helpers'
import { getProject, seedProject } from './helpers'

test.describe('Verify exported path smoke', () => {
  test('runs each comparison on demand and lists every operation', async ({ app, ui }, testInfo) => {
    // Three comparisons, screenshots, and panel checks share one test budget on CI (#1326).
    test.setTimeout(120_000)

    const { page } = app
    await seedGcodeExportProject(page)
    await ui.operations.rowByName(page, 'Route B').click()
    await ui.viewMenu.tabSimulation(page).click()

    const modes = page.getByRole('group', { name: 'Simulation mode' })
    await expect(modes.getByRole('button')).toHaveCount(3)
    await expect(modes.getByRole('button', { name: 'Verify' })).toHaveCount(0)
    await ui.verify.modeButton(page).click()
    await expect(ui.verify.modeButton(page)).toHaveAttribute('aria-pressed', 'true')
    await expect(ui.verify.panel(page)).toBeVisible()
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'idle')
    await expect(ui.verify.results(page)).toHaveCount(0)
    await expect(ui.simSetup.playTool(page)).toBeDisabled()

    // Model ↔ Internal: cumulative up to the selected Route B.
    await ui.verify.run(page).click()
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'done', { timeout: 60_000 })
    await expect(ui.verify.results(page)).toHaveAttribute('data-verify-result', 'verified')
    await expect(ui.verify.operations(page)).toHaveCount(2)
    await expect(ui.verify.operation(page, 'op-route-a')).toBeVisible()
    await expect(ui.simSetup.viewport(page)).toHaveAttribute('data-verify-overlay', 'cells')
    await page.screenshot({ path: testInfo.outputPath('verify-model-internal.png') })

    // A finding frames the viewport and is marked selected.
    const findings = ui.verify.findings(page)
    if (await findings.count() > 0) {
      await findings.first().click()
      await expect(findings.first()).toHaveAttribute('aria-pressed', 'true')
    }

    // The tolerance offers the default and, changed, marks the result stale.
    await expect(ui.verify.tolerance(page)).toHaveValue('0.0005')
    await ui.verify.tolerance(page).fill('0.002')
    await ui.verify.tolerance(page).press('Enter')
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-stale', 'requestChanged')

    // Model ↔ Exported reads the GRBL program back.
    await ui.verify.comparison(page).selectOption('modelExported')
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-stale', 'requestChanged')
    await ui.verify.run(page).click()
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-stale', 'current', { timeout: 60_000 })
    await expect(ui.verify.operations(page)).toHaveCount(2)

    // Internal ↔ Exported: the program cuts exactly its toolpaths; no model, no tolerance.
    await ui.verify.comparison(page).selectOption('internalExported')
    await expect(ui.verify.tolerance(page)).toHaveCount(0)
    await ui.verify.run(page).click()
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-stale', 'current', { timeout: 60_000 })
    await expect(ui.verify.operation(page, 'op-route-a')).toHaveAttribute('data-verify-verdict', 'verified')
    await expect(ui.verify.operation(page, 'op-route-b')).toHaveAttribute('data-verify-verdict', 'verified')
    await page.screenshot({ path: testInfo.outputPath('verify-internal-exported.png') })

    // An edit clears the result and its overlay, says why, and runs nothing.
    const project = await getProject(page) as { meta: { name: string } }
    project.meta.name = 'Edited'
    await seedProject(page, JSON.stringify(project))
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-stale', 'projectEdited')
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'done')
    await expect(ui.verify.results(page)).toHaveCount(0)
    await expect(ui.verify.panel(page).getByRole('status')).toContainText('Run verification again')
    await expect(ui.simSetup.viewport(page)).not.toHaveAttribute('data-verify-overlay', 'cells')

    // The panel moves by its header, like the other workflow panels.
    const before = await ui.verify.chrome(page).boundingBox()
    const handle = await ui.verify.handle(page).boundingBox()
    expect(before && handle).toBeTruthy()
    await page.mouse.move(handle!.x + 20, handle!.y + handle!.height / 2)
    await page.mouse.down()
    await page.mouse.move(handle!.x + 20 + 120, handle!.y + handle!.height / 2 + 80, { steps: 5 })
    await page.mouse.up()
    const after = await ui.verify.chrome(page).boundingBox()
    expect(Math.round(after!.x - before!.x)).toBe(120)
    expect(Math.round(after!.y - before!.y)).toBe(80)

    // Close leaves Verify, and so does choosing another simulation mode.
    await ui.verify.close(page).click()
    await expect(ui.verify.panel(page)).toHaveCount(0)
    await expect(ui.verify.modeButton(page)).toHaveAttribute('aria-pressed', 'false')
    await expect(ui.simSetup.modeSelected(page)).toHaveAttribute('aria-pressed', 'true')
    await ui.verify.modeButton(page).click()
    await expect(ui.verify.panel(page)).toBeVisible()

    // Leaving Verify gives the toolbar back to the simulation.
    await ui.simSetup.modeSelected(page).click()
    await expect(ui.verify.panel(page)).toHaveCount(0)
    await expect(ui.simSetup.viewport(page)).not.toHaveAttribute('data-verify-overlay', 'cells')
  })
})

test('Flat-bottom V-carve model verification lists untouched outside stock separately', async ({ app, ui }) => {
  test.setTimeout(120_000)
  const { page } = app
  const project = await page.evaluate(async () => {
    const fixtureUrl = '/src/test/flatBottomVerificationFixture.ts'
    const { flatBottomVerificationProject } = await window.__pcImport(fixtureUrl) as typeof import('../src/test/flatBottomVerificationFixture')
    return flatBottomVerificationProject()
  })
  await seedProject(page, JSON.stringify(project))
  await ui.operations.rowByName(page, 'V-bit wall finishing').click()
  await ui.viewMenu.tabSimulation(page).click()
  await ui.verify.modeButton(page).click()
  for (const comparison of ['modelInternal', 'modelExported'] as const) {
    await ui.verify.comparison(page).selectOption(comparison)
    await ui.verify.run(page).click()
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'done', { timeout: 60_000 })
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-stale', 'current')
    await expect(ui.verify.results(page)).toHaveAttribute('data-verify-result', 'verified')
    await expect(ui.verify.operation(page, 'flat-walls')).toBeVisible()
    const untouched = ui.verify.operation(page, '')
    await expect(untouched.getByText('Material no operation cut')).toBeVisible()
    await expect(untouched.locator('[data-verify-finding]')).toHaveCount(2)
  }
})

test('bowl/tray Verify shows posted stock differences and still reports an unmodeled engraving', async ({ app, ui }, testInfo) => {
  test.setTimeout(120_000)
  const { page } = app
  const project = await page.evaluate(async () => {
    const fixtureUrl = '/src/test/bowlTrayVerificationFixture.ts'
    const { bowlTrayVerificationProject } = await window.__pcImport(fixtureUrl) as typeof import('../src/test/bowlTrayVerificationFixture')
    const project = bowlTrayVerificationProject()
    const [pocket, engrave] = project.operations
    return { ...project, operations: [{ ...pocket, pocketPattern: 'seeded_offset', stepover: 0.3 }, engrave] }
  })
  await seedProject(page, JSON.stringify(project))
  await ui.operations.rowByName(page, 'Bowl engraving').click()
  await ui.viewMenu.tabSimulation(page).click()
  await ui.verify.modeButton(page).click()

  await ui.verify.comparison(page).selectOption('internalExported')
  await expect(ui.verify.tolerance(page)).toHaveValue('0.0005')
  await ui.verify.run(page).click()
  await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'done', { timeout: 60_000 })
  const pocket = ui.verify.operation(page, 'bowl-pocket')
  await expect(pocket).toHaveAttribute('data-verify-verdict', 'deviation')
  await expect(ui.verify.operation(page, 'bowl-engrave')).toHaveAttribute('data-verify-verdict', 'verified')
  await expect(ui.simSetup.viewport(page)).toHaveAttribute('data-verify-overlay', 'cells')
  const extraRemoval = pocket.locator('[data-verify-finding="extraRemoval"]').first()
  await expect(extraRemoval).toContainText('Extra material removed')
  await expect(extraRemoval).toContainText('in²')
  await expect(pocket.locator('[data-verify-finding="exportedLeftover"]').first()).toContainText('Material left by export')
  await extraRemoval.click()
  await expect(extraRemoval).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: testInfo.outputPath('verify-bowl-stock.png') })

  await ui.verify.comparison(page).selectOption('modelInternal')
  await ui.verify.run(page).click()
  await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-stale', 'current', { timeout: 60_000 })
  const engraving = ui.verify.operation(page, 'bowl-engrave')
  await expect(engraving).toHaveAttribute('data-verify-verdict', 'deviation')
  await expect(engraving.locator('[data-verify-finding]').filter({ hasText: 'Gouge' })).toHaveCount(1)
})

test('Verify stays responsive and cancels cleanly during a heavy model comparison', async ({ app, ui }) => {
  test.setTimeout(120_000)
  const { page } = app
  const project = readFileSync(new URL('../public/examples/t-style-body.camj', import.meta.url), 'utf8')
  await seedProject(page, project)
  await ui.viewMenu.tabSimulation(page).click()
  await ui.verify.modeButton(page).click()
  await expect(ui.verify.panel(page)).toBeVisible()
  await ui.simSetup.detail(page).fill('720')
  await expect(ui.simSetup.detail(page)).toHaveValue('720')

  // Cancel while model comparison is running (progress 6 of 7 = all ops staged, inside verifyAgainstModel): UI responds and no late result appears.
  await ui.verify.run(page).click()
  await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'running')
  await expect(ui.verify.progress(page)).toContainText('6 of 7', { timeout: 60_000 })
  await ui.verify.cancel(page).click()
  await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'idle')
  await page.waitForTimeout(400)
  await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'idle')
  await expect(ui.verify.results(page)).toHaveCount(0)
  await expect(ui.simSetup.viewport(page)).not.toHaveAttribute('data-verify-overlay', 'cells')

  // Leave Verify while model comparison is running: panel closes and no late overlay appears.
  await ui.verify.run(page).click()
  await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'running')
  await expect(ui.verify.progress(page)).toContainText('6 of 7', { timeout: 60_000 })
  await ui.verify.close(page).click()
  await expect(ui.verify.panel(page)).toHaveCount(0)
  await page.waitForTimeout(400)
  await expect(ui.simSetup.viewport(page)).not.toHaveAttribute('data-verify-overlay', 'cells')
})
