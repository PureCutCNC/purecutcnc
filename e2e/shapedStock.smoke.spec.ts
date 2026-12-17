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
import { seedProject } from './helpers'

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
  for (const key of ['top','side']) {
    const field = page.getByTestId('shaped-'+key)
    await field.locator('.ui-select__trigger').click()
    await field.getByRole('option',{name:key === 'top' ? 'Neck plan' : 'Neck side'}).click()
  }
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
  await page.getByRole('button',{name:'Split into layers'}).click()
  await page.getByRole('region',{name:'Layers',exact:true}).getByRole('button',{name:'Apply',exact:true}).click()
  const split = JSON.parse(await save())
  expect(split.bands.splits).toEqual([7.5])
  expect(split.shapedBlank.shaped.side.id).toBe(after.shaped.side.id)
  await seedProject(page,JSON.stringify(split))
  await ui.viewMenu.tab3d(page).click()
  await ui.face.switchTo(page,'Bottom')
  await ui.tree.stockRow(page).click()
  await expect(page.getByTestId('shaped-side').locator('input')).toHaveValue('Neck side')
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
