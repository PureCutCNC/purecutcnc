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
 * Setup-aware preview and per-setup simulation (issue #947).
 *
 * Every setup's toolpaths stay in canonical stock space and draw together,
 * the active setup's at full strength and the other's muted; simulation runs
 * in the current setup frame with fresh or previously cut stock.
 */

import type { Locator, Page } from '@playwright/test'
import { Color, Vector3 } from 'three'
import { stockLighting } from '../src/engine/sceneLighting'
import { test, expect } from './fixtures'
import { seedGcodeExportProject } from './gcodeExport.helpers'
import { getProject, seedProject, allowSoftwareToolpathWebgl } from './helpers'
import { rectProfile, type Project } from '../src/types/project'
import type { ToolpathResult } from '../src/engine/toolpaths/types'

const THICKNESS = 2
const BOTTOM_DEPTH = 0.5
const TOP_FLOOR = 1

/** Top pocket and Bottom pocket on a 6 × 4 × 2 in block, one operation each. */
async function seedTwoSetups(page: Page, withBottom = true, stockColor?: string): Promise<Project> {
  await seedGcodeExportProject(page)
  const project = await getProject(page) as unknown as Project
  project.meta.name = 'Two sides'
  project.stock.profile = rectProfile(0, 0, 6, 4)
  project.stock.thickness = THICKNESS
  if (stockColor !== undefined) project.stock.color = stockColor
  project.origin = { ...project.origin, x: 0, y: 4, z: THICKNESS }
  const template = project.features[0]
  const definition = project.featureDefinitions[template.definitionId]
  project.featureDefinitions = {
    body: { ...definition, id: 'body', operation: 'add', profile: rectProfile(0, 0, 6, 4) },
    blind: { ...definition, id: 'blind', operation: 'subtract', profile: rectProfile(0, 0, 1, 1) },
    bottom: { ...definition, id: 'bottom', operation: 'subtract', profile: rectProfile(0, 0, 1, 1) },
  }
  project.features = [
    { ...template, id: 'body', name: 'Stock body', definitionId: 'body', authoringFace: 'top', z_top: THICKNESS, z_bottom: 0, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } },
    { ...template, id: 'blind', name: 'Top blind', definitionId: 'blind', authoringFace: 'top', z_top: THICKNESS, z_bottom: TOP_FLOOR, transform: { a: 1, b: 0, c: 0, d: 1, e: 0.5, f: 0.5 } },
    ...(withBottom ? [{ ...template, id: 'bottom', name: 'Bottom pocket', definitionId: 'bottom', authoringFace: 'bottom' as const, z_top: BOTTOM_DEPTH, z_bottom: 0, transform: { a: 1, b: 0, c: 0, d: 1, e: 4, f: 1 } }] : []),
  ]
  project.featureTree = []
  const top = { ...project.setups[0], operationIds: ['op-top'] }
  const base = { ...project.operations[0], kind: 'pocket' as const, stepdown: 0.5 }
  project.operations = [
    { ...base, id: 'op-top', name: 'Top pass', target: { source: 'features', featureIds: ['blind'] }, setupId: top.id },
    ...(withBottom ? [{ ...base, id: 'op-bottom', name: 'Bottom pass', target: { source: 'features' as const, featureIds: ['bottom'] }, setupId: 'setup-bottom' }] : []),
  ]
  project.setups = withBottom
    ? [top, { ...top, id: 'setup-bottom', name: 'Bottom', orientation: { axis: 'x', angleDeg: 180 }, operationIds: ['op-bottom'] }]
    : [top]
  project.activeSetupId = top.id
  await seedProject(page, JSON.stringify(project))
  return await getProject(page) as unknown as Project
}

async function simStats(page: Page) {
  const viewport = page.locator('#workspace-panel-simulation .simulation-viewport')
  return {
    setup: await viewport.getAttribute('data-simulation-setup'),
    removed: Number(await viewport.getAttribute('data-simulation-removed-cells')),
    minZ: Number(await viewport.getAttribute('data-simulation-min-z')),
  }
}

// The pocket is off centre, so a patch at the centre of each face-on
// view samples uninterrupted stock. Read the composited canvas from a PNG
// because the WebGL drawing buffer need not survive between frames.
async function stockCentreRgb(page: Page, canvas: Locator): Promise<number[]> {
  const png = await canvas.screenshot({ scale: 'css' })
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    const patch = new OffscreenCanvas(5, 5).getContext('2d')!
    patch.drawImage(bitmap, Math.floor(bitmap.width / 2) - 2, Math.floor(bitmap.height / 2) - 2, 5, 5, 0, 0, 5, 5)
    bitmap.close()
    const pixels = patch.getImageData(0, 0, 5, 5).data
    return [0, 1, 2].map((channel) => {
      let sum = 0
      for (let index = channel; index < pixels.length; index += 4) sum += pixels[index]
      return Math.round(sum / 25)
    })
  }, png.toString('base64'))
}

function expectedStockRgb(swatch: string, lighting: Color): number[] {
  // Three.js decodes the swatch before lighting and encodes the result for display.
  const rgb = new Color(swatch).multiply(lighting).getHex()
  return [rgb >> 16, (rgb >> 8) & 255, rgb & 255]
}

/**
 * Open a setup card so its rows are in the DOM: only the active setup's card
 * starts open (issue #1102). Selecting a row of the other face is a supported
 * route — that click is what switches the face — so the test opens the card the
 * way a user does, without switching the face first.
 */
async function openSetupCard(page: Page, face: 'top' | 'bottom'): Promise<void> {
  const toggle = page.locator(`.cam-setup-group[data-setup-face="${face}"] .cam-setup-group__toggle`)
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
}

/**
 * Select a named operation from whichever face the workspace is on. On the
 * other face its row is a ghost — dimmed, still a button — and clicking it
 * turns the workspace over to its face (issue #1112 F3).
 */
async function selectOperation(page: Page, name: string, face: 'top' | 'bottom'): Promise<void> {
  await openSetupCard(page, face)
  await page.locator('.cam-operation-tree .tree-row--feature').filter({ hasText: name }).click()
}

// Software drawing on a slow GitHub machine takes the longest of these past the
// usual 60 s, and the first statistics past 10 s.
const SLOW_MACHINE_MS = 120_000

test('simulation follows the face in view, cuts Bottom from the top of the flipped stock and explains shared stock', async ({ app, ui }, testInfo) => {
  test.setTimeout(SLOW_MACHINE_MS)
  const { page } = app
  const project = await seedTwoSetups(page)
  const topId = project.setups[0].id
  const viewport = ui.simSetup.viewport(page)
  const bottomNote = 'Bottom is simulated on fresh stock: material removed by other setups is not shown.'

  // The Bottom operation is selected from Top, without switching faces first:
  // its row is a clickable ghost row, and that click is what turns the
  // workspace over to Bottom (issue #1112 F3, review of PR #1126). Selecting
  // after switching would hide that route behind the face control.
  await selectOperation(page, 'Bottom pass', 'bottom')
  await expect(ui.face.current(page)).toHaveAttribute('data-face', 'bottom')
  await ui.viewMenu.tabSimulation(page).click()
  // The workspace face is the simulation's setup (issue #1112 F3): there is no
  // picker to disagree with it, and the fresh-stock sentence lives behind the
  // info button at the end of the toolbar — its tooltip and accessible name.
  await expect(viewport).toHaveAttribute('data-simulation-setup', 'setup-bottom')
  await expect(ui.simSetup.info(page)).toHaveAttribute('aria-label', bottomNote)
  await expect(ui.simSetup.info(page)).toHaveAttribute('title', bottomNote)
  // A tap opens it, which is all the touch shell has (there is no hover).
  await ui.simSetup.info(page).click()
  await expect(ui.simSetup.note(page)).toHaveText(bottomNote)
  await ui.simSetup.info(page).click()
  await expect(ui.simSetup.note(page)).toHaveCount(0)

  // Bottom: the pocket is cut down from the top of the turned stock — in the
  // canonical frame the cutter would come from under it and remove nothing.
  await expect.poll(async () => (await simStats(page)).removed).toBeGreaterThan(0)
  const bottom = await simStats(page)
  expect(bottom.setup).toBe('setup-bottom')
  expect(Math.abs(bottom.minZ - (THICKNESS - BOTTOM_DEPTH))).toBeLessThan(0.05)
  await expect(ui.simSetup.playTool(page)).toBeEnabled()
  await expect(ui.simSetup.modeSelected(page)).toHaveAttribute('aria-pressed', 'true')
  await ui.simSetup.modeThrough(page).click()
  await expect(ui.simSetup.info(page)).toHaveAttribute('aria-label', 'Bottom · Flat milling retains cuts from earlier setups on this blank. Separate blanks start fresh.')
  await expect(ui.simSetup.playTool(page)).toBeEnabled()
  await page.screenshot({ path: testInfo.outputPath('bottom-simulation.png') })
  await ui.simSetup.modeSelected(page).click()

  // Switching the header face to Top keeps the Bottom operation off Top's
  // stock in selected mode: the selection does not follow the stock over…
  await ui.face.switchTo(page, 'Top')
  await expect(viewport).toHaveAttribute('data-simulation-setup', topId)
  await expect(ui.simSetup.info(page)).toHaveAttribute('aria-label', 'Top is simulated on fresh stock: material removed by other setups is not shown.')
  await expect.poll(async () => (await simStats(page)).removed).toBe(0)
  await expect(ui.simSetup.playTool(page)).toBeDisabled()

  // …and the visible set is Top's alone, on fresh stock: its floor, no Bottom cut.
  await ui.simSetup.modeVisible(page).click()
  await expect.poll(async () => (await simStats(page)).removed).toBeGreaterThan(0)
  const top = await simStats(page)
  expect(top.setup).toBe(topId)
  expect(Math.abs(top.minZ - TOP_FLOOR)).toBeLessThan(0.05)
  await page.screenshot({ path: testInfo.outputPath('top-simulation.png') })

  // Selecting an operation of another face switches the header face, and the
  // simulation follows it: there is no setup choice of its own to hand back.
  // From Top, the Bottom row alone moves the workspace — no face switch first.
  await ui.face.switchTo(page, 'Top')
  await selectOperation(page, 'Top pass', 'top')
  await selectOperation(page, 'Bottom pass', 'bottom')
  await expect(ui.face.current(page)).toHaveAttribute('data-face', 'bottom')
  await expect(viewport).toHaveAttribute('data-simulation-setup', 'setup-bottom')
})

// Review of PR #992: a face switch changes what must be acquired without
// changing the document, so a set acquired for the other setup must not count
// as ready. Here Bottom's earlier operation is still being produced when the
// workspace returns to Bottom: playback must wait for it, not start on fresh
// stock without that operation's cut.
test('switching the workspace face waits for the new setup\'s acquisition before offering playback', async ({ app }) => {
  const { page } = app
  const project = await seedTwoSetups(page)
  const bottom = project.operations.find((operation) => operation.id === 'op-bottom')!
  project.operations.push({ ...bottom, id: 'op-bottom-2', name: 'Bottom pass 2' })
  const steps = await page.evaluate(async ({ project, topId }) => {
    const probeUrl = '/e2e/setupSimulationProbe.ts'
    const { runFaceTransitionProbe } = await window.__pcImport(probeUrl) as typeof import('./setupSimulationProbe')
    return runFaceTransitionProbe(project, 'op-bottom-2', topId)
  }, { project, topId: project.setups[0].id })

  expect(steps.initial).toMatchObject({ setup: 'setup-bottom', pending: true, playback: false })
  expect(steps.acquired).toMatchObject({ setup: 'setup-bottom', pending: false, playback: true })
  expect(steps.acquired.baseCutCells).toBeGreaterThan(0)
  // Top: the selected Bottom operation is not simulated there.
  expect(steps.other).toMatchObject({ setup: project.setups[0].id, playback: false })
  // Back on Bottom with its earlier operation still held: not ready.
  expect(steps.backHeld).toMatchObject({ setup: 'setup-bottom', pending: true, playback: false })
  expect(steps.backAcquired).toMatchObject({ setup: 'setup-bottom', pending: false, playback: true })
  expect(steps.backAcquired.baseCutCells).toBe(steps.acquired.baseCutCells)
})

test('Through selected includes a hidden prior pocket, skips disabled cuts and stops before later work', async ({ app, ui }) => {
  test.setTimeout(SLOW_MACHINE_MS)
  const { page } = app
  const project = await seedTwoSetups(page, false)
  const first = project.operations[0]
  const pocket = project.features.find(feature => feature.id === 'blind')!
  for (const [id, x, floor] of [['disabled', 1.9, 0.25], ['finish', 3.2, 1.5], ['later', 4.6, 0.5]] as const) {
    project.features.push({
      ...pocket, id, name: id, z_bottom: floor, transform: { ...pocket.transform, e: x },
    })
    project.operations.push({
      ...first, id, name: id + ' pass', enabled: id !== 'disabled',
      target: { source: 'features', featureIds: [id] },
    })
  }
  first.showToolpath = false
  project.setups[0].operationIds = project.operations.map(op => op.id)
  await seedProject(page, JSON.stringify(project))
  await ui.operations.rowByName(page, 'finish pass').click()
  await ui.viewMenu.tabSimulation(page).click()
  const viewport = ui.simSetup.viewport(page)
  await expect(ui.simSetup.modeSelected(page)).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(async () => (await simStats(page)).minZ, { timeout: 30_000 }).toBeCloseTo(1.5)
  const finish = await simStats(page)
  await ui.simSetup.playTool(page).click()
  await expect(ui.simSetup.modeThrough(page)).toHaveAttribute('aria-pressed', 'true')
  await expect(ui.simSetup.progress(page)).toBeVisible()
  await expect.poll(async () => (await simStats(page)).minZ).toBeCloseTo(TOP_FLOOR)
  const through = await simStats(page)
  expect(through.removed).toBeGreaterThan(finish.removed)
  await expect(viewport).toHaveAttribute('data-simulation-playback-removed-cells', String(through.removed - finish.removed))
  await ui.simSetup.playTool(page).click()
  await expect(ui.simSetup.progress(page)).toBeHidden()
  await expect(ui.simSetup.modeThrough(page)).toHaveAttribute('aria-pressed', 'true')
  await ui.simSetup.playTool(page).click()
  await expect.poll(async () => Number(await viewport.getAttribute('data-simulation-playback-removed-cells')))
    .toBe(through.removed - finish.removed)
  await ui.simSetup.modeSelected(page).click()
  await expect(ui.simSetup.playTool(page)).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => simStats(page)).toEqual(finish)
  await ui.simSetup.playTool(page).click()
  await expect(ui.simSetup.progress(page)).toBeVisible()
  await ui.simSetup.modeVisible(page).click()
  await expect(ui.simSetup.playTool(page)).toBeDisabled()
  await expect.poll(async () => (await simStats(page)).minZ).toBeCloseTo(0.5)
  await ui.simSetup.modeSelected(page).click()
  await expect.poll(() => simStats(page)).toEqual(finish)
  const saved = await getProject(page) as unknown as Project
  expect(saved.operations.map(op => op.showToolpath)).toEqual([false, true, true, true])
  const disabledRow = ui.operations.rowByName(page, 'disabled pass')
  await disabledRow.getByText('disabled pass', { exact: true }).click()
  await expect(disabledRow).toHaveClass(/tree-row--selected/)
  await expect(ui.simSetup.playTool(page)).toBeDisabled()
})

test('Light opens on demand in Simulation and 3D and shares brightness both ways', async ({ app, ui }, testInfo) => {
  test.setTimeout(SLOW_MACHINE_MS)
  const { page } = app
  await seedTwoSetups(page)
  await ui.viewMenu.tabSimulation(page).click()
  const light = page.getByRole('button', { name: 'Light', exact: true })
  const slider = page.getByRole('slider', { name: /^Light/ })
  await expect(slider).toHaveCount(0)
  await expect(light).toBeInViewport({ ratio: 1 })
  const toolbar = ui.simSetup.viewport(page).locator('.viewport-presets')
  const layout = await toolbar.boundingBox()
  const chevron = light.locator('.viewport-light__chevron')
  const bulb = light.locator('svg').first()
  await expect(bulb.locator('use')).toHaveAttribute('href', /#light$/)
  await expect(chevron.locator('use')).toHaveAttribute('href', /#chevron-down$/)
  await expect(chevron).toHaveCSS('transform', 'none')
  await light.press('Enter')
  await expect(chevron).toHaveCSS('transform', 'matrix(-1, 0, 0, -1, 0, 0)')
  await expect(bulb).toHaveCSS('transform', 'none')
  await expect(light).toHaveAttribute('aria-expanded', 'true')
  await expect(slider).toBeInViewport({ ratio: 1 })
  expect(await toolbar.boundingBox()).toEqual(layout)
  await page.keyboard.press('Tab')
  await expect(slider).toBeFocused()
  await slider.press('ArrowRight')
  await expect(slider).toHaveValue('1.05')
  await page.screenshot({ path: testInfo.outputPath('light-desktop.png') })
  await slider.press('Escape')
  await expect(slider).toHaveCount(0)
  await expect(chevron).toHaveCSS('transform', 'none')
  await expect(light).toBeFocused()
  await light.click()
  await expect(slider).toHaveValue('1.05')
  await light.click()
  await expect(slider).toHaveCount(0)
  await ui.viewMenu.tab3d(page).click()
  await expect(slider).toHaveCount(0)
  const camera = page.getByRole('button', { name: 'Camera view', exact: true })
  const cameraBox = (await camera.boundingBox())!
  const lightBox = (await light.boundingBox())!
  expect(lightBox.x + lightBox.width).toBeLessThan(cameraBox.x)
  await light.press('Enter')
  await expect(light).toHaveAttribute('aria-expanded', 'true')
  await expect(chevron).toHaveCSS('transform', 'matrix(-1, 0, 0, -1, 0, 0)')
  await expect(slider).toBeInViewport({ ratio: 1 })
  expect(await camera.boundingBox()).toEqual(cameraBox)
  await expect(slider).toHaveValue('1.05')
  await page.keyboard.press('Tab')
  await expect(slider).toBeFocused()
  await slider.press('Escape')
  await expect(light).toBeFocused()
  await expect(slider).toHaveCount(0)
  await light.click()
  await page.locator('.viewport-light-control__value:visible').dblclick()
  await expect(slider).toHaveValue('1')
  await slider.press('ArrowLeft')
  await expect(slider).toHaveValue('0.95')
  await camera.click()
  await expect(slider).toHaveCount(0)
  await page.keyboard.press('Escape')
  await ui.viewMenu.tabSimulation(page).click()
  await light.click()
  await expect(slider).toHaveValue('0.95')
})

for (const [theme, width] of [['light', 1100], ['dark', 1100], ['light', 1600], ['dark', 1600]] as const) {
  test.describe(`${theme} desktop at ${width}`, () => {
    test.use({ viewport: { width, height: 800 }, preferences: { 'purecutcnc.appearance.theme': theme } })
    test(`toolbar icons keep their names, states and layout`, async ({ app, ui }, testInfo) => {
      const { page } = app
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await seedTwoSetups(page, false)
      await ui.operations.rowByName(page, 'Top pass').click()
      await ui.viewMenu.tabSimulation(page).click()
      const { modeSelected, modeThrough, modeVisible, playTool } = ui.simSetup
      const verify = ui.verify.modeButton(page)
      const light = page.getByRole('button', { name: 'Light', exact: true })
      const buttons: [Locator, string, string, RegExp][] = [
        [modeSelected(page), 'Selected', 'sim-selected', /^Selected: Show only the selected/],
        [modeThrough(page), 'Through selected', 'sim-through', /^Through selected: Include earlier/],
        [modeVisible(page), 'Visible', 'sim-visible', /^Visible: Show visible/],
        [verify, 'Verify', 'verify', /^Verify the path/],
        [playTool(page), 'Play tool', 'play-tool', /^Play tool: Toggle/],
        [light, 'Light', 'light', /^Light$/],
      ]
      await expect(playTool(page)).toBeEnabled({ timeout: 30_000 })
      let right = 0
      const top = (await modeSelected(page).boundingBox())!
      for (const [button, name, icon, tooltip] of buttons) {
        await expect(button).toHaveAccessibleName(name)
        await expect(button).toHaveText('')
        await expect(button).toHaveAttribute('title', tooltip)
        await expect(button.locator('use').first()).toHaveAttribute('href', new RegExp(`#${icon}$`))
        await expect(button).toBeInViewport({ ratio: 1 })
        // One row, left to right, with nothing overlapping.
        const box = (await button.boundingBox())!
        expect(box.x).toBeGreaterThanOrEqual(right)
        expect(Math.abs(box.y + box.height / 2 - top.y - top.height / 2)).toBeLessThanOrEqual(1)
        right = box.x + box.width
      }

      // Every control is in the tab order and shows a focus ring.
      await modeSelected(page).focus()
      await page.keyboard.press('Tab')
      await expect(modeThrough(page)).toBeFocused()
      await expect(modeThrough(page)).toHaveCSS('outline-style', 'solid')
      await page.keyboard.press('Space')
      await expect(modeThrough(page)).toHaveAttribute('aria-pressed', 'true')
      await expect(modeSelected(page)).toHaveAttribute('aria-pressed', 'false')
      await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await expect(modeVisible(page)).toHaveAttribute('aria-pressed', 'true')
      await expect(playTool(page)).toBeDisabled()
      await expect(playTool(page)).toHaveAttribute('title', /^Play tool: Switch to selected/)
      await page.keyboard.press('Tab')
      await expect(verify).toBeFocused()
      await expect(verify).toHaveCSS('outline-style', 'solid')
      await modeSelected(page).click()
      await expect(playTool(page)).toBeEnabled({ timeout: 30_000 })
      await playTool(page).press('Enter')
      await expect(playTool(page)).toHaveAttribute('aria-pressed', 'true')
      await ui.simSetup.viewport(page).locator('.viewport-presets').screenshot({ path: testInfo.outputPath('toolbar.png') })
      await page.screenshot({ path: testInfo.outputPath('simulation.png') })
      await ui.viewMenu.tab3d(page).click()
      await expect(light).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: testInfo.outputPath('view-3d.png') })
    })
  })
}

for (const width of [1024, 860]) {
  test.describe('touch simulation at ' + width, () => {
    test.use({ hasTouch: true, viewport: { width, height: width === 860 ? 600 : 768 } })
    test('3D Light stays beside the camera and opens by touch', async ({ app }, testInfo) => {
      const { page } = app
      await seedTwoSetups(page, false)
      await page.getByRole('button', { name: '3D', exact: true }).tap()
      const light = page.getByRole('button', { name: 'Light', exact: true })
      const camera = page.getByRole('button', { name: 'Camera view', exact: true })
      const slider = page.getByRole('slider', { name: /^Light/ })
      await expect(light).toBeInViewport({ ratio: 1 })
      await expect(slider).toHaveCount(0)
      const button = (await light.boundingBox())!
      expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(44)
      const view = (await camera.boundingBox())!
      expect(button.x + button.width).toBeLessThan(view.x)
      expect(button.y).toBeCloseTo(view.y, 0)
      const legend = page.locator('.viewport-3d .viewport-toolpath-vis')
      await expect(legend).toBeVisible()
      const legendBox = (await legend.boundingBox())!
      expect(legendBox.x + legendBox.width).toBeLessThan(button.x)
      await light.tap()
      await expect(slider).toBeInViewport({ ratio: 1 })
      expect((await slider.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      expect(await camera.boundingBox()).toEqual(view)
      await slider.tap()
      await expect(slider).not.toHaveValue('1')
      await page.screenshot({ path: testInfo.outputPath('light-3d-tablet.png') })
      await camera.tap()
      await expect(slider).toHaveCount(0)
      await expect(light).toHaveAttribute('aria-expanded', 'false')
    })
    test('all three modes and the separate Verify button work by touch', async ({ app, ui }, testInfo) => {
      const { page } = app
      await seedTwoSetups(page, false)
      await page.getByRole('button', { name: 'Sim', exact: true }).tap()
      const modes = page.getByRole('group', { name: 'Simulation mode' })
      await expect(modes).toBeInViewport({ ratio: 1 })
      await expect(modes.getByRole('button')).toHaveCount(3)
      const verify = ui.verify.modeButton(page)
      await expect(verify).toBeInViewport({ ratio: 1 })
      await expect(ui.simSetup.viewport(page)).toBeInViewport({ ratio: 1 })
      await expect(ui.simSetup.playTool(page)).toBeInViewport({ ratio: 1 })
      await expect(ui.simSetup.viewport(page).locator('.viewport-presets')).toBeInViewport({ ratio: 1 })
      const groupBox = (await modes.boundingBox())!
      const verifyBox = (await verify.boundingBox())!
      expect(verifyBox.x).toBeGreaterThan(groupBox.x + groupBox.width)
      expect(verifyBox.y + verifyBox.height / 2).toBeCloseTo(groupBox.y + groupBox.height / 2, 0)
      const playBox = (await ui.simSetup.playTool(page).boundingBox())!
      expect(Math.min(verifyBox.width, verifyBox.height, playBox.width, playBox.height)).toBeGreaterThanOrEqual(44)
      const light = page.getByRole('button', { name: 'Light', exact: true })
      const camera = page.getByRole('button', { name: 'Camera view', exact: true })
      const slider = page.getByRole('slider', { name: /^Light/ })
      await expect(slider).toHaveCount(0)
      await expect(light).toBeInViewport({ ratio: 1 })
      const lightBox = (await light.boundingBox())!
      expect(Math.min(lightBox.width, lightBox.height)).toBeGreaterThanOrEqual(44)
      await expect(light.locator('svg')).toHaveCount(2)
      expect(lightBox.y).toBeCloseTo(playBox.y, 0)
      expect(lightBox.height).toBe(playBox.height)
      expect(lightBox.height).toBe(verifyBox.height)
      expect(lightBox.x).toBeGreaterThan(playBox.x + playBox.width)
      expect((await camera.boundingBox())!.x).toBeGreaterThan(lightBox.x + lightBox.width)
      await light.tap()
      await expect(slider).toBeInViewport({ ratio: 1 })
      expect(await light.boundingBox()).toEqual(lightBox)
      await slider.tap()
      await expect(slider).not.toHaveValue('1')
      await page.screenshot({ path: testInfo.outputPath('light-tablet.png') })
      await ui.simSetup.modeThrough(page).tap()
      await expect(slider).toHaveCount(0)
      await verify.tap()
      await expect(verify).toHaveAttribute('aria-pressed', 'true')
      await expect(ui.verify.panel(page)).toBeVisible()
      await expect(modes.getByRole('button', { pressed: true })).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('verify-tablet.png') })
      await verify.tap()
      await expect(ui.verify.panel(page)).toHaveCount(0)
      await expect(verify).toHaveAttribute('aria-pressed', 'false')
      await expect(ui.simSetup.modeThrough(page)).toHaveAttribute('aria-pressed', 'true')
      for (const button of [ui.simSetup.modeThrough(page), ui.simSetup.modeVisible(page), ui.simSetup.modeSelected(page)]) {
        await button.tap()
        await expect(button).toHaveAttribute('aria-pressed', 'true')
        const box = await button.boundingBox()
        expect(Math.round(Math.min(box!.width, box!.height) * 10) / 10).toBeGreaterThanOrEqual(44)
        await expect(ui.simSetup.playTool(page)).toBeDisabled()
      }
    })
  })
}

test('a single-setup project simulates as before, with no info button and no note', async ({ app, ui }) => {
  const { page } = app
  await seedTwoSetups(page, false)
  await ui.operations.rowByName(page, 'Top pass').click()
  // Generation runs on the background thread by default (#1087); on the dev
  // server its first start loads the worker's modules one by one, so give the
  // first toolpaths the same 30 s the other generation waits use.
  await expect(ui.generation.gearStatus(page)).toHaveAttribute('aria-label', /up to date/, { timeout: 30_000 })
  await ui.viewMenu.tabSimulation(page).click()
  await expect.poll(async () => (await simStats(page)).removed, { timeout: 30_000 }).toBeGreaterThan(0)
  await expect(ui.simSetup.info(page)).toHaveCount(0)
  await expect(ui.simSetup.note(page)).toHaveCount(0)
})

for (const swatch of ['#bd7f16', '#35779e']) {
  test(`simulation displays lit stock colour ${swatch} in static and Play tool views`, async ({ app, ui }) => {
    test.setTimeout(SLOW_MACHINE_MS)
    const { page } = app
    await seedTwoSetups(page, false, swatch)
    await ui.operations.rowByName(page, 'Top pass').click()
    await ui.viewMenu.tabSimulation(page).click()
    await expect.poll(async () => (await simStats(page)).removed, { timeout: 30_000 }).toBeGreaterThan(0)
    await expect(ui.simSetup.viewport(page)).toHaveAttribute('data-simulation-surface', 'heightfield')

    // The light rides with the camera (issue #1331). Each preset looks square
    // at the face it samples, so every one of them has the view-space normal +Z.
    const faceOnLighting = stockLighting(new Vector3(0, 0, 1))
    const checkFace = async (face: 'Top' | 'Front' | 'Bottom', mode: string, lighting: Color) => {
      await ui.viewMenu.triggerSim(page).click()
      await ui.viewMenu.optionSim(page, `${face} view`).click()
      const expected = expectedStockRgb(swatch, lighting)
      await expect(async () => {
        const pixels = await stockCentreRgb(page, ui.simSetup.canvas(page))
        for (const [channel, value] of pixels.entries()) {
          expect(Math.abs(value - expected[channel]), `${mode} ${face} RGB ${pixels}, expected ${expected}`).toBeLessThanOrEqual(3)
        }
      }).toPass({ timeout: 5_000 })
    }

    await checkFace('Top', 'Static', faceOnLighting)
    await checkFace('Front', 'Static', faceOnLighting)
    await checkFace('Bottom', 'Static', faceOnLighting)

    await ui.simSetup.playTool(page).click()
    const viewport = ui.simSetup.viewport(page)
    await expect(viewport).toHaveAttribute('data-simulation-playback-surface', 'heightfield')
    const progress = ui.simSetup.progressSlider(page)
    await progress.press('Home')
    await expect(viewport).toHaveAttribute('data-simulation-playback-removed-cells', '0')
    await checkFace('Top', 'Fresh stock', faceOnLighting)
    await progress.press('End')
    await expect(viewport).toHaveAttribute('data-simulation-playback-progress', '1.000000')
    await expect.poll(async () => Number(await viewport.getAttribute('data-simulation-playback-removed-cells'))).toBeGreaterThan(0)
    await checkFace('Top', 'Play tool', faceOnLighting)
    await checkFace('Front', 'Play tool', faceOnLighting)
    await checkFace('Bottom', 'Play tool', faceOnLighting)
  })
}

test('the sketch draws both setups, the other muted, on Canvas and on GPU in a mirrored Bottom view', async ({ app }, testInfo) => {
  await allowSoftwareToolpathWebgl(app.page)
  const result = await app.page.evaluate(async () => {
    const gpuUrl = '/src/components/canvas/gpuToolpathRenderer.ts'
    const canvasUrl = '/src/components/canvas/previewPrimitives.ts'
    const paletteUrl = '/src/components/canvas/canvasPalette.ts'
    const viewUrl = '/src/components/canvas/viewTransform.ts'
    const { GpuToolpathRenderer } = await window.__pcImport(gpuUrl) as typeof import('../src/components/canvas/gpuToolpathRenderer')
    const { drawToolpath } = await window.__pcImport(canvasUrl) as typeof import('../src/components/canvas/previewPrimitives')
    const { canvasColors } = await window.__pcImport(paletteUrl) as typeof import('../src/components/canvas/canvasPalette')
    const { reflectContextForView } = await window.__pcImport(viewUrl) as typeof import('../src/components/canvas/viewTransform')
    const size = { width: 240, height: 160 }
    const gpuCanvas = document.createElement('canvas')
    const reference = document.createElement('canvas')
    const readback = document.createElement('canvas')
    for (const canvas of [gpuCanvas, reference, readback]) Object.assign(canvas, size)
    const gpu = new GpuToolpathRenderer(gpuCanvas, () => {})
    const point = (x: number, y: number) => ({ x, y, z: 0 })
    const path = (operationId: string, y: number): ToolpathResult => ({
      operationId, bounds: null, warnings: [],
      moves: [{ kind: 'cut', from: point(20, y), to: point(100, y) }],
    })
    const active = path('active', 30)
    const muted = path('muted', 60)
    const visibility = { cuts: true, leadIns: true, rapids: true, plunges: true, retractions: true, directions: false }
    // Bottom flipped about X: world y is drawn at 150 − y.
    const vt = { scale: 1, offsetX: 10, offsetY: 0, mirrorY: 150 }
    const ctx = reference.getContext('2d')!
    const read = readback.getContext('2d')!
    ctx.save()
    reflectContextForView(ctx, vt)
    drawToolpath(ctx, muted, vt, false, visibility, 0.4, { simplifyForDisplay: false, muted: true })
    drawToolpath(ctx, active, vt, false, visibility, 0.4, { simplifyForDisplay: false })
    ctx.restore()
    gpu.render([
      { toolpath: muted, emphasized: false, slotScale: 0.4, muted: true },
      { toolpath: active, emphasized: false, slotScale: 0.4 },
    ], vt, size.width, size.height, visibility, canvasColors())
    read.drawImage(gpuCanvas, 0, 0)
    const sample = (context: CanvasRenderingContext2D, x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data)
    // x = 10 + 60, y = 150 − world y.
    const rows = { active: 120, muted: 90, unmirroredActive: 30 }
    const out = {
      canvasActive: sample(ctx, 70, rows.active), gpuActive: sample(read, 70, rows.active),
      canvasMuted: sample(ctx, 70, rows.muted), gpuMuted: sample(read, 70, rows.muted),
      gpuUnmirrored: sample(read, 70, rows.unmirroredActive),
      swatch: readback.toDataURL(),
    }
    gpu.dispose()
    return out
  })
  // The GPU draws the mirrored view where Canvas does, and nothing where an unmirrored one would.
  expect(result.gpuActive[3]).toBeGreaterThan(0)
  expect(result.gpuUnmirrored[3]).toBe(0)
  for (const [canvas, gpu] of [[result.canvasActive, result.gpuActive], [result.canvasMuted, result.gpuMuted]]) {
    for (let channel = 0; channel < 4; channel += 1) expect(Math.abs(canvas[channel] - gpu[channel])).toBeLessThanOrEqual(12)
  }
  // The other setup's path is drawn, but clearly fainter than the active one.
  expect(result.gpuMuted[3]).toBeGreaterThan(0)
  expect(result.gpuMuted[3]).toBeLessThan(result.gpuActive[3] / 2)
  await testInfo.attach('mirrored-muted-swatch', { body: Buffer.from(result.swatch.split(',')[1], 'base64'), contentType: 'image/png' })
})

test('the GPU renderer keeps drawing when the workspace turns to Bottom', async ({ app, ui }, testInfo) => {
  const { page } = app
  await allowSoftwareToolpathWebgl(page)
  await page.goto('/?toolpathRenderer=gpu')
  await seedTwoSetups(page)
  const base = page.locator('canvas.sketch-canvas')
  await expect(base).toHaveAttribute('data-toolpath-renderer', 'gpu')
  await ui.face.switchTo(page, 'Bottom')
  await expect(ui.face.current(page)).toHaveAttribute('data-face', 'bottom')
  await expect(base).toHaveAttribute('data-toolpath-renderer', 'gpu')
  await expect(page.locator('canvas.sketch-toolpath-gpu')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('bottom-sketch-gpu.png') })
  await ui.viewMenu.tab3d(page).click()
  await page.screenshot({ path: testInfo.outputPath('bottom-3d.png') })
})
