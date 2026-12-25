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
 * Post-import 3D orientation smoke (issue #241) — imports a real STL through
 * the dialog, rotates it from the properties panel, and checks the committed
 * project state.
 *
 * The geometry math is covered by src/engine/modelOrientation.test.ts. What
 * only a browser run can prove is that the panel section renders for an
 * imported model, that the async re-derivation actually commits, and that the
 * sketch-side artifacts (silhouette, profile) follow the rotation.
 */

import { test, expect } from './fixtures'
import type { Locator, Page } from '@playwright/test'
import { getProject, getSketchEditState, openRowContextMenu, seedProject, selectFeatures } from './helpers'
import { openImportDialog, selectSourceUnitsMm, stlBox } from './importGeometry.helpers'

/** Box dimensions chosen so X, Y, and Z are all distinguishable. */
const BOX_X = 20
const BOX_Y = 10
const BOX_Z = 30

interface ModelState {
  orientation?: { rx: number, ry: number, rz: number }
  zTop: number
  zBottom: number
  silhouetteBounds: { minX: number, maxX: number, minY: number, maxY: number, width: number, height: number }
}

function readModelState(project: Record<string, unknown>): ModelState {
  const features = project.features as Array<{ definitionId: string, z_top: number, z_bottom: number }>
  const definitions = project.featureDefinitions as Record<string, {
    stl?: { orientation?: { rx: number, ry: number, rz: number }, silhouettePaths?: Array<Array<{ x: number, y: number }>> }
  }>
  const instance = features[0]
  const stl = definitions[instance.definitionId]?.stl
  const points = (stl?.silhouettePaths ?? []).flat()
  const xs = points.map((point) => point.x)
  const ys = points.map((point) => point.y)
  return {
    orientation: stl?.orientation,
    zTop: instance.z_top,
    zBottom: instance.z_bottom,
    silhouetteBounds: {
      minX: xs.length ? Math.min(...xs) : 0,
      maxX: xs.length ? Math.max(...xs) : 0,
      minY: ys.length ? Math.min(...ys) : 0,
      maxY: ys.length ? Math.max(...ys) : 0,
      width: xs.length ? Math.max(...xs) - Math.min(...xs) : 0,
      height: ys.length ? Math.max(...ys) - Math.min(...ys) : 0,
    },
  }
}

async function importBox(page: Page, mesh = stlBox(BOX_X, BOX_Y, BOX_Z)): Promise<void> {
  const dialog = await openImportDialog(page)
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'orientation-box.stl',
    mimeType: 'model/stl',
    buffer: Buffer.from(mesh),
  })
  await selectSourceUnitsMm(dialog)
  await dialog.locator('.dialog-footer .btn-primary').click()
  await expect(dialog).not.toBeVisible({ timeout: 30_000 })
}

function pitchedBox(degrees: number): string {
  const angle = degrees * Math.PI / 180
  return stlBox(80, 20, 8).replace(/vertex (\d+) (\d+) (\d+)/g, (_, x, y, z) => {
    const nextX = Number(x) * Math.cos(angle) - Number(z) * Math.sin(angle)
    const nextZ = Number(x) * Math.sin(angle) + Number(z) * Math.cos(angle)
    return `vertex ${nextX} ${y} ${nextZ}`
  })
}

function modelPlacementEditor(page: Page) {
  return page.getByRole('dialog', { name: 'Model placement', exact: true })
}

async function openPlacementEditor(page: Page) {
  await page.locator('.tree-row--feature').first().click()
  const properties = page.locator('.properties-panel')
  const launcher = properties.getByRole('button', { name: 'Edit model placement…', exact: true })
  await expect(launcher).toHaveCount(1)
  await expect(properties.getByRole('button', { name: 'Align model Z', exact: true })).toHaveCount(0)
  await launcher.click()
  const panel = modelPlacementEditor(page)
  await expect(panel).toBeVisible()
  return panel
}

function modelLiftDialog(page: Page) {
  return page.getByRole('dialog', { name: 'Lift', exact: true })
}

async function openLift(page: Page) {
  await modelPlacementEditor(page).getByRole('button', { name: 'Lift', exact: true }).click()
  const panel = modelLiftDialog(page)
  await expect(panel).toBeVisible()
  return panel
}

async function openRotate(page: Page) {
  await modelPlacementEditor(page).getByRole('button', { name: 'Rotate model', exact: true }).click()
  const rotate = page.getByRole('dialog', { name: 'Rotate model', exact: true })
  await expect(rotate).toBeVisible()
  return rotate
}

function rotationDrag(track: Locator) {
  return track.evaluate((node) => {
    const path = node as SVGPathElement
    const matrix = path.getScreenCTM()!
    const length = path.getTotalLength()
    for (let index = 0; index < 24; index++) {
      const from = path.getPointAtLength(length * index / 24).matrixTransform(matrix)
      if (document.elementFromPoint(from.x, from.y) === path) {
        const to = path.getPointAtLength(length * (index + 4) / 24).matrixTransform(matrix)
        return { x: from.x, y: from.y, toX: to.x, toY: to.y }
      }
    }
    return null
  })
}

async function watchForBusyOverlay(page: Page): Promise<void> {
  await page.evaluate(() => {
    const target = window as unknown as { __overlaySeen?: boolean }
    target.__overlaySeen = false
    new MutationObserver(() => {
      const busy = document.querySelector('.canvas-workflow-panel--model-rotate [role="status"]')
      if (busy?.textContent?.includes('Applying rotation')) target.__overlaySeen = true
    }).observe(document.body, { childList: true, subtree: true })
  })
}

function busyOverlayWasShown(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __overlaySeen?: boolean }).__overlaySeen === true)
}

// An imported model's outline is derived from its mesh, so nothing opens it as a
// sketch (#1512). A constraint positions the whole model and still starts.
test('an imported model never opens sketch editing', async ({ app, ui }) => {
  const { page } = app
  await importBox(page)
  const editPanel = page.locator('.canvas-workflow-panel--edit')
  const row = page.locator('.tree-row--feature').first()

  const menu = await openRowContextMenu(page, row)
  const addConstraint = ui.contextMenu.item(menu, 'Add constraint')
  await expect(addConstraint).toBeEnabled()
  await expect(ui.contextMenu.item(menu, 'Edit sketch')).toHaveCount(0)
  await addConstraint.click()
  const constraintPanel = page.locator('.canvas-workflow-panel', { hasText: 'Constraint' })
  await expect(constraintPanel).toBeVisible()
  await expect(editPanel).toHaveCount(0)
  await constraintPanel.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(constraintPanel).toHaveCount(0)

  // Selecting the row again proves the double-click below landed on the model.
  await selectFeatures(page, [])
  await expect(row).not.toHaveClass(/tree-row--selected/)
  await page.getByRole('button', { name: 'Zoom to model', exact: true }).click()
  const { center } = await placementState(page)
  const canvas = page.locator('canvas.sketch-canvas')
  const position = await canvas.evaluate(async (node, world) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { computeFitViewState, computeSketchViewTransform, worldToCanvas } = await window.__pcImport('/src/components/canvas/viewTransform.ts') as typeof import('../src/components/canvas/viewTransform')
    const { width, height } = node as HTMLCanvasElement
    const { project } = useProjectStore.getState()
    const point = worldToCanvas(world, computeSketchViewTransform(project, width, height, computeFitViewState(project, width, height)))
    const rect = node.getBoundingClientRect()
    return { x: point.cx * rect.width / width, y: point.cy * rect.height / height }
  }, center)
  await canvas.dblclick({ position })
  await expect(row).toHaveClass(/tree-row--selected/)
  expect((await getSketchEditState(page)).mode).toBe('feature')
  await expect(editPanel).toHaveCount(0)
})

test.describe('imported model 3D orientation', () => {
  test('rotating 90° about X is rigid and updates the sketch silhouette', async ({ app }) => {
    test.setTimeout(90_000)
    await importBox(app.page)

    const before = readModelState(await getProject(app.page))
    expect(before.orientation, 'a freshly imported model carries no orientation').toBeUndefined()
    // Asserted as ratios rather than absolute lengths — the default project is
    // in inches, so the mm fixture arrives scaled.
    const beforeHeight = before.zTop - before.zBottom
    expect(before.silhouetteBounds.width / before.silhouetteBounds.height).toBeCloseTo(BOX_X / BOX_Y, 2)
    expect(beforeHeight / before.silhouetteBounds.height).toBeCloseTo(BOX_Z / BOX_Y, 2)

    await openPlacementEditor(app.page)
    const rotate = await openRotate(app.page)
    await watchForBusyOverlay(app.page)
    await rotate.getByRole('button', { name: 'X', exact: true }).click()
    await rotate.getByRole('button', { name: 'Turn counterclockwise 90°', exact: true }).click()
    expect(readModelState(await getProject(app.page))).toEqual(before)
    await rotate.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(rotate).not.toBeVisible()
    expect(await busyOverlayWasShown(app.page), 'busy state should reach the DOM').toBe(true)

    const after = readModelState(await getProject(app.page))
    // Standing the box on its side swaps the Y and Z extents. Rigid means the
    // new Z band IS the old Y extent — not the old band with the mesh
    // restretched back into it, which is what a naive implementation produces.
    expect(after.zTop - after.zBottom, 'Z band becomes the old Y extent')
      .toBeCloseTo(before.silhouetteBounds.height, 2)
    expect((after.zBottom + after.zTop) / 2, 'the rotation keeps the model center in Z')
      .toBeCloseTo((before.zBottom + before.zTop) / 2, 3)
    // The sketch top view now looks down at the taller face.
    expect(after.silhouetteBounds.width, 'X is untouched by an X rotation')
      .toBeCloseTo(before.silhouetteBounds.width, 2)
    expect(after.silhouetteBounds.height, 'Y extent becomes the old model height')
      .toBeCloseTo(beforeHeight, 2)

  })

  test('Lift previews the signed value, slider and stock Z drag before one undoable Apply', async ({ app, ui }) => {
    // Camera changes, undo and project reopen can exceed the default CI test budget.
    test.setTimeout(90_000)
    const { page } = app
    await importBox(page)
    const project = await getProject(page)
    const stock = project.stock as { thickness: number }
    stock.thickness = 3
    await seedProject(page, JSON.stringify(project))
    const editor = await openPlacementEditor(page)
    const panel = await openLift(page)
    await expect(panel).toHaveClass(/canvas-workflow-panel--edit/)
    await expect(panel.locator('.canvas-workflow-panel__grip')).toBeVisible()

    const before = readModelState(await getProject(page))
    const field = panel.getByRole('textbox', { name: 'Lift', exact: true })
    const slider = panel.getByRole('slider', { name: 'Lift', exact: true })
    const apply = panel.getByRole('button', { name: 'Apply', exact: true })
    const warning = panel.getByRole('status').filter({ hasText: 'Model extends beyond the stock in XY or Z.' })
    const guide = page.locator('[data-model-lift-axis]')
    await expect(guide).toHaveAttribute('y1', /.+/)
    const guideStart = await guide.getAttribute('y1')
    await expect(apply).toBeDisabled()

    await field.fill('7')
    await expect(warning).toBeVisible()
    await field.fill('-0.1')
    await expect(warning).toBeVisible()
    await expect(slider).toHaveValue('-0.1')
    await expect.poll(() => guide.getAttribute('y1')).not.toBe(guideStart)
    expect(readModelState(await getProject(page))).toEqual(before)

    await slider.press('ArrowRight')
    await expect(field).toHaveValue('-0.09')
    await panel.getByRole('button', { name: 'Reset preview', exact: true }).click()
    await expect(apply).toBeDisabled()
    await expect(warning).toHaveCount(0)
    await expect.poll(async () => Number(await guide.getAttribute('y1'))).toBeCloseTo(Number(guideStart))

    const span = () => guide.evaluate((line: SVGLineElement) => Math.hypot(
      line.x2.baseVal.value - line.x1.baseVal.value,
      line.y2.baseVal.value - line.y1.baseVal.value,
    ))
    const isometricSpan = await span()
    const view = await page.locator('.viewport-3d').boundingBox()
    expect(view).not.toBeNull()
    const orbitX = view!.x + view!.width * 0.78
    const orbitY = view!.y + view!.height * 0.62
    await page.mouse.move(orbitX, orbitY)
    await page.mouse.down()
    await page.mouse.move(orbitX + 82, orbitY - 50, { steps: 6 })
    await page.mouse.up()
    await expect.poll(async () => Math.abs((await span()) - isometricSpan)).toBeGreaterThan(1)
    expect(readModelState(await getProject(page))).toEqual(before)

    const guideGroup = page.locator('.model-lift-axis g')
    await ui.viewMenu.trigger3d(page).click()
    await ui.viewMenu.option3d(page, 'Top view').click()
    await expect(guideGroup).toHaveAttribute('visibility', 'hidden')
    await expect(guide).toHaveCSS('pointer-events', 'none')
    await slider.press('ArrowRight')
    await expect(field).toHaveValue('0.01')
    expect(readModelState(await getProject(page))).toEqual(before)
    await panel.getByRole('button', { name: 'Reset preview', exact: true }).click()

    await ui.viewMenu.trigger3d(page).click()
    await ui.viewMenu.option3d(page, 'Front view').click()
    await expect(guideGroup).not.toHaveAttribute('visibility', 'hidden')
    await expect.poll(async () => Math.abs((await span()) - isometricSpan)).toBeGreaterThan(1)

    const drag = await guide.evaluate((line: SVGLineElement) => {
      const matrix = line.getScreenCTM()!
      const start = new DOMPoint(line.x1.baseVal.value, line.y1.baseVal.value).matrixTransform(matrix)
      const end = new DOMPoint(line.x2.baseVal.value, line.y2.baseVal.value).matrixTransform(matrix)
      return {
        x: (start.x + end.x) / 2, y: (start.y + end.y) / 2,
        dx: (end.x - start.x) / 4, dy: (end.y - start.y) / 4,
      }
    })
    await page.mouse.move(drag.x, drag.y)
    await page.mouse.down()
    await page.mouse.move(drag.x + drag.dx, drag.y + drag.dy, { steps: 4 })
    await page.mouse.up()
    await expect.poll(async () => Number(await field.inputValue())).toBeGreaterThan(before.zBottom)
    expect(readModelState(await getProject(page))).toEqual(before)
    await page.keyboard.press('Escape')
    await expect(panel).not.toBeVisible()
    await expect(guide).toHaveCount(0)
    await expect(editor.getByRole('button', { name: 'Lift', exact: true })).toBeFocused()
    expect(readModelState(await getProject(page))).toEqual(before)

    await openLift(page)
    await field.fill('-0.1')
    await apply.click()
    await expect(panel).not.toBeVisible()
    await expect.poll(async () => readModelState(await getProject(page)).zBottom).toBeCloseTo(-0.1)
    const saved = await getProject(page)
    const sunk = readModelState(saved)
    expect(sunk.zTop - sunk.zBottom).toBeCloseTo(before.zTop - before.zBottom, 3)
    expect(sunk.orientation).toEqual(before.orientation)
    expect(sunk.silhouetteBounds).toEqual(before.silhouetteBounds)

    await editor.getByRole('button', { name: 'Close', exact: true }).click()
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect.poll(async () => readModelState(await getProject(page))).toEqual(before)

    await seedProject(page, JSON.stringify(saved))
    await openPlacementEditor(page)
    await openLift(page)
    await expect(field).toHaveValue('-0.1')
    await expect(warning).toBeVisible()
  })

  test('Lift uses the active stock bottom when the stock is flipped', async ({ app, ui }) => {
    const { page } = app
    await importBox(page)
    const seed = await getProject(page)
    const stock = seed.stock as { thickness: number }
    stock.thickness = 3
    const model = (seed.features as Array<{ authoringFace: string; z_top: number; z_bottom: number }>)[0]
    const height = model.z_top - model.z_bottom
    model.authoringFace = 'bottom'
    model.z_top = stock.thickness
    model.z_bottom = stock.thickness - height
    await seedProject(page, JSON.stringify(seed))
    await ui.face.switchTo(page, 'Bottom')
    await openPlacementEditor(page)
    const panel = await openLift(page)
    const field = panel.getByRole('textbox', { name: 'Lift', exact: true })
    await expect(field).toHaveValue('0')
    await field.fill('-0.25')
    await expect(panel.getByRole('status')).toHaveText('Model extends beyond the stock in XY or Z.')
    expect(readModelState(await getProject(page)).zTop).toBeCloseTo(3)
    await panel.getByRole('button', { name: 'Apply', exact: true }).click()
    const result = readModelState(await getProject(page))
    expect(result.zTop).toBeCloseTo(3.25)
    expect(result.zTop - result.zBottom).toBeCloseTo(height)
  })

  test('reset returns the model to its import orientation', async ({ app }) => {
    test.setTimeout(90_000)
    await importBox(app.page)
    const before = readModelState(await getProject(app.page))

    await openPlacementEditor(app.page)
    const rotate = await openRotate(app.page)
    await rotate.getByRole('button', { name: 'Y', exact: true }).click()
    await rotate.getByRole('button', { name: 'Turn counterclockwise 90°', exact: true }).click()
    await rotate.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(rotate).not.toBeVisible()

    await openRotate(app.page)
    await rotate.getByRole('button', { name: 'Reset orientation' }).click()
    await rotate.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(rotate).not.toBeVisible()
    expect(readModelState(await getProject(app.page)).orientation).toBeUndefined()

    const after = readModelState(await getProject(app.page))
    expect(after.zTop - after.zBottom).toBeCloseTo(before.zTop - before.zBottom, 2)
    expect(after.silhouetteBounds.width).toBeCloseTo(before.silhouetteBounds.width, 2)
    expect(after.silhouetteBounds.height).toBeCloseTo(before.silhouetteBounds.height, 2)
  })

  test('Reset preview returns to the placement saved by the earlier orientation controls', async ({ app }) => {
    const { page } = app
    await importBox(page)
    const saved = await getProject(page)
    const [model] = saved.features as Array<{ definitionId: string; transform: object; z_top: number; z_bottom: number }>
    const definitions = saved.featureDefinitions as Record<string, { stl: { orientation?: ModelState['orientation'] } }>
    definitions[model.definitionId].stl.orientation = { rx: 90, ry: 0, rz: 0 }
    model.transform = { a: 0, b: 1, c: -1, d: 0, e: 2, f: -2 }
    model.z_bottom = 0.25
    model.z_top = model.z_bottom + BOX_Y / 25.4
    await page.evaluate(async (project) => {
      const w = window as unknown as { __pcTest: { loadProject: (value: string) => Promise<void> } }
      await w.__pcTest.loadProject(JSON.stringify(project))
    }, saved)

    const before = await getProject(page)
    await openPlacementEditor(page)
    const rotate = await openRotate(page)
    const apply = rotate.getByRole('button', { name: 'Apply', exact: true })
    const reset = rotate.getByRole('button', { name: 'Reset preview', exact: true })
    const turn = rotate.getByRole('button', { name: 'Turn counterclockwise 90°', exact: true })
    const angle = rotate.getByRole('textbox', { name: 'Angle (°)' })
    await expect(reset).toBeDisabled()
    await rotate.getByRole('button', { name: 'X', exact: true }).click()
    await turn.click()
    await rotate.getByRole('button', { name: 'Y', exact: true }).click()
    await turn.click()
    await angle.fill('22')
    await expect(apply).toBeEnabled()
    await reset.click()
    await expect(rotate).toBeVisible()
    await expect(angle).toHaveValue('')
    await expect(apply).toBeDisabled()
    await expect(rotate.getByRole('button', { name: 'Undo turn', exact: true })).toBeDisabled()
    await expect(rotate.getByRole('button', { name: 'Reset orientation', exact: true })).toBeEnabled()
    expect((await getProject(page)).features).toEqual(before.features)
    expect((await getProject(page)).featureDefinitions).toEqual(before.featureDefinitions)

    // A stock Z turn preserves the saved Z span after the cancelled X/Y turns.
    await rotate.getByRole('button', { name: 'Z', exact: true }).click()
    await angle.fill('30')
    await rotate.getByRole('button', { name: 'Turn', exact: true }).click()
    await apply.click()
    await expect(rotate).not.toBeVisible()
    const rotated = readModelState(await getProject(page))
    expect(rotated.zBottom).toBeCloseTo(model.z_bottom)
    expect(rotated.zTop).toBeCloseTo(model.z_top)
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
    const restored = await getProject(page)
    expect(restored.features).toEqual(before.features)
    expect(restored.featureDefinitions).toEqual(before.featureDefinitions)
  })

  test('compound turns use fixed stock axes and ring dragging changes only the preview', async ({ app }) => {
    const { page } = app
    await importBox(page)
    const before = await placementState(page)
    await openPlacementEditor(page)
    const rotate = await openRotate(page)
    const apply = rotate.getByRole('button', { name: 'Apply', exact: true })
    const camera = page.locator('.viewport-3d').getByRole('button', { name: 'Camera view' })
    await camera.click()
    await page.getByRole('menuitemradio', { name: 'Isometric view' }).click()

    async function turn(axis: string) {
      await rotate.getByRole('button', { name: axis, exact: true }).click()
      await rotate.getByRole('textbox', { name: 'Angle (°)' }).fill('90')
      await rotate.getByRole('button', { name: 'Turn', exact: true }).click()
    }
    await turn('X')
    await turn('Y')
    await turn('X')
    expect(await placementState(page)).toEqual(before)

    await rotate.getByRole('button', { name: 'Undo turn', exact: true }).click()
    await expect(rotate.getByText('Y turn · 90°')).toBeVisible()
    const track = page.locator('[data-rotation-ring="x"]')
    await expect(track).toHaveAttribute('d', /M.+/)
    const drag = await rotationDrag(track)
    expect(drag).not.toBeNull()
    await page.mouse.move(drag!.x, drag!.y)
    await page.mouse.down()
    await page.mouse.move(drag!.toX, drag!.toY, { steps: 8 })
    await page.mouse.up()
    await expect(rotate.getByText(/^X turn/)).toBeVisible()
    expect(await placementState(page)).toEqual(before)

    await rotate.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(rotate).not.toBeVisible()
    expect(await placementState(page)).toEqual(before)

    await openRotate(page)
    await turn('X')
    await turn('Y')
    await turn('X')
    await apply.click()
    await expect(rotate).not.toBeVisible()
    expect((await placementState(page)).z[1] - (await placementState(page)).z[0]).toBeCloseTo(BOX_Z / 25.4)
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
    expect(await placementState(page)).toEqual(before)
  })

})

test.describe('imported model placement', () => {
  test('centers, previews and cancels an overhang, positions by X/Y and aligns to a stock axis', async ({ app }) => {
    const { page } = app
    await importBox(page)
    const row = page.locator('.tree-row--feature').first()
    const menu = page.locator('.feature-context-menu').first()
    const placement = menu.getByRole('button', { name: 'Edit model placement…', exact: true })
    const submenu = menu.locator('.feature-context-menu__submenu')
    await row.click({ button: 'right' })
    await expect(placement).toHaveAttribute('aria-expanded', 'false')
    await expect(menu.getByRole('button', { name: 'Center X/Y', exact: true })).toHaveCount(0)
    await placement.hover()
    await expect(submenu.getByRole('button')).toHaveText([
      'Center X/Y', 'Center Z', 'Position model', 'Lift', 'Rotate model', 'Align to stock axis', 'Align model Z', 'Lay flat',
    ])
    await submenu.getByRole('button', { name: 'Rotate model', exact: true }).click()
    const rotate = page.getByRole('dialog', { name: 'Rotate model', exact: true })
    await expect(rotate).toBeVisible()
    await rotate.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(rotate).not.toBeVisible()
    await page.getByRole('tab', { name: 'Sketch', exact: true }).click()
    await row.click({ button: 'right' })
    await placement.focus()
    await placement.press('Enter')
    await submenu.getByRole('button', { name: 'Center X/Y', exact: true }).click()
    const centered = await placementState(page)
    expect(centered.center.x).toBeCloseTo(centered.stock.center.x)
    expect(centered.center.y).toBeCloseTo(centered.stock.center.y)

    const editor = await openPlacementEditor(page)
    const launchPosition = editor.getByRole('button', { name: 'Position model', exact: true })
    await expect(launchPosition).toHaveAccessibleDescription('Place the footprint by point or X/Y coordinates.')
    const initialPanel = await editor.boundingBox()
    const grip = await editor.locator('.canvas-workflow-panel__grip').boundingBox()
    expect(initialPanel).not.toBeNull()
    expect(grip).not.toBeNull()
    const dragX = grip!.x + grip!.width / 2
    const dragY = grip!.y + grip!.height / 2
    await page.mouse.move(dragX, dragY)
    await page.mouse.down()
    await page.mouse.move(dragX + 90, dragY + 30, { steps: 4 })
    await page.mouse.up()
    const movedPanel = await editor.boundingBox()
    expect(movedPanel!.x).toBeGreaterThan(initialPanel!.x)
    await launchPosition.click()
    await expect(editor).not.toBeVisible()
    const position = page.getByRole('dialog', { name: 'Position model' })
    const x = position.getByRole('textbox', { name: /^X/ })
    const y = position.getByRole('textbox', { name: /^Y/ })
    await x.fill('900')
    await expect(position.getByRole('status')).toHaveText('Model extends beyond the stock outline.')
    await x.press('Escape')
    await expect(position).not.toBeVisible()
    expect((await placementState(page)).center).toEqual(centered.center)

    await expect(launchPosition).toBeFocused()
    expect((await editor.boundingBox())?.x).toBeCloseTo(movedPanel!.x)
    await launchPosition.click()
    const targetX = centered.stock.width * 0.3
    const targetY = centered.stock.height * 0.35
    await x.fill(targetX.toString())
    await y.fill(targetY.toString())
    await y.press('Enter')
    await expect(position).not.toBeVisible()
    await expect.poll(async () => (await placementState(page)).center.x).toBeCloseTo(centered.stock.left + targetX)
    await expect.poll(async () => (await placementState(page)).center.y).toBeCloseTo(centered.stock.bottom - targetY)

    await editor.getByRole('button', { name: 'Align to stock axis', exact: true }).click()
    const align = page.getByRole('dialog', { name: 'Align to stock axis' })
    const canvas = page.locator('canvas.sketch-canvas')
    const box = await canvas.boundingBox()
    expect(box).not.toBeNull()
    const cx = box!.width * 0.42
    const cy = box!.height * 0.56
    await canvas.click({ position: { x: cx, y: cy } })
    await canvas.click({ position: { x: cx + 45, y: cy + 22 } })
    await expect(align.getByRole('button', { name: 'Y', exact: true })).toBeVisible()
    await align.getByRole('button', { name: 'Y', exact: true }).click()
    await align.getByRole('checkbox', { name: 'Reverse direction' }).check()
    await align.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(align).not.toBeVisible()
    const rotated = await placementState(page)
    expect(rotated.matrix.b).toBeLessThan(-0.3)
    expect(rotated.z).toEqual(centered.z)
  })

  test('typing a position keeps focus in the field and updates the preview', async ({ app }) => {
    const { page } = app
    await importBox(page)
    await page.getByRole('tab', { name: 'Sketch', exact: true }).click()
    const editor = await openPlacementEditor(page)
    const { stock } = await placementState(page)
    const previewTarget = () => page.evaluate(async () => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts')
      return useProjectStore.getState().pendingMove?.toPoint ?? null
    })
    const launch = editor.getByRole('button', { name: 'Position model', exact: true })
    const position = page.getByRole('dialog', { name: 'Position model' })

    // Either field can be the one that starts the preview, so each gets a fresh session.
    for (const axis of ['X', 'Y'] as const) {
      await launch.click()
      const field = position.getByRole('textbox', { name: new RegExp(`^${axis}`) })
      await field.click()
      await field.press('ControlOrMeta+a')
      await page.keyboard.type('2.125', { delay: 60 })
      await expect(field).toHaveValue('2.125')
      await expect(field).toBeFocused()
      const target = await previewTarget()
      if (axis === 'X') expect(target?.x).toBeCloseTo(stock.left + 2.125)
      else expect(target?.y).toBeCloseTo(stock.bottom - 2.125)
      await page.keyboard.press('Escape')
      await expect(position).not.toBeVisible()
    }

    // A point picked in the sketch still wins over a typed value.
    const before = await placementState(page)
    await launch.click()
    await position.getByRole('textbox', { name: /^X/ }).click()
    await page.keyboard.type('2.125', { delay: 60 })
    await page.locator('canvas.sketch-canvas').click()
    await expect(position).not.toBeVisible()
    const placed = await placementState(page)
    expect(placed.center.x).not.toBeCloseTo(before.center.x)
    expect(placed.center.x).not.toBeCloseTo(stock.left + 2.125)
  })

  test('centers the height separately and aligns model Z in the 3D view', async ({ app }) => {
    const { page } = app
    await importBox(page)
    const editor = await openPlacementEditor(page)
    await expect(editor.getByRole('heading', { name: 'Position', exact: true })).toBeVisible()
    await expect(editor.getByRole('heading', { name: 'Orient', exact: true })).toBeVisible()
    await expect(editor.getByRole('button', { name: 'Center Z', exact: true })).toHaveAccessibleDescription('Center through the stock thickness.')
    const before = await placementState(page)
    await editor.getByRole('button', { name: 'Center Z', exact: true }).click()
    const centered = await placementState(page)
    expect(centered.matrix).toEqual(before.matrix)
    expect((centered.z[0] + centered.z[1]) / 2).toBeCloseTo(centered.stock.thickness / 2)
    expect(centered.z[1] - centered.z[0]).toBeCloseTo(before.z[1] - before.z[0])
    await expect(page.getByRole('status').filter({ hasText: 'Model is taller than the stock.' })).toBeVisible()

    const openAxisDialog = editor.getByRole('button', { name: 'Align model Z', exact: true })
    await openAxisDialog.click()
    const align = page.getByRole('dialog', { name: 'Align model Z' })
    const actions = align.locator('.canvas-workflow-panel__actions')
    const applyAxis = actions.getByRole('button', { name: 'Apply', exact: true })
    const positiveX = align.getByRole('button', { name: '+X', exact: true })
    await expect(align).toHaveClass(/canvas-workflow-panel--edit/)
    await expect(align.locator('.canvas-workflow-panel__handle')).toContainText('Align model Z')
    await expect(actions.getByRole('button', { name: 'Back', exact: true })).toBeVisible()
    await expect(positiveX).toBeFocused()
    await expect(applyAxis).toBeDisabled()
    await positiveX.click()
    await expect(applyAxis).toBeEnabled()
    const beforeDrag = await align.boundingBox()
    const grip = await align.locator('.canvas-workflow-panel__grip').boundingBox()
    expect(beforeDrag).not.toBeNull()
    expect(grip).not.toBeNull()
    const dragX = grip!.x + grip!.width / 2
    const dragY = grip!.y + grip!.height / 2
    await page.mouse.move(dragX, dragY)
    await page.mouse.down()
    await page.mouse.move(dragX + 80, dragY + 48, { steps: 4 })
    await page.mouse.up()
    const afterDrag = await align.boundingBox()
    expect(afterDrag!.x).toBeGreaterThan(beforeDrag!.x)
    expect(afterDrag!.y).toBeGreaterThan(beforeDrag!.y)
    await expect(positiveX).toHaveAttribute('aria-pressed', 'true')
    await expect(applyAxis).toBeEnabled()
    const camera = page.locator('.viewport-3d').getByRole('button', { name: 'Camera view' })
    await camera.click()
    await page.getByRole('menuitemradio', { name: 'Right view' }).click()
    await expect(align).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(align).not.toBeVisible()
    await expect(openAxisDialog).toBeFocused()
    expect((await placementState(page)).z).toEqual(centered.z)

    await openAxisDialog.click()
    await positiveX.click()
    await expect(applyAxis).toBeEnabled()
    await positiveX.press('Enter')
    await expect(align).not.toBeVisible()
    const aligned = await placementState(page)
    expect(aligned.z[1] - aligned.z[0]).toBeCloseTo(BOX_X / 25.4)
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
    expect((await placementState(page)).z).toEqual(centered.z)
  })

  test('keeps the model Z preview visible when reversing its direction', async ({ app }) => {
    const { page } = app
    await importBox(page)
    const editor = await openPlacementEditor(page)
    await editor.getByRole('button', { name: 'Align model Z', exact: true }).click()
    const align = page.getByRole('dialog', { name: 'Align model Z', exact: true })
    const apply = align.getByRole('button', { name: 'Apply', exact: true })
    const viewport = page.locator('.viewport-3d')
    await align.getByRole('button', { name: '+Y', exact: true }).click()
    await expect(apply).toBeEnabled()
    await expect(viewport).toHaveAttribute('data-model-placement-preview', 'true')
    const before = await placementState(page)

    // Record the intermediate DOM commits because the work may finish
    // between Playwright's locator polls on a small mesh.
    const opposite = align.getByRole('button', { name: '−Y', exact: true })
    const removedPreview = await opposite.evaluate((button) => new Promise<boolean>((resolve, reject) => {
      const viewport = document.querySelector('.viewport-3d')!
      const apply = button.closest('[role="dialog"]')!.querySelector<HTMLButtonElement>('.tablet-cmd-btn--confirm')!
      let wasDisabled = false
      let removed = false
      const timeout = window.setTimeout(() => {
        observer.disconnect()
        reject(new Error('The next axis preview did not finish'))
      }, 10_000)
      const observer = new MutationObserver((records) => {
        removed ||= records.some((record) => record.target === viewport && record.oldValue === 'true')
        wasDisabled ||= apply.disabled
        if (wasDisabled && !apply.disabled) {
          window.clearTimeout(timeout)
          observer.disconnect()
          resolve(removed)
        }
      })
      observer.observe(viewport, { attributeFilter: ['data-model-placement-preview'], attributeOldValue: true })
      observer.observe(apply, { attributeFilter: ['disabled'] })
      button.click()
    }))
    expect(removedPreview).toBe(false)
    await expect(opposite).toHaveAttribute('aria-pressed', 'true')
    await expect(align.getByRole('alert')).toHaveCount(0)
    expect(await placementState(page)).toEqual(before)

    await align.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(viewport).not.toHaveAttribute('data-model-placement-preview', 'true')
    expect(await placementState(page)).toEqual(before)
  })

  test('previews seating and asks before making a linked model independent', async ({ app }) => {
    const { page } = app
    await importBox(page, pitchedBox(12))
    const seed = await getProject(page)
    const rows = seed.features as Array<{ id: string; definitionId: string; name: string; visible: boolean }>
    const sharedDefinition = rows[0].definitionId
    rows.push({ ...rows[0], id: 'linked-model-fixture', name: 'Linked model fixture', visible: false })
    const tree = seed.featureTree as Array<{ type: string; featureId?: string }>
    tree.push({ type: 'feature', featureId: 'linked-model-fixture' })
    await page.evaluate(async (project) => {
      const w = window as unknown as { __pcTest: { loadProject: (value: string) => Promise<void> } }
      await w.__pcTest.loadProject(JSON.stringify(project))
    }, seed)

    const editor = await openPlacementEditor(page)
    await editor.getByRole('button', { name: 'Center X/Y', exact: true }).click()
    const lift = await openLift(page)
    const liftField = lift.getByRole('textbox', { name: 'Lift', exact: true })
    await liftField.fill('0.2')
    await liftField.press('Enter')
    await expect.poll(async () => (await placementState(page)).z[0]).toBeCloseTo(0.2)

    await editor.getByRole('button', { name: 'Lay flat', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Lay flat', exact: true })
    await expect(panel).toHaveClass(/canvas-workflow-panel--edit/)
    await expect(panel.getByText('Review the model seated at the base of the stock.')).toBeVisible()
    const confirm = panel.getByRole('button', { name: 'Make independent and apply', exact: true })
    await expect(confirm).toBeEnabled()
    expect((await placementState(page)).z[0]).toBeCloseTo(0.2)
    await confirm.click()
    await expect(panel).not.toBeVisible()
    await expect.poll(async () => (await placementState(page)).z[0]).toBeCloseTo(0)
    const after = (await getProject(page)).features as typeof rows
    const seated = await placementState(page)
    expect(seated.z[1] - seated.z[0]).toBeCloseTo(8 / 25.4)
    expect(after[0].definitionId).not.toBe(sharedDefinition)
    expect(after.find((row) => row.id === 'linked-model-fixture')?.definitionId).toBe(sharedDefinition)
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect.poll(async () => (await placementState(page)).z[0]).toBeCloseTo(0.2)
  })

  test('Lay flat keeps the angle when there is no near-level underside', async ({ app }) => {
    const { page } = app
    await importBox(page, pitchedBox(45))
    const editor = await openPlacementEditor(page)
    const lift = await openLift(page)
    const liftField = lift.getByRole('textbox', { name: 'Lift', exact: true })
    await liftField.fill('0.2')
    await liftField.press('Enter')
    await expect.poll(async () => (await placementState(page)).z[0]).toBeCloseTo(0.2)
    const before = readModelState(await getProject(page))

    await editor.getByRole('button', { name: 'Lay flat', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Lay flat', exact: true })
    await expect(panel.getByText(/No clear flat underside found/)).toBeVisible()
    const apply = panel.getByRole('button', { name: 'Apply', exact: true })
    await expect(apply).toBeEnabled()
    expect(readModelState(await getProject(page))).toEqual(before)
    await panel.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(panel).not.toBeVisible()
    expect(readModelState(await getProject(page))).toEqual(before)

    await editor.getByRole('button', { name: 'Lay flat', exact: true }).click()
    await expect(apply).toBeEnabled()
    await expect(panel.getByText(/No clear flat underside found/)).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(panel).not.toBeVisible()
    const after = readModelState(await getProject(page))
    expect(after.zBottom).toBeCloseTo(0)
    expect(after.zTop - after.zBottom).toBeCloseTo(before.zTop - before.zBottom)
    expect(after.silhouetteBounds).toEqual(before.silhouetteBounds)
  })

  test('a multi-model selection shares one editor with group placement tools', async ({ app }) => {
    const { page } = app
    await importBox(page)
    await importBox(page, pitchedBox(12))
    const rows = page.locator('.tree-row--feature')
    await rows.first().click()
    await rows.nth(1).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })
    await page.locator('.properties-panel').getByRole('button', { name: 'Edit model placement…', exact: true }).click()

    const editor = modelPlacementEditor(page)
    await expect(editor.getByRole('button', { name: 'Center X/Y', exact: true })).toBeVisible()
    await expect(editor.getByRole('button', { name: 'Lay flat', exact: true })).toBeVisible()
    await expect(editor.getByRole('button', { name: 'Rotate model', exact: true })).toBeVisible()
    await expect(editor.getByRole('button', { name: 'Lift', exact: true })).toHaveCount(0)
    const alignZ = editor.getByRole('button', { name: 'Align model Z', exact: true })
    await alignZ.click()
    const align = page.getByRole('dialog', { name: 'Align model Z', exact: true })
    await expect(editor).toHaveCount(0)
    await expect(align.getByRole('combobox', { name: 'Reference body' }).locator('option')).toHaveCount(2)
    await align.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(alignZ).toBeFocused()
  })

})

test.describe('touch model placement', () => {
  test.use({ hasTouch: true, viewport: { width: 1180, height: 780 } })

  test('a touch drag turns the model with the selected stock axis ring', async ({ app }) => {
    const { page } = app
    await importBox(page)
    const before = await placementState(page)
    await page.getByRole('button', { name: 'Open project panel' }).tap()
    await page.locator('.tree-row--feature').first().tap()
    await page.locator('#panel-left').getByRole('button', { name: 'Edit model placement…', exact: true }).tap()
    await modelPlacementEditor(page).getByRole('button', { name: 'Rotate model', exact: true }).tap()
    const rotate = page.getByRole('dialog', { name: 'Rotate model', exact: true })
    const track = page.locator('[data-rotation-ring="z"]')
    await expect(track).toHaveAttribute('d', /M.+/)
    const path = await rotationDrag(track)
    expect(path).not.toBeNull()
    const touch = await page.context().newCDPSession(page)
    try {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: path!.x, y: path!.y }] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: path!.toX, y: path!.toY }] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally {
      await touch.detach()
    }
    await expect(rotate.getByText(/^Z turn/)).toBeVisible()
    expect(await placementState(page)).toEqual(before)
    await rotate.getByRole('button', { name: 'Back', exact: true }).tap()
    await expect(modelPlacementEditor(page)).toBeVisible()
  })

  test('touch can open the placement submenu and drag Lift', async ({ app, ui }) => {
    const { page } = app
    await importBox(page)
    await page.getByRole('button', { name: 'Open project panel' }).tap()
    const row = page.locator('.tree-row--feature').first()
    await ui.tree.rowMoreButton(row).tap()
    const menu = page.locator('.feature-context-menu').first()
    const trigger = menu.getByRole('button', { name: 'Edit model placement…', exact: true })
    await trigger.tap()
    const submenu = menu.locator('.feature-context-menu__submenu')
    await expect(submenu.getByRole('button', { name: 'Rotate model', exact: true })).toBeVisible()
    await trigger.tap()
    await expect(submenu).toHaveCount(0)
    await trigger.tap()
    await submenu.getByRole('button', { name: 'Lift', exact: true }).tap()
    await expect(menu).toHaveCount(0)
    const panel = modelLiftDialog(page)
    const slider = panel.getByRole('slider', { name: 'Lift', exact: true })
    const track = await slider.boundingBox()
    expect(track).not.toBeNull()
    const y = track!.y + track!.height / 2
    const touch = await page.context().newCDPSession(page)
    try {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchStart', touchPoints: [{ id: 1, x: track!.x + track!.width * 0.5, y }],
      })
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ id: 1, x: track!.x + track!.width * 0.2, y }],
      })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally {
      await touch.detach()
    }
    await expect.poll(async () => Number(await slider.inputValue())).toBeLessThan(0)
    expect(readModelState(await getProject(page)).zBottom).toBeCloseTo(0)
    await panel.getByRole('button', { name: 'Apply', exact: true }).tap()
    await expect.poll(async () => readModelState(await getProject(page)).zBottom).toBeLessThan(0)
  })

  test('a tap places the model using the sketch', async ({ app }) => {
    const { page } = app
    await importBox(page)
    await page.getByRole('button', { name: 'Open project panel' }).tap()
    await page.locator('.tree-row--feature').first().tap()
    const before = await placementState(page)
    const launcher = page.locator('#panel-left').getByRole('button', { name: 'Edit model placement…', exact: true })
    await launcher.tap()
    const editor = modelPlacementEditor(page)
    await expect(editor).toHaveClass(/canvas-workflow-panel--edit/)
    await expect(page.locator('.app-shell')).not.toHaveAttribute('data-left-open', 'true')
    await editor.getByRole('button', { name: 'Position model', exact: true }).tap()
    const position = page.getByRole('dialog', { name: 'Position model' })
    await expect(position).toBeVisible()
    const canvas = page.locator('canvas.sketch-canvas')
    await canvas.tap()
    await expect(position).not.toBeVisible()
    expect((await placementState(page)).center.x).not.toBeCloseTo(before.center.x)

    await expect(editor).toBeVisible()
    await editor.getByRole('button', { name: 'Align model Z', exact: true }).tap()
    const align = page.getByRole('dialog', { name: 'Align model Z' })
    await expect(page.locator('.app-shell')).not.toHaveAttribute('data-left-open', 'true')
    const actions = align.locator('.canvas-workflow-panel__actions')
    const apply = actions.getByRole('button', { name: 'Apply', exact: true })
    await expect(apply).toBeDisabled()
    const panel = await align.boundingBox()
    const grip = await align.locator('.canvas-workflow-panel__grip').boundingBox()
    expect(panel).not.toBeNull()
    expect(grip).not.toBeNull()
    const x = grip!.x + grip!.width / 2
    const y = grip!.y + grip!.height / 2
    const touch = await page.context().newCDPSession(page)
    try {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x, y }] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: x + 70, y: y + 55 }] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally {
      await touch.detach()
    }
    const moved = await align.boundingBox()
    expect(moved!.x).toBeGreaterThan(panel!.x)
    expect(moved!.y).toBeGreaterThan(panel!.y)
    await expect(apply).toBeDisabled()
    await actions.getByRole('button', { name: 'Back', exact: true }).tap()
    await expect(align).not.toBeVisible()
    await expect(page.locator('.app-shell')).not.toHaveAttribute('data-left-open', 'true')
    await editor.getByRole('button', { name: 'Close', exact: true }).tap()
    await expect(page.locator('.app-shell')).toHaveAttribute('data-left-open', 'true')
    await expect(launcher).toBeFocused()
  })
})

async function placementState(page: Page) {
  const project = await getProject(page)
  const stock = project.stock as { thickness: number; profile: { start: PlacementPoint; segments: Array<{ to: PlacementPoint }> } }
  const stockPoints = [stock.profile.start, ...stock.profile.segments.map((segment) => segment.to)]
  const left = Math.min(...stockPoints.map((point) => point.x))
  const bottom = Math.max(...stockPoints.map((point) => point.y))
  const width = Math.max(...stockPoints.map((point) => point.x)) - left
  const height = bottom - Math.min(...stockPoints.map((point) => point.y))
  const model = readModelState(project)
  const { minX, maxX, minY, maxY } = model.silhouetteBounds
  const [instance] = project.features as Array<{ transform: { a: number; b: number; c: number; d: number; e: number; f: number } }>
  const matrix = instance.transform
  const centerX = (minX + maxX) / 2
  const centerY = (minY + maxY) / 2
  return {
    stock: { left, bottom, width, height, thickness: stock.thickness, center: { x: left + width / 2, y: bottom - height / 2 } },
    center: { x: matrix.a * centerX + matrix.c * centerY + matrix.e, y: matrix.b * centerX + matrix.d * centerY + matrix.f },
    matrix,
    z: [model.zBottom, model.zTop],
  }
}

interface PlacementPoint { x: number; y: number }
