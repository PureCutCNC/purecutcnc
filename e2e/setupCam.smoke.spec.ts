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

import { readFileSync, writeFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { seedGcodeExportProject } from './gcodeExport.helpers'
import { getProject, seedProject, rowByName } from './helpers'
import { readPropertyGroups } from './propertiesGroups.helpers'
import { defaultTool, rectProfile, roundStock, type Project, type Tool } from '../src/types/project'

const modKey = process.platform === 'darwin' ? 'Meta' : 'Control'

async function seed(page: Page, bottomFeature = true, machineId = 'grbl') {
  await seedGcodeExportProject(page, { machineId })
  const project = await getProject(page) as unknown as Project
  project.meta.name = 'Two sides'
  project.stock.profile = rectProfile(0,0,6,4)
  project.stock.thickness = 2
  project.origin = { ...project.origin,x:0,y:4,z:2 }
  const template = project.features[0]
  const definition = project.featureDefinitions[template.definitionId]
  project.featureDefinitions = {
    body: { ...definition,id:'body',operation:'add',profile:rectProfile(0,0,6,4) },
    blind: { ...definition,id:'blind',operation:'subtract',profile:rectProfile(0,0,1,1) },
    through: { ...definition,id:'through',operation:'subtract',profile:rectProfile(0,0,1,1) },
    bottom: { ...definition,id:'bottom',operation:'subtract',profile:rectProfile(0,0,1,1) },
  }
  project.features = [
    { ...template,id:'body',name:'Stock body',definitionId:'body',authoringFace:'top',z_top:2,z_bottom:0,transform:{ a:1,b:0,c:0,d:1,e:0,f:0 } },
    { ...template,id:'blind',name:'Top blind',definitionId:'blind',authoringFace:'top',z_top:2,z_bottom:1,transform:{ a:1,b:0,c:0,d:1,e:0.5,f:0.5 } },
    { ...template,id:'through',name:'Through hole',definitionId:'through',authoringFace:'top',z_top:2,z_bottom:0,transform:{ a:1,b:0,c:0,d:1,e:2,f:1 } },
    ...(bottomFeature ? [{ ...template,id:'bottom',name:'Bottom pocket',definitionId:'bottom',authoringFace:'bottom' as const,z_top:0.5,z_bottom:0,transform:{ a:1,b:0,c:0,d:1,e:4,f:1 } }] : []),
  ]
  project.featureTree = []
  project.operations = [{ ...project.operations[0], name:'Top pass',kind:'pocket',target:{ source:'features',featureIds:['blind','through'] },stepdown:0.5 }]
  project.setups = [project.setups[0]]
  project.activeSetupId = project.setups[0].id
  await seedProject(page,JSON.stringify(project))
}

function e2eTool(id: string, name: string, type: Tool['type'], diameter: number, maxCutDepth: number): Tool {
  return {
    ...defaultTool('mm', 1),
    id,
    name,
    type,
    diameter,
    maxCutDepth,
    vBitAngle: type === 'v_bit' ? 60 : null,
    defaultStepdown: 0.4,
    defaultStepover: 0.4,
  }
}

/**
 * The bolt's starting bar: a 20 mm round bar in a rotary project with the
 * cutters CAM Plan may choose. The Polygon/Turn/Thread rows themselves are
 * created through the drawer's own store actions after the face is switched.
 */
async function seedAroundBar(page: Page): Promise<void> {
  await seedGcodeExportProject(page)
  const project = await getProject(page) as unknown as Project
  project.meta.name = 'Around bolt'
  project.meta.units = 'mm'
  project.meta.projectType = 'rotary'
  project.meta.maxTravelZ = 30
  project.stock = roundStock(20, 120, 'x')
  project.origin = { ...project.origin, x: 0, y: 0, z: 20 }
  project.features = []
  project.featureDefinitions = {}
  project.featureTree = []
  project.featureFolders = []
  project.operations = []
  project.tabs = []
  project.clamps = []
  project.tools = [
    e2eTool('t-ball', 'Ball 2mm', 'ball_endmill', 2, 30),
    e2eTool('t-flat', 'Flat 2mm', 'flat_endmill', 2, 30),
    e2eTool('t-vbit', 'V-bit 3mm', 'v_bit', 3, 10),
  ]
  await seedProject(page, JSON.stringify(project))
}

/** Open the creation drawer on desktop; the tablet rail already shows the entries. */
async function openCreationDrawer(page: Page): Promise<void> {
  const drawerButton = page.locator('.toolbar-creation-picker__drawer-btn')
  if (await drawerButton.count() === 0) return
  const drawer = page.locator('.toolbar-creation-picker__drawer')
  if ((await drawer.count()) === 0 || !(await drawer.isVisible())) {
    await drawerButton.click()
  }
}

/**
 * Polygon head, turned shank and one thread through the drawer's rotary group,
 * as a user creates them — not through store calls. The dialog writes one
 * canned feature each; the ids are read back from the saved project afterwards.
 */
async function createAroundBolt(page: Page, ui: typeof import('./selectors')): Promise<{ polygonId: string; turnId: string; threadId: string }> {
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await ui.rotarySolid.field(page, 'start').fill('10')
  await ui.rotarySolid.field(page, 'length').fill('12')
  await ui.rotarySolid.field(page, 'sides').fill('6')
  await ui.rotarySolid.field(page, 'across-flats').fill('15')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  await openCreationDrawer(page)
  await ui.rotarySolid.turnButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await ui.rotarySolid.field(page, 'start').fill('22')
  await ui.rotarySolid.field(page, 'length').fill('30')
  await ui.rotarySolid.field(page, 'diameter').fill('14')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  await openCreationDrawer(page)
  await ui.rotary.threadButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeVisible()
  await ui.rotary.field(page, 'start').fill('25')
  await ui.rotary.field(page, 'length').fill('20')
  await ui.rotary.field(page, 'pitch').fill('1.5')
  await ui.rotary.field(page, 'starts').fill('1')
  await ui.rotary.field(page, 'depth').fill('0.9')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  const project = await getProject(page) as unknown as Project
  const cannedKind = (featureId: string) => {
    const feature = project.features.find((entry) => entry.id === featureId)
    return feature ? project.featureDefinitions[feature.definitionId]?.canned?.kind : null
  }
  const polygon = project.features.find((feature) => cannedKind(feature.id) === 'polygon')
  const turn = project.features.find((feature) => cannedKind(feature.id) === 'turn')
  const thread = project.features.find((feature) => cannedKind(feature.id) === 'thread')
  if (!polygon || !turn || !thread) throw new Error('e2e: the rotary dialogs did not create all three features')
  return { polygonId: polygon.id, turnId: turn.id, threadId: thread.id }
}

interface GeneratedOperationReadout {
  moveCount: number
  errorCount: number
  warnings: string[]
}

/** Compute one operation in the page: "up to date" is not proof of motion. */
async function generatedOperation(page: Page, operationId: string): Promise<GeneratedOperationReadout> {
  return page.evaluate(async (id) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { computeOperationToolpath } = await window.__pcImport('/src/engine/toolpaths/generateOperation.ts') as typeof import('../src/engine/toolpaths/generateOperation')
    const { warningSeverity } = await window.__pcImport('/src/engine/toolpaths/warningCodes.ts') as typeof import('../src/engine/toolpaths/warningCodes')
    const project = useProjectStore.getState().project
    const operation = project.operations.find((candidate) => candidate.id === id)
    if (!operation) throw new Error(`e2e: the project has no operation ${id}`)
    const envelope = computeOperationToolpath(project, operation)
    if (!envelope) throw new Error(`e2e: ${id} did not generate`)
    return {
      moveCount: envelope.result.moves.length,
      errorCount: envelope.result.warnings.filter((warning) => warningSeverity(warning.code) === 'error').length,
      warnings: envelope.result.warnings.map((warning) => warning.code),
    }
  }, operationId)
}

test('CAM Plan on Bottom proposes its pocket and explains Top-covered through work (#1106)', async ({ app, ui }, testInfo) => {
  const { page } = app
  await seed(page)
  const seeded = await getProject(page) as unknown as Project
  seeded.tools = seeded.tools.map(tool => ({ ...tool, maxCutDepth: 3 }))
  await seedProject(page, JSON.stringify(seeded))
  await ui.face.switchTo(page, 'Bottom')
  await expect(ui.setupCam.planButton(page)).toBeEnabled()
  await ui.setupCam.planButton(page).click()
  const dialog = page.getByRole('dialog', { name: 'CAM Plan', exact: true })
  const pocketProposals = dialog.getByRole('button').filter({ hasText: 'Bottom pocket' })
  await expect(pocketProposals.first()).toBeVisible()
  const covered = dialog.locator('.cam-plan-field-note').filter({ hasText: 'Through hole' })
  await expect(covered).toContainText('Covered by the Top setup.')
  await expect(covered.locator('button, input, [tabindex]')).toHaveCount(0)
  await expect(covered).not.toHaveAttribute('role', 'button')
  await expect(dialog.getByRole('button').filter({ hasText: 'Through hole' })).toHaveCount(0)
  await expect(dialog.locator('.cam-plan-coverage')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('bottom-cam-plan.png') })
  const before = await getProject(page) as unknown as Project
  const create = dialog.getByRole('button', { name: /^Create \d+ operations$/ })
  await expect(create).toBeEnabled()
  await create.click()
  await expect(dialog).not.toBeVisible()
  await expect(ui.setupCam.section(page, 'bottom')).toContainText('Pocket')
  const after = await getProject(page) as unknown as Project
  const bottom = after.setups.find(setup => setup.id === after.activeSetupId)!
  expect(bottom.orientation.angleDeg).toBe(180)
  const added = after.operations.filter(operation => !before.operations.some(existing => existing.id === operation.id))
  expect(added.length).toBeGreaterThan(0)
  expect(added.every(operation => operation.setupId === bottom.id && bottom.operationIds.includes(operation.id))).toBe(true)
  expect(added.some(operation => operation.kind === 'pocket' && operation.target.source === 'features'
    && operation.target.featureIds.includes('bottom'))).toBe(true)
  expect(added.some(operation => operation.target.source === 'features' && operation.target.featureIds.includes('through'))).toBe(false)
  expect(after.operations.find(operation => operation.id === before.operations[0].id)).toEqual(before.operations[0])
})

/**
 * CAM Plan on Around (#1112 slice J, decision 3).
 *
 * The acceptance bolt — Polygon head + turned shank + Thread — is created
 * through the drawer's rotary group dialogs (Turn/Polygon and Thread), then
 * planned on Around. It asserts:
 * - the Plan button is enabled on Around and carries no "not available" reason;
 * - the dialog proposes two Rotary rough and two Rotary finish rows (one pair
 *   per model) plus one Engrave for the Thread, with the model names and the
 *   V-bit/ball-endmill choices;
 * - the Engrave's editable Carve depth is the pattern's 0.9 mm, not 1 mm;
 * - nothing is created before Create is pressed;
 * - applying creates exactly five Around operations;
 * - every one of the five generates motion with no blocking warning;
 * - one undo removes the five operations and keeps the three features.
 */
test('CAM Plan on Around plans the bolt: rotary rough/finish and a V-bit engraving (#1112 J)', async ({ app, ui }, testInfo) => {
  test.setTimeout(120_000)
  const { page } = app
  await seedAroundBar(page)
  await ui.face.switchTo(page, 'Around')
  const ids = await createAroundBolt(page, ui)

  const planButton = ui.setupCam.planButton(page)
  await expect(planButton).toBeEnabled()
  await expect(planButton).not.toHaveAttribute('title', /not available/i)
  await planButton.click()
  const dialog = page.getByRole('dialog', { name: 'CAM Plan', exact: true })
  await expect(dialog).toBeVisible()

  const rough = dialog.locator('.cam-plan-row').filter({ hasText: 'Rotary rough · Rough' })
  const finish = dialog.locator('.cam-plan-row').filter({ hasText: 'Rotary finish · Finish' })
  const engrave = dialog.locator('.cam-plan-row').filter({ hasText: 'Engrave · Rough' })
  await expect(rough).toHaveCount(2)
  await expect(finish).toHaveCount(2)
  await expect(engrave).toHaveCount(1)
  await expect(rough.filter({ hasText: 'Hex' })).toHaveCount(1)
  await expect(rough.filter({ hasText: 'Turn' })).toHaveCount(1)
  await expect(engrave).toContainText('Thread')
  await expect(engrave).toContainText('V-bit 3mm')
  await expect(rough.first()).toContainText('Ball 2mm')
  await expect(finish.first()).toContainText('Ball 2mm')

  // The plan is a proposal: nothing exists until it is applied.
  const before = await getProject(page) as unknown as Project
  expect(before.operations).toEqual([])

  await engrave.click()
  const carveDepth = dialog.locator('.cam-plan-field').filter({ hasText: 'Carve depth' }).locator('input')
  await expect(carveDepth).toHaveValue('0.9')
  await dialog.screenshot({ path: testInfo.outputPath('around-cam-plan.png') })

  const create = dialog.getByRole('button', { name: /^Create \d+ operations$/ })
  await expect(create).toBeEnabled()
  await expect(create).toHaveText('Create 5 operations')
  await create.click()
  await expect(dialog).not.toBeVisible()

  const after = await getProject(page) as unknown as Project
  expect(after.operations).toHaveLength(5)
  const around = after.setups.find((setup) => setup.kind === 'around')
  expect(around).toBeDefined()
  expect(after.operations.every((operation) => operation.setupId === around!.id)).toBe(true)
  expect(after.operations.filter((operation) => operation.kind === 'rotary_rough')).toHaveLength(2)
  expect(after.operations.filter((operation) => operation.kind === 'rotary_finish')).toHaveLength(2)
  expect(after.operations.find((operation) => operation.kind === 'follow_line')).toBeDefined()
  const engraveOperation = after.operations.find((operation) => operation.kind === 'follow_line')!
  expect(engraveOperation.carveDepth).toBeCloseTo(0.9, 9)
  expect(engraveOperation.target.source).toBe('features')
  if (engraveOperation.target.source === 'features') {
    expect(engraveOperation.target.featureIds).toEqual([ids.threadId])
  }
  expect(after.tools.find((tool) => tool.id === engraveOperation.toolRef)?.type).toBe('v_bit')

  // Generation: all five operations really produce motion, with no warning
  // that blocks them. The gear settling is the app's own queue; the compute
  // below is the same generator the preview and export run.
  await expect(ui.generation.gearStatus(page)).toHaveAttribute('aria-label', /up to date/, { timeout: 30_000 })
  for (const operation of after.operations) {
    const generated = await generatedOperation(page, operation.id)
    expect(generated.moveCount, `${operation.name} generated no motion`).toBeGreaterThan(0)
    expect(generated.errorCount, `${operation.name} blocked: ${generated.warnings.join(', ')}`).toBe(0)
  }

  // The whole plan is one history step: one undo removes the five operations
  // and leaves the three features the dialogs created.
  await page.keyboard.press(`${modKey}+z`)
  const undone = await getProject(page) as unknown as Project
  expect(undone.operations).toEqual([])
  expect(undone.features).toHaveLength(3)
})

for (const machine of ['grbl','shopbot']) {
  test(`Bottom Add, cross-face target and two downloaded ${machine} programs`, async ({ app, ui },testInfo) => {
    const { page } = app
    await seed(page,true,machine)
    writeFileSync(testInfo.outputPath('two-sides.camj'),JSON.stringify(await getProject(page),null,2))
    await ui.face.switchTo(page, 'Bottom')
    await expect(ui.setupCam.planButton(page)).toBeEnabled()
    await expect(ui.setupCam.planButton(page)).not.toHaveAttribute('title',/top face only/)
    // Select both targets before Add: a through feature is an ordinary
    // selectable row on Bottom now, so plain selection expresses the cross-face
    // target the checklist used to add (issue #1112 I).
    await rowByName(page,'Bottom pocket').click()
    await rowByName(page,'Through hole').click({ modifiers:['Shift'] })
    await ui.setupCam.add(page).click()
    await ui.setupCam.addMenu(page).getByText('Pocket',{ exact:true }).first().click()
    // Pass controls operate on the Bottom sketch selection.
    await ui.setupCam.addMenu(page).getByRole('button',{ name:'Rough',exact:true }).first().click()
    await expect(ui.setupCam.section(page,'bottom')).toContainText('Pocket')
    // A one-line card header shows the short chip; the toggle keeps the full
    // wording as its accessible name (issue #1102).
    await expect(ui.setupCam.section(page,'bottom')).toContainText('P02')
    await expect(ui.setupCam.section(page,'bottom').getByRole('button',{ name:/^Bottom operations 1 PROGRAM 02$/ })).toBeVisible()
    await expect(ui.setupCam.section(page,'bottom')).toHaveAttribute('data-active','true')
    const panel = await page.locator('.cam-panel').boundingBox()
    // Every toolbar control, the eye and gear in their own group included (#1102).
    for (const control of await page.locator('.cam-operations-toolbar button').all()) {
      const box = await control.boundingBox()
      expect(box!.x+box!.width).toBeLessThanOrEqual(panel!.x+panel!.width+1)
    }
    // The Cuts list names both targets, and the through one is marked
    // cross-face on the setup card (issue #1112 I).
    const cuts = ui.setupCam.properties(page).locator('[data-operation-cuts]')
    await expect(cuts).toContainText('Bottom pocket')
    await expect(cuts).toContainText('Through hole')
    // Each row's own name is visible, not squeezed out by its remove ×
    // (issue #1112 rt3-a, item 25).
    for (const id of ['bottom', 'through']) {
      const row = cuts.locator(`[data-cut-feature-id="${id}"]`)
      await expect(row.locator('.cam-cuts__name')).toBeVisible()
      await expect(row.locator('.cam-cuts__icon')).toBeVisible()
    }
    await expect(ui.setupCam.section(page,'bottom')).toContainText('⇄ CROSS-FACE')
    // Only the through target is cut from both setups, so only it gets a reach
    // card; the one-sided Bottom pocket gets none and no check is offered for it
    // (issue #1112 item 38).
    const reachSection = ui.setupCam.properties(page).locator('.cam-setup-reach')
    const reach = reachSection.locator('.cam-setup-reach__target')
    await expect(reach).toHaveCount(1)
    await expect(reach).toContainText('Through hole')
    await expect(reach).not.toContainText('Bottom pocket')
    // The explanation is the section's intro line, above the cards, not text
    // inside a card (issue #1112 item 38).
    await expect(reachSection.locator('.cam-setup-reach__intro')).toHaveText('This feature is cut from both sides. Check that the two passes meet in the middle.')
    await expect(reach).not.toContainText('This feature is cut from both sides.')
    await ui.setupCam.properties(page).getByRole('button',{ name:'Check the passes meet' }).click()
    await expect(ui.setupCam.properties(page)).toContainText('Generated reach in stock Z:')
    await expect(ui.setupCam.properties(page)).toContainText('Meets the other pass')
    await page.screenshot({ path:testInfo.outputPath('bottom-cam.png') })
    await page.evaluate(() => { Object.defineProperty(window,'showSaveFilePicker',{ value:undefined,configurable:true }) })
    await ui.operations.headerExportButton(page).click()
    await expect(ui.exportDialog.exportButton(page)).toBeEnabled()
    const downloads: string[] = []
    page.on('download',download => downloads.push(download.suggestedFilename()))
    await ui.exportDialog.exportButton(page).click()
    const ext = machine === 'shopbot' ? 'sbp' : 'nc'
    await expect.poll(() => downloads.sort()).toEqual([`Two_sides_01_top.${ext}`,`Two_sides_02_bottom.${ext}`])
    await ui.setupCam.section(page,'bottom').getByRole('button',{ name:'Export setup: Bottom',exact:true }).click()
    await expect(page.getByRole('checkbox',{ name:/Top pass/ })).not.toBeChecked()
    await expect(page.getByRole('checkbox',{ name:/Pocket Rough/ })).toBeChecked()
    await expect(ui.exportDialog.exportButton(page)).toBeEnabled()
    await ui.exportDialog.exportButton(page).click()
    await expect.poll(() => downloads.length).toBe(3)
    expect(downloads.at(-1)).toBe(`Two_sides_02_bottom_Pocket_Rough.${ext}`)

  })
}

/**
 * Three subtract targets named `A`, `B`, `C` and one pocket that cuts all three
 * — the smallest project that can show whether the Cuts *chips* pack onto one
 * line (issue #1112 rt6-b, item 40). One-letter names keep the line-fit
 * assertion about the chips, not about how much of a name the panel can afford.
 */
async function seedThreeShortCuts(page: Page): Promise<void> {
  await seedGcodeExportProject(page)
  const project = await getProject(page) as unknown as Project
  project.stock.profile = rectProfile(0,0,6,4)
  project.stock.thickness = 2
  project.origin = { ...project.origin,x:0,y:4,z:2 }
  const template = project.features[0]
  const definition = project.featureDefinitions[template.definitionId]
  const ids = ['a','b','c']
  project.featureDefinitions = Object.fromEntries(ids.map((id) => [
    id,
    { ...definition,id,operation:'subtract' as const,profile:rectProfile(0,0,1,1) },
  ]))
  project.features = ids.map((id,index) => ({
    ...template,
    id,
    name:id.toUpperCase(),
    definitionId:id,
    authoringFace:'top' as const,
    z_top:2,
    z_bottom:1,
    transform:{ a:1,b:0,c:0,d:1,e:0.5,f:0.5 + index * 1.2 },
  }))
  project.featureTree = []
  project.operations = [{
    ...project.operations[0],
    name:'Top pass',
    kind:'pocket',
    target:{ source:'features',featureIds:ids },
    stepdown:0.5,
  }]
  project.setups = [project.setups[0]]
  project.activeSetupId = project.setups[0].id
  await seedProject(page,JSON.stringify(project))
}

test('the Cuts list packs three short targets as chips on one line', async ({ app, ui }) => {
  const { page } = app
  await seedThreeShortCuts(page)
  await ui.operations.rowByName(page,'Top pass').click()
  const cuts = ui.setupCam.properties(page).locator('[data-operation-cuts]')
  await expect(cuts).toBeVisible()
  const chips = cuts.locator('.cam-cuts__chip')
  await expect(chips).toHaveCount(3)
  expect((await cuts.locator('.cam-cuts__name').allTextContents()).sort()).toEqual(['A','B','C'])

  const measured = await chips.evaluateAll((elements) => elements.map((element) => {
    const chip = element.getBoundingClientRect()
    const name = element.querySelector('.cam-cuts__name') as HTMLElement
    const remove = element.querySelector('.cam-cuts__remove')!.getBoundingClientRect()
    return {
      top: Math.round(chip.top),
      left: Math.round(chip.left),
      bottom: Math.round(chip.bottom),
      nameClipped: name.scrollWidth > name.clientWidth + 1,
      removeWidth: remove.width,
      removeHeight: remove.height,
    }
  }))
  // One line, left to right: three rows again would give three different tops.
  expect(new Set(measured.map((chip) => chip.top)).size, 'chips share one line').toBe(1)
  for (let index = 1; index < measured.length; index += 1) {
    expect(measured[index].left, 'chips run left to right').toBeGreaterThan(measured[index - 1].left)
  }
  for (const chip of measured) {
    // The chip keeps room for the name instead of squeezing it out, and each
    // chip stays one line tall: three chips where three rows used to be.
    expect(chip.nameClipped, 'the target name is not ellipsized').toBe(false)
    expect(chip.removeWidth, 'the × keeps the desktop hit target').toBeGreaterThanOrEqual(40)
    expect(chip.removeHeight, 'the × keeps the desktop hit target').toBeGreaterThanOrEqual(40)
  }
  expect(measured[0].bottom - measured[0].top, 'a chip is one line tall').toBeLessThan(40)
})

test('provisional Bottom Add reaches a through feature as a normal row', async ({ app, ui }) => {
  const { page } = app
  await seed(page,false)
  await ui.face.switchTo(page, 'Bottom')
  await expect(ui.setupCam.section(page,'bottom')).toContainText('No operations')
  // A through cut belongs to both flat faces: its row is selectable on Bottom,
  // never a ghost, and selecting it is how the cross-face target is expressed
  // now that the other-face checklist is gone (issue #1112 I).
  await rowByName(page,'Through hole').click()
  await expect(page.locator('.tree-row--feature.tree-row--selected')).toHaveAttribute('data-feature-id','through')
  await expect(page.locator('.tree-row--feature[data-ghost="true"].tree-row--selected')).toHaveCount(0)
  await ui.setupCam.add(page).click()
  await ui.setupCam.addMenu(page).getByRole('button',{ name:'Rough',exact:true }).first().click()
  await expect(ui.setupCam.section(page,'bottom')).toContainText('⇄ CROSS-FACE')
  const project = await getProject(page) as unknown as Project
  expect(project.operations.at(-1)?.target).toEqual({ source:'features',featureIds:['through'] })
  const bottom = project.setups.find(setup => setup.orientation.angleDeg === 180)!
  expect(project.operations.at(-1)?.setupId).toBe(bottom.id)
  expect(bottom.id).not.toBe('provisional-bottom')
})

test("a setup card's eye hides only that setup's toolpaths", async ({ app, ui }) => {
  const { page } = app
  await seed(page,false)
  // Two cards with toolpaths of their own: Bottom gets a setup and an
  // operation by adding one there (issue #1186).
  await ui.face.switchTo(page, 'Bottom')
  await rowByName(page,'Through hole').click()
  await ui.setupCam.add(page).click()
  await ui.setupCam.addMenu(page).getByRole('button',{ name:'Rough',exact:true }).first().click()
  await expect(ui.setupCam.section(page,'bottom')).toContainText('Pocket')
  await ui.face.switchTo(page, 'Top')

  // What each card's eye acts on, read from the store the canvas draws from.
  const drawn = async (): Promise<{ top: boolean[]; bottom: boolean[] }> => {
    const project = await getProject(page) as unknown as Project
    const side = (angleDeg: number) => {
      const setup = project.setups.find((entry) => entry.orientation.angleDeg === angleDeg)!
      return project.operations.filter((operation) => operation.setupId === setup.id).map((operation) => operation.showToolpath)
    }
    return { top: side(0), bottom: side(180) }
  }
  expect(await drawn()).toEqual({ top:[true],bottom:[true] })

  const topEye = () => ui.setupCam.section(page,'top')
  // Both cards say the same thing while both are drawn; the click is scoped to
  // the card it sits in.
  await expect(topEye().getByRole('button',{ name:"Hide this setup's toolpaths",exact:true })).toHaveCount(1)
  await topEye().getByRole('button',{ name:"Hide this setup's toolpaths",exact:true }).click()

  expect(await drawn()).toEqual({ top:[false],bottom:[true] })
  const show = topEye().getByRole('button',{ name:"Show this setup's toolpaths",exact:true })
  await expect(show).toHaveAttribute('aria-pressed','false')
  await expect(show.locator('use')).toHaveAttribute('href',/#eye-off$/)
  await expect(topEye().locator('.cam-setup-group__header .tree-action-btn--visibility')).toHaveClass(/tree-action-btn--muted/)
  // The change reaches the row itself: its own eye now offers to show it.
  await expect(topEye().getByRole('button',{ name:'Show toolpath for Top pass',exact:true })).toHaveCount(1)
  // The other card is untouched: it still offers to hide, because its own
  // toolpath is still drawn.
  await expect(ui.setupCam.section(page,'bottom').getByRole('button',{ name:"Hide this setup's toolpaths",exact:true })).toHaveCount(1)

  await show.click()
  expect(await drawn()).toEqual({ top:[true],bottom:[true] })
  await expect(topEye().getByRole('button',{ name:'Hide toolpath for Top pass',exact:true })).toHaveCount(1)
})

test('Move lists removed targets and setup deletion lists its operations', async ({ app, ui }) => {
  const { page } = app
  await seed(page,false)
  // Operations are selected on their own face (issue #1102), and Move lists
  // only real setups from there: give Bottom its setup first by adding an
  // operation to it, then pick Top pass on Top.
  await ui.face.switchTo(page, 'Bottom')
  await rowByName(page,'Through hole').click()
  await ui.setupCam.add(page).click()
  await ui.setupCam.addMenu(page).getByRole('button',{ name:'Rough',exact:true }).first().click()
  await expect(ui.setupCam.section(page,'bottom')).toContainText('Pocket')
  await ui.face.switchTo(page, 'Top')
  // From Top, the Bottom operation is a ghost row: listed, dimmed, and
  // selectable (the click turns the workspace over to its face, issue #1112
  // F3). The inactive setup's card starts collapsed.
  await ui.setupCam.section(page,'bottom').getByRole('button',{ name:/Bottom operations/ }).click()
  await expect(ui.setupCam.section(page,'bottom').locator('.tree-row--ghost')).toHaveCount(1)
  await ui.operations.rowByName(page,'Top pass').click()
  await ui.setupCam.properties(page).getByRole('button',{ name:'Move…',exact:true }).click()
  const move = ui.setupCam.dialog(page)
  await expect(move).toContainText('Targets removed by this move:')
  await expect(move).toContainText('Top blind')
  await move.getByRole('button',{ name:'Move operation',exact:true }).click()
  await expect(ui.setupCam.section(page,'bottom')).toContainText('Top pass')
  await ui.setupCam.section(page,'bottom').getByRole('button',{ name:'Setup properties: Bottom',exact:true }).click()
  const properties = ui.setupCam.dialog(page)
  await properties.getByLabel('Name',{ exact:true }).fill('Back machining')
  await properties.getByRole('combobox',{ name:'Flip about',exact:true }).selectOption('y')
  await properties.getByLabel('Operator notes').fill('Seat on fixture pins')
  await properties.getByRole('combobox',{ name:'Feature',exact:true }).selectOption('through')
  await properties.getByRole('button',{ name:'Add reference',exact:true }).click()
  await properties.getByRole('button',{ name:'Save setup' }).click()
  await ui.setupCam.section(page,'bottom').getByRole('button',{ name:'Setup properties: Back machining',exact:true }).click()
  await ui.setupCam.dialog(page).getByRole('button',{ name:'Delete setup…' }).click()
  await expect(ui.setupCam.dialog(page)).toContainText('Top pass')
  await ui.setupCam.dialog(page).getByRole('button',{ name:'Delete setup and operations' }).click()
  await expect(ui.operations.rowByName(page,'Top pass')).toHaveCount(0)
})

// Name and face, the flip with its registration, and the notes stay whole (#1523).
for (const { face, groups } of [
  { face: 'Top', groups: [['Name', 'Face up'], ['Operator notes']] },
  { face: 'Bottom', groups: [['Name', 'Face up'], ['Flip about', 'Registration', 'Add reference'], ['Operator notes']] },
  { face: 'Around', groups: [['Name'], ['Operator notes']] },
] as const) {
  test(`${face} setup properties keep related fields grouped (#1523)`, async ({ app, ui }) => {
    const { page } = app
    if (face === 'Around') await seedAroundBar(page)
    else await seed(page)
    await ui.face.switchTo(page, face)
    // A single setup is not grouped into cards: the toolbar opens it.
    await page.getByRole('button', { name: face === 'Top' ? 'Setup properties' : `Setup properties: ${face}`, exact: true }).click()
    const dialog = ui.setupCam.dialog(page)
    const panel = dialog.getByTestId('setup-properties')
    const shown = panel.locator('.properties-layout-group')
    await expect(shown).toHaveCount(groups.length)
    for (const [i, labels] of groups.entries()) {
      for (const label of labels) await expect(shown.nth(i).getByText(label, { exact: true })).toBeVisible()
    }
    // One column at every width; a draft and Save's state survive the resize.
    await dialog.getByLabel('Operator notes').fill('Seat on pins')
    for (const width of [1440, 620, 390]) {
      await page.setViewportSize({ width, height: 820 })
      expect((await readPropertyGroups(panel)).every(group => group.column === 'left' && group.whole)).toBe(true)
    }
    await expect(dialog.getByLabel('Operator notes')).toHaveValue('Seat on pins')
    await expect(dialog.getByRole('button', { name: 'Save setup' })).toBeEnabled()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    const project = await getProject(page) as unknown as Project
    expect(project.setups.every(setup => setup.notes !== 'Seat on pins')).toBe(true)
  })
}

test('Bottom Add targets an imported model as a normal selectable row', async ({ app, ui }) => {
  const { page } = app
  const imported = JSON.parse(readFileSync(new URL('../src/engine/test-fixtures/3d-imported-block-test3.camj',import.meta.url),'utf8')) as Project
  imported.operations = []
  await seedProject(page,JSON.stringify(imported))
  const loaded = await getProject(page) as unknown as Project
  const model = loaded.features.find((feature) => loaded.featureDefinitions[feature.definitionId].kind === 'stl')!
  await ui.face.switchTo(page, 'Bottom')
  // An imported model is not tied to a face: its row is selectable on Bottom,
  // never a ghost, and selection is the only target route now (issue #1112 I).
  await rowByName(page,model.name).click()
  await expect(page.locator('.tree-row--feature.tree-row--selected')).toHaveAttribute('data-feature-id',model.id)
  await expect(page.locator('.tree-row--feature[data-ghost="true"].tree-row--selected')).toHaveCount(0)
  await ui.setupCam.add(page).click()
  const row = ui.setupCam.addMenu(page).locator('.cam-operation-item').filter({ has:page.getByRole('button',{ name:'3D surface rough',exact:true }) })
  await row.getByRole('button',{ name:'Add',exact:true }).click()
  await expect(ui.setupCam.section(page,'bottom')).toContainText('⇄ CROSS-FACE')
  const after = await getProject(page) as unknown as Project
  expect(after.operations[0].kind).toBe('rough_surface')
  expect(after.operations[0].target).toEqual({ source:'features',featureIds:[model.id] })
  expect(after.operations[0].setupId).toBe(after.setups.find((setup) => setup.orientation.angleDeg === 180)!.id)
})

test.describe('landscape touch tablet', () => {
  test.use({ viewport:{ width:1024,height:768 },hasTouch:true })

test('layer controls and setup names fit a landscape tablet', async ({ app, ui }) => {
  const { page } = app
  await seed(page)
  await page.getByRole('button', { name: 'Open project panel' }).tap()
  await ui.tree.stockRow(page).tap()
  const controls = page.locator('.stock-layers:visible')
  await controls.getByRole('button', { name: 'Split into layers' }).tap()
  await controls.getByLabel('Layer 2').fill('Upper')
  expect(await controls.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await controls.getByRole('button', { name: 'Apply' }).tap()
  await expect(controls.getByRole('button', { name: /Upper/ })).toHaveAttribute('aria-pressed', 'true')
  const tabs = page.locator('.tree-row--tabs:visible .tree-label')
  await expect(tabs).toHaveText('Tabs · Upper')
  expect(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await controls.getByRole('button', { name: 'Edit layers' }).tap()
  await controls.getByRole('button', { name: 'Merge with next' }).tap()
  await expect(controls.locator('.layer-preview')).toContainText('Top pass')
  expect(await controls.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await controls.getByRole('button', { name: 'Cancel' }).tap()
  await page.locator('.tree-row--origin:visible').tap()
  const zero = page.locator('.layer-zero:visible')
  await zero.getByRole('button').tap()
  await zero.getByRole('option', { name: 'Table', exact: true }).tap()
  await expect(page.getByText('Upper · Z0 = 0 inch', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Close project panel' }).tap()
  await page.getByRole('button', { name: 'Open operations panel' }).tap()
  const card = page.locator('.cam-setup-group:visible')
  await expect(card).toHaveCount(1)
  await expect(card).toContainText('Upper · Top')
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
})

test('setup properties fit a landscape tablet and keyboard cancel restores focus', async ({ app, ui },testInfo) => {
  const { page } = app
  await page.setViewportSize({ width:1024,height:768 })
  await seed(page,false)
  await ui.face.switchTo(page, 'Bottom')
  await page.getByRole('button',{ name:'Open operations panel',exact:true }).tap()
  const trigger = ui.setupCam.section(page,'bottom').getByRole('button',{ name:'Setup properties: Bottom',exact:true })
  await trigger.click()
  const dialog = ui.setupCam.dialog(page)
  await expect(dialog).toContainText('No registration references')
  const box = await dialog.boundingBox()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.y+box!.height).toBeLessThanOrEqual(768)
  // Face up is one read-only chip, and Delete setup… shares the footer row
  // with Save (issue #1102).
  await expect(dialog.locator('.face-chip--bottom')).toHaveText('Bottom')
  await expect(dialog.getByRole('button',{ name:'Top',exact:true })).toHaveCount(0)
  const saveBox = await dialog.getByRole('button',{ name:'Save setup' }).boundingBox()
  expect(saveBox!.height).toBeGreaterThanOrEqual(44)
  const deleteBox = await dialog.getByRole('button',{ name:'Delete setup…' }).boundingBox()
  expect(Math.abs(deleteBox!.y-saveBox!.y)).toBeLessThanOrEqual(1)
  expect(deleteBox!.x).toBeLessThan(saveBox!.x)
  await page.screenshot({ path:testInfo.outputPath('tablet-dialog.png') })
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  const project = await getProject(page) as unknown as Project
  expect(project.setups).toHaveLength(1)
})

})

for (const bottom of [0, 0.125]) {
  test('Auto place tabs preserves the full model layout at Z ' + bottom, async ({ app, ui }) => {
    const { page } = app
    const source = JSON.parse(readFileSync(new URL('../src/engine/test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')) as Project
    source.features[0].z_bottom = bottom
    source.operations = source.operations.slice(0, 1)
    await seedProject(page, JSON.stringify(source))
    const row = ui.operations.rowByName(page, source.operations[0].name)
    await row.click()
    const properties = ui.setupCam.properties(page)
    const auto = properties.getByRole('button', { name: 'Auto place tabs', exact: true })
    await auto.click()
    const placed = (await getProject(page) as unknown as Project).tabs
    expect(placed).toHaveLength(4)
    expect(placed.every(t => t.z_bottom === bottom)).toBe(true)
    if (!await auto.isVisible()) await row.click()
    await auto.click()
    await expect(properties.getByRole('status').filter({ hasText: 'No tabs were added.' })).toBeVisible()
    expect((await getProject(page)).tabs).toEqual(placed)
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(async () => (await getProject(page) as unknown as Project).tabs.length).toBe(0)
  })
}

for (const datum of ['surface', 'table'] as const) {
  test('layer playback and export use the same ' + datum + ' zero', async ({ app, ui }, testInfo) => {
    const { page } = app
    const source = JSON.parse(readFileSync(new URL('../src/engine/test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')) as Project
    await seedGcodeExportProject(page, { machineId: 'grbl' })
    const { meta } = await getProject(page) as unknown as Project
    source.meta.machineDefinitions = meta.machineDefinitions
    source.meta.selectedMachineId = meta.selectedMachineId
    source.operations = source.operations.slice(0, 1)
    await seedProject(page, JSON.stringify(source))
    await page.evaluate(async () => {
      const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
      useProjectStore.getState().editBands({ action: 'split', splits: [0.25] })
    })
    await page.locator('.tree-row--origin').click()
    const field = page.locator('.properties-field').filter({ hasText: 'Z0 for all layers' })
    await expect(field).toContainText('Facing surface')
    await expect(page.getByText('Layer 2 · Z0 = 0.5 inch', { exact: true })).toBeVisible()
    expect(await field.locator('.ui-select__label').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('origin-properties.png') })
    if (datum === 'table') {
      const chooseTable = async () => {
        await field.getByRole('button').click()
        await field.getByRole('option', { name: 'Table', exact: true }).click()
      }
      await chooseTable()
      await expect(page.getByText('Layer 2 · Z0 = 0 inch', { exact: true })).toBeVisible()
      await page.keyboard.press(modKey + '+z')
      await expect(field).toContainText('Facing surface')
      await chooseTable()
    }
    await ui.tree.stockRow(page).click()
    const layers = page.locator('.stock-layers:visible')
    await layers.getByRole('button', { name: /Layer 1/ }).click()
    await page.locator('.tree-row--origin').click()
    await expect(page.getByText(datum === 'table' ? 'Layer 1 · Z0 = 0 inch' : 'Layer 1 · Z0 = 0.25 inch', { exact: true })).toBeVisible()
    await ui.tree.stockRow(page).click()
    await layers.getByRole('button', { name: /Layer 2/ }).click()
    await layers.getByRole('button', { name: 'Edit layers' }).click()
    await expect(layers.locator('.ui-select__trigger')).toHaveText(datum === 'table' ? 'Table' : 'Facing surface')
    await layers.getByRole('button', { name: 'Cancel' }).click()
    await ui.operations.rowByName(page, source.operations[0].name).click()
    await ui.viewMenu.tabSimulation(page).click()
    await expect(ui.simSetup.playTool(page)).toBeEnabled({ timeout: 30_000 })
    await ui.simSetup.playTool(page).click()
    // Upper blank is 0.5 in thick, with 0.2 in clearance. Assembly Z is 0.95.
    const z = page.locator('.simulation-playback-bar__coord-value').nth(2)
    await expect(z).toHaveText(datum === 'surface' ? '0.200' : '0.700')
    await page.screenshot({ path: testInfo.outputPath('simulation-origin.png') })
    await ui.operations.headerExportButton(page).click()
    await expect(ui.exportDialog.root(page)).toContainText(datum === 'surface'
      ? 'Z0 is on the face of the blank being machined.' : 'Z0 is on the table under the blank.')
    const preview = ui.exportPreview.body(page)
    await expect(preview).toContainText(datum === 'surface' ? /local Z0 = 0\.5 / : /local Z0 = 0 /)
    const firstRapidZ = (await preview.innerText()).match(/^G0+\s+[^\n]*?Z(-?[\d.]+)/m)
    expect(Number(firstRapidZ?.[1])).toBe(Number(await z.innerText()))
    expect((await getProject(page) as unknown as Project).origin.z).toBe(0.75)
  })
}

test('Auto place tabs follows the selected layer and shares its tabs across faces', async ({ app, ui }) => {
  const { page } = app
  const source = JSON.parse(readFileSync(new URL('../src/engine/test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')) as Project
  source.operations = source.operations.slice(0, 1)
  await seedProject(page, JSON.stringify(source))
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().editBands({ action: 'split', splits: [0.375] })
    const state = useProjectStore.getState()
    state.setActiveSetup(state.project.setups[1].id)
    // A stale command for the upper layer must never create tabs in the lower blank.
    useProjectStore.getState().autoPlaceTabsForOperation(state.project.operations[0].id)
  })
  const lower = await getProject(page) as unknown as Project
  expect(lower.activeSetupId).toBe(lower.setups[1].id)
  expect(lower.tabs).toHaveLength(0)
  const upper = page.locator('.cam-setup-group:visible').filter({ hasText: 'Layer 2 · Top' })
  await upper.locator('button[aria-expanded="false"]').first().click()
  await ui.operations.rowByName(page, source.operations[0].name).click()
  await expect(upper).toHaveAttribute('data-active', 'true')
  await ui.setupCam.properties(page).getByRole('button', { name: 'Auto place tabs', exact: true }).click()
  const placed = await getProject(page) as unknown as Project
  expect(placed.bands!.layerTabs[1]).toHaveLength(4)
  expect(placed.bands!.layerTabs[0]).toHaveLength(0)
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const state = useProjectStore.getState()
    state.setActiveSetup(state.project.setups[3].id)
  })
  const reverse = await getProject(page) as unknown as Project
  expect(reverse.activeSetupId).toBe(reverse.setups[3].id)
  expect(reverse.tabs).toEqual(placed.tabs)
})

test('Verify reports a disconnected layer tab independently of placement', async ({ app, ui }) => {
  const { page } = app
  const source = JSON.parse(readFileSync(new URL('../src/engine/test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')) as Project
  source.operations = source.operations.slice(0, 1)
  await seedProject(page, JSON.stringify(source))
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().editBands({ action: 'split', splits: [0.375] })
  })
  const split = await getProject(page) as unknown as Project
  split.tabs = [{ name: 'Missed outline', id: 'miss', x: 0.1, y: 0.1, w: 0.1, h: 0.1, z_bottom: 0.375, z_top: 0.45, visible: true }]
  split.bands!.layerTabs[1] = split.tabs
  await seedProject(page, JSON.stringify(split))
  await ui.operations.rowByName(page, source.operations[0].name).click()
  await ui.viewMenu.tabSimulation(page).click()
  await ui.verify.modeButton(page).click()
  await ui.verify.run(page).click()
  await expect(ui.verify.results(page)).toContainText('Missed outline has no remaining connection', { timeout: 60_000 })
})

test('layer cards activate, expand, reorder and move work independently', async ({ app, ui }) => {
  const { page } = app
  const source = JSON.parse(readFileSync(new URL('../src/engine/test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')) as Project
  source.operations = []
  await seedProject(page, JSON.stringify(source))
  const project = async () => await getProject(page) as unknown as Project
  const loaded = await project()
  const model = loaded.features.find(f => loaded.featureDefinitions[f.definitionId].kind === 'stl')!
  await ui.tree.stockRow(page).click()
  const controls = page.locator('.stock-layers:visible')
  await controls.getByRole('button', { name: 'Split into layers' }).click()
  await controls.getByLabel('Layer 1').fill('Lower')
  await controls.getByLabel('Layer 2').fill('Upper')
  await controls.getByRole('button', { name: 'Apply' }).click()
  const add = async (label: string) => {
    await rowByName(page, model.name).click()
    await page.getByRole('button', { name: 'Add to ' + label, exact: true }).click()
    const row = ui.setupCam.addMenu(page).locator('.cam-operation-item').filter({
      has: page.getByRole('button', { name: '3D surface rough', exact: true }),
    })
    await row.getByRole('button', { name: 'Add', exact: true }).click()
  }
  const tabs = page.locator('.tree-row--tabs:visible .tree-label')
  await expect(tabs).toHaveText('Tabs · Upper')
  await add('Upper · Top')
  const properties = ui.setupCam.properties(page)
  const auto = properties.getByRole('button', { name: 'Auto place tabs', exact: true })
  await expect(auto).toBeVisible()
  expect((await project()).tabs).toHaveLength(0)
  await auto.click()
  const tabbed = await project()
  expect(tabbed.bands?.layerTabs[1]).toHaveLength(4)
  expect(tabbed.bands?.layerTabs[0]).toHaveLength(0)
  expect(tabbed.tabs.every(t => t.z_bottom === tabbed.bands?.splits[0])).toBe(true)
  await ui.tree.stockRow(page).click()
  await controls.getByRole('button', { name: /Lower/ }).click()
  await expect(tabs).toHaveText('Tabs · Lower')
  expect((await project()).tabs).toHaveLength(0)
  await add('Lower · Top')
  const cards = page.locator('.cam-setup-group:visible')
  await expect(cards).toHaveCount(2)
  const upper = cards.filter({ hasText: 'Upper · Top' })
  const activate = upper.getByRole('button', { name: 'Activate P01 · Upper · Top', exact: true })
  await expect(activate).toHaveAttribute('aria-pressed', 'false')
  await upper.getByRole('button', { name: 'Expand P01 · Upper · Top', exact: true }).click()
  await expect(upper.getByRole('button', { name: 'Collapse P01 · Upper · Top', exact: true })).toHaveAttribute('aria-expanded', 'true')
  await expect(upper).toHaveAttribute('data-active', 'false')
  await activate.click()
  await expect(activate).toHaveAttribute('aria-pressed', 'true')
  await expect(upper).toHaveAttribute('data-active', 'true')
  await expect(tabs).toHaveText('Tabs · Upper')
  expect((await project()).tabs).toEqual(tabbed.tabs)
  await upper.getByRole('button', { name: 'Setup properties: Upper · Top' }).click()
  // A layer keeps its order and frame together, then registration, then notes (#1523).
  const groups = ui.setupCam.dialog(page).locator('.properties-layout-group')
  await expect(groups).toHaveCount(3)
  await expect(groups.nth(0).getByText('Face up', { exact: true })).toBeVisible()
  await expect(groups.nth(1).getByText('Registration', { exact: true })).toBeVisible()
  await ui.setupCam.dialog(page).getByRole('button', { name: 'Move later' }).click()
  await expect(cards.first()).toContainText('Lower · Top')
  await expect(upper).toContainText('P02')
  const state = await project()
  const first = state.operations[0]
  await upper.locator('.tree-row').first().click()
  await ui.setupCam.properties(page).getByRole('button', { name: 'Move…', exact: true }).click()
  const move = ui.setupCam.dialog(page)
  await move.getByRole('combobox').selectOption({ label: 'Lower · Top' })
  await move.getByRole('button', { name: 'Move operation', exact: true }).click()
  await expect(cards).toHaveCount(1)
  const after = await project()
  expect(after.operations.find(o => o.id === first.id)?.setupId).toBe(state.operations[1].setupId)
})

test('Stock thickness explains the highest split and accepts a corrected value', async ({ app, ui }) => {
  const { page } = app
  await seed(page)
  await ui.tree.stockRow(page).click()
  const layers = page.locator('.stock-layers:visible')
  await layers.getByRole('button', { name: 'Split into layers' }).click()
  await layers.getByRole('button', { name: 'Split', exact: true }).last().click()
  await layers.getByRole('button', { name: 'Apply' }).click()
  const thickness = page.getByRole('textbox', { name: 'Thickness', exact: true })
  const message = page.getByRole('alert').filter({ hasText: 'highest split' })
  for (const value of ['1.5', '1.25']) {
    await thickness.fill(value)
    await thickness.press('Enter')
    await expect(message).toContainText('1.5 inch')
    await expect(thickness).toHaveValue('2')
    expect((await getProject(page) as unknown as Project).stock.thickness).toBe(2)
  }
  await thickness.fill('1.75')
  await thickness.press('Enter')
  await expect(message).toHaveCount(0)
  const saved = await getProject(page) as unknown as Project
  expect(saved.stock.thickness).toBe(1.75)
  expect(saved.bands?.splits).toEqual([1, 1.5])
})

test('Split identifies same-face setups without combining them', async ({ app, ui }) => {
  const { page } = app
  await seed(page)
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().createSetup({ name: 'Second jig', orientation: { axis: 'x', angleDeg: 0 } })
  })
  await ui.tree.stockRow(page).click()
  const layers = page.locator('.stock-layers:visible')
  await layers.getByRole('button', { name: 'Split into layers' }).click()
  await expect(layers.getByRole('alert')).toContainText('Only one Top setup')
  await expect(layers.getByRole('alert')).toContainText('Top, Second jig')
  await expect(layers.getByRole('button', { name: 'Apply' })).toBeDisabled()
  await layers.getByRole('button', { name: 'Cancel' }).click()
  const saved = await getProject(page) as unknown as Project
  expect(saved.setups.map(s => s.name)).toEqual(['Top', 'Second jig'])
  expect(saved.bands).toBeUndefined()
})

test('Merge preview names the conflicting tabs and face settings before Apply', async ({ app, ui }) => {
  const { page } = app
  await seed(page)
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().editBands({ action: 'split', splits: [1] })
  })
  const split = await getProject(page) as unknown as Project
  const tab = { x: 1, y: 1, w: 0.25, h: 0.25, z_bottom: 0.95, z_top: 1.1, visible: true }
  split.bands!.layerTabs = [[{ ...tab, id: 'lower', name: 'Heel' }], [{ ...tab, z_bottom: 1, id: 'upper', name: 'Head' }]]
  split.tabs = split.bands!.layerTabs[1]
  for (const s of split.setups.filter(s => s.orientation.angleDeg === 180)) {
    s.registration = [{ id: 'pin', kind: 'dowel', target: s.band === 0 ? { type: 'feature', featureId: 'through' }
      : { type: 'point', point: { x: 2, y: 3 } } }]
    s.notes = s.band === 0 ? 'Locate left' : 'Locate right'
  }
  const controls = page.locator('.stock-layers:visible')
  const button = (name: string) => controls.getByRole('button', { name, exact: true })
  const snapshot = () => page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    return useProjectStore.getState().project
  })
  for (const conflict of ['tabs', 'registration']) {
    if (conflict === 'registration') split.bands!.layerTabs[0][0].z_top = 1
    await seedProject(page, JSON.stringify(split))
    const before = await snapshot()
    await ui.tree.stockRow(page).click()
    await button('Edit layers').click()
    await controls.getByLabel('Layer 2').fill('layer 1')
    await expect(controls.getByRole('alert')).toContainText('unique')
    await controls.getByLabel('Layer 2').fill('Layer 2')
    await button('Return to one blank').click()
    const preview = controls.locator('.layer-preview')
    for (const label of ['Top pass', 'Heel', 'Head', 'Dowel Through hole', 'Dowel (2, 3)', 'Locate left', 'Locate right', 'Z0 · Facing surface 1 → 2']) {
      await expect(preview).toContainText(label)
    }
    await expect(button('Apply')).toBeDisabled()
    await expect(controls.getByRole('checkbox')).toBeDisabled()
    const reason = controls.getByRole('alert')
    await expect(reason).toContainText(conflict === 'tabs' ? 'Layer 1 · Heel' : 'Layer 1 · Bottom')
    await expect(reason).toContainText(conflict === 'tabs' ? 'Layer 2 · Head' : 'Layer 2 · Bottom')
    await expect(reason).toContainText(conflict === 'tabs' ? 'move or remove' : 'Operator notes, Registration')
    await button('Cancel').click()
    expect(await snapshot()).toEqual(before)
  }
})

test('Stock layers share draft splits, named setups and a reversible table view', async ({ app, ui }) => {
  // Keep the 3D viewport live across split, flip, merge and undo. On CI the
  // full sequence can reach the default timeout at the final undo (#1406).
  test.setTimeout(120_000)
  const { page } = app
  await seed(page)
  await ui.tree.stockRow(page).click()
  const controls = page.locator('.stock-layers:visible')
  const button = (name: string) => controls.getByRole('button', { name, exact: true })
  await button('Split into layers').click()
  const split = controls.getByLabel('Split Z 1')
  await split.fill('0.75')
  await split.press('Enter')
  await controls.getByLabel('Layer 2').fill('Upper')
  await ui.viewMenu.tab3d(page).click()
  const handle = page.locator('.band-handles button:visible').first()
  await expect(handle).toBeInViewport()
  await handle.hover()
  const box = (await handle.boundingBox())!
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 5, { steps: 4 })
  await page.mouse.up()
  await expect(split).not.toHaveValue('0.75')
  await button('Cancel').click()
  const project = async () => await getProject(page) as unknown as Project
  expect((await project()).bands).toBeUndefined()
  await button('Split into layers').click()
  await controls.getByLabel('Layer 2').fill('Upper')
  await button('Apply').click()
  await expect(page.locator('.cam-setup-group:visible')).toHaveCount(1)
  await expect(page.locator('.cam-setup-group:visible')).toContainText('Upper · Top')
  await expect(page.getByRole('checkbox', { name: 'Isolate Upper' })).toBeVisible()
  await page.getByRole('checkbox', { name: 'Isolate Upper' }).check()
  await ui.face.switchTo(page, 'Bottom')
  const flipped = await project()
  const tabs = page.locator('.tree-row--tabs:visible .tree-label')
  await expect(tabs).toHaveText('Tabs · Upper')
  expect(flipped.setups.find(s => s.id === flipped.activeSetupId)?.band).toBe(1)
  await ui.tree.stockRow(page).click()
  await controls.getByRole('button', { name: /Layer 1/ }).click()
  await expect(page.getByRole('checkbox', { name: 'Isolate Layer 1' })).toBeChecked()
  await expect(tabs).toHaveText('Tabs · Layer 1')
  expect(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await button('Edit layers').click()
  await button('Return to one blank').click()
  await expect(button('Apply')).toBeDisabled()
  await controls.getByRole('checkbox').check()
  await button('Apply').click()
  expect((await project()).bands).toBeUndefined()
  await expect(tabs).toHaveText('Tabs')
  expect((await project()).operations[0].enabled).toBe(false)
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
  const restored = await project()
  const active = restored.setups.find(s => s.id === restored.activeSetupId)!
  expect(restored.bands?.layers[1].name).toBe('Upper')
  await expect(tabs).toHaveText('Tabs · ' + restored.bands!.layers[active.band!].name)
  expect(restored.operations[0].enabled).toBe(true)
})
