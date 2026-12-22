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
 * Backdrop images on load (issue #1467): a normal one shows on the canvas and in
 * Print Design; one that is not image data is dropped with a message.
 */

import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { getProject, seedProject } from './helpers'

// A solid red pixel, stretched over the backdrop rectangle.
const RED_PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

async function openWithBackdrop(page: Page, imageDataUrl: string): Promise<void> {
  const saved = await getProject(page)
  await seedProject(page, JSON.stringify({
    ...saved,
    backdrop: {
      name: 'Backdrop',
      mimeType: 'image/png',
      imageDataUrl,
      intrinsicWidth: 1,
      intrinsicHeight: 1,
      center: { x: 2, y: 1.5 },
      width: 2,
      height: 1,
      orientationAngle: 90,
      opacity: 1,
      visible: true,
    },
  }))
}

async function openPrintDesign(page: Page): Promise<void> {
  await page.locator('[data-command="print-design"]').click()
}

test('a normal backdrop shows on the canvas and in Print Design', async ({ app }) => {
  const { page } = app
  const messages: string[] = []
  page.on('dialog', (dialog) => { messages.push(dialog.message()); void dialog.accept() })
  await openWithBackdrop(page, RED_PIXEL)

  const redPixels = () => page.locator('canvas.sketch-canvas').evaluateAll((canvases) => {
    let red = 0
    for (const canvas of canvases as HTMLCanvasElement[]) {
      const context = canvas.getContext('2d')
      if (!context || canvas.width === 0 || canvas.height === 0) continue
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 200 && data[i + 1] < 40 && data[i + 2] < 40) red += 1
      }
    }
    return red
  })
  await expect.poll(redPixels).toBeGreaterThan(1000)

  await openPrintDesign(page)
  const dialog = page.locator('.dialog--print-design')
  const image = dialog.locator('.print-preview__page image')
  await expect(image).toHaveCount(0)
  await dialog.getByLabel('Backdrop').check()
  await expect(image).toHaveAttribute('href', RED_PIXEL)
  expect(messages).toEqual([])
})

test('a backdrop that is not image data is removed with a message', async ({ app }) => {
  const { page } = app
  const shown = page.waitForEvent('dialog')
  const opened = openWithBackdrop(page, `${RED_PIXEL}" data-marker="1`)
  const message = await shown
  expect(message.message()).toContain('The backdrop image was removed')
  await message.accept()
  await opened

  expect((await getProject(page)).backdrop).toBeNull()
  await openPrintDesign(page)
  const dialog = page.locator('.dialog--print-design')
  await expect(dialog.getByLabel('Backdrop')).toBeDisabled()
  await expect(dialog.locator('[data-marker]')).toHaveCount(0)
})
