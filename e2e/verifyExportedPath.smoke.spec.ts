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

  test('ball finish reports select-only tip rubbing advice and renders Cutter contact bars in Verify (#1481)', async ({ app, ui }) => {
    test.setTimeout(120_000)
    const { page } = app
    const finishOpId = 'op-flat-ball-finish'
    const project = await page.evaluate(async (opId: string) => {
      const { serializeImportedMesh } = await window.__pcImport('/src/engine/importedMesh.ts') as typeof import('../src/engine/importedMesh')
      const { defaultTool, newProject, rectProfile } = await window.__pcImport('/src/types/project.ts') as typeof import('../src/types/project')
      const width = 20
      const height = 20
      const cell = 2
      const topZ = 8
      const nx = Math.ceil(width / cell)
      const ny = Math.ceil(height / cell)
      const positions: number[] = []
      const index: number[] = []
      for (let row = 0; row <= ny; row += 1) {
        for (let col = 0; col <= nx; col += 1) {
          positions.push((col * width) / nx, (row * height) / ny, topZ)
        }
      }
      const at = (x: number, y: number) => y * (nx + 1) + x
      for (let row = 0; row < ny; row += 1) {
        for (let col = 0; col < nx; col += 1) {
          const a = at(col, row)
          const b = a + 1
          const d = at(col, row + 1)
          const c = d + 1
          index.push(a, b, c, a, c, d)
        }
      }
      const boundary: number[] = []
      for (let x = 0; x < nx; x += 1) boundary.push(at(x, 0))
      for (let y = 0; y < ny; y += 1) boundary.push(at(nx, y))
      for (let x = nx; x > 0; x -= 1) boundary.push(at(x, ny))
      for (let y = ny; y > 0; y -= 1) boundary.push(at(0, y))
      const base = positions.length / 3
      for (const i of boundary) positions.push(positions[i * 3], positions[i * 3 + 1], -4)
      for (let i = 0; i < boundary.length; i += 1) {
        const j = (i + 1) % boundary.length
        index.push(boundary[i], base + i, base + j, boundary[i], base + j, boundary[j])
        if (i > 0 && i + 1 < boundary.length) index.push(base, base + i + 1, base + i)
      }
      const meshAssetId = 'flat-ball-mesh'
      const profile = rectProfile(0, 0, width, height)
      const baseProject = newProject('Flat Ball Verify', 'mm')
      const tool = {
        ...defaultTool('mm', 1),
        id: 'ball-flat-6',
        name: '6 mm Ball',
        type: 'ball_endmill' as const,
        diameter: 6,
        defaultStepdown: 2,
        defaultStepover: 0.08,
        maxCutDepth: 12,
      }
      return {
        ...baseProject,
        meta: { ...baseProject.meta, maxTravelZ: 40 },
        stock: { ...baseProject.stock, profile, thickness: topZ },
        modelAssets: {
          [meshAssetId]: serializeImportedMesh({
            positions: new Float32Array(positions),
            index: new Uint32Array(index),
            bounds: { minX: 0, maxX: width, minY: 0, maxY: height, minZ: -4, maxZ: topZ },
          }, 'stl'),
        },
        featureDefinitions: {
          'def-flat-model': {
            id: 'def-flat-model',
            kind: 'stl' as const,
            profile,
            dimensions: [],
            text: null,
            stl: {
              format: 'stl' as const,
              scale: 1,
              axisSwap: 'none' as const,
              meshAssetId,
              silhouettePaths: [[{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }]],
            },
            operation: 'model' as const,
          },
        },
        features: [{
          id: 'feat-flat-model',
          name: 'Flat Model',
          definitionId: 'def-flat-model',
          transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
          constraints: [],
          folderId: null,
          z_top: topZ,
          z_bottom: -4,
          visible: true,
          locked: false,
        }],
        tools: [tool],
        operations: [{
          id: opId,
          name: 'Flat Ball Finish',
          kind: 'finish_surface' as const,
          pass: 'finish' as const,
          enabled: true,
          showToolpath: true,
          debugToolpath: false,
          target: { source: 'features' as const, featureIds: ['feat-flat-model'] },
          toolRef: tool.id,
          stepdown: 2,
          stepover: 0.08,
          feed: 1200,
          plungeFeed: 400,
          rpm: 16000,
          pocketPattern: 'parallel' as const,
          pocketAngle: 0,
          stockToLeaveRadial: 0,
          stockToLeaveAxial: 0,
          finishWalls: true,
          finishFloor: true,
          carveDepth: 1,
          maxCarveDepth: 1,
          cutDirection: 'conventional' as const,
          machiningOrder: 'feature_first' as const,
        }],
      }
    }, finishOpId)

    await seedProject(page, JSON.stringify(project))
    await ui.operations.rowByName(page, 'Flat Ball Finish').click()
    await expect(ui.generation.pendingOperationBadges(page)).toHaveCount(0, { timeout: 30_000 })
    await ui.viewMenu.tabSimulation(page).click()
    await ui.verify.modeButton(page).click()
    await ui.verify.run(page).click()
    await expect(ui.verify.panel(page)).toHaveAttribute('data-verify-status', 'done', { timeout: 60_000 })

    // Tip rubbing is non-blocking advice: verdict stays verified.
    await expect(ui.verify.operation(page, finishOpId)).toHaveAttribute('data-verify-verdict', 'verified')
    const tipRow = ui.verify.panel(page).locator('[data-verify-finding="tipRubbing"]')
    await expect(tipRow).toBeVisible()
    await expect(tipRow).toHaveAttribute('data-verify-tier', 'advice')
    await expect(tipRow).toContainText('flat end mill')
    await expect(tipRow).not.toContainText(/larger ball/i)

    // Highlight is off by default and toggles only while selected.
    await expect(tipRow).toHaveAttribute('aria-pressed', 'false')
    await expect(ui.simSetup.viewport(page)).not.toHaveAttribute('data-verify-selected-finding', 'tipRubbing')
    await tipRow.click()
    await expect(tipRow).toHaveAttribute('aria-pressed', 'true')
    await expect(ui.simSetup.viewport(page)).toHaveAttribute('data-verify-selected-finding', 'tipRubbing')
    await tipRow.click()
    await expect(tipRow).toHaveAttribute('aria-pressed', 'false')
    await expect(ui.simSetup.viewport(page)).not.toHaveAttribute('data-verify-selected-finding', 'tipRubbing')

    // Cutter contact histogram starts collapsed and renders 9 visible bar tracks/fills when opened.
    const header = ui.verify.cutterContactHeader(page)
    await expect(header).toBeVisible()
    await expect(header).toHaveAttribute('aria-expanded', 'false')
    await expect(header).toContainText(/\(\d+\/100\)/)
    await expect(ui.verify.cutterContactBinRows(page)).toHaveCount(0)

    await header.click()
    await expect(header).toHaveAttribute('aria-expanded', 'true')
    await expect(ui.verify.cutterContactBinRows(page)).toHaveCount(9)
    const audit = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.verify-panel .verify-contact__bin-row')]
      return rows.map((row) => {
        const track = row.querySelector('.verify-contact__bin-track') as HTMLElement | null
        const fill = row.querySelector('.verify-contact__bin-fill') as HTMLElement | null
        const pct = Number.parseInt(row.querySelector('.verify-contact__bin-pct')?.textContent?.trim() ?? '0', 10)
        const trackBox = track?.getBoundingClientRect()
        const fillBox = fill?.getBoundingClientRect()
        return {
          pct: Number.isFinite(pct) ? pct : 0,
          trackDisplay: track ? getComputedStyle(track).display : null,
          trackWidth: trackBox?.width ?? 0,
          trackHeight: trackBox?.height ?? 0,
          fillDisplay: fill ? getComputedStyle(fill).display : null,
          fillBg: fill ? getComputedStyle(fill).backgroundColor : null,
          fillWidth: fillBox?.width ?? 0,
          fillHeight: fillBox?.height ?? 0,
        }
      })
    })
    let nonZero = 0
    for (const bin of audit) {
      expect(bin.trackDisplay).toBe('block')
      expect(bin.trackWidth).toBeGreaterThanOrEqual(40)
      expect(bin.trackHeight).toBeGreaterThanOrEqual(4)
      if (bin.pct > 0) {
        nonZero += 1
        expect(bin.fillDisplay).toBe('block')
        expect(bin.fillBg).not.toBe('rgba(0, 0, 0, 0)')
        expect(bin.fillWidth).toBeGreaterThanOrEqual(2)
        expect(bin.fillHeight).toBeGreaterThanOrEqual(4)
      }
    }
    expect(nonZero).toBeGreaterThan(0)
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
