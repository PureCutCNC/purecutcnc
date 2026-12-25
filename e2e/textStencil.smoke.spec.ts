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

import { expect, test } from './fixtures'
import { getProject } from './helpers'
import { seedOverlapFeatureProject } from './overlapFeatureSelection.helpers'

test('Stencil bridges can be switched on for cut-out outline text (#1242)', async ({ app }) => {
  const { page } = app
  await seedOverlapFeatureProject(page, 1)
  const id = await page.evaluate(async () => {
    const w = window as unknown as {
      __pcTest: {
        startAddTextPlacement: (t: string) => Promise<void>
        placePendingTextAt: (x: number, y: number) => Promise<string[]>
      }
      __pcImport: (path: string) => Promise<{
        useTextEditRequestStore: { getState: () => { requestTextEdit: (id: string) => void } }
      }>
    }
    await w.__pcTest.startAddTextPlacement('BOB')
    const [created] = await w.__pcTest.placePendingTextAt(120, 120)
    const { useTextEditRequestStore } = await w.__pcImport('/src/store/textEditRequestStore.ts')
    useTextEditRequestStore.getState().requestTextEdit(created!)
    return created!
  })
  expect(id).toBeTruthy()

  const dialog = page.locator('.dialog')
  const toggle = dialog.getByRole('checkbox', { name: 'Stencil bridges' })
  await expect(dialog).toBeVisible()
  await expect(toggle).toHaveCount(0)

  await dialog.locator('.ui-select').first().click()
  await page.getByRole('option', { name: 'Outline', exact: true }).click()
  await toggle.check()

  // The longer form scrolls inside the dialog instead of pushing the buttons off it.
  await page.setViewportSize({ width: 1440, height: 700 })
  const frame = (await dialog.boundingBox())!
  const footer = (await dialog.locator('.dialog-footer').boundingBox())!
  expect(footer.y + footer.height).toBeLessThanOrEqual(frame.y + frame.height + 1)

  const width = dialog.getByLabel('Bridge width')
  expect(Number(await width.inputValue())).toBeGreaterThan(0)
  const apply = dialog.getByRole('button', { name: 'Apply', exact: true })
  await width.fill('0')
  await expect(apply).toBeDisabled()
  await width.fill('0.04')
  await apply.click()
  await expect(dialog).toHaveCount(0)

  const project = await getProject(page)
  const definitions = Object.values(project.featureDefinitions as Record<string, { text?: { stencil?: unknown } | null }>)
  expect(definitions.find((definition) => definition.text)?.text?.stencil).toEqual({ bridgeWidth: 0.04, bridgesPerCounter: 2 })
})
