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
 * The stock's colour and visibility change what is drawn and nothing else
 * (issue #1605): no toolpath is generated again and the simulation is only
 * redrawn. Resizing the stock afterwards proves the watch would have seen it.
 */

import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { seedGcodeExportProject } from './gcodeExport.helpers'
import { allowSoftwareToolpathWebgl } from './helpers'

const GREEN = '#10d030'

/** Count every waiting state the page shows from now on, however briefly. */
async function watchRecalculation(page: Page): Promise<() => Promise<{ toolpaths: number; simulations: number }>> {
  await page.evaluate(() => {
    const counts = { toolpaths: 0, simulations: 0 }
    Object.assign(window, { __recalculated: counts })
    const count = (node: Node, selector: string) => node instanceof Element
      ? Number(node.matches(selector)) + node.querySelectorAll(selector).length : 0
    new MutationObserver((records) => {
      for (const node of records.flatMap((record) => [...record.addedNodes])) {
        counts.toolpaths += count(node, '.cam-generating-spinner')
        counts.simulations += count(node, '.simulation-viewport__computing-overlay')
      }
    }).observe(document.body, { childList: true, subtree: true })
  })
  return () => page.evaluate(() => (window as unknown as { __recalculated: { toolpaths: number; simulations: number } }).__recalculated)
}

/** Pixels of the composited canvas that are clearly green. */
async function greenPixels(page: Page, canvas: Locator): Promise<number> {
  const png = await canvas.screenshot({ scale: 'css' })
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!
    context.drawImage(bitmap, 0, 0)
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height)
    let green = 0
    for (let index = 0; index < data.length; index += 4) {
      if (data[index + 1] > data[index] + 30 && data[index + 1] > data[index + 2] + 30) green += 1
    }
    return green
  }, png.toString('base64'))
}

test('a new stock colour is drawn everywhere without recalculating', async ({ app, ui }) => {
  test.slow() // reads many full-size WebGL canvases back
  const { page } = app
  await allowSoftwareToolpathWebgl(page)
  await seedGcodeExportProject(page)
  await page.locator('.cam-operation-tree .tree-row--feature').first().click()
  await ui.tree.stockRow(page).click()
  await ui.viewMenu.tabSimulation(page).click()
  await expect(ui.simSetup.viewport(page)).toHaveAttribute('data-simulation-surface', 'heightfield')
  await expect(page.locator('.cam-generating-spinner')).toHaveCount(0)
  const recalculated = await watchRecalculation(page)

  const simulation = ui.simSetup.canvas(page)
  const before = await greenPixels(page, simulation)
  const color = page.locator('.properties-layout-appearance').getByLabel('Color', { exact: true })
  const original = await color.inputValue()
  await color.fill(GREEN)
  await expect.poll(() => greenPixels(page, simulation)).toBeGreaterThan(before + 5000)

  const undo = () => page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().undo()
  })
  await undo()
  await expect(color).toHaveValue(original)
  await expect.poll(() => greenPixels(page, simulation)).toBeLessThan(before + 500)
  expect(await recalculated(), 'the simulation was only redrawn').toEqual({ toolpaths: 0, simulations: 0 })

  for (const [tab, panel] of [['Sketch', 'sketch'], ['3D', 'preview3d']] as const) {
    await page.getByRole('tab', { name: tab }).click()
    const canvas = page.locator(`#workspace-panel-${panel} canvas`).first()
    await expect(canvas).toBeVisible()
    const plain = await greenPixels(page, canvas)
    await color.fill(GREEN)
    await expect.poll(() => greenPixels(page, canvas), tab).toBeGreaterThan(plain + 300)
    await undo()
    await expect.poll(() => greenPixels(page, canvas), tab).toBeLessThan(plain + 100)
  }

  await page.locator('.properties-layout-appearance').getByLabel('Visible', { exact: true }).click()
  await ui.viewMenu.tabSimulation(page).click()
  await expect(ui.simSetup.viewport(page)).toHaveAttribute('data-simulation-surface', 'heightfield')
  expect((await recalculated()).toolpaths, 'no toolpath was generated again').toBe(0)
  const settled = (await recalculated()).simulations

  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { project, setStock } = useProjectStore.getState()
    setStock({ ...project.stock, thickness: project.stock.thickness + 1 })
  })
  await expect.poll(async () => (await recalculated()).toolpaths, 'a new thickness is').toBeGreaterThan(0)
  await expect.poll(async () => (await recalculated()).simulations).toBeGreaterThan(settled)
})
