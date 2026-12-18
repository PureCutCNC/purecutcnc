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
import { seedProject, selectMachine } from './helpers'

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
  await expect(fields.getByText('Side', { exact: true })).toHaveCount(1)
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
  await page.keyboard.press('Escape')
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
    await expect(dialog.getByText(/Return to one blank before/)).toBeVisible()
    await expect(dialog.getByTestId('shaped-start')).toHaveCount(0)
    await page.keyboard.press('Escape')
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
