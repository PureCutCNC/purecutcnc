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
 * Move finishes on the second click (issue #1621).
 *
 * With a mouse the second click ends the move, so the next canvas click starts
 * something new. Tab still opens the distance field first. A finger has no
 * preview and no Tab key, so a tap sets the target and shows the distance
 * without focusing it, and Confirm ends the move.
 *
 * Snapping is off in the fixture, so the picked points are the clicked ones to
 * within a screen pixel (`TOLERANCE`).
 */

import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { getPendingMove } from './helpers'
import { canvas } from './selectors'

type Entity = 'feature' | 'clamp' | 'tab' | 'backdrop'

const FROM = { x: 30, y: 30 }
const TARGET = { x: 60, y: 30 }
/** Further than a picked point can be from the clicked one, in mm. */
const TOLERANCE = 0.6
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const panel = (page: Page) => page.locator('.canvas-workflow-panel--move')
const distance = (page: Page) => panel(page).locator('.canvas-workflow-panel__distance-input')
const confirm = (page: Page) => panel(page).getByRole('button', { name: 'Confirm', exact: true })

test.use({
  preferences: {
    'camcam.snapSettings': JSON.stringify({ enabled: false, modes: [], pixelRadius: 14 }),
  },
})

/** One 20 mm square at 20..40 plus a clamp, a tab and a backdrop, with a Move or Copy started. */
async function start(page: Page, entity: Entity = 'feature', mode: 'move' | 'copy' = 'move'): Promise<void> {
  await page.evaluate(async ({ entity: kind, mode: startMode, pixel }) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { newProject } = await window.__pcImport('/src/types/project.ts') as typeof import('../src/types/project')
    const project = newProject('Move', 'mm')
    project.clamps = [{ id: 'clamp-a', name: 'Clamp', type: 'step_clamp', x: 20, y: 20, w: 20, h: 20, height: 10, visible: true }]
    project.tabs = [{ id: 'tab-a', name: 'Tab', x: 20, y: 20, w: 20, h: 20, z_top: 2, z_bottom: 0, visible: true }]
    project.backdrop = {
      name: 'Backdrop', mimeType: 'image/png', imageDataUrl: pixel, intrinsicWidth: 1, intrinsicHeight: 1,
      center: { x: 30, y: 30 }, width: 20, height: 20, orientationAngle: 90, opacity: 0.5, visible: true,
    }
    const store = useProjectStore.getState()
    store.loadProject(project)
    store.addRectFeature('Part', 20, 20, 20, 20, 5)
    const state = useProjectStore.getState()
    const id = state.project.features[0].id
    if (kind === 'clamp') state.startMoveClamp('clamp-a')
    else if (kind === 'tab') state.startMoveTab('tab-a')
    else if (kind === 'backdrop') state.startMoveBackdrop()
    else if (startMode === 'copy') state.startCopyFeature(id)
    else state.startMoveFeature(id)
  }, { entity, mode, pixel: PIXEL })
  await expect(panel(page)).toBeVisible()
}

async function at(page: Page, point: { x: number; y: number }): Promise<{ x: number; y: number }> {
  return canvas.sketch(page).evaluate(async (element, world) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { computeFitViewState, computeSketchViewTransform, worldToCanvas } = await window.__pcImport('/src/components/canvas/viewTransform.ts') as typeof import('../src/components/canvas/viewTransform')
    const sketch = element as HTMLCanvasElement
    const project = useProjectStore.getState().project
    const vt = computeSketchViewTransform(project, sketch.width, sketch.height, computeFitViewState(project, sketch.width, sketch.height))
    const point = worldToCanvas(world, vt)
    const rect = sketch.getBoundingClientRect()
    return { x: rect.left + point.cx, y: rect.top + point.cy }
  }, point)
}

async function click(page: Page, point: { x: number; y: number }): Promise<void> {
  const screen = await at(page, point)
  await page.mouse.move(screen.x, screen.y, { steps: 4 })
  await page.mouse.click(screen.x, screen.y)
}

async function tap(page: Page, point: { x: number; y: number }): Promise<void> {
  const screen = await at(page, point)
  await page.touchscreen.tap(screen.x, screen.y)
}

/** Where the moved thing is along X, measured from where the fixture put it. */
async function movedX(page: Page, entity: Entity = 'feature'): Promise<number> {
  return page.evaluate(async (kind) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { resolveFeatureInstance } = await window.__pcImport('/src/store/helpers/resolveFeatures.ts') as typeof import('../src/store/helpers/resolveFeatures')
    const { project } = useProjectStore.getState()
    if (kind === 'clamp') return project.clamps[0].x - 20
    if (kind === 'tab') return project.tabs[0].x - 20
    if (kind === 'backdrop') return project.backdrop!.center.x - 30
    return resolveFeatureInstance(project, project.features[0].id)!.sketch.profile.start.x - 20
  }, entity)
}

async function expectMoved(page: Page, expected: number, tolerance = 1e-4, entity: Entity = 'feature'): Promise<void> {
  expect(Math.abs(await movedX(page, entity) - expected)).toBeLessThan(tolerance)
}

async function storeState(page: Page): Promise<{ past: number; features: number; selected: string[] }> {
  return page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const state = useProjectStore.getState()
    return { past: state.history.past.length, features: state.project.features.length, selected: state.selection.selectedFeatureIds }
  })
}

for (const entity of ['feature', 'clamp', 'tab', 'backdrop'] as const) {
  test(`the second click finishes the move of a ${entity}`, async ({ app }) => {
    const { page } = app
    await start(page, entity)
    const before = await storeState(page)
    await click(page, FROM)
    await click(page, TARGET)

    await expect(panel(page)).toHaveCount(0)
    expect(await getPendingMove(page)).toBeNull()
    await expectMoved(page, 30, TOLERANCE, entity)
    expect((await storeState(page)).past, 'one undo step').toBe(before.past + 1)
  })
}

test('the next click after a move starts something new', async ({ app }) => {
  const { page } = app
  await start(page, 'feature')
  await click(page, FROM)
  await click(page, TARGET)
  await expect(panel(page)).toHaveCount(0)
  expect((await storeState(page)).selected).toHaveLength(1)
  await click(page, { x: 30, y: 50 })
  expect((await storeState(page)).selected, 'an empty click clears the selection').toHaveLength(0)
  await expectMoved(page, 30, TOLERANCE)
})

test('a double-click on the from point does not end the move', async ({ app }) => {
  const { page } = app
  await start(page)
  const from = await at(page, FROM)
  await page.mouse.dblclick(from.x, from.y)
  expect((await getPendingMove(page))?.toPoint, 'still waiting for a target').toBeNull()
  await click(page, TARGET)
  await expect(panel(page)).toHaveCount(0)
  await expectMoved(page, 30, TOLERANCE)
})

test('Tab opens the distance, and Enter or a canvas click uses it', async ({ app }) => {
  const { page } = app
  for (const finish of ['enter', 'click'] as const) {
    await start(page)
    await click(page, FROM)
    await expect(panel(page)).toContainText('Tab lets you type an exact distance.')
    const target = await at(page, TARGET)
    await page.mouse.move(target.x, target.y, { steps: 4 })
    await page.keyboard.press('Tab')
    await expect(distance(page)).toBeFocused()

    if (finish === 'enter') {
      await distance(page).fill('12.5')
      await page.keyboard.press('Enter')
    } else {
      // A value that is not a distance keeps the field open.
      await distance(page).fill('abc')
      await click(page, { x: 80, y: 40 })
      await expect(distance(page)).toHaveValue('abc')
      await distance(page).fill('12.5')
      await click(page, { x: 80, y: 40 })
    }
    await expect(panel(page)).toHaveCount(0)
    await expectMoved(page, 12.5)
  }
})

test('the second click of a copy asks for the number of copies', async ({ app }) => {
  const { page } = app
  await start(page, 'feature', 'copy')
  await click(page, FROM)
  await click(page, TARGET)
  await expect(distance(page)).toHaveCount(0)
  const count = panel(page).locator('.canvas-workflow-panel__count-input')
  await expect(count).toBeFocused()
  await count.fill('2')
  await page.keyboard.press('Enter')
  await expect(panel(page)).toHaveCount(0)
  expect((await storeState(page)).features).toBe(3)
  await expectMoved(page, 0)
})

test.describe('touch', () => {
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true })

  test('a tap shows the distance without focusing it, and Confirm finishes', async ({ app }) => {
    const { page } = app
    await start(page)
    await tap(page, FROM)
    await tap(page, TARGET)
    await expect(distance(page)).toBeVisible()
    await expect(distance(page), 'no on-screen keyboard').not.toBeFocused()
    expect(Math.abs(Number(await distance(page).inputValue()) - 30)).toBeLessThan(TOLERANCE)

    // Another tap picks a new target.
    await tap(page, { x: 70, y: 30 })
    await expect.poll(async () => Math.abs(Number(await distance(page).inputValue()) - 40)).toBeLessThan(TOLERANCE)
    await expect(distance(page)).not.toBeFocused()

    await confirm(page).tap()
    await expect(panel(page)).toHaveCount(0)
    await expectMoved(page, 40, TOLERANCE)
  })

  test('a typed distance survives a tap on the canvas', async ({ app }) => {
    const { page } = app
    await start(page)
    await tap(page, FROM)
    await tap(page, TARGET)
    await distance(page).tap()
    await expect(distance(page)).toBeFocused()
    await page.keyboard.type('12.5')
    await expect(distance(page)).toHaveValue('12.5')
    await tap(page, { x: 80, y: 60 })
    await expect(panel(page)).toHaveCount(0)
    await expectMoved(page, 12.5)
  })

  test('a copy confirms the distance, then the number of copies', async ({ app }) => {
    const { page } = app
    await start(page, 'feature', 'copy')
    await tap(page, FROM)
    await tap(page, TARGET)
    await expect(distance(page)).not.toBeFocused()
    await confirm(page).tap()
    await expect(distance(page)).toHaveCount(0)
    await confirm(page).tap()
    await expect(panel(page)).toHaveCount(0)
    expect((await storeState(page)).features).toBe(2)
  })
})
