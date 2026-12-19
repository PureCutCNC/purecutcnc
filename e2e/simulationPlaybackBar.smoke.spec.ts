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
 * The Simulation playback bar (issue #1441): it fits its view on one row, stays
 * whole while dragged, keeps Speed and Step in a popout, and does not move when
 * the speed or the coordinates change.
 */

import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { seedGcodeExportProject } from './gcodeExport.helpers'
import { getProject, seedProject } from './helpers'
import type * as selectors from './selectors'
import { rectProfile, roundStock, type Project } from '../src/types/project'

const CONTROLS = '.simulation-playback-bar :is(button, input, select, .simulation-playback-bar__handle)'
const READOUTS = '.simulation-playback-bar :is(.simulation-playback-bar__readout, .simulation-playback-bar__xyz, .simulation-playback-bar__feed)'

const bar = (page: Page): Locator => page.locator('.simulation-playback-bar')

/** A millimetre job whose program zero is metres away, so every axis reads in the thousands. */
function farOrigin(project: Project): void {
  project.meta.units = 'mm'
  project.origin = { ...project.origin, x: 2345.5, y: -2345.5, z: 1234.5 }
}

/** The same job wrapped round a bar, which adds the A axis to the readout. */
function aroundBar(project: Project): void {
  const stock = roundStock(40, 200, 'x', { x: 10, y: 30 })
  project.meta.units = 'mm'
  project.meta.projectType = 'rotary'
  project.stock = stock
  project.origin = { ...project.origin, x: 2345.5, y: -2345.5, z: 1234.5 }
  const feature = project.features[0]
  const definition = project.featureDefinitions[feature.definitionId]
  project.featureDefinitions = {
    pocket: { ...definition, id: 'pocket', operation: 'subtract', profile: rectProfile(50, 60, 60, 10) },
  }
  project.features = [{
    ...feature, id: 'pocket', name: 'Around pocket', definitionId: 'pocket', authoringFace: 'around',
    z_top: 40, z_bottom: 36, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
  }]
  project.featureTree = []
  project.tools = [{ ...project.tools[0], units: 'mm', diameter: 3, maxCutDepth: 40 }]
  project.setups = [{
    id: 'around', name: 'Around', kind: 'around', orientation: { axis: 'x', angleDeg: 0 },
    indexing: 'manual', registration: [], notes: '', operationIds: ['op'],
  }]
  project.activeSetupId = 'around'
  project.operations = [{
    ...project.operations[0], id: 'op', name: 'Around pocket', kind: 'pocket', setupId: 'around',
    target: { source: 'features', featureIds: ['pocket'] }, stepdown: 2, stepover: 0.4,
  }]
}

async function openPlayback(page: Page, ui: typeof selectors, edit?: (project: Project) => void): Promise<void> {
  await seedGcodeExportProject(page)
  if (edit) {
    const project = await getProject(page) as unknown as Project
    edit(project)
    await seedProject(page, JSON.stringify(project))
  }
  await page.locator('.cam-operation-tree .tree-row--feature').first().click()
  await ui.viewMenu.tabSimulation(page).click()
  await ui.simSetup.playTool(page).click()
  await expect(ui.simSetup.playPause(page)).toBeEnabled()
}

/** Every control and readout whose box leaves the simulation view. */
async function outsideView(page: Page): Promise<string[]> {
  return page.evaluate((selector) => {
    const view = document.querySelector('#workspace-panel-simulation .simulation-viewport')!.getBoundingClientRect()
    const parts = [...document.querySelectorAll(selector)]
    if (parts.length < 8) return [`only ${parts.length} parts found`]
    return parts.filter((part) => {
      const box = part.getBoundingClientRect()
      return box.width === 0 || box.left < view.left || box.right > view.right || box.top < view.top || box.bottom > view.bottom
    }).map((part) => `${part.tagName}.${part.className}`)
  }, `${CONTROLS}, ${READOUTS}`)
}

/** One row: every direct child of the bar shares the bar's centre line. */
async function expectOneRow(page: Page): Promise<void> {
  const offsets = await bar(page).evaluate((element) => {
    const box = element.getBoundingClientRect()
    return [...element.children].map((child) => {
      const part = child.getBoundingClientRect()
      return Math.abs(part.top + part.height / 2 - box.top - box.height / 2)
    })
  })
  expect(Math.max(...offsets)).toBeLessThan(2)
}

async function dragHandleTo(page: Page, x: number, y: number): Promise<void> {
  const grip = (await bar(page).locator('.simulation-playback-bar__handle').boundingBox())!
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, y, { steps: 5 })
  await page.mouse.up()
}

/** The left edge and width of the bar and each of its parts. */
async function layout(page: Page): Promise<string[]> {
  return bar(page).evaluate((element) => [element, ...element.children].map((part) => {
    const box = part.getBoundingClientRect()
    return `${box.left.toFixed(2)} ${box.width.toFixed(2)}`
  }))
}

async function expectTouchSized(controls: Locator): Promise<void> {
  const small = await controls.evaluateAll((parts) => parts
    .map((part) => ({ part: `${part.tagName}.${part.className}`, box: part.getBoundingClientRect() }))
    .filter(({ box }) => box.width < 44 || box.height < 44)
    .map(({ part }) => part))
  expect(small).toEqual([])
}

test('every playback control is in view at 1100 px and the bar stays whole while dragged', async ({ app, ui }) => {
  const { page } = app
  await page.setViewportSize({ width: 1100, height: 800 })
  await openPlayback(page, ui)
  const view = (await ui.simSetup.viewport(page).boundingBox())!
  expect(view.width, 'both side panels are open').toBeLessThan(800)
  await expect.poll(() => outsideView(page)).toEqual([])
  await expectOneRow(page)

  // A short drag follows the pointer exactly, without reflowing the bar.
  const docked = (await bar(page).boundingBox())!
  const grip = (await bar(page).locator('.simulation-playback-bar__handle').boundingBox())!
  await dragHandleTo(page, grip.x + grip.width / 2 + 40, grip.y + grip.height / 2 - 200)
  const moved = (await bar(page).boundingBox())!
  expect(moved.x).toBeCloseTo(docked.x + 40, 0)
  expect(moved.y).toBeCloseTo(docked.y - 200, 0)

  for (const [x, y] of [[1099, 799], [0, 799], [0, 0], [1099, 0]]) {
    await dragHandleTo(page, x, y)
    const label = `dragged to ${x},${y}`
    const box = (await bar(page).boundingBox())!
    expect(box.width, label).toBeCloseTo(docked.width, 0)
    expect(box.height, label).toBeCloseTo(docked.height, 0)
    expect(box.x, label).toBeGreaterThanOrEqual(0)
    expect(box.y, label).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, label).toBeLessThanOrEqual(1100.5)
    expect(box.y + box.height, label).toBeLessThanOrEqual(800.5)
    // Reachable, not just inside the window: nothing covers Play there.
    await ui.simSetup.playPause(page).click({ trial: true })

    // The popout opens on whichever side has room, inside the window.
    await ui.simSetup.speedButton(page).click()
    const panel = (await ui.simSetup.speedPanel(page).boundingBox())!
    expect(panel.x, label).toBeGreaterThanOrEqual(0)
    expect(panel.y, label).toBeGreaterThanOrEqual(0)
    expect(panel.x + panel.width, label).toBeLessThanOrEqual(1100)
    expect(panel.y + panel.height, label).toBeLessThanOrEqual(800)
    await ui.simSetup.speedPanel(page).getByRole('slider').click({ trial: true })
    await ui.simSetup.speedPanel(page).getByRole('combobox').click({ trial: true })
    await ui.simSetup.speedButton(page).click()
    await expect(ui.simSetup.speedPanel(page)).toHaveCount(0)
  }
})

test('Speed and Step open in a popout and changing speed moves nothing in the bar', async ({ app, ui }) => {
  const { page } = app
  await page.setViewportSize({ width: 1100, height: 800 })
  await openPlayback(page, ui)
  const button = ui.simSetup.speedButton(page)
  const panel = ui.simSetup.speedPanel(page)
  await expect(button).toHaveText('2.0×')
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await expect(panel).toHaveCount(0)

  await button.click()
  await expect(button).toHaveAttribute('aria-expanded', 'true')
  const speed = panel.getByRole('slider', { name: 'Playback speed multiplier' })
  await expect(speed).toBeEnabled()
  const before = await layout(page)
  const panelBefore = (await panel.boundingBox())!
  const labels: string[] = []
  for (const position of ['0', '20', '50', '67', '100']) {
    await speed.fill(position)
    labels.push((await button.textContent())!)
    expect(await layout(page), `speed slider at ${position}`).toEqual(before)
    expect((await panel.boundingBox())!.width).toBeCloseTo(panelBefore.width, 1)
    const clipped = await page.locator('.simulation-playback-speed__value').evaluateAll(
      (parts) => parts.filter((part) => part.scrollWidth > part.clientWidth + 1).length,
    )
    expect(clipped, `the label fits its slot at ${position}`).toBe(0)
  }
  expect(labels).toEqual(['1.0×', '2.0×', '5.7×', '10.2×', '32.0×'])

  // A step chosen in the popout survives closing it.
  await panel.getByRole('combobox').selectOption('0.25')
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(button).toBeFocused()
  await button.click()
  await expect(panel.getByRole('combobox')).toHaveValue('0.25')
  await ui.simSetup.canvas(page).click({ position: { x: 20, y: 200 } })
  await expect(panel).toHaveCount(0)
})

for (const [name, edit, axes] of [['X, Y and Z', farOrigin, 3], ['X, Y, Z and A', aroundBar, 4]] as const) {
  test(`coordinates in the thousands are shown in full on one row (${name})`, async ({ app, ui }) => {
    const { page } = app
    await page.setViewportSize({ width: 1100, height: 800 })
    await openPlayback(page, ui, edit)
    const values = page.locator('.simulation-playback-bar__coord-value')
    await expect(values).toHaveCount(axes)
    const shown = await values.allTextContents()
    for (const value of shown.slice(0, 3)) expect(value).toMatch(/^-?\d{4}\.\d{2}$/)
    expect(shown.some((value) => value.startsWith('-'))).toBe(true)

    await expect.poll(() => outsideView(page)).toEqual([])
    await expectOneRow(page)
    // The slots keep their place and show the longest value whole.
    const before = await layout(page)
    const clipped = await values.evaluateAll((parts) => parts.filter((part) => {
      part.textContent = '-12345.50'
      return part.scrollWidth > part.clientWidth
    }).length)
    expect(clipped).toBe(0)
    expect(await layout(page)).toEqual(before)
  })
}

test('on a landscape tablet the bar fits and its controls are 44 px', async ({ app, ui }) => {
  const { page } = app
  await openPlayback(page, ui)
  // After setup: a touch shell keeps the operations in a closed drawer.
  const client = await page.context().newCDPSession(page)
  await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }] })
  await page.setViewportSize({ width: 1024, height: 768 })
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)
  await expect.poll(() => outsideView(page)).toEqual([])
  await expectOneRow(page)
  await ui.simSetup.speedButton(page).click()
  await expect(ui.simSetup.speedPanel(page)).toBeVisible()
  await expectTouchSized(page.locator(CONTROLS))
})
