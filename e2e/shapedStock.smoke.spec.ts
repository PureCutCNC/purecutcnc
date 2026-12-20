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

import { test, expect } from './fixtures'
import { getProject, seedProject, selectMachine } from './helpers'

test('paired stock keeps both sketches editable across save, cancel, invalid edits and undo', async ({ app, ui }) => {
  const page = app.page
  const save = () => page.evaluate(async () => {
    const {useProjectStore} = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    return useProjectStore.getState().saveProject()
  })
  await page.evaluate(async () => {
    const {useProjectStore} = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const s = useProjectStore.getState()
    s.addRectFeature('Neck plan',0,0,100,20,10)
    s.addRectFeature('Neck side',0,35,100,12,10)
    s.selectStock()
  })
  await page.getByTestId('shaped-start').click()
  const fields = page.getByTestId('shaped-fields')
  await expect(page.getByTestId('shaped-sources').getByText('Side', { exact: true })).toHaveCount(1)
  await expect(fields.getByTestId('shaped-apply')).toBeDisabled()
  await expect(page.getByTestId('shaped-preview')).toHaveCount(0)
  const plane = fields.locator('label').filter({ hasText: 'Plane' })
  await expect(plane).toContainText('XZ')
  for (const key of ['top','side']) {
    const field = page.getByTestId('shaped-'+key)
    await field.locator('.ui-select__trigger').click()
    await field.getByRole('option',{name:key === 'top' ? 'Neck plan' : 'Neck side'}).click()
  }
  await expect(page.getByTestId('shaped-align')).toHaveCount(0)
  await expect(fields.getByText('Axis offset', { exact: true })).toHaveCount(0)
  await page.getByTestId('shaped-apply').click()
  const initial = await save()
  expect(JSON.parse(initial).shapedBlank.thickness).toBe(12)
  const edit = async (key:string) => {
    await ui.tree.stockRow(page).click()
    await page.getByTestId('shaped-'+key).getByText('Edit sketch').click()
  }
  const move = async (x:number,y:number) => page.evaluate(async ({x,y}) => {
    const {useProjectStore} = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const s = useProjectStore.getState()
    s.moveFeatureControl(s.selection.selectedFeatureId!,{kind:'anchor',index:1},{x,y})
  },{x,y})
  for (const key of ['top','side']) {
    await edit(key)
    await move(100,key === 'top' ? 2 : 36)
    await page.getByRole('button',{name:'Cancel editing',exact:true}).click()
    expect(JSON.parse(await save()).shapedBlank).toEqual(JSON.parse(initial).shapedBlank)
  }
  // A real segment drag opens the dimension editor and a second history
  // transaction. Cancelling must discard both and close the whole panel.
  for (const key of ['top', 'side']) {
    await edit(key)
    await page.getByRole('button', { name: 'Zoom to model', exact: true }).click()
    const canvas = page.locator('canvas.sketch-canvas').first()
    const start = await canvas.evaluate(async (node, y) => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      const view = await window.__pcImport('/src/components/canvas/viewTransform.ts') as typeof import('../src/components/canvas/viewTransform')
      const { project } = useProjectStore.getState()
      const c = node as HTMLCanvasElement
      const rect = c.getBoundingClientRect()
      const fit = view.computeFitViewState(project, c.width, c.height)
      const vt = view.computeSketchViewTransform(project, c.width, c.height, fit)
      const point = view.worldToCanvas({ x: 25, y }, vt)
      return { x: rect.left + point.cx * rect.width / c.width, y: rect.top + point.cy * rect.height / c.height }
    }, key === 'top' ? 20 : 47)
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x, start.y - 35, { steps: 6 })
    await page.mouse.up()
    await expect(page.getByText('Selected segment', { exact: true })).toBeVisible()
    const cancel = page.getByRole('button', { name: 'Cancel editing', exact: true })
    await cancel.click()
    await expect(cancel).toHaveCount(0)
    const restored = JSON.parse(await save())
    expect(restored.shapedBlank).toEqual(JSON.parse(initial).shapedBlank)
    expect(restored.featureDefinitions).toEqual(JSON.parse(initial).featureDefinitions)
  }
  await seedProject(page,initial)
  await edit('top')
  await move(110,0)
  await expect(page.getByText(/side must cover/)).toBeVisible()
  await page.getByRole('button',{name:'Finish editing',exact:true}).click()
  await expect(page.getByText(/side must cover/)).toBeVisible()
  expect(JSON.parse(await save()).shapedBlank).toEqual(JSON.parse(initial).shapedBlank)
  await move(100,2)
  await page.getByRole('button',{name:'Finish editing',exact:true}).click()
  const changed = JSON.parse(await save()).shapedBlank
  expect(changed.profile).not.toEqual(JSON.parse(initial).shapedBlank.profile)
  await edit('side')
  await move(100,32)
  await page.getByRole('button',{name:'Finish editing',exact:true}).click()
  const after = JSON.parse(await save()).shapedBlank
  expect(after.thickness).toBe(15)
  expect(after.profile).toEqual(changed.profile)
  for (const action of ['undo','redo'] as const) {
    await page.evaluate(async action => {
      const {useProjectStore} = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      useProjectStore.getState()[action]()
    },action)
    expect(JSON.parse(await save()).shapedBlank.thickness).toBe(action === 'undo' ? 12 : 15)
  }
  await ui.tree.stockRow(page).click()
  const dialog = ui.properties.expandedDialog(page)
  for (const view of [page, dialog]) {
    if (view === dialog) await ui.properties.expandButton(page).click()
    await expect(view.getByRole('textbox', { name: 'Shape', exact: true })).toHaveValue('Shaped')
    await expect(view.getByText(/Shaped stock uses one blank/)).toBeVisible()
    await expect(view.getByRole('region', { name: 'Layers', exact: true })).toHaveCount(0)
  }
  const filter = ui.liveFilter(page, 'expanded')
  await filter.toggle.click()
  await filter.input.fill('Layers')
  await expect(dialog.getByText(/Shaped stock uses one blank/)).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Split into layers' })).toHaveCount(0)
  await filter.toggle.click()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await seedProject(page, await save())
  await ui.viewMenu.tab3d(page).click()
  await ui.face.switchTo(page,'Bottom')
  await ui.tree.stockRow(page).click()
  await expect(page.getByTestId('shaped-side').locator('input')).toHaveValue('Neck side')
})

for (const shape of ['Rectangular', 'Custom outline']) {
  test(shape + ' can split and reopen while Shaped requires one blank', async ({ app, ui }) => {
    const page = app.page
    await page.evaluate(async shape => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      const s = useProjectStore.getState()
      s.setUnits('mm', 'convert')
      if (shape === 'Custom outline') {
        s.addPolygonFeature('Plan', [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 80, y: 50 }, { x: 0, y: 50 }], 10)
        const id = useProjectStore.getState().project.features[0].id
        s.updateFeature(id, { z_top: 10, z_bottom: 0 })
        s.setStockSourceFeature(id)
      }
      s.selectStock()
    }, shape)
    const dialog = ui.properties.expandedDialog(page)
    const layers = page.getByRole('region', { name: 'Layers', exact: true })
    for (const view of [page, dialog]) {
      if (view === dialog) await ui.properties.expandButton(page).click()
      if (shape === 'Rectangular') await expect(view.getByTestId('stock-shape')).toContainText(shape)
      else await expect(view.getByRole('textbox', { name: 'Shape', exact: true })).toHaveValue(shape)
      await expect(view.getByRole('button', { name: 'Split into layers' })).toBeEnabled()
    }
    const expanded = dialog.getByRole('region', { name: 'Layers', exact: true })
    await expanded.getByRole('button', { name: 'Split into layers' }).click()
    await expanded.getByRole('button', { name: 'Apply', exact: true }).click()
    const filter = ui.liveFilter(page, 'expanded')
    await filter.toggle.click()
    await filter.input.fill('Layers')
    await expect(expanded.getByRole('button', { name: 'Edit layers' })).toBeVisible()
    await expect(dialog.getByText(/Return to one blank before/)).toBeVisible()
    await expect(dialog.getByTestId('shaped-start')).toHaveCount(0)
    await filter.toggle.click()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    const json = await page.evaluate(async () => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      return useProjectStore.getState().saveProject()
    })
    expect(JSON.parse(json).bands.splits[0]).toBeGreaterThan(0)
    await seedProject(page, json)
    await ui.tree.stockRow(page).click()
    await expect(page.getByTestId('shaped-start')).toHaveCount(0)
    await expect(page.getByText(/Return to one blank before/)).toBeVisible()
    const upper = layers.getByRole('button', { name: /Layer 2/ })
    await upper.click()
    await expect(upper).toHaveAttribute('aria-pressed', 'true')
    if (shape === 'Custom outline') await expect(layers).toContainText('Z 5–10')
  })
}

test('legacy shaped stock keeps saved layers and both sketches through filtering, reset and Undo (#1451)', async ({ app, ui }) => {
  const { page } = app
  // Older builds allowed this combination. Use two valid snapshots of the
  // same blank to reproduce the file without weakening today's editor rules.
  const legacy = await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const s = useProjectStore.getState()
    s.setUnits('mm', 'convert')
    s.addRectFeature('Plan', 0, 0, 100, 20, 10)
    s.addRectFeature('Elevation', 0, 35, 100, 12, 10)
    const [top, side] = useProjectStore.getState().project.features
    s.setShapedStock(top.id, side.id, { axis: 'x', reverse: false, offset: 0 })
    const paired = JSON.parse(s.saveProject())
    s.setStockSourceFeature(null)
    s.editBands({ action: 'split', splits: [5] })
    const { bands, setups, activeSetupId } = useProjectStore.getState().project
    return { ...paired, bands, setups, activeSetupId }
  })
  expect(legacy.bands.splits).toEqual([5])
  await seedProject(page, JSON.stringify(legacy))
  const saved = await getProject(page)
  expect(saved.bands).toEqual(legacy.bands)
  expect(saved.shapedBlank).toEqual(legacy.shapedBlank)
  await seedProject(page, JSON.stringify(saved))
  await ui.tree.stockRow(page).click()
  const panel = ui.properties.panel(page)
  const checkSources = async () => {
    await expect(panel.getByRole('textbox', { name: 'Top (XY)', exact: true })).toHaveValue('Plan')
    await expect(panel.getByRole('textbox', { name: 'Side', exact: true })).toHaveValue('Elevation')
    await expect(panel.getByRole('region', { name: 'Layers', exact: true })).toHaveCount(0)
  }
  await checkSources()
  const docked = ui.liveFilter(page, 'left')
  await docked.toggle.click()
  await docked.input.fill('Layers')
  const guidance = panel.getByText(/This shaped stock has saved layers/)
  const reset = panel.getByRole('button', { name: 'Reset to rectangle' })
  await expect(guidance).toBeVisible()
  await expect(reset).toBeVisible()
  await expect(reset).toBeEnabled()
  await ui.properties.expandButton(page).click()
  const expanded = ui.liveFilter(page, 'expanded')
  await expect(expanded.input).toHaveValue('Layers')
  await expanded.input.fill('Reset to rectangle')
  await expect(guidance).toBeVisible()
  await reset.click()
  await expect(ui.properties.expandedDialog(page)).toHaveCount(0)
  const flat = await getProject(page)
  expect(flat.bands).toEqual(saved.bands)
  expect(flat.features).toEqual(expect.arrayContaining([legacy.shapedBlank.sourceFeature, legacy.shapedBlank.shaped.side]))
  await page.keyboard.press('ControlOrMeta+z')
  const restored = await getProject(page)
  expect(restored.bands).toEqual(saved.bands)
  expect(restored.shapedBlank).toEqual(saved.shapedBlank)
  expect(restored.features).toEqual(saved.features)
  await docked.toggle.click()
  await checkSources()
})

test('a longer side aligns by either end, its center or an exact custom offset', async ({ app, ui }) => {
  const page = app.page
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const s = useProjectStore.getState()
    s.setUnits('mm', 'convert')
    s.addRectFeature('Plan', 0, 0, 100, 40, 10)
    s.addRectFeature('Side', 5, 50, 120, 12, 10)
    const [top, side] = useProjectStore.getState().project.features
    s.setShapedStock(top.id, side.id, { axis: 'x', reverse: false, offset: 0 })
    s.selectStock()
  })
  const fields = page.getByTestId('shaped-fields')
  const align = page.getByTestId('shaped-align')
  const offset = fields.getByLabel('Axis offset', { exact: true })
  const choose = async (name: string) => {
    await align.locator('.ui-select__trigger').click()
    await page.getByRole('option', { name, exact: true }).click()
  }
  const apply = async (amount: number) => {
    await page.getByTestId('shaped-apply').click()
    const json = await page.evaluate(async () => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      return useProjectStore.getState().saveProject()
    })
    expect(JSON.parse(json).shapedBlank.shaped.offset).toBe(amount)
    return json
  }
  await expect(align).toContainText('Left')
  await expect(offset).toHaveCount(0)
  await choose('Center')
  const centered = await apply(-10)
  await choose('Right')
  await apply(-20)
  await choose('Left')
  await apply(0)
  await choose('Custom')
  await expect(fields).toContainText('earlier along X')
  await offset.fill('-7')
  await offset.press('Enter')
  const custom = await apply(-7)
  await seedProject(page, centered)
  await ui.tree.stockRow(page).click()
  await expect(align).toContainText('Center')
  await fields.locator('label').filter({ hasText: 'Plane' }).locator('.ui-select__trigger').click()
  await page.getByRole('option', { name: 'YZ', exact: true }).click()
  await apply(-40)
  await choose('Custom')
  await expect(fields).toContainText('earlier along Y')
  await seedProject(page, custom)
  await ui.tree.stockRow(page).click()
  await expect(align).toContainText('Custom')
  await expect(offset).toHaveValue('-7')
})

test('Stock keeps one shape draft across expansion, resize, discard and undo', async ({ app, ui }) => {
  const { page } = app
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const s = useProjectStore.getState()
    s.setUnits('mm', 'convert')
    s.addRectFeature('Plan', 0, 0, 100, 40, 10)
    s.addPolygonFeature('Side', [
      { x: 0, y: 40 }, { x: 120, y: 40 }, { x: 120, y: 60 }, { x: 30, y: 60 }, { x: 0, y: 47 },
    ], 20)
    const [top, side] = useProjectStore.getState().project.features
    s.setShapedStock(top.id, side.id, { axis: 'x', reverse: false, offset: -5 })
    s.selectStock()
  })
  const snapshot = () => page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { project, history } = useProjectStore.getState()
    return { stock: project.stock, edits: history.past.length }
  })
  const stock = page.getByTestId('stock-properties')
  const fields = stock.getByTestId('shaped-fields')
  const preview = stock.getByTestId('shaped-preview')
  const reverse = fields.getByRole('checkbox', { name: 'Reverse ends' })
  const discard = fields.getByRole('button', { name: 'Discard' })
  const apply = fields.getByRole('button', { name: 'Apply shape' })
  const offset = fields.getByLabel('Axis offset', { exact: true })
  const dialog = ui.properties.expandedDialog(page)
  const layout = () => stock.evaluate(node => {
    const bounds = (id: string) => node.querySelector('[data-testid="' + id + '"]')!.getBoundingClientRect()
    const source = bounds('shaped-sources')
    const controls = bounds('shaped-fields')
    const view = bounds('shaped-preview')
    return {
      sameColumn: source.left === controls.left && source.bottom <= controls.top + 1,
      break: view.left >= controls.right,
      stacked: view.left === controls.left && view.top >= controls.bottom - 1,
      overflow: node.scrollWidth > node.clientWidth + 1,
    }
  })
  const stacked = { sameColumn: true, break: false, stacked: true, overflow: false }
  const wide = { sameColumn: true, break: true, stacked: false, overflow: false }
  const before = await snapshot()
  await expect(preview.getByRole('alert')).toContainText('X 0–25 mm')
  await expect.poll(layout).toEqual(stacked)
  await expect(apply).toBeDisabled()
  await reverse.check()
  await expect(fields.getByRole('status')).toHaveText('Pending')
  await expect(preview.getByRole('alert')).toContainText('X 85–100 mm')
  await offset.fill('-7.00')
  // A search with no matches must leave the pending decision and active warning reachable.
  const filter = ui.liveFilter(page, 'left')
  await filter.toggle.click()
  await filter.input.fill('unmatched property')
  await expect(filter.status).toHaveText('No matching properties')
  await expect(discard).toBeVisible()
  await expect(apply).toBeEnabled()
  await expect(preview.getByRole('alert')).toBeVisible()
  await filter.toggle.click()
  await expect(offset).toHaveValue('-7.00')
  await expect(offset).toBeFocused()
  await ui.properties.expandButton(page).click()
  await expect(dialog.getByTestId('stock-properties')).toBeVisible()
  await expect(stock).toHaveCount(1)
  await expect.poll(layout).toEqual(wide)
  await expect(offset).toBeFocused()
  await page.setViewportSize({ width: 650, height: 850 })
  await expect.poll(layout).toEqual(stacked)
  await expect(offset).toBeFocused()
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect.poll(layout).toEqual(wide)
  await dialog.locator('.dialog-close').click()
  await expect.poll(layout).toEqual(stacked)
  await expect(offset).toBeFocused()
  await expect(offset).toHaveValue('-7.00')
  await expect(preview.getByRole('alert')).toContainText('X 85–100 mm')
  await offset.press('Enter')
  await expect(preview.getByRole('alert')).toContainText('X 83–100 mm')
  expect(await snapshot()).toEqual(before)

  await ui.properties.expandButton(page).click()
  await stock.getByLabel('Color', { exact: true }).fill('#6a7b8c')
  const recolored = await snapshot()
  expect(recolored.stock.color).toBe('#6a7b8c')
  expect(recolored.stock.shaped).toEqual(before.stock.shaped)
  await discard.click()
  await expect(offset).toHaveValue('-5')
  await expect(reverse).not.toBeChecked()
  await expect(fields.getByRole('status')).toHaveCount(0)
  await expect(apply).toBeDisabled()
  expect(await snapshot()).toEqual(recolored)

  await offset.fill('10')
  await offset.press('Enter')
  await expect(fields.getByRole('alert')).toContainText('side must cover')
  await expect(preview).toHaveCount(0)
  await expect(apply).toBeDisabled()
  await discard.click()
  await expect(preview).toBeVisible()
  await expect.poll(layout).toEqual(wide)

  // The control group owns Apply. Even hiding the entire preview cannot
  // disable a valid change or enable an unchanged draft.
  const hide = await page.addStyleTag({ content: '[data-testid="shaped-preview"] { display:none !important }' })
  await expect(preview).toBeHidden()
  await expect(apply).toBeDisabled()
  await reverse.check()
  await expect(apply).toBeEnabled()
  expect(await snapshot()).toEqual(recolored)
  await apply.click()
  const applied = await snapshot()
  expect(applied.edits).toBe(recolored.edits + 1)
  expect(applied.stock.color).toBe(recolored.stock.color)
  expect(applied.stock.shaped?.reverse).toBe(true)
  await expect(apply).toBeDisabled()
  await hide.evaluate(el => el.remove())
  await page.keyboard.press('Escape')
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().undo()
  })
  expect(await snapshot()).toEqual(recolored)
  await ui.tree.stockRow(page).click()
  await ui.properties.expandButton(page).click()
  await expect(reverse).not.toBeChecked()
  await expect(preview.getByRole('alert')).toContainText('X 0–25 mm')
  await page.keyboard.press('Escape')
  await ui.face.switchTo(page, 'Bottom')
  await ui.tree.stockRow(page).click()
  await expect(preview).toBeVisible()
  await expect(preview.getByRole('alert')).toHaveCount(0)
})

test('Stock keeps the custom outline while previewing a second sketch in inches', async ({ app, ui }) => {
  const { page } = app
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const s = useProjectStore.getState()
    s.setUnits('inch', 'convert')
    s.addRectFeature('Top outline', 0, 0, 3, 1, 0.5)
    s.addRectFeature('Elevation', 0, 2, 3.5, 0.5, 0.5)
    s.setStockSourceFeature(useProjectStore.getState().project.features[0].id)
    s.selectStock()
  })
  const start = page.getByTestId('shaped-start')
  await start.click()
  await expect(page.getByTestId('shaped-top').locator('input')).toHaveValue('Top outline')
  await page.getByTestId('shaped-side').locator('.ui-select__trigger').click()
  await page.getByRole('option', { name: 'Elevation', exact: true }).click()
  const preview = page.getByTestId('shaped-preview')
  await expect(preview).toContainText('(3 inch)')
  await expect(preview).toContainText('H 0.5 inch')
  await ui.properties.expandButton(page).click()
  const fields = page.getByTestId('shaped-fields')
  await fields.getByRole('button', { name: 'Back' }).click()
  await expect(preview).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Shape', exact: true })).toHaveValue('Custom outline')
  await start.click()
  await page.getByTestId('shaped-align').locator('.ui-select__trigger').click()
  await page.getByRole('option', { name: 'Custom', exact: true }).click()
  const offset = fields.getByLabel('Axis offset', { exact: true })
  await offset.fill('-0.125')
  await offset.press('Enter')
  await fields.getByTestId('shaped-apply').click()
  await expect(page.getByRole('textbox', { name: 'Shape', exact: true })).toHaveValue('Shaped')
  await expect(offset).toHaveValue('-0.125')
  await expect(preview).toContainText('H 0.5 inch')
})

test('single-outline stock still edits and resets independently', async ({ app, ui }) => {
  const page = app.page
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const store = useProjectStore.getState()
    store.addRectFeature('Single outline',0,0,10,5,1)
    store.setStockSourceFeature(useProjectStore.getState().project.features[0].id)
    store.selectStock()
  })
  await page.getByRole('button',{name:'Edit sketch',exact:true}).click()
  await page.getByRole('button',{name:'Cancel editing',exact:true}).click()
  await ui.tree.stockRow(page).click()
  await page.getByRole('button',{name:'Reset to rectangle',exact:true}).click()
  await expect(page.getByTestId('shaped-start')).toBeVisible()
})

test('shaped ramp warns in CAM and export while allowing independent output', async ({ app, ui }) => {
  const page = app.page
  await selectMachine(page, ui, 'GRBL 1.1')
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const s = useProjectStore.getState()
    const current = () => useProjectStore.getState().project
    s.setUnits('mm', 'convert')
    s.addRectFeature('Plan', 0, 0, 100, 60, 20)
    s.addPolygonFeature('Ramp', [{x:0,y:12},{x:100,y:0},{x:100,y:20},{x:0,y:20}], 20)
    const [plan, side] = current().features
    s.setShapedStock(plan.id, side.id, { axis: 'x', reverse: false, offset: 0 })
    s.setOrigin({ ...current().origin, z: 0 })
    s.addRectFeature('Part', 8, 10, 84, 40, 7)
    s.addCircleFeature('Hole', 32, 25, 2, 5)
    const [part, hole] = current().features
    s.updateFeature(part.id, { z_top: 7, z_bottom: 0, operation: 'add' })
    s.updateFeature(hole.id, { z_top: 20, z_bottom: 2, operation: 'subtract' })
    const cutter = s.addTool()
    s.updateTool(cutter, { type: 'flat_endmill', diameter: 6 })
    const drill = s.addTool()
    s.updateTool(drill, { type: 'drill', diameter: 4 })
    for (const kind of ['edge_route_outside', 'surface_clean', 'drilling'] as const) {
      const id = s.addOperation(kind, 'rough', { source: 'features', featureIds: [kind === 'drilling' ? hole.id : part.id] })
      if (!id) throw new Error('Cannot create ' + kind)
      s.updateOperation(id, { name: kind, stepdown: 3, toolRef: kind === 'drilling' ? drill : cutter })
    }
  })
  const row = (name: string) => ui.operations.rowByName(page, name)
  const warnings = page.locator('.cam-operation-properties .cam-operation-warnings')
  await row('drilling').click()
  await expect(warnings).toContainText('sloped or uneven entry')
  await row('edge_route_outside').click()
  await expect(warnings).toContainText('Surface preparation required')
  await expect(warnings).toContainText('Z 7 mm')
  await ui.operations.headerExportButton(page).click()
  const dialog = ui.exportDialog.root(page)
  await expect(dialog.locator('.export-warning-list')).toContainText('Surface preparation required')
  await expect(dialog.locator('.dialog-preview')).toContainText('Surface preparation required')
  await ui.exportDialog.operationCheckbox(page, 'surface_clean').uncheck()
  await ui.exportDialog.operationCheckbox(page, 'drilling').uncheck()
  await expect(ui.exportDialog.exportButton(page)).toBeEnabled()
  await expect(dialog.locator('.export-warning-list')).toContainText('Z 7 mm')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await ui.tree.stockRow(page).click()
  await page.getByTestId('shaped-side').getByText('Edit sketch').click()
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const s = useProjectStore.getState()
    const id = s.selection.selectedFeatureId!
    s.moveFeatureControl(id, { kind: 'anchor', index: 0 }, { x: 0, y: 13 })
    s.moveFeatureControl(id, { kind: 'anchor', index: 1 }, { x: 100, y: 13 })
  })
  await page.getByRole('button', { name: 'Finish editing', exact: true }).click()
  await ui.operations.headerExportButton(page).click()
  await expect(ui.exportDialog.exportButton(page)).toBeEnabled()
  await expect(dialog.locator('.dialog-preview')).toContainText('edge_route_outside')
  await expect(dialog).not.toContainText('Surface preparation required')
  await expect(dialog).not.toContainText('sloped or uneven entry')
})
