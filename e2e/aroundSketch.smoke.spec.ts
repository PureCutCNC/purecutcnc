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
 * The Sketch view on the Around face (issue #395 slice D2): with a round bar
 * and a rotary machine, the workspace on Around frames the bar's surface
 * unrolled flat — one circumference across, never mirrored — a feature drawn
 * there is stamped `'around'` with sheet coordinates, and a flat face and the
 * sheet never hit each other's features.
 *
 * The face is set through `switchWorkspaceFace('around')` because the face
 * switch control is another worker's slice; the module is reached the way the
 * other canvas specs reach the store, by importing it in the page.
 */

import { readFileSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import {
  cancelPendingAdd,
  getHoveredFeatureId,
  getPendingMove,
  getProject,
  openRowContextMenu,
  placePendingAddAt,
  seedProject,
  selectFeatures,
  setPendingAddAnchor,
  startAddRectPlacement,
} from './helpers'
import { getProfileBounds, defaultTool, newProject, roundStock } from '../src/types/project'
import type { Project, RoundStock, SketchProfile } from '../src/types/project'
import { squareStock } from '../src/types/barStock'

/** The bundled GRBL controller with a fourth axis bolted on. */
const ROTARY_MACHINE = {
  ...(JSON.parse(readFileSync(new URL('../src/engine/gcode/definitions/grbl.json', import.meta.url), 'utf8')) as Record<string, unknown>),
  rotary: { about: 'x', drive: 'own' },
}

/** The same controller, with the rotary axis along Y, for a bar along Y. */
const ROTARY_MACHINE_Y = {
  ...ROTARY_MACHINE,
  rotary: { about: 'y', drive: 'own' },
}

interface SavedFeature {
  id: string
  authoringFace?: 'top' | 'bottom' | 'around'
  z_top: number
  z_bottom: number
}

interface SheetInfo {
  axis: 'x' | 'y'
  zero: number
  sheetStart: number
  circumference: number
  rect: { minX: number; minY: number; maxX: number; maxY: number }
}

interface RoundBar {
  diameter: number
  /** The zero line: the bar's centreline across (issue #1026). */
  zero: number
  /** The sheet's first edge: `zero − π·diameter` (issue #1026). */
  sheetStart: number
}

/** Seed the default project as a round bar with a rotary machine. */
async function prepareRoundBarWithRotary(page: Page): Promise<RoundBar> {
  const project = await getProject(page)
  const stock = project.stock as { profile: SketchProfile; thickness: number }
  const meta = project.meta as Record<string, unknown>
  const bounds = getProfileBounds(stock.profile)
  const diameter = stock.thickness
  const length = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY)
  const bar = roundStock(diameter, length, 'x', { x: bounds.minX, y: bounds.minY })

  await seedProject(page, JSON.stringify({
    ...project,
    stock: bar,
    meta: { ...meta, projectType: 'rotary', machineDefinitions: [ROTARY_MACHINE], selectedMachineId: 'grbl' },
  }))
  const barBounds = getProfileBounds(bar.profile)
  const zero = barBounds.minY + diameter / 2
  return { diameter, zero, sheetStart: zero - (Math.PI * diameter) / 2 }
}

/** Put the workspace on Around, the way the face switch control will. */
async function switchToAround(page: Page): Promise<void> {
  const switched = await page.evaluate(async () => {
    const url = '/src/store/workspaceFace.ts'
    const { switchWorkspaceFace } = await window.__pcImport(url) as typeof import('../src/store/workspaceFace')
    return switchWorkspaceFace('around')
  })
  expect(switched, 'the workspace switches to Around on a round bar with a rotary machine').toBe(true)
}

async function switchToTop(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const url = '/src/store/workspaceFace.ts'
    const { switchWorkspaceFace } = await window.__pcImport(url) as typeof import('../src/store/workspaceFace')
    switchWorkspaceFace('top')
  })
}

async function switchToBottom(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const url = '/src/store/workspaceFace.ts'
    const { switchWorkspaceFace } = await window.__pcImport(url) as typeof import('../src/store/workspaceFace')
    switchWorkspaceFace('bottom')
  })
}

/** The sheet the page's own canvas code computes for the live project. */
async function sheetInfo(page: Page): Promise<SheetInfo | null> {
  return page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { aroundSheet } = await window.__pcImport('/src/components/canvas/aroundSheet.ts') as typeof import('../src/components/canvas/aroundSheet')
    const sheet = aroundSheet(useProjectStore.getState().project)
    return sheet ? { axis: sheet.axis, zero: sheet.zero, sheetStart: sheet.sheetStart, circumference: sheet.circumference, rect: sheet.rect } : null
  })
}

/**
 * The world rectangle the canvas is actually showing, from the live pan/zoom
 * the canvas published (issue #395 review). A fit recomputed in the test would
 * hide a broken Zoom to model.
 */
async function visibleWorldBounds(page: Page): Promise<{ minX: number; maxX: number; minY: number; maxY: number }> {
  return page.locator('canvas.sketch-canvas').evaluate(async (canvas) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const viewUrl = '/src/components/canvas/viewTransform.ts'
    const { canvasToWorld, computeSketchViewTransform } = await window.__pcImport(viewUrl) as typeof import('../src/components/canvas/viewTransform')
    const element = canvas as HTMLCanvasElement
    // Let React commit the view change and the effect publish it.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const viewState = {
      zoom: Number(element.dataset.viewZoom),
      panX: Number(element.dataset.viewPanX),
      panY: Number(element.dataset.viewPanY),
    }
    if (!Number.isFinite(viewState.zoom) || !Number.isFinite(viewState.panX) || !Number.isFinite(viewState.panY)) {
      throw new Error('e2e: the canvas published no live view state')
    }
    const project = useProjectStore.getState().project
    const vt = computeSketchViewTransform(project, element.width, element.height, viewState)
    const a = canvasToWorld(0, 0, vt)
    const b = canvasToWorld(element.width, element.height, vt)
    return { minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x), minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y) }
  })
}

/** The page coordinates of a world (stock/sheet) point, through the view the app draws. */
async function worldPoint(page: Page, point: { x: number; y: number }): Promise<{ x: number; y: number }> {
  return page.locator('canvas.sketch-canvas').evaluate(async (canvas, world) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const viewUrl = '/src/components/canvas/viewTransform.ts'
    const { computeFitViewState, computeSketchViewTransform, worldToCanvas } = await window.__pcImport(viewUrl) as typeof import('../src/components/canvas/viewTransform')
    const element = canvas as HTMLCanvasElement
    const project = useProjectStore.getState().project
    const vt = computeSketchViewTransform(project, element.width, element.height, computeFitViewState(project, element.width, element.height))
    const canvasPoint = worldToCanvas(world, vt)
    const rect = element.getBoundingClientRect()
    return {
      x: rect.left + canvasPoint.cx * (rect.width / element.width),
      y: rect.top + canvasPoint.cy * (rect.height / element.height),
    }
  }, point)
}

/** A page click at a world (stock/sheet) point, through the view the app draws. */
async function clickWorld(page: Page, point: { x: number; y: number }): Promise<void> {
  const at = await worldPoint(page, point)
  await page.mouse.click(at.x, at.y)
}

async function selectedFeatureIds(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    return useProjectStore.getState().selection.selectedFeatureIds
  })
}

/** Draw a rectangle through the store, in stock/sheet coordinates, as the canvas does. */
async function drawRect(page: Page, x1: number, y1: number, x2: number, y2: number): Promise<void> {
  await startAddRectPlacement(page)
  await setPendingAddAnchor(page, x1, y1)
  await placePendingAddAt(page, x2, y2)
  await cancelPendingAdd(page)
}

async function features(page: Page): Promise<SavedFeature[]> {
  return (await getProject(page)).features as unknown as SavedFeature[]
}

async function zoomToModel(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Zoom to model', exact: true }).click()
}

test('the Around canvas frames the unrolled sheet, one circumference across', async ({ app }) => {
  const { page } = app
  const bar = await prepareRoundBarWithRotary(page)
  await switchToAround(page)
  await zoomToModel(page)

  const sheet = await sheetInfo(page)
  expect(sheet, 'the workspace is on the unrolled sheet').not.toBeNull()
  expect(sheet!.axis).toBe('x')
  expect(sheet!.circumference).toBeCloseTo(Math.PI * bar.diameter, 6)
  // The zero line is the bar's centreline and runs through the middle of the
  // sheet; the sheet's own first edge is half a circumference below it
  // (issue #1026).
  expect(sheet!.zero).toBeCloseTo(bar.zero, 6)
  expect(sheet!.sheetStart).toBeCloseTo(bar.sheetStart, 6)
  expect(sheet!.rect.minY + sheet!.circumference / 2).toBeCloseTo(sheet!.zero, 6)

  // Fit-to-view shows the whole sheet. A bar-rectangle fit would have stopped
  // at the diameter and left the far edge of the sheet off the canvas.
  const visible = await visibleWorldBounds(page)
  expect(visible.minY).toBeLessThanOrEqual(sheet!.rect.minY + 1e-6)
  expect(visible.maxY).toBeGreaterThanOrEqual(sheet!.rect.maxY - 1e-6)
  expect(visible.maxX - visible.minX).toBeGreaterThanOrEqual(sheet!.rect.maxX - sheet!.rect.minX - 1e-6)
})

test('drawing on Around stamps the sheet, and the flat faces are not hit there', async ({ app }) => {
  const { page } = app
  await prepareRoundBarWithRotary(page)

  // A flat feature first, so the cross-face case exists.
  await drawRect(page, 1, 1, 3, 2)
  const [topFeature] = await features(page)
  expect(topFeature.authoringFace).toBe('top')

  await switchToAround(page)
  await zoomToModel(page)

  // Where the Top feature is drawn on the bar, the sheet picks nothing: it is
  // not hovered and not selected there.
  await clickWorld(page, { x: 2, y: 1.5 })
  expect(await selectedFeatureIds(page)).not.toContain(topFeature.id)
  expect(await getHoveredFeatureId(page)).toBeNull()

  // A rectangle drawn on the sheet is stamped around and keeps sheet coordinates.
  await drawRect(page, 1, 0.2, 3, 0.8)
  const around = (await features(page)).find((feature) => feature.id !== topFeature.id)
  expect(around?.authoringFace).toBe('around')
  expect(around!.z_top).toBeGreaterThan(around!.z_bottom)

  // It is hit on the sheet...
  await selectFeatures(page, [])
  await clickWorld(page, { x: 2, y: 0.5 })
  expect(await selectedFeatureIds(page)).toEqual([around!.id])

  // ...and not once the workspace is back on Top.
  await selectFeatures(page, [])
  await switchToTop(page)
  await zoomToModel(page)
  await clickWorld(page, { x: 2, y: 0.5 })
  expect(await selectedFeatureIds(page)).not.toContain(around!.id)
})

// ── C1: Thread and Flutes on Around (issue #1016) ────────────────────
//
// The dialogs and the entries that open them. The store action itself is the
// core slice's contract; these tests drive the real buttons, read the created
// ordinary geometry back, and check that the generated Engrave and the 3D /
// Simulation surfaces agree that something was cut.

type Ui = typeof import('./selectors')

interface RotarySnapshot {
  folderCount: number
  featureCount: number
  operationCount: number
  toolCount: number
  historyPast: number
  featureId: string | null
  cannedKind: string | null
  /** The stored dialog numbers, without the internal frame snapshot. */
  params: Record<string, number | string> | null
  profileCount: number
}

async function rotarySnapshot(page: Page): Promise<RotarySnapshot> {
  return page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { resolveFeatureInstance } = await window.__pcImport('/src/store/helpers/resolveFeatures.ts') as typeof import('../src/store/helpers/resolveFeatures')
    const { resolveCannedShapeProfiles } = await window.__pcImport('/src/cannedShapes/index.ts') as typeof import('../src/cannedShapes')
    const state = useProjectStore.getState()
    const project = state.project
    const feature = project.features.at(-1)
    const definition = feature ? project.featureDefinitions[feature.definitionId] : undefined
    const resolved = feature ? resolveFeatureInstance(project, feature.id) : null
    const canned = definition?.canned ?? null
    const params = canned
      ? Object.fromEntries(
          Object.entries(canned.params).filter(([key]) => key !== 'frame'),
        ) as Record<string, number | string>
      : null
    return {
      folderCount: project.featureFolders.length,
      featureCount: project.features.length,
      operationCount: project.operations.length,
      toolCount: project.tools.length,
      historyPast: state.history.past.length,
      featureId: feature?.id ?? null,
      cannedKind: canned?.kind ?? null,
      params,
      profileCount: resolved ? resolveCannedShapeProfiles(resolved).length : 0,
    }
  })
}

interface RotaryLineGeometry {
  lineCount: number
  circumference: number
  /** The lead of the first line: along distance per full turn, from the sheet slope. */
  lead: number | null
  /** Across travel of each line, in project units. Signed: the physical hand. */
  acrossPerLine: number[]
  /** The across coordinate each line starts at, from the generated profile.start. */
  acrossStart: number[]
  /** Along coordinate (the bar's project axis) of each line's first point. */
  alongStart: number[]
  /** Along coordinate of each line's last point. */
  alongEnd: number[]
}

/**
 * Read the canned feature back from the project and derive its generated sheet
 * geometry. This is a real geometry check: the field text is not evidence that
 * the store was called with the right pitch or hand.
 */
async function rotaryLineGeometry(page: Page): Promise<RotaryLineGeometry> {
  return page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { rotaryPatternFrame } = await window.__pcImport('/src/store/helpers/rotaryPatterns.ts') as typeof import('../src/store/helpers/rotaryPatterns')
    const { resolveFeatureInstance } = await window.__pcImport('/src/store/helpers/resolveFeatures.ts') as typeof import('../src/store/helpers/resolveFeatures')
    const { resolveCannedShapeProfiles } = await window.__pcImport('/src/cannedShapes/index.ts') as typeof import('../src/cannedShapes')
    const project = useProjectStore.getState().project
    const frame = rotaryPatternFrame(project)
    if (!frame) throw new Error('e2e: the project has no rotary frame')
    const feature = project.features.at(-1)
    const resolved = feature ? resolveFeatureInstance(project, feature.id) : null
    if (!resolved) throw new Error('e2e: the project has no canned feature')
    const profiles = resolveCannedShapeProfiles(resolved)
    const alongOf = (point: { x: number; y: number }): number => (frame.axis === 'x' ? point.x : point.y)
    const ends = profiles.map((profile) => {
      const segment = profile.segments[0]
      return segment && segment.type === 'line' ? segment.to : profile.start
    })
    const acrossPerLine = profiles.map((profile, index) => (
      frame.axis === 'x' ? ends[index].y - profile.start.y : ends[index].x - profile.start.x
    ))
    const acrossStart = profiles.map((profile) => (
      frame.axis === 'x' ? profile.start.y : profile.start.x
    ))
    const first = profiles[0]
    let lead: number | null = null
    if (first) {
      const along = alongOf(ends[0]) - alongOf(first.start)
      const across = acrossPerLine[0]
      lead = across === 0 ? null : Math.abs((along * frame.circumference) / across)
    }
    return {
      lineCount: profiles.length,
      circumference: frame.circumference,
      lead,
      acrossPerLine,
      acrossStart,
      alongStart: profiles.map((profile) => alongOf(profile.start)),
      alongEnd: ends.map((point) => alongOf(point)),
    }
  })
}

/**
 * Add a Follow line operation to the canned feature through the same store
 * action the CAM panel uses. Creation adds no operation of its own (decision
 * 3), so the toolpath / 3D / Simulation checks add one explicitly.
 */
async function addFollowLineOperation(page: Page, featureId: string): Promise<string> {
  return page.evaluate(async (id) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const operationId = useProjectStore.getState().addOperation(
      'follow_line',
      'rough',
      { source: 'features', featureIds: [id] },
    )
    if (!operationId) throw new Error('e2e: the Follow line operation was not created')
    return operationId
  }, featureId)
}

interface GeneratedReadout {
  moveCount: number
  errorCount: number
  allHaveAngle: boolean
}

/** Compute one operation in the page: "up to date" is not proof of motion. */
async function generatedOperation(page: Page, operationId: string): Promise<GeneratedReadout> {
  return page.evaluate(async (id) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { computeOperationToolpath } = await window.__pcImport('/src/engine/toolpaths/generateOperation.ts') as typeof import('../src/engine/toolpaths/generateOperation')
    const { warningSeverity } = await window.__pcImport('/src/engine/toolpaths/warningCodes.ts') as typeof import('../src/engine/toolpaths/warningCodes')
    const project = useProjectStore.getState().project
    const operation = project.operations.find((candidate) => candidate.id === id)
    if (!operation) throw new Error(`e2e: the project has no operation ${id}`)
    const envelope = computeOperationToolpath(project, operation)
    if (!envelope) throw new Error(`e2e: ${id} did not generate`)
    const points = envelope.result.moves.flatMap((move) => [move.from, move.to])
    return {
      moveCount: envelope.result.moves.length,
      errorCount: envelope.result.warnings.filter((warning) => warningSeverity(warning.code) === 'error').length,
      allHaveAngle: points.every((point) => typeof point.a === 'number'),
    }
  }, operationId)
}

async function undo(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().undo()
  })
}

async function redo(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().redo()
  })
}

/** The default project as an inch round bar with a rotary machine. */
async function prepareInchRoundBarWithRotary(page: Page): Promise<void> {
  const project = await getProject(page)
  const meta = project.meta as Record<string, unknown>
  await seedProject(page, JSON.stringify({
    ...project,
    stock: roundStock(0.5, 2, 'x'),
    meta: { ...meta, units: 'inch', projectType: 'rotary', machineDefinitions: [ROTARY_MACHINE], selectedMachineId: 'grbl' },
  }))
}

/**
 * A Ø25 × 120 mm round bar with a rotary machine. The app boots an inch
 * project, and the dialog's fields and defaults are unit-specific, so the mm
 * tests seed their units explicitly.
 */
async function prepareMmRoundBarWithRotary(page: Page): Promise<{ diameter: number }> {
  const project = await getProject(page)
  const meta = project.meta as Record<string, unknown>
  const bar = roundStock(25, 120, 'x')
  await seedProject(page, JSON.stringify({
    ...project,
    stock: bar,
    meta: { ...meta, units: 'mm', projectType: 'rotary', machineDefinitions: [ROTARY_MACHINE], selectedMachineId: 'grbl' },
  }))
  return { diameter: bar.thickness }
}

/** A half-profile on Top, drawn as an open construction spline. */
async function seedHalfProfile(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const w = window as unknown as {
      __pcTest: {
        getProject: () => Promise<Record<string, unknown>>
        loadProject: (json: string) => Promise<void>
      }
    }
    const project = await w.__pcTest.getProject() as {
      features: unknown[]
      featureDefinitions: Record<string, unknown>
      featureTree: unknown[]
    }
    project.featureDefinitions.dHalfProfile = {
      id: 'dHalfProfile',
      kind: 'spline',
      operation: 'construction',
      profile: {
        start: { x: 20, y: 12.5 },
        segments: [
          { type: 'line', to: { x: 30, y: 5 } },
          { type: 'line', to: { x: 60, y: 5 } },
          { type: 'line', to: { x: 60, y: 12.5 } },
        ],
        closed: false,
      },
      dimensions: [],
      text: null,
      stl: null,
    }
    project.features.push({
      id: 'fHalfProfile',
      name: 'Half profile',
      definitionId: 'dHalfProfile',
      transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      constraints: [],
      z_top: 5,
      z_bottom: 0,
      folderId: null,
      visible: true,
      locked: false,
    })
    project.featureTree.push({ type: 'feature', featureId: 'fHalfProfile' })
    await w.__pcTest.loadProject(JSON.stringify(project))
  })
}

/** Two compatible project tools for the flute dialog: a ball and a V-bit. */
async function seedFluteTools(page: Page): Promise<void> {
  const project = await getProject(page)
  await seedProject(page, JSON.stringify({
    ...project,
    tools: [
      { ...defaultTool('mm', 1), id: 't-ball', name: 'Ball 3', type: 'ball_endmill', diameter: 3 },
      { ...defaultTool('mm', 2), id: 't-v', name: 'V-bit 60', type: 'v_bit', vBitAngle: 60, diameter: 6 },
    ],
  }))
}

/**
 * The same Ø25 × 120 mm bar, but along the given axis, with a rotary machine
 * whose fourth axis lies along it. The physical hand is a property of the
 * helix, not the screen, so the direction tests run on both axes.
 */
async function prepareMmRoundBarAxis(page: Page, axis: 'x' | 'y'): Promise<{ diameter: number }> {
  const project = await getProject(page)
  const meta = project.meta as Record<string, unknown>
  const bar = roundStock(25, 120, axis)
  await seedProject(page, JSON.stringify({
    ...project,
    stock: bar,
    meta: {
      ...meta,
      units: 'mm',
      projectType: 'rotary',
      machineDefinitions: [axis === 'x' ? ROTARY_MACHINE : ROTARY_MACHINE_Y],
      selectedMachineId: 'grbl',
    },
  }))
  return { diameter: bar.thickness }
}

function rotaryEntry(page: Page, ui: Ui, kind: 'thread' | 'flutes') {
  return kind === 'thread' ? ui.rotary.threadButton(page) : ui.rotary.flutesButton(page)
}

/**
 * Open the creation drawer on desktop. The tablet rail already shows the
 * rotary entries in its Around section, so there is no `.toolbar-creation-
 * picker__drawer-btn` there and this is a no-op.
 */
async function openCreationDrawer(page: Page): Promise<void> {
  const drawerButton = page.locator('.toolbar-creation-picker__drawer-btn')
  if (await drawerButton.count() === 0) return
  const drawer = page.locator('.toolbar-creation-picker__drawer')
  if ((await drawer.count()) === 0 || !(await drawer.isVisible())) {
    await drawerButton.click()
  }
}

/** Open a Thread/Flutes dialog from the drawer group or the tablet rail. */
async function openRotaryEntry(page: Page, ui: Ui, kind: 'thread' | 'flutes'): Promise<void> {
  const button = rotaryEntry(page, ui, kind)
  if (!(await button.isVisible())) await openCreationDrawer(page)
  await expect(button).toBeVisible()
  await button.click()
}

/**
 * Expand the Properties "Shape" section. It starts collapsed on a fresh page,
 * and a feature's summary and its generic "Edit <shape>…" button live inside
 * it — in the docked panel and in the expanded dialog alike.
 */
async function openPropertiesShape(page: Page): Promise<void> {
  const header = page.locator('.panel-properties').getByRole('button', { name: 'Shape', exact: true })
  if ((await header.getAttribute('aria-expanded')) !== 'true') {
    await header.click()
  }
  await expect(header).toHaveAttribute('aria-expanded', 'true')
}

/** Expand the Properties "Instance" section, which holds no Z line since rt7-d. */
async function openPropertiesInstance(page: Page): Promise<void> {
  const instance = page.locator('.panel-properties').getByRole('button', { name: 'Instance', exact: true })
  if ((await instance.getAttribute('aria-expanded')) !== 'true') {
    await instance.click()
  }
  await expect(instance).toHaveAttribute('aria-expanded', 'true')
}

/**
 * Open a Turn/Polygon dialog from the creation drawer. The drawer is dismissed
 * by any pointerdown outside it, so an entry clicked after interacting with a
 * dialog (or after Cancel) needs the drawer opened again.
 */
async function openRotarySolidEntry(page: Page, ui: Ui, kind: 'turn' | 'polygon'): Promise<void> {
  await openCreationDrawer(page)
  await (kind === 'turn' ? ui.rotarySolid.turnButton(page) : ui.rotarySolid.polygonButton(page)).click()
}

test('Thread and Flutes are Around-only, listed with the reason everywhere else', async ({ app, ui }) => {
  const { page } = app
  const aroundOnly = 'Only available on the around face'
  const needsABar = 'Needs a bar in a rotary project'

  // A milling block has no Around face and no bar: the entries stay listed in
  // the drawer, disabled with the reason (issue #1112 rt3-d item 31).
  await openCreationDrawer(page)
  await expect(ui.rotary.threadButton(page)).toBeVisible()
  await expect(ui.rotary.flutesButton(page)).toBeVisible()
  await expect(ui.rotary.threadButton(page)).toBeDisabled()
  await expect(ui.rotary.threadButton(page)).toHaveAttribute('title', needsABar)
  await expect(ui.rotary.flutesButton(page)).toBeDisabled()
  await expect(ui.rotary.flutesButton(page)).toHaveAttribute('title', needsABar)

  await prepareMmRoundBarWithRotary(page)
  // A rotary bar has the bar but the workspace is on Top: the reason changes.
  await openCreationDrawer(page)
  await expect(ui.rotary.threadButton(page)).toBeVisible()
  await expect(ui.rotary.threadButton(page)).toBeDisabled()
  await expect(ui.rotary.threadButton(page)).toHaveAttribute('title', aroundOnly)
  await expect(ui.rotary.flutesButton(page)).toHaveAttribute('title', aroundOnly)

  await switchToAround(page)
  await openCreationDrawer(page)
  await expect(ui.rotary.threadButton(page)).toBeVisible()
  await expect(ui.rotary.flutesButton(page)).toBeVisible()
  await expect(ui.rotary.threadButton(page)).toBeEnabled()
  await expect(ui.rotary.flutesButton(page)).toBeEnabled()

  await switchToTop(page)
  await openCreationDrawer(page)
  await expect(ui.rotary.threadButton(page)).toBeVisible()
  await expect(ui.rotary.threadButton(page)).toBeDisabled()
  await expect(ui.rotary.threadButton(page)).toHaveAttribute('title', aroundOnly)
  await expect(ui.rotary.flutesButton(page)).toBeDisabled()
  await expect(ui.rotary.flutesButton(page)).toHaveAttribute('title', aroundOnly)
})

test('a mm thread creates one canned feature in a single undo step, with no operation', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  // A V-bit for the Follow line operation the test adds afterwards.
  await seedFluteTools(page)
  await switchToAround(page)
  const baseline = await rotarySnapshot(page)

  await openRotaryEntry(page, ui, 'thread')
  await expect(ui.rotary.dialog(page)).toBeVisible()
  await expect(ui.rotary.note(page)).toContainText('not precision thread tooling')
  // Defaults: one start, and a depth of 0.61 × the 1.5 mm default pitch.
  await expect(ui.rotary.field(page, 'starts')).toHaveValue('1')
  await expect(ui.rotary.field(page, 'depth')).toHaveValue('0.915')
  await ui.rotary.field(page, 'start').fill('2')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'pitch').fill('2')
  await ui.rotary.field(page, 'starts').fill('2')
  await ui.rotary.field(page, 'depth').fill('1.2')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  const snapshot = await rotarySnapshot(page)
  expect(snapshot.cannedKind).toBe('thread')
  expect(snapshot.featureCount).toBe(baseline.featureCount + 1)
  expect(snapshot.folderCount).toBe(baseline.folderCount)
  expect(snapshot.operationCount).toBe(baseline.operationCount)
  expect(snapshot.toolCount).toBe(baseline.toolCount)
  expect(snapshot.profileCount).toBe(2)
  expect(snapshot.params).toMatchObject({
    start: 2,
    length: 30,
    pitch: 2,
    starts: 2,
    depth: 1.2,
    hand: 'right',
  })
  // The one feature is one history transition; no folder or operation joins it.
  expect(snapshot.historyPast).toBe(baseline.historyPast + 1)
  expect(snapshot.featureId).not.toBeNull()

  // A two-start thread has a lead of two pitches, and its starts sit half a
  // circumference apart across the sheet. The across *start* is what separates
  // the starts; each line's across travel is its own helix span, not an offset.
  const geometry = await rotaryLineGeometry(page)
  expect(geometry.lineCount).toBe(2)
  expect(geometry.lead ?? 0).toBeCloseTo(4, 6)
  const offsets = [...geometry.acrossStart].sort((a, b) => a - b)
  expect(Math.abs((offsets[1] - offsets[0]) - geometry.circumference / 2)).toBeLessThan(1e-6)
  expect(geometry.acrossPerLine.every((across) => Math.abs(across) > 1e-6)).toBe(true)

  // A Follow line operation on the canned feature really moves, wrapped onto
  // the bar. Creation itself added none; this is the ordinary CAM path.
  const operationId = await addFollowLineOperation(page, snapshot.featureId!)
  await expect(ui.generation.gearStatus(page)).toHaveAttribute('aria-label', /up to date/, { timeout: 30_000 })
  const generated = await generatedOperation(page, operationId)
  expect(generated.moveCount).toBeGreaterThan(0)
  expect(generated.errorCount).toBe(0)
  expect(generated.allHaveAngle).toBe(true)

  // The feature and the operation are separate history steps: undo once
  // removes the operation, undo again removes the feature; redo restores both.
  await undo(page)
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount + 1,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast + 1,
  })
  await undo(page)
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })
  await redo(page)
  await redo(page)
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount + 1,
    operationCount: baseline.operationCount + 1,
    historyPast: baseline.historyPast + 2,
  })
})

test('Edit thread… reopens the dialog with its parameters and applies new ones', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)

  await openRotaryEntry(page, ui, 'thread')
  await ui.rotary.field(page, 'start').fill('5')
  await ui.rotary.field(page, 'length').fill('20')
  await ui.rotary.field(page, 'pitch').fill('2')
  await ui.rotary.field(page, 'depth').fill('1')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  const before = await rotarySnapshot(page)
  expect(before.params).toMatchObject({ start: 5, length: 20, pitch: 2, depth: 1 })
  const dialog = ui.rotary.dialog(page)

  // A Thread has no Z range in Properties: its span is the surface it sits on
  // less the Depth the dialog writes, so one Shape line names the shape, that
  // value, the surface and the surface's Z — with the Edit button right under it
  // and nothing of the sort under Instance (issue #1112 rt6-a item 39, rt6-c,
  // rt7-d).
  await openPropertiesShape(page)
  await openPropertiesInstance(page)
  await expect(page.locator('.properties-panel .z-range-slider')).toHaveCount(0)
  await expect(page.getByTestId('canned-shape-summary'))
    .toContainText('Thread · 1-start · pitch 2 · length 20 · depth 1 mm below the bar (Ø 25 mm, surface at Z 25)')
  await expect(page.getByTestId('canned-z-source')).toHaveCount(0)

  // The selected canned feature shows the generic Properties Edit button; it
  // reopens the same typed dialog with the stored numbers.
  await page.getByRole('button', { name: /^Edit thread/ }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.canvas-workflow-panel__title')).toContainText('Edit thread')
  await expect(ui.rotary.field(page, 'start')).toHaveValue('5')
  await expect(ui.rotary.field(page, 'length')).toHaveValue('20')
  await expect(ui.rotary.field(page, 'pitch')).toHaveValue('2')
  await expect(ui.rotary.field(page, 'depth')).toHaveValue('1')

  await ui.rotary.field(page, 'length').fill('40')
  await ui.rotary.createButton(page).click()
  await expect(dialog).toBeHidden()

  const after = await rotarySnapshot(page)
  expect(after.featureId).toBe(before.featureId)
  expect(after.featureCount).toBe(before.featureCount)
  expect(after.operationCount).toBe(before.operationCount)
  expect(after.params).toMatchObject({ start: 5, length: 40, pitch: 2, depth: 1 })
  expect(after.historyPast).toBe(before.historyPast + 1)
  const geometry = await rotaryLineGeometry(page)
  expect(geometry.lineCount).toBe(1)
  expect(geometry.alongEnd[0] - geometry.alongStart[0]).toBeCloseTo(40, 6)
})

test('an inch thread dialog converts 20 TPI to a 0.05 inch pitch', async ({ app, ui }) => {
  const { page } = app
  await prepareInchRoundBarWithRotary(page)
  await switchToAround(page)

  await openRotaryEntry(page, ui, 'thread')
  await expect(ui.rotary.dialog(page)).toBeVisible()
  // The inch field is threads per inch, not a pitch.
  await expect(ui.rotary.dialog(page).getByLabel('Threads per inch')).toBeVisible()
  // The default depth follows the pitch: 0.61 × (1/20) = 0.0305 in.
  await expect(ui.rotary.field(page, 'depth')).toHaveValue('0.0305')
  // A depth the user chose survives a later pitch edit.
  await ui.rotary.field(page, 'depth').fill('0.02')
  await ui.rotary.field(page, 'pitch').fill('10')
  await expect(ui.rotary.field(page, 'depth')).toHaveValue('0.02')
  await ui.rotary.field(page, 'length').fill('2')
  await ui.rotary.field(page, 'pitch').fill('20')
  await ui.rotary.field(page, 'depth').fill('0.03')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  // 20 TPI is a physical pitch of 0.05 in, stored and read back from the canned
  // feature's generated line.
  const snapshot = await rotarySnapshot(page)
  expect(snapshot.cannedKind).toBe('thread')
  expect(snapshot.params).toMatchObject({ pitch: 0.05 })
  const geometry = await rotaryLineGeometry(page)
  expect(geometry.lineCount).toBe(1)
  expect(geometry.lead ?? 0).toBeCloseTo(0.05, 8)
})

test('flutes follow count and twist, and the dialog has no Tool field', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await seedFluteTools(page)
  await switchToAround(page)
  const baseline = await rotarySnapshot(page)

  // Straight flutes: three of them, no twist.
  await openRotaryEntry(page, ui, 'flutes')
  await expect(ui.rotary.dialog(page)).toBeVisible()
  await expect(ui.rotary.dialog(page).getByText('Tool', { exact: true })).toHaveCount(0)
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'count').fill('3')
  await ui.rotary.field(page, 'twist').fill('0')
  await ui.rotary.field(page, 'depth').fill('1')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  let snapshot = await rotarySnapshot(page)
  expect(snapshot.cannedKind).toBe('flutes')
  expect(snapshot.featureCount).toBe(baseline.featureCount + 1)
  expect(snapshot.operationCount).toBe(baseline.operationCount)
  expect(snapshot.profileCount).toBe(3)
  expect(snapshot.params).toMatchObject({ count: 3, twist: 0 })
  let geometry = await rotaryLineGeometry(page)
  expect(geometry.lineCount).toBe(3)
  expect(geometry.acrossPerLine.every((across) => Math.abs(across) < 1e-6)).toBe(true)

  // A twisted flute: two turns of twist, stored signed.
  await undo(page)
  await openRotaryEntry(page, ui, 'flutes')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'count').fill('2')
  await ui.rotary.field(page, 'twist').fill('2')
  await ui.rotary.field(page, 'depth').fill('1')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  snapshot = await rotarySnapshot(page)
  expect(snapshot.profileCount).toBe(2)
  expect(snapshot.params).toMatchObject({ count: 2, twist: 2 })
  geometry = await rotaryLineGeometry(page)
  expect(geometry.lineCount).toBe(2)
  geometry.acrossPerLine.forEach((across) => {
    expect(Math.abs(Math.abs(across) / geometry.circumference - 2)).toBeLessThan(1e-6)
  })
})

test('the thread dialog defaults to Right, and Left reverses the same helix', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await seedFluteTools(page)
  await switchToAround(page)

  // Right is the default, and it is what the store is asked for.
  await openRotaryEntry(page, ui, 'thread')
  await expect(ui.rotary.dialog(page)).toBeVisible()
  await expect(ui.rotary.directionTrigger(page)).toContainText('Right-hand')
  await ui.rotary.field(page, 'start').fill('2')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'pitch').fill('2')
  await ui.rotary.field(page, 'depth').fill('1.2')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  const rightSnapshot = await rotarySnapshot(page)
  expect(rightSnapshot.params).toMatchObject({ hand: 'right' })
  const right = await rotaryLineGeometry(page)
  expect(right.lineCount).toBe(1)
  expect(right.lead ?? 0).toBeCloseTo(2, 6)
  expect(right.alongEnd[0] - right.alongStart[0]).toBeCloseTo(30, 6)
  expect(right.acrossPerLine[0]).toBeGreaterThan(0)

  const rightOperationId = await addFollowLineOperation(page, rightSnapshot.featureId!)
  await expect(ui.generation.gearStatus(page)).toHaveAttribute('aria-label', /up to date/, { timeout: 30_000 })
  const rightGenerated = await generatedOperation(page, rightOperationId)
  expect(rightGenerated.moveCount).toBeGreaterThan(0)
  expect(rightGenerated.errorCount).toBe(0)

  // Left is the same line mirrored along the bar: same lead and endpoints,
  // opposite across sign, pitch untouched.
  await openRotaryEntry(page, ui, 'thread')
  await ui.rotary.field(page, 'start').fill('2')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'pitch').fill('2')
  await ui.rotary.field(page, 'depth').fill('1.2')
  await ui.rotary.directionTrigger(page).click()
  await ui.rotary.directionOption(page, 'Left-hand').click()
  await expect(ui.rotary.directionTrigger(page)).toContainText('Left-hand')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  const leftSnapshot = await rotarySnapshot(page)
  expect(leftSnapshot.params).toMatchObject({ hand: 'left' })
  const left = await rotaryLineGeometry(page)
  expect(left.lineCount).toBe(1)
  expect(left.lead ?? 0).toBeCloseTo(2, 6)
  expect(left.alongEnd[0] - left.alongStart[0]).toBeCloseTo(30, 6)
  expect(left.alongStart[0]).toBeCloseTo(right.alongStart[0], 6)
  expect(left.acrossPerLine[0]).toBeLessThan(0)
  expect(Math.abs(left.acrossPerLine[0])).toBeCloseTo(Math.abs(right.acrossPerLine[0]), 6)

  const leftOperationId = await addFollowLineOperation(page, leftSnapshot.featureId!)
  await expect(ui.generation.gearStatus(page)).toHaveAttribute('aria-label', /up to date/, { timeout: 30_000 })
  const leftGenerated = await generatedOperation(page, leftOperationId)
  expect(leftGenerated.moveCount).toBeGreaterThan(0)
  expect(leftGenerated.errorCount).toBe(0)
})

test('an inch Left thread keeps the 20 TPI pitch and reverses the helix', async ({ app, ui }) => {
  const { page } = app
  await prepareInchRoundBarWithRotary(page)
  await switchToAround(page)

  await openRotaryEntry(page, ui, 'thread')
  await expect(ui.rotary.directionTrigger(page)).toContainText('Right-hand')
  await ui.rotary.directionTrigger(page).click()
  await ui.rotary.directionOption(page, 'Left-hand').click()
  await ui.rotary.field(page, 'length').fill('2')
  await ui.rotary.field(page, 'pitch').fill('20')
  await ui.rotary.field(page, 'depth').fill('0.03')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  // The field is still threads per inch: 20 TPI is a 0.05 in physical pitch,
  // and the Left hand only flips the sheet slope.
  expect((await rotarySnapshot(page)).params).toMatchObject({ hand: 'left', pitch: 0.05 })
  const geometry = await rotaryLineGeometry(page)
  expect(geometry.lineCount).toBe(1)
  expect(geometry.lead ?? 0).toBeCloseTo(0.05, 8)
  expect(geometry.acrossPerLine[0]).toBeLessThan(0)
})

test('a Left thread reverses the helix on a bar along Y as well', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarAxis(page, 'y')
  await switchToAround(page)

  await openRotaryEntry(page, ui, 'thread')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'pitch').fill('2')
  await ui.rotary.field(page, 'depth').fill('1.2')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()
  const right = await rotaryLineGeometry(page)
  expect(right.lineCount).toBe(1)
  expect(right.lead ?? 0).toBeCloseTo(2, 6)

  await undo(page)
  await openRotaryEntry(page, ui, 'thread')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'pitch').fill('2')
  await ui.rotary.field(page, 'depth').fill('1.2')
  await ui.rotary.directionTrigger(page).click()
  await ui.rotary.directionOption(page, 'Left-hand').click()
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()
  const left = await rotaryLineGeometry(page)
  expect(left.lineCount).toBe(1)
  // The hand is physical, so on the other bar axis Left is the mirror of
  // Right: the same magnitude with the opposite signed across travel.
  expect(left.acrossPerLine[0] * right.acrossPerLine[0]).toBeLessThan(0)
  expect(Math.abs(left.acrossPerLine[0])).toBeCloseTo(Math.abs(right.acrossPerLine[0]), 6)
})

test('flute twist is a magnitude, and Left flips the hand', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await seedFluteTools(page)
  await switchToAround(page)
  const baseline = await rotarySnapshot(page)

  // Right-hand (default): two positive turns of twist.
  await openRotaryEntry(page, ui, 'flutes')
  await expect(ui.rotary.directionTrigger(page)).toContainText('Right-hand')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'count').fill('2')
  await ui.rotary.field(page, 'twist').fill('2')
  await ui.rotary.field(page, 'depth').fill('1')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()
  const right = await rotaryLineGeometry(page)
  expect(right.lineCount).toBe(2)
  expect(right.acrossPerLine.every((across) => across > 0)).toBe(true)
  expect((await rotarySnapshot(page)).params).toMatchObject({ twist: 2 })

  // Left-hand: the same positive magnitude, signed negative.
  await undo(page)
  await openRotaryEntry(page, ui, 'flutes')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'count').fill('2')
  await ui.rotary.field(page, 'twist').fill('2')
  await ui.rotary.field(page, 'depth').fill('1')
  await ui.rotary.directionTrigger(page).click()
  await ui.rotary.directionOption(page, 'Left-hand').click()
  // The field keeps the magnitude the user typed; the hand signs the store call.
  await expect(ui.rotary.field(page, 'twist')).toHaveValue('2')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()
  const left = await rotaryLineGeometry(page)
  expect(left.lineCount).toBe(2)
  expect(left.acrossPerLine.every((across) => across < 0)).toBe(true)
  left.acrossPerLine.forEach((across, index) => {
    expect(Math.abs(across)).toBeCloseTo(Math.abs(right.acrossPerLine[index]), 6)
  })
  expect((await rotarySnapshot(page)).params).toMatchObject({ twist: -2 })

  // One undo removes the canned feature; redo restores it.
  await undo(page)
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })
  await redo(page)
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount + 1,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast + 1,
  })

  // Zero twist is straight in either hand: Left with 0 has no across travel.
  await undo(page)
  await openRotaryEntry(page, ui, 'flutes')
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'count').fill('2')
  await ui.rotary.field(page, 'twist').fill('0')
  await ui.rotary.field(page, 'depth').fill('1')
  await ui.rotary.directionTrigger(page).click()
  await ui.rotary.directionOption(page, 'Left-hand').click()
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()
  const straight = await rotaryLineGeometry(page)
  expect(straight.lineCount).toBe(2)
  expect(straight.acrossPerLine.every((across) => Math.abs(across) < 1e-6)).toBe(true)
})

test('a negative flute twist is refused without creating anything', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await seedFluteTools(page)
  await switchToAround(page)
  const baseline = await rotarySnapshot(page)

  await openRotaryEntry(page, ui, 'flutes')
  await expect(ui.rotary.dialog(page)).toBeVisible()
  await ui.rotary.field(page, 'length').fill('30')
  await ui.rotary.field(page, 'twist').fill('-1')
  await expect(ui.rotary.error(page)).toContainText('cannot be negative')
  await expect(ui.rotary.createButton(page)).toBeDisabled()
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })

  // Twist is a magnitude: the same 1 typed positive is accepted.
  await ui.rotary.field(page, 'twist').fill('1')
  await expect(ui.rotary.error(page)).toHaveCount(0)
  await expect(ui.rotary.createButton(page)).toBeEnabled()
})

test('a centreline depth is refused, and Cancel or Escape creates nothing', async ({ app, ui }) => {
  const { page } = app
  const bar = await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  const baseline = await rotarySnapshot(page)

  await openRotaryEntry(page, ui, 'thread')
  await expect(ui.rotary.dialog(page)).toBeVisible()
  await ui.rotary.field(page, 'length').fill('10')
  await ui.rotary.field(page, 'depth').fill(String(bar.diameter / 2))
  await expect(ui.rotary.error(page)).toContainText('Keep the depth above the bar centreline.')
  await expect(ui.rotary.createButton(page)).toBeDisabled()
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })

  await page.keyboard.press('Escape')
  await expect(ui.rotary.dialog(page)).toBeHidden()
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })

  await openRotaryEntry(page, ui, 'thread')
  await ui.rotary.cancelButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()
  expect((await rotarySnapshot(page)).historyPast).toBe(baseline.historyPast)
})

test('leaving Around while a dialog is open applies nothing', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  const baseline = await rotarySnapshot(page)

  await openRotaryEntry(page, ui, 'thread')
  await expect(ui.rotary.dialog(page)).toBeVisible()
  await ui.rotary.field(page, 'length').fill('10')

  await switchToTop(page)
  await expect(ui.rotary.dialog(page)).toHaveCount(0)
  // Returning to Around does not resurrect the stale request.
  await switchToAround(page)
  await expect(ui.rotary.dialog(page)).toHaveCount(0)
  expect(await rotarySnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })
})

test('the created thread wraps in the 3D overlay and removes simulation material', async ({ app, ui }) => {
  test.setTimeout(120_000)
  const { page } = app
  const bar = await prepareMmRoundBarWithRotary(page)
  await seedFluteTools(page)
  await switchToAround(page)

  await openRotaryEntry(page, ui, 'thread')
  await ui.rotary.field(page, 'length').fill('20')
  await ui.rotary.field(page, 'pitch').fill('2')
  await ui.rotary.field(page, 'depth').fill('1.5')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()
  // Creation adds no operation; add the ordinary Follow line the user would.
  const featureId = (await rotarySnapshot(page)).featureId!
  await addFollowLineOperation(page, featureId)
  await expect(ui.generation.gearStatus(page)).toHaveAttribute('aria-label', /up to date/, { timeout: 30_000 })

  // The 3D overlay publishes the wrapped segments, and they pass under the bar.
  await ui.viewMenu.tab3d(page).click()
  await expect(page.locator('#workspace-panel-preview3d canvas')).toBeVisible()
  const overlay = page.locator('#workspace-panel-preview3d .viewport-3d')
  await expect.poll(
    async () => Number(await overlay.getAttribute('data-toolpath-segments')),
    { timeout: 15_000 },
  ).toBeGreaterThan(0)
  expect(Number(await overlay.getAttribute('data-toolpath-min-z'))).toBeLessThan(bar.diameter / 2)

  // Simulation: the Engrave cuts into the bar, so material is removed.
  await ui.operations.rowByName(page, 'Engrave').click()
  await ui.viewMenu.tabSimulation(page).click()
  const viewport = ui.simSetup.viewport(page)
  await expect(viewport).toBeVisible()
  await expect.poll(
    async () => Number(await viewport.getAttribute('data-simulation-removed-cells')),
    { timeout: 60_000 },
  ).toBeGreaterThan(0)
})

// ── Turn and Polygon canned models on Around (issue #1112 G) ─────────
//
// The two entries live in the creation drawer's rotary group. Each is driven
// through its own real entry and the created model is read back with its
// persisted mesh bounds, so the chuck-end start/length → absolute stock-space
// map is asserted physically rather than from the field text. Creation adds
// one model and no folder or operation; the Properties Edit button reopens the
// same dialog and a parameter change rebuilds the mesh.

interface SolidMeshBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
}

interface SolidSnapshot {
  folderCount: number
  folderName: string | null
  featureCount: number
  operationCount: number
  toolCount: number
  historyPast: number
  operationIds: string[]
  operationKinds: string[]
  /** Each operation's feature targets, in operation order. */
  targetFeatureIds: string[][]
  modelFeatureIds: string[]
  modelAuthoringFaces: Array<string | undefined>
  modelVertexCounts: number[]
  modelBounds: Array<SolidMeshBounds | null>
}

/** The created solid and its operations, read from the live project. */
async function solidSnapshot(page: Page): Promise<SolidSnapshot> {
  return page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const state = useProjectStore.getState()
    const project = state.project
    const models = project.features.filter((feature) => project.featureDefinitions[feature.definitionId]?.kind === 'stl')
    const assetOf = (feature: typeof models[number]) => {
      const assetId = project.featureDefinitions[feature.definitionId]?.stl?.meshAssetId
      return assetId ? project.modelAssets[assetId] : undefined
    }
    return {
      folderCount: project.featureFolders.length,
      folderName: project.featureFolders[0]?.name ?? null,
      featureCount: project.features.length,
      operationCount: project.operations.length,
      toolCount: project.tools.length,
      historyPast: state.history.past.length,
      operationIds: project.operations.map((operation) => operation.id),
      operationKinds: project.operations.map((operation) => operation.kind),
      targetFeatureIds: project.operations.map((operation) => (
        operation.target.source === 'features' ? operation.target.featureIds : []
      )),
      modelFeatureIds: models.map((feature) => feature.id),
      modelAuthoringFaces: models.map((feature) => feature.authoringFace),
      modelVertexCounts: models.map((feature) => assetOf(feature)?.vertexCount ?? 0),
      modelBounds: models.map((feature) => {
        const bounds = assetOf(feature)?.bounds
        return bounds
          ? {
              minX: bounds.minX, maxX: bounds.maxX,
              minY: bounds.minY, maxY: bounds.maxY,
              minZ: bounds.minZ, maxZ: bounds.maxZ,
            }
          : null
      }),
    }
  })
}

/** One feature's stored Z span, read from the live project. */
async function storedSpan(page: Page, featureId: string): Promise<{ zTop: number; zBottom: number }> {
  const project = await getProject(page) as unknown as Project
  const feature = project.features.find((row) => row.id === featureId)
  expect(feature, `the feature ${featureId} is in the project`).toBeTruthy()
  return { zTop: Number(feature?.z_top), zBottom: Number(feature?.z_bottom) }
}

/** The project's tools, replaced wholesale (the seed helper the C1 tests use only covers flutes). */
async function seedTools(page: Page, tools: unknown[]): Promise<void> {
  const project = await getProject(page)
  await seedProject(page, JSON.stringify({ ...project, tools }))
}

/**
 * A square blank of side 25 mm and length 120 mm along X with a rotary machine
 * and one flat end mill, the real starting box of a square-to-round job.
 */
async function prepareMmSquareBlankWithRotary(page: Page): Promise<{ side: number; length: number }> {
  const project = await getProject(page)
  const meta = project.meta as Record<string, unknown>
  const blank = squareStock(25, 120, 'x')
  await seedProject(page, JSON.stringify({
    ...project,
    stock: blank,
    tools: [{ ...defaultTool('mm', 1), id: 't-flat', name: 'Flat 6', type: 'flat_endmill', diameter: 6 }],
    meta: { ...meta, units: 'mm', projectType: 'rotary', machineDefinitions: [ROTARY_MACHINE], selectedMachineId: 'grbl' },
  }))
  return { side: blank.thickness, length: 120 }
}

/** The live bar after an edit, read from the store rather than from a field. */
async function liveBar(page: Page): Promise<{
  shape: string
  axis: 'x' | 'y'
  thickness: number
  length: number
  units: 'mm' | 'inch'
}> {
  const project = await getProject(page) as unknown as Project
  const stock = project.stock as RoundStock
  const bounds = getProfileBounds(stock.profile)
  return {
    shape: stock.shape ?? 'block',
    axis: stock.axis,
    thickness: stock.thickness,
    length: stock.axis === 'x' ? bounds.maxX - bounds.minX : bounds.maxY - bounds.minY,
    units: project.meta.units,
  }
}

/**
 * Re-aim or resize the live round bar through the helpers the Properties panel
 * uses, keeping the machine origin in step.
 */
async function editRoundBar(page: Page, change: { diameter?: number; length?: number; axis?: 'x' | 'y' }): Promise<void> {
  await page.evaluate(async (next) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { originAfterStockEdit, resizeRoundStock } = await window.__pcImport('/src/store/helpers/stockShape.ts') as typeof import('../src/store/helpers/stockShape')
    const state = useProjectStore.getState()
    const stock = state.project.stock
    if (stock.shape !== 'round') throw new Error('e2e: the stock is not a round bar')
    const resized = resizeRoundStock(stock, next)
    state.setStockAndOrigin(resized, originAfterStockEdit(state.project.origin, stock, resized))
  }, change)
}

/** A side edit on the live square blank, through the same helpers the panel uses. */
async function editSquareSide(page: Page, side: number): Promise<void> {
  await page.evaluate(async (nextSide) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { originAfterStockEdit, resizeSquareStock } = await window.__pcImport('/src/store/helpers/stockShape.ts') as typeof import('../src/store/helpers/stockShape')
    const state = useProjectStore.getState()
    const stock = state.project.stock
    if (stock.shape !== 'square') throw new Error('e2e: the stock is not a square blank')
    const resized = resizeSquareStock(stock, { side: nextSide })
    state.setStockAndOrigin(resized, originAfterStockEdit(state.project.origin, stock, resized))
  }, side)
}

/** Convert the project's units through the same store action the units dialog takes. */
async function convertUnits(page: Page, units: 'mm' | 'inch'): Promise<void> {
  await page.evaluate(async (next) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().setUnits(next, 'convert')
  }, units)
}

/** The active face, read from the page's own store. */
async function activeFaceOf(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { activeFace } = await window.__pcImport('/src/store/helpers/activeFace.ts') as typeof import('../src/store/helpers/activeFace')
    return activeFace(useProjectStore.getState().project)
  })
}

test('the rotary group offers Turn and Polygon on every face of a round or square bar', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  await openCreationDrawer(page)

  // Both entries live in the creation drawer's rotary group, beside Thread and
  // Flutes, on a round bar.
  await expect(ui.rotarySolid.turnButton(page)).toBeVisible()
  await expect(ui.rotarySolid.polygonButton(page)).toBeVisible()
  await expect(ui.rotary.threadButton(page)).toBeVisible()
  await expect(ui.rotary.flutesButton(page)).toBeVisible()
  await expect(page.locator('.toolbar-group--rotary')).toHaveCount(0)

  // A Turn or Polygon belongs to the bar, not to the face it is drawn on, so
  // Top and Bottom offer them too (issue #1112 rt2-b item 20). Thread and
  // Flutes stay Around-only — their unrolled sheet describes a round bar — and
  // they say so rather than vanishing (issue #1112 rt3-d item 31).
  for (const visit of ['top', 'bottom'] as const) {
    await (visit === 'top' ? switchToTop(page) : switchToBottom(page))
    await openCreationDrawer(page)
    await expect(ui.rotarySolid.turnButton(page)).toBeVisible()
    await expect(ui.rotarySolid.polygonButton(page)).toBeVisible()
    await expect(ui.rotary.threadButton(page)).toBeVisible()
    await expect(ui.rotary.threadButton(page)).toBeDisabled()
    await expect(ui.rotary.threadButton(page)).toHaveAttribute('title', 'Only available on the around face')
    await expect(ui.rotary.flutesButton(page)).toBeVisible()
    await expect(ui.rotary.flutesButton(page)).toBeDisabled()
  }
  await switchToAround(page)

  // On a square blank the sheet authoring is gone, but Turn and Polygon stay:
  // both work on a square blank (decision 13). Thread and Flutes stay listed
  // and are disabled with the reason instead of vanishing (decision 17).
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().setStockShape('square')
  })
  await expect(page.locator('.toolbar-creation-picker')).toHaveCount(1)
  await openCreationDrawer(page)
  await expect(ui.rotarySolid.turnButton(page)).toBeVisible()
  await expect(ui.rotarySolid.polygonButton(page)).toBeVisible()
  await expect(ui.rotary.threadButton(page)).toBeVisible()
  await expect(ui.rotary.flutesButton(page)).toBeVisible()
  await expect(ui.rotary.threadButton(page)).toBeDisabled()
  await expect(ui.rotary.flutesButton(page)).toBeDisabled()
  await expect(ui.rotary.threadButton(page)).toHaveAttribute('title', 'Turn a section of the square bar round first')
  await expect(ui.rotary.flutesButton(page)).toHaveAttribute('title', 'Turn a section of the square bar round first')

  // Square blank from Top as well: the model is the same bar model.
  await switchToTop(page)
  await openCreationDrawer(page)
  await expect(ui.rotarySolid.turnButton(page)).toBeVisible()
  await expect(ui.rotarySolid.polygonButton(page)).toBeVisible()
})

test('a hex polygon creates one canned model, with no folder or operation', async ({ app, ui }) => {
  test.setTimeout(90_000)
  const { page } = app
  const bar = await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  const baseline = await solidSnapshot(page)

  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  // #1112 decision 8.16: the Polygon dialog carries the flats limit note.
  await expect(ui.rotarySolid.dialog(page).locator('.rotary-panel__limit-note'))
    .toHaveText('Flats are approximated on the around view.')
  // Defaults: six sides, across flats at 0.75 × the bar diameter, rotation 0.
  await expect(ui.rotarySolid.field(page, 'sides')).toHaveValue('6')
  await expect(ui.rotarySolid.field(page, 'across-flats')).toHaveValue(String(bar.diameter * 0.75))
  await expect(ui.rotarySolid.field(page, 'rotation')).toHaveValue('0')

  await ui.rotarySolid.field(page, 'start').fill('10')
  await ui.rotarySolid.field(page, 'length').fill('20')
  await ui.rotarySolid.field(page, 'sides').fill('6')
  await ui.rotarySolid.field(page, 'across-flats').fill('15')
  await ui.rotarySolid.field(page, 'rotation').fill('0')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  const snapshot = await solidSnapshot(page)
  expect(snapshot.folderCount).toBe(baseline.folderCount)
  expect(snapshot.featureCount).toBe(baseline.featureCount + 1)
  expect(snapshot.operationCount).toBe(baseline.operationCount)
  expect(snapshot.toolCount).toBe(baseline.toolCount)
  // The model and its mesh are one history transition.
  expect(snapshot.historyPast).toBe(baseline.historyPast + 1)
  // Two rings of six sides: the sides the user typed reached the store.
  expect(snapshot.modelVertexCounts).toEqual([12])
  expect(snapshot.modelAuthoringFaces).toEqual(['top'])
  expect(snapshot.modelFeatureIds).toHaveLength(1)

  // The solid is 20 long from the chuck end (minX on an X bar) and 15 across
  // flats, centred on the bar's own centreline.
  const bounds = snapshot.modelBounds[0]!
  expect(bounds.minX).toBeCloseTo(10, 3)
  expect(bounds.maxX).toBeCloseTo(30, 3)
  expect(bounds.maxZ - bounds.minZ).toBeCloseTo(15, 3)
  expect(bounds.minZ).toBeCloseTo(bar.diameter / 2 - 15 / 2, 3)

  // One undo removes the model; redo restores it.
  await undo(page)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })
  await redo(page)
  const restored = await solidSnapshot(page)
  expect(restored.featureCount).toBe(baseline.featureCount + 1)
  expect(restored.operationCount).toBe(baseline.operationCount)
  expect(restored.historyPast).toBe(baseline.historyPast + 1)
})

test('a canned model is selectable on every face', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await ui.rotarySolid.field(page, 'start').fill('0')
  await ui.rotarySolid.field(page, 'length').fill('20')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
  const modelId = (await solidSnapshot(page)).modelFeatureIds[0]!

  const selectedId = async (): Promise<string | null> => page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    return useProjectStore.getState().selection.selectedFeatureId
  })
  const row = page.locator(`[data-feature-id="${modelId}"]`)
  // One row, in the Around section, on every face: a canned model is a solid
  // about the bar, not a shape on a face (issue #1112 rt3-a, item 27). Storage
  // authors it on Top for the persisted-model loader, so the authoring face is
  // not where the row is looked up.
  const aroundRow = page.locator(`.tree-face-group[data-face="around"] [data-feature-id="${modelId}"]`)

  await expect(row).toHaveCount(1)
  await expect(aroundRow).toBeVisible()
  await aroundRow.click()
  expect(await selectedId()).toBe(modelId)

  await switchToTop(page)
  // On Top the model is the dashed side view on the canvas (item 19) and this
  // one tree row in Around: no second row appears for the face in view.
  await expect(row).toHaveCount(1)
  await expect(aroundRow).toBeVisible()
  await expect(page.locator(`.tree-face-group[data-face="top"] [data-feature-id="${modelId}"]`)).toHaveCount(0)
  await aroundRow.click()
  expect(await selectedId()).toBe(modelId)

  await switchToAround(page)
  await expect(aroundRow).toBeVisible()
  await aroundRow.click()
  expect(await selectedId()).toBe(modelId)
})

// ── moving a canned rotary band (issue #1112 rt6-d, item 42) ──
//
// Frank: "the Move preview lets them leave the bar's axis and the finished move
// snaps them back; a Turn can't be moved at all." A Turn moves like a Polygon
// (the side view on Top is editable), and one projection drives the preview,
// the typed distance and the commit, so the drag shows the stored result: the
// band travels along the bar and the stored start moves with it.

/** A canned row's stored parameters, read where its edit panel reads them. */
async function storedCanned(page: Page, featureId: string): Promise<{
  start: number
  transform: Record<string, number>
}> {
  return page.evaluate(async (id: string) => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const project = useProjectStore.getState().project
    const row = project.features.find((feature) => feature.id === id)
    if (!row) throw new Error(`e2e: no row ${id}`)
    const canned = project.featureDefinitions[row.definitionId]?.canned
    if (!canned) throw new Error(`e2e: ${id} is not canned`)
    return {
      start: Number(canned.params.start),
      transform: row.transform as unknown as Record<string, number>,
    }
  }, featureId)
}

/**
 * A Top view holding one 10..30 Turn, with a Move armed on its row and the drag
 * origin picked — the setup both Turn-move browser cases share.
 *
 * A canned model is listed once, in the Around section (item 27); on Top it is
 * the editable side view, and its menu offers Move exactly as a Polygon's does.
 * A Turn is a bar model, not a face feature, so it moves here too.
 */
async function beginTurnMove(page: Page): Promise<{
  turnId: string
  from: { x: number; y: number }
  origin: { x: number; y: number }
  before: SolidSnapshot
}> {
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  const turnId = await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const created = useProjectStore.getState().addRotarySolid({ kind: 'turn', start: 10, length: 20, diameter: 10 })
    if (!created.ok) throw new Error(`e2e: the Turn was refused (${created.reason})`)
    return created.featureId
  })
  await switchToTop(page)
  await zoomToModel(page)
  const before = await solidSnapshot(page)

  const row = page.locator(`.tree-face-group[data-face="around"] [data-feature-id="${turnId}"]`)
  const menu = await openRowContextMenu(page, row)
  const moveItem = menu.getByRole('button', { name: 'Move', exact: true })
  await expect(moveItem).toBeEnabled()
  await moveItem.click()
  expect((await getPendingMove(page))?.entityIds).toEqual([turnId])

  const from = await worldPoint(page, { x: 20, y: 12.5 })
  await page.mouse.click(from.x, from.y)
  const origin = (await getPendingMove(page))?.fromPoint
  expect(origin, 'the drag origin is picked').not.toBeNull()
  return { turnId, from, origin: origin!, before }
}

test('a Turn drag on Top commits the along component of the drag, and undo restores it', async ({ app, ui }) => {
  const { page } = app
  const { turnId, from, origin, before } = await beginTurnMove(page)

  // Drag 15 along the bar and 7 across it. The preview is drawn at the
  // committed target: the along displacement, at the drag origin's across
  // coordinate — never at the pointer's.
  const to = await worldPoint(page, { x: 35, y: 19.5 })
  await page.mouse.move(from.x, from.y)
  await page.mouse.move(to.x, to.y, { steps: 8 })
  const sketchCanvas = ui.canvas.sketch(page)
  await expect.poll(
    async () => Number(await sketchCanvas.getAttribute('data-move-preview-x')),
    { message: 'the preview point is published while the drag is live' },
  ).toBeGreaterThan(0)
  const previewX = Number(await sketchCanvas.getAttribute('data-move-preview-x'))
  const previewY = Number(await sketchCanvas.getAttribute('data-move-preview-y'))
  // The across component is dropped: the outline keeps the origin's across
  // coordinate, so it never leaves the bar's axis.
  expect(previewY).toBeCloseTo(origin.y, 6)
  // The along component is the pointer's: the drag was 15 along (a snap step may
  // round the picked points), and the diagonal pointer travel never reaches it.
  const alongMoved = previewX - origin.x
  expect(alongMoved).toBeGreaterThan(14)
  expect(alongMoved).toBeLessThan(16)
  expect(alongMoved).toBeLessThan(Math.hypot(15, 7) - 1)

  // The click that ends the drag measures along the bar as well, so the distance
  // the panel shows is the along distance, not the diagonal the pointer
  // travelled.
  await page.mouse.click(to.x, to.y)
  const movePanel = page.locator('.canvas-workflow-panel--move')
  const distanceValue = Number(await movePanel.locator('.canvas-workflow-panel__distance-input').inputValue())
  expect(distanceValue).toBeGreaterThan(14)
  expect(distanceValue).toBeLessThan(16)
  const toPoint = (await getPendingMove(page))?.toPoint
  expect(toPoint?.y).toBeCloseTo(origin.y, 6)
  // The click snaps the picked point independently of the last pointer move, so
  // the two can differ by under a snap step; both express the along distance.
  const committedAlong = toPoint!.x - origin.x
  expect(committedAlong).toBeGreaterThan(14)
  expect(committedAlong).toBeLessThan(16)
  expect(Math.abs(committedAlong - alongMoved)).toBeLessThan(1)

  // Nothing typed: the confirmed drag is committed as drawn.
  await movePanel.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(movePanel).toHaveCount(0)

  // What is stored is what the preview drew: the stored start moved by the along
  // component (so Edit Turn… shows it), the regenerated mesh sits at it, nothing
  // moved across the bar, and the whole move is one undo step.
  const moved = await storedCanned(page, turnId)
  expect(moved.start).toBeCloseTo(10 + committedAlong, 6)
  expect(moved.transform).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })
  const after = await solidSnapshot(page)
  expect(after.historyPast).toBe(before.historyPast + 1)
  expect(after.modelBounds[0]?.minX).toBeCloseTo(10 + committedAlong, 3)
  expect(after.modelBounds[0]?.maxX).toBeCloseTo(30 + committedAlong, 3)

  // One undo puts the band back where the drag started.
  await undo(page)
  expect((await storedCanned(page, turnId)).start).toBeCloseTo(10, 6)
  expect((await solidSnapshot(page)).modelBounds[0]?.minX).toBeCloseTo(10, 3)
})

test('a typed distance on a Turn draws the clamped band and stores it, and a resnap keeps it', async ({ app, ui }) => {
  const { page } = app
  const { turnId, from, origin, before } = await beginTurnMove(page)
  const sketchCanvas = ui.canvas.sketch(page)

  // End the drag at a short target, then type past the far end of the bar.
  const to = await worldPoint(page, { x: 35, y: 19.5 })
  await page.mouse.move(from.x, from.y)
  await page.mouse.move(to.x, to.y, { steps: 8 })
  await page.mouse.click(to.x, to.y)
  const movePanel = page.locator('.canvas-workflow-panel--move')
  const distanceInput = movePanel.locator('.canvas-workflow-panel__distance-input')

  // A typed distance is the same projection (review of rt6-d): 400 along the
  // bar clamps to the band's last position, and the outline is drawn there.
  // Before the fix the typed target drew 400 away and the commit stored 90.
  await distanceInput.fill('400')
  const clampedPreviewX = origin.x + (120 - 10 - 20)
  await expect.poll(
    async () => Number(await sketchCanvas.getAttribute('data-move-preview-x')),
    { message: 'the typed preview is drawn at the clamped band' },
  ).toBeCloseTo(clampedPreviewX, 3)
  expect(Number(await sketchCanvas.getAttribute('data-move-preview-y'))).toBeCloseTo(origin.y, 6)

  // Resnapping after typing republishes through the same projection: the
  // pointer's new position must not replace the typed clamp.
  const resnap = await worldPoint(page, { x: 90, y: 24 })
  await page.mouse.move(resnap.x, resnap.y, { steps: 6 })
  await expect.poll(
    async () => Number(await sketchCanvas.getAttribute('data-move-preview-x')),
    { message: 'a resnap keeps the typed target' },
  ).toBeCloseTo(clampedPreviewX, 3)

  await movePanel.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(movePanel).toHaveCount(0)

  // What is stored is what the preview drew: the typed 400 was clamped to the
  // bar's end (start 100 on a 120 bar with a 20-long band), the regenerated mesh
  // sits at it, nothing moved across the bar, and the whole move is one undo
  // step.
  const moved = await storedCanned(page, turnId)
  expect(moved.start).toBeCloseTo(100, 6)
  expect(moved.transform).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })
  const after = await solidSnapshot(page)
  expect(after.historyPast).toBe(before.historyPast + 1)
  expect(after.modelBounds[0]?.minX).toBeCloseTo(100, 3)
  expect(after.modelBounds[0]?.maxX).toBeCloseTo(120, 3)

  // One undo puts the band back where the drag started.
  await undo(page)
  expect((await storedCanned(page, turnId)).start).toBeCloseTo(10, 6)
  expect((await solidSnapshot(page)).modelBounds[0]?.minX).toBeCloseTo(10, 3)
})

test('polygon sides, across flats and rotation change the emitted solid', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)

  // An octagon, 10 across flats, rotated 22.5° so a corner stands up.
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await ui.rotarySolid.field(page, 'start').fill('0')
  await ui.rotarySolid.field(page, 'length').fill('40')
  await ui.rotarySolid.field(page, 'sides').fill('8')
  await ui.rotarySolid.field(page, 'across-flats').fill('10')
  await ui.rotarySolid.field(page, 'rotation').fill('22.5')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
  const cornersUp = await solidSnapshot(page)
  expect(cornersUp.modelVertexCounts).toEqual([16])
  const cornerBounds = cornersUp.modelBounds[0]!
  // Rotated so a corner points up, the up extent is the across-corners size.
  expect(cornerBounds.maxZ - cornerBounds.minZ).toBeCloseTo(10 / Math.cos(Math.PI / 8), 3)
  expect(cornerBounds.minX).toBeCloseTo(0, 3)
  expect(cornerBounds.maxX).toBeCloseTo(40, 3)

  await undo(page)
  // The same octagon with a flat up: the up extent is the across-flats size.
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await ui.rotarySolid.field(page, 'start').fill('0')
  await ui.rotarySolid.field(page, 'length').fill('40')
  await ui.rotarySolid.field(page, 'sides').fill('8')
  await ui.rotarySolid.field(page, 'across-flats').fill('10')
  await ui.rotarySolid.field(page, 'rotation').fill('0')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
  const flatBounds = (await solidSnapshot(page)).modelBounds[0]!
  expect(flatBounds.maxZ - flatBounds.minZ).toBeCloseTo(10, 3)
  expect(flatBounds.maxZ - flatBounds.minZ).not.toBeCloseTo(cornerBounds.maxZ - cornerBounds.minZ, 2)
})

test('the polygon band is measured from the chuck end on a bar along Y', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarAxis(page, 'y')
  await switchToAround(page)

  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await ui.rotarySolid.field(page, 'start').fill('10')
  await ui.rotarySolid.field(page, 'length').fill('20')
  await ui.rotarySolid.field(page, 'sides').fill('6')
  await ui.rotarySolid.field(page, 'across-flats').fill('10')
  await ui.rotarySolid.field(page, 'rotation').fill('0')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  // The chuck end of a Y bar is its maxY, so start 10 with length 20 is
  // y 90..110 — never the mirrored y 10..30.
  const bounds = (await solidSnapshot(page)).modelBounds[0]!
  expect(bounds.minY).toBeCloseTo(90, 3)
  expect(bounds.maxY).toBeCloseTo(110, 3)
})

test('an inch project measures the polygon in inches', async ({ app, ui }) => {
  const { page } = app
  await prepareInchRoundBarWithRotary(page)
  await switchToAround(page)

  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  // Default across flats is 0.75 × the 0.5 in bar diameter.
  await expect(ui.rotarySolid.field(page, 'across-flats')).toHaveValue('0.375')
  await ui.rotarySolid.field(page, 'start').fill('0.25')
  await ui.rotarySolid.field(page, 'length').fill('1')
  await ui.rotarySolid.field(page, 'sides').fill('6')
  await ui.rotarySolid.field(page, 'across-flats').fill('0.3')
  await ui.rotarySolid.field(page, 'rotation').fill('0')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  const bounds = (await solidSnapshot(page)).modelBounds[0]!
  expect(bounds.minX).toBeCloseTo(0.25, 4)
  expect(bounds.maxX).toBeCloseTo(1.25, 4)
  expect(bounds.maxZ - bounds.minZ).toBeCloseTo(0.3, 4)
})

test('the dialog has no Tool field and creation needs no tool', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  // Only a V-bit exists: the old flow refused, the canned model does not care.
  await seedTools(page, [
    { ...defaultTool('mm', 2), id: 't-v', name: 'V-bit 60', type: 'v_bit', vBitAngle: 60, diameter: 6 },
  ])
  await switchToAround(page)
  const baseline = await solidSnapshot(page)

  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await expect(ui.rotarySolid.dialog(page).locator('.rotary-panel__tool')).toHaveCount(0)
  await expect(ui.rotarySolid.dialog(page).locator('.ui-select')).toHaveCount(0)
  await ui.rotarySolid.field(page, 'start').fill('0')
  await ui.rotarySolid.field(page, 'length').fill('20')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  const created = await solidSnapshot(page)
  expect(created.featureCount).toBe(baseline.featureCount + 1)
  expect(created.operationCount).toBe(baseline.operationCount)
  expect(created.toolCount).toBe(baseline.toolCount)
})

test('the polygon inline bounds refuse bad input and Cancel creates nothing', async ({ app, ui }) => {
  const { page } = app
  const bar = await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  const baseline = await solidSnapshot(page)

  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  // Across flats beyond the bar's across-corners ceiling: refused inline.
  const ceiling = bar.diameter * Math.cos(Math.PI / 6)
  await ui.rotarySolid.field(page, 'across-flats').fill(String(ceiling + 1))
  await expect(ui.rotarySolid.error(page)).toContainText('Across flats cannot exceed')
  await expect(ui.rotarySolid.createButton(page)).toBeDisabled()

  // Sides outside 3..64 are refused inline.
  await ui.rotarySolid.field(page, 'across-flats').fill('10')
  await ui.rotarySolid.field(page, 'sides').fill('2')
  await expect(ui.rotarySolid.error(page)).toContainText('whole number')
  await expect(ui.rotarySolid.createButton(page)).toBeDisabled()

  // A start and length beyond the bar are refused inline.
  await ui.rotarySolid.field(page, 'sides').fill('6')
  await ui.rotarySolid.field(page, 'start').fill('100')
  await ui.rotarySolid.field(page, 'length').fill('40')
  await expect(ui.rotarySolid.error(page)).toContainText('fit inside the bar')
  await expect(ui.rotarySolid.createButton(page)).toBeDisabled()

  // None of it touched the project.
  expect((await solidSnapshot(page)).historyPast).toBe(baseline.historyPast)
  await ui.rotarySolid.cancelButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })
})

test('turning the stock or leaving Around while a solid dialog is open creates nothing', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  const baseline = await solidSnapshot(page)

  // Round → square while the polygon form is open: the form closes with the
  // context it was measured against and nothing is posted.
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await ui.rotarySolid.field(page, 'length').fill('10')
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    useProjectStore.getState().setStockShape('square')
  })
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  await openCreationDrawer(page)
  await expect(ui.rotarySolid.turnButton(page)).toBeVisible()
  const afterFlip = await solidSnapshot(page)

  // Leaving Around with the Turn form open closes it; returning mounts a
  // fresh, closed one and never resurrects the stale request.
  await ui.rotarySolid.turnButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await ui.rotarySolid.field(page, 'length').fill('10')
  await switchToTop(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  await switchToAround(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: afterFlip.folderCount,
    featureCount: afterFlip.featureCount,
    operationCount: afterFlip.operationCount,
    historyPast: afterFlip.historyPast,
  })
  expect(afterFlip.featureCount).toBe(baseline.featureCount)
})

test('Turn on a square blank creates the finished round target inside the real blank', async ({ app, ui }) => {
  const { page } = app
  const blank = await prepareMmSquareBlankWithRotary(page)
  await switchToAround(page)
  const baseline = await solidSnapshot(page)
  await openCreationDrawer(page)
  await expect(ui.rotarySolid.turnButton(page)).toBeVisible()
  await expect(ui.rotarySolid.polygonButton(page)).toBeVisible()

  await ui.rotarySolid.turnButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  // The diameter defaults to the blank side, and beyond it is refused.
  await expect(ui.rotarySolid.field(page, 'diameter')).toHaveValue(String(blank.side))
  await ui.rotarySolid.field(page, 'diameter').fill(String(blank.side + 1))
  await expect(ui.rotarySolid.error(page)).toContainText('cannot exceed')
  await expect(ui.rotarySolid.createButton(page)).toBeDisabled()

  await ui.rotarySolid.field(page, 'diameter').fill('20')
  await ui.rotarySolid.field(page, 'start').fill('10')
  await ui.rotarySolid.field(page, 'length').fill('30')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  const snapshot = await solidSnapshot(page)
  expect(snapshot.folderCount).toBe(baseline.folderCount)
  expect(snapshot.featureCount).toBe(baseline.featureCount + 1)
  expect(snapshot.operationCount).toBe(baseline.operationCount)
  expect(snapshot.historyPast).toBe(baseline.historyPast + 1)
  const bounds = snapshot.modelBounds[0]!
  expect(bounds.minX).toBeCloseTo(10, 3)
  expect(bounds.maxX).toBeCloseTo(40, 3)
  // The finished target is the requested cylinder on the blank's own pivot.
  expect(bounds.maxY - bounds.minY).toBeCloseTo(20, 1)
  expect((bounds.minY + bounds.maxY) / 2).toBeCloseTo(blank.side / 2, 1)
  // The real blank is untouched: still a square of side 25.
  const project = await getProject(page) as unknown as Project
  expect((project.stock as { shape?: string; thickness: number }).shape).toBe('square')
  expect((project.stock as { shape?: string; thickness: number }).thickness).toBeCloseTo(25, 6)
})

test('a Turn revolves a drawn half-profile and Refresh copies the edited source', async ({ app, ui }) => {
  test.setTimeout(90_000)
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await seedHalfProfile(page)
  await switchToAround(page)
  const baseline = await solidSnapshot(page)

  await openCreationDrawer(page)
  await ui.rotarySolid.turnButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await expect(ui.rotarySolid.profileTrigger(page)).toContainText('None — one plain diameter')
  // A drawn shape qualifies, so the empty-list hint stays away; None is still
  // selected, so Refresh has nothing to re-read and is hidden (item 16).
  await expect(ui.rotarySolid.profileHint(page)).toHaveCount(0)
  await expect(ui.rotarySolid.profileRefresh(page)).toHaveCount(0)
  await ui.rotarySolid.profileTrigger(page).click()
  await ui.rotarySolid.profileOption(page, 'Half profile').click()

  // The copied profile owns the extent and the diameter, so the fields are
  // read-only and show the spline's real numbers.
  await expect(ui.rotarySolid.field(page, 'start')).toHaveValue('20')
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue('40')
  await expect(ui.rotarySolid.field(page, 'diameter')).toHaveValue('15')
  await expect(ui.rotarySolid.field(page, 'start')).toBeDisabled()
  await expect(ui.rotarySolid.field(page, 'length')).toBeDisabled()
  await expect(ui.rotarySolid.field(page, 'diameter')).toBeDisabled()
  await expect(ui.rotarySolid.profile(page)).toContainText('Half profile')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  const created = await solidSnapshot(page)
  expect(created.featureCount).toBe(baseline.featureCount + 1)
  const firstBounds = created.modelBounds[0]!
  expect(firstBounds.minX).toBeCloseTo(20, 3)
  expect(firstBounds.maxX).toBeCloseTo(60, 3)
  expect(firstBounds.maxY - firstBounds.minY).toBeCloseTo(15, 1)

  // Editing the source is not a live link: the Turn keeps its copy until
  // Refresh re-reads the spline, then it takes the new diameter.
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const state = useProjectStore.getState()
    const source = state.project.features.find((row) => row.name === 'Half profile')
    if (!source) throw new Error('the half-profile source exists')
    state.updateFeature(source.id, {
      sketch: {
        profile: {
          start: { x: 20, y: 12.5 },
          segments: [
            { type: 'line', to: { x: 30, y: 8 } },
            { type: 'line', to: { x: 60, y: 8 } },
            { type: 'line', to: { x: 60, y: 12.5 } },
          ],
          closed: false,
        },
        origin: { x: 0, y: 0 },
        orientationAngle: 0,
        dimensions: [],
        constraints: [],
      },
    })
  })

  await openPropertiesShape(page)
  await page.getByRole('button', { name: /^Edit turn/ }).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await expect(ui.rotarySolid.field(page, 'diameter')).toHaveValue('15')
  await expect(ui.rotarySolid.profileRefresh(page)).toBeEnabled()
  await ui.rotarySolid.profileRefresh(page).click()
  await expect(ui.rotarySolid.field(page, 'diameter')).toHaveValue('9')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  const refreshed = await solidSnapshot(page)
  expect(refreshed.modelBounds[0]!.maxY - refreshed.modelBounds[0]!.minY).toBeCloseTo(9, 1)

  // Deleting the source cannot break the copy; Refresh is disabled with the
  // reason instead of silently doing nothing.
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const state = useProjectStore.getState()
    const source = state.project.features.find((row) => row.name === 'Half profile')
    if (source) state.deleteFeature(source.id)
  })
  const turnId = refreshed.modelFeatureIds[0]!
  await page.locator(`.tree-row--feature[data-feature-id="${turnId}"]`).click()
  await openPropertiesShape(page)
  await page.getByRole('button', { name: /^Edit turn/ }).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await expect(ui.rotarySolid.profileRefresh(page)).toBeDisabled()
  await expect(ui.rotarySolid.profileRefresh(page)).toHaveAttribute('title', /no longer exists/)
  await expect(ui.rotarySolid.profileMissing(page)).toContainText('no longer exists')
  await page.keyboard.press('Escape')
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
})

test('the Turn profile field explains an empty list and Turn creates from Top', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  // No drawn shape yet: the picker said "None — one plain diameter" with no
  // hint, so the panel now says what to draw (item 16) and shows the picture
  // that explains the profile (item 17).
  await switchToTop(page)
  await openCreationDrawer(page)
  await ui.rotarySolid.turnButton(page).click()
  const panel = ui.rotarySolid.dialog(page)
  await expect(panel).toBeVisible()
  await expect(ui.rotarySolid.profileTrigger(page)).toContainText('None — one plain diameter')
  await expect(ui.rotarySolid.profileHint(page)).toContainText('Draw a half profile')
  await expect(ui.rotarySolid.profileRefresh(page)).toHaveCount(0)
  await expect(ui.rotarySolid.profileFigure(page).locator('svg')).toHaveAttribute('aria-label', /half profile/i)
  await expect(ui.rotarySolid.profileFigure(page).locator('figcaption')).not.toBeEmpty()

  // Creating on Top is allowed and writes the same bar model (item 20): the
  // band is measured from the chuck end exactly as it is on Around.
  const baseline = await solidSnapshot(page)
  await ui.rotarySolid.field(page, 'start').fill('10')
  await ui.rotarySolid.field(page, 'length').fill('30')
  await ui.rotarySolid.field(page, 'diameter').fill('20')
  await expect(ui.rotarySolid.createButton(page)).toBeEnabled()
  await ui.rotarySolid.createButton(page).click()
  await expect(panel).toBeHidden()

  const created = await solidSnapshot(page)
  expect(created.featureCount).toBe(baseline.featureCount + 1)
  expect(created.operationCount).toBe(baseline.operationCount)
  expect(created.historyPast).toBe(baseline.historyPast + 1)
  const bounds = created.modelBounds[0]!
  expect(bounds.minX).toBeCloseTo(10, 3)
  expect(bounds.maxX).toBeCloseTo(40, 3)
  expect(bounds.maxY - bounds.minY).toBeCloseTo(20, 1)
})

test('Edit polygon… reopens the dialog and a parameter change rebuilds the mesh', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await ui.rotarySolid.field(page, 'start').fill('10')
  await ui.rotarySolid.field(page, 'length').fill('20')
  await ui.rotarySolid.field(page, 'sides').fill('6')
  await ui.rotarySolid.field(page, 'across-flats').fill('15')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  const before = await solidSnapshot(page)
  expect(before.modelVertexCounts).toEqual([12])
  const dialog = ui.rotarySolid.dialog(page)

  // Properties shows the model's parameters on its summary line.
  await openPropertiesShape(page)
  const summary = page.getByTestId('canned-shape-summary')
  await expect(summary).toContainText('Polygon')
  await expect(summary).toContainText('start 10')
  await expect(summary).toContainText('across flats 15')
  await expect(summary).toContainText('rotation 0°')

  // A Polygon has no Z range either: its height is the regenerated mesh's, set
  // by the across-flats size in the dialog (issue #1112 rt6-a, item 39), and no
  // read-only line repeats the across flats its summary already shows, with the
  // Z the flats reach (rt7-b).
  const polygonInstance = page.locator('.panel-properties').getByRole('button', { name: 'Instance', exact: true })
  if ((await polygonInstance.getAttribute('aria-expanded')) !== 'true') await polygonInstance.click()
  await expect(polygonInstance).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.properties-panel .z-range-slider')).toHaveCount(0)
  await expect(page.getByTestId('canned-z-source')).toHaveCount(0)

  // The selected canned model shows the generic Properties Edit button; it
  // reopens the same typed dialog with the stored numbers.
  await page.getByRole('button', { name: /^Edit polygon/ }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.canvas-workflow-panel__title')).toContainText('Edit polygon')
  await expect(ui.rotarySolid.field(page, 'start')).toHaveValue('10')
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue('20')
  await expect(ui.rotarySolid.field(page, 'sides')).toHaveValue('6')

  await ui.rotarySolid.field(page, 'sides').fill('8')
  await ui.rotarySolid.field(page, 'across-flats').fill('10')
  await ui.rotarySolid.field(page, 'rotation').fill('22.5')
  await ui.rotarySolid.createButton(page).click()
  await expect(dialog).toBeHidden()

  const after = await solidSnapshot(page)
  expect(after.featureCount).toBe(before.featureCount)
  expect(after.operationCount).toBe(before.operationCount)
  expect(after.historyPast).toBe(before.historyPast + 1)
  expect(after.modelVertexCounts).toEqual([16])
  await expect(summary).toContainText('across flats 10')
  await expect(summary).toContainText('rotation 22.5°')
  const bounds = after.modelBounds[0]!
  expect(bounds.maxZ - bounds.minZ).toBeCloseTo(10 / Math.cos(Math.PI / 8), 3)
  expect(bounds.minX).toBeCloseTo(10, 3)
  expect(bounds.maxX).toBeCloseTo(30, 3)
})

// ── rt6-c: a Thread floats on its Turn and follows it ───────────────
//
// Frank: "I am still not sure if I can verify that the thread floats on top of
// turn and it changes if I change turn diameter." A Thread under a Turn is
// placed on the Turn's surface, an Edit turn… diameter change moves it in the
// same history entry, and both Shape summary lines say which surface and which Z
// they are on — the Thread's own line carrying its Depth since rt7-d.

test('a Thread follows the Turn under it, and both summary lines name the surface', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)

  // A Ø20 Turn on a Ø25 bar: the turning axis is Z 12.5, so its surface is
  // Z 22.5.
  await openRotarySolidEntry(page, ui, 'turn')
  await ui.rotarySolid.field(page, 'start').fill('5')
  await ui.rotarySolid.field(page, 'length').fill('30')
  await ui.rotarySolid.field(page, 'diameter').fill('20')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  await openPropertiesShape(page)
  const summary = page.getByTestId('canned-shape-summary')
  await expect(summary).toContainText('Ø20')
  await expect(summary).toContainText('surface at Z 22.5')

  // One Thread wholly on that Turn, 1 mm deep.
  await openRotaryEntry(page, ui, 'thread')
  await ui.rotary.field(page, 'start').fill('10')
  await ui.rotary.field(page, 'length').fill('10')
  await ui.rotary.field(page, 'pitch').fill('2')
  await ui.rotary.field(page, 'depth').fill('1')
  await ui.rotary.createButton(page).click()
  await expect(ui.rotary.dialog(page)).toBeHidden()

  // Its one Shape line names the Turn, the diameter it measures from and that
  // surface's Z, and its stored span starts there — not on the bar (rt6-c,
  // rt7-d).
  await openPropertiesShape(page)
  await openPropertiesInstance(page)
  await expect(page.getByTestId('canned-shape-summary')).toContainText(
    'Thread · 1-start · pitch 2 · length 10 '
      + '· depth 1 mm below Turn (Ø 20 mm, surface at Z 22.5)',
  )
  await expect(page.getByTestId('canned-z-source')).toHaveCount(0)
  const threadId = (await rotarySnapshot(page)).featureId!
  const beforeThread = await storedSpan(page, threadId)
  expect(beforeThread.zTop).toBeCloseTo(22.5, 6)
  expect(beforeThread.zBottom).toBeCloseTo(21.5, 6)

  // Edit turn… → Ø10 moves the radius 5 mm inward; the Thread moves with it.
  const turnId = (await solidSnapshot(page)).modelFeatureIds[0]!
  await page.locator(`.tree-row--feature[data-feature-id="${turnId}"]`).click()
  await openPropertiesShape(page)
  await page.getByRole('button', { name: /^Edit turn/ }).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await ui.rotarySolid.field(page, 'diameter').fill('10')
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()

  await expect(page.getByTestId('canned-shape-summary')).toContainText('Ø10')
  await expect(page.getByTestId('canned-shape-summary')).toContainText('surface at Z 17.5')
  await page.locator(`.tree-row--feature[data-feature-id="${threadId}"]`).click()
  await openPropertiesShape(page)
  await openPropertiesInstance(page)
  await expect(page.getByTestId('canned-shape-summary'))
    .toContainText('below Turn (Ø 10 mm, surface at Z 17.5)')
  await expect(page.getByTestId('canned-z-source')).toHaveCount(0)
  const afterThread = await storedSpan(page, threadId)
  expect(afterThread.zTop).toBeCloseTo(17.5, 6)
  expect(afterThread.zTop - beforeThread.zTop).toBeCloseTo(-5, 6)
  expect(afterThread.zBottom).toBeCloseTo(16.5, 6)

  // The Turn edit and the Thread move are one history entry: undo restores both.
  await undo(page)
  await page.locator(`.tree-row--feature[data-feature-id="${turnId}"]`).click()
  await openPropertiesShape(page)
  await expect(page.getByTestId('canned-shape-summary')).toContainText('Ø20')
  await expect(page.getByTestId('canned-shape-summary')).toContainText('surface at Z 22.5')
  await page.locator(`.tree-row--feature[data-feature-id="${threadId}"]`).click()
  await openPropertiesShape(page)
  await openPropertiesInstance(page)
  await expect(page.getByTestId('canned-shape-summary'))
    .toContainText('below Turn (Ø 20 mm, surface at Z 22.5)')
  await expect(page.getByTestId('canned-z-source')).toHaveCount(0)
  const undoneThread = await storedSpan(page, threadId)
  expect(undoneThread.zTop).toBeCloseTo(22.5, 6)
  expect(undoneThread.zBottom).toBeCloseTo(21.5, 6)
})


// ── C2-U2F: review corrections (#1016) ───────────────────────────────
//
// Seven findings from the independent UI review, each pinned to behaviour the
// user can reach: a form must never survive a change to the physical context it
// was measured against, its defaults must be the stock's real numbers, the
// workflow must not be offered where the store refuses it, and a stale refusal
// must not outlive the request it described.

test('a solid form is dropped when the bar, units, document or face behind it change', async ({ app, ui }) => {
  test.setTimeout(120_000)
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await seedFluteTools(page)
  await switchToAround(page)
  const baseline = await solidSnapshot(page)
  await openCreationDrawer(page)

  // ── face change ──
  // Leaving Around closes the form (a new face is a new context); coming back
  // must not resurrect one whose numbers were typed on the same bar but a
  // different face of the workflow. The Turn/Polygon entries themselves stay
  // available on Top and Bottom (issue #1112 rt2-b item 20).
  await openRotarySolidEntry(page, ui, 'polygon')
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await ui.rotarySolid.field(page, 'length').fill('9')
  await switchToTop(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  await switchToAround(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })

  // ── units conversion ──
  // The old numbers were millimetres; after the conversion the same text would
  // be inches, so the form must open again with the converted default instead.
  await openCreationDrawer(page)
  await openRotarySolidEntry(page, ui, 'polygon')
  await ui.rotarySolid.field(page, 'length').fill('7')
  await convertUnits(page, 'inch')
  const afterUnits = await solidSnapshot(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: afterUnits.folderCount,
    featureCount: afterUnits.featureCount,
    operationCount: afterUnits.operationCount,
    historyPast: afterUnits.historyPast,
  })
  expect(afterUnits.folderCount).toBe(baseline.folderCount)
  const inchBar = await liveBar(page)
  expect(inchBar.units).toBe('inch')
  await openRotarySolidEntry(page, ui, 'polygon')
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue(String(inchBar.length))
  await expect(ui.rotarySolid.field(page, 'length')).not.toHaveValue('7')
  await expect(ui.rotarySolid.field(page, 'across-flats')).toHaveValue(String(inchBar.thickness * 0.75))
  await expect(ui.rotarySolid.error(page)).toHaveCount(0)
  await ui.rotarySolid.cancelButton(page).click()

  // ── same-shaped document replacement ──
  // A load increments the store's document session even when the new file has
  // the same bar, so the request belongs to the replaced project, not this one.
  const replaced = await getProject(page)
  await openRotarySolidEntry(page, ui, 'polygon')
  await ui.rotarySolid.field(page, 'length').fill('2')
  await seedProject(page, JSON.stringify({
    ...replaced,
    meta: { ...(replaced.meta as Record<string, unknown>), name: 'Another inch bar' },
  }))
  const afterLoad = await solidSnapshot(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: afterLoad.folderCount,
    featureCount: afterLoad.featureCount,
    operationCount: afterLoad.operationCount,
    historyPast: afterLoad.historyPast,
  })
  // A saved file carries the workspace on a real setup, not the provisional
  // Around the form was opened on, so the Around job is re-entered as well.
  await switchToAround(page)
  await openCreationDrawer(page)
  await expect(ui.rotarySolid.polygonButton(page)).toBeVisible()
  await openRotarySolidEntry(page, ui, 'polygon')
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue(String(inchBar.length))
  await expect(ui.rotarySolid.field(page, 'length')).not.toHaveValue('2')
  await ui.rotarySolid.cancelButton(page).click()

  // ── bar axis and diameter ──
  await convertUnits(page, 'mm')
  await openRotarySolidEntry(page, ui, 'polygon')
  await ui.rotarySolid.field(page, 'length').fill('5')
  await editRoundBar(page, { axis: 'y' })
  const afterAxis = await solidSnapshot(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: afterAxis.folderCount,
    featureCount: afterAxis.featureCount,
    operationCount: afterAxis.operationCount,
    historyPast: afterAxis.historyPast,
  })
  await openRotarySolidEntry(page, ui, 'polygon')
  const reaimed = await liveBar(page)
  expect(reaimed.axis).toBe('y')
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue(String(reaimed.length))
  await expect(ui.rotarySolid.field(page, 'length')).not.toHaveValue('5')
  await ui.rotarySolid.cancelButton(page).click()
  await editRoundBar(page, { axis: 'x' })

  await openRotarySolidEntry(page, ui, 'polygon')
  await ui.rotarySolid.field(page, 'length').fill('5')
  await editRoundBar(page, { diameter: 30 })
  const afterDiameter = await solidSnapshot(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: afterDiameter.folderCount,
    featureCount: afterDiameter.featureCount,
    operationCount: afterDiameter.operationCount,
    historyPast: afterDiameter.historyPast,
  })
  await openRotarySolidEntry(page, ui, 'polygon')
  const resizedBar = await liveBar(page)
  expect(resizedBar.thickness).toBeCloseTo(30, 6)
  await expect(ui.rotarySolid.field(page, 'across-flats')).toHaveValue(String(resizedBar.thickness * 0.75))
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue(String(resizedBar.length))
  await ui.rotarySolid.cancelButton(page).click()

  // ── bar length and machine origin ──
  // The endpoints are mapped from the bar's live box and the record carries
  // the machine origin, so either one changing invalidates the request too.
  await openRotarySolidEntry(page, ui, 'polygon')
  await ui.rotarySolid.field(page, 'length').fill('4')
  await editRoundBar(page, { length: 100 })
  const afterLength = await solidSnapshot(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: afterLength.folderCount,
    featureCount: afterLength.featureCount,
    operationCount: afterLength.operationCount,
    historyPast: afterLength.historyPast,
  })
  await openRotarySolidEntry(page, ui, 'polygon')
  const shortened = await liveBar(page)
  expect(shortened.length).toBeCloseTo(100, 6)
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue(String(shortened.length))
  await expect(ui.rotarySolid.field(page, 'length')).not.toHaveValue('4')
  await ui.rotarySolid.cancelButton(page).click()

  await openRotarySolidEntry(page, ui, 'polygon')
  await ui.rotarySolid.field(page, 'length').fill('4')
  await page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const state = useProjectStore.getState()
    state.setOrigin({ ...state.project.origin, x: state.project.origin.x + 5 })
  })
  const afterOrigin = await solidSnapshot(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: afterOrigin.folderCount,
    featureCount: afterOrigin.featureCount,
    operationCount: afterOrigin.operationCount,
    historyPast: afterOrigin.historyPast,
  })
  await openRotarySolidEntry(page, ui, 'polygon')
  await expect(ui.rotarySolid.field(page, 'length')).not.toHaveValue('4')
  await ui.rotarySolid.cancelButton(page).click()

  // ── the square form follows the same rule ──
  await prepareMmSquareBlankWithRotary(page)
  await switchToAround(page)
  const squareBaseline = await solidSnapshot(page)
  await openCreationDrawer(page)
  await openRotarySolidEntry(page, ui, 'turn')
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  await ui.rotarySolid.field(page, 'length').fill('5')
  await editSquareSide(page, 30)
  const afterSide = await solidSnapshot(page)
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: afterSide.folderCount,
    featureCount: afterSide.featureCount,
    operationCount: afterSide.operationCount,
    historyPast: afterSide.historyPast,
  })
  expect(afterSide.folderCount).toBe(squareBaseline.folderCount)
  await openRotarySolidEntry(page, ui, 'turn')
  await expect(ui.rotarySolid.field(page, 'diameter')).toHaveValue('30')
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue('120')
  await expect(ui.rotarySolid.field(page, 'length')).not.toHaveValue('5')
  await expect(ui.rotarySolid.error(page)).toHaveCount(0)
  await ui.rotarySolid.cancelButton(page).click()
})

/**
 * How far a stored Float32 ring vertex may sit off the requested radius. The
 * persisted positions are Float32: a point at a ~20 mm coordinate is rounded
 * to the nearest representable value, which moves it by at most half an ulp
 * (~1e-6) per coordinate, so its distance from the axis is off by ~1.3e-6 at
 * worst (measured 1.03e-6 here). 1e-5 leaves that rounding margin without
 * admitting a genuinely different radius — the bug this replaced was a ~1e-3
 * bbox shortfall.
 */
const STORED_RADIAL_FLOAT32_SLACK = 1e-5

interface StoredSolidRadialSummary {
  /** Vertices in the persisted mesh; never zero (the helper throws otherwise). */
  vertexCount: number
  /** Distinct axial coordinates of the stored vertices, ascending: the ring ends. */
  ringAlongs: number[]
  /** Vertices on each ring, in the same order as `ringAlongs`. */
  ringVertexCounts: number[]
  /** Closest stored vertex to the bar's axis in the YZ plane. */
  minRadial: number
  /** Farthest stored vertex from the bar's axis in the YZ plane. */
  maxRadial: number
}

/**
 * Measure the **created model's persisted mesh**, read back through the same
 * deserialize seam a reload uses (`project.modelAssets` → `deserializeImportedMesh`),
 * so this asserts the geometry that would be saved, not a fresh builder call.
 *
 * A round finished target on a square blank is emitted as exactly two rings of
 * vertices on the requested radius, with no cap-centre vertices. Grouping the
 * stored vertices by their axial coordinate therefore yields the two ends and
 * each ring's vertex count; the min/max distance from the bar's true pivot
 * covers **every** vertex in one bound. The caller compares that against
 * `side / 2`; the bbox across a finite-sided ring is a chord, not the diameter,
 * which is why it cannot stand in for the radius.
 */
async function storedSolidRadialSummary(page: Page): Promise<StoredSolidRadialSummary> {
  return page.evaluate(async () => {
    const { useProjectStore } = await window.__pcImport('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const { deserializeImportedMesh } = await window.__pcImport('/src/engine/importedMesh.ts') as typeof import('../src/engine/importedMesh')
    const { isSquareStock } = await window.__pcImport('/src/types/barStock.ts') as typeof import('../src/types/barStock')
    const { getStockBounds } = await window.__pcImport('/src/types/project.ts') as typeof import('../src/types/project')

    const project = useProjectStore.getState().project
    const models = project.features.filter((feature) => project.featureDefinitions[feature.definitionId]?.kind === 'stl')
    if (models.length !== 1) throw new Error(`e2e: expected the one created model, found ${models.length}`)
    const model = models[0]
    const assetId = project.featureDefinitions[model.definitionId]?.stl?.meshAssetId
    if (!assetId) throw new Error('e2e: the created model has no stored mesh asset')
    const asset = project.modelAssets[assetId]
    if (!asset) throw new Error(`e2e: model asset ${assetId} is missing from the project`)
    const mesh = deserializeImportedMesh(asset)
    if (!mesh) throw new Error(`e2e: model asset ${assetId} does not deserialize`)
    if (mesh.positions.length === 0) throw new Error('e2e: the stored model mesh has no vertices')

    const stock = project.stock
    if (!isSquareStock(stock)) throw new Error('e2e: the blank is no longer square')
    const bounds = getStockBounds(stock)
    const axis = stock.axis === 'x' ? 'x' : 'y'
    // The cylinder axis is the blank's true pivot in both across and Z.
    const centre = axis === 'x' ? (bounds.minY + bounds.maxY) / 2 : (bounds.minX + bounds.maxX) / 2
    const pivotZ = stock.thickness / 2

    const ringSizes = new Map<number, number>()
    let minRadial = Number.POSITIVE_INFINITY
    let maxRadial = 0
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const along = axis === 'x' ? mesh.positions[i] : mesh.positions[i + 1]
      const across = axis === 'x' ? mesh.positions[i + 1] : mesh.positions[i]
      const up = mesh.positions[i + 2] - pivotZ
      ringSizes.set(along, (ringSizes.get(along) ?? 0) + 1)
      const radial = Math.hypot(across - centre, up)
      minRadial = Math.min(minRadial, radial)
      maxRadial = Math.max(maxRadial, radial)
    }

    const ringAlongs = [...ringSizes.keys()].sort((left, right) => left - right)
    return {
      vertexCount: mesh.positions.length / 3,
      ringAlongs,
      ringVertexCounts: ringAlongs.map((along) => ringSizes.get(along) ?? 0),
      minRadial,
      maxRadial,
    }
  })
}

test('awkward stock dimensions keep an exact default and still create', async ({ app, ui }) => {
  test.setTimeout(180_000)
  const { page } = app

  /** Seed one rotary bar project, the way the other C2 fixtures do. */
  const seedBar = async (
    units: 'mm' | 'inch',
    stock: ReturnType<typeof roundStock> | ReturnType<typeof squareStock>,
  ): Promise<void> => {
    const base = newProject(`awkward ${units}`, units)
    base.stock = stock
    base.meta.projectType = 'rotary'
    base.meta.machineDefinitions = [ROTARY_MACHINE]
    base.meta.selectedMachineId = 'grbl'
    base.tools = [{ ...defaultTool(units, 1), id: 't-flat', name: 'Flat 6', type: 'flat_endmill', diameter: units === 'mm' ? 6 : 0.25 }]
    await seedProject(page, JSON.stringify(base))
    await switchToAround(page)
  }

  // ── millimetres ──
  // Diameter 20.00006, length 23.70006. Four-decimal rounding made the length
  // default 23.7001, past the bar's own end, so the form opened refusing its
  // own default and Create could never be pressed.
  const mmBar = roundStock(20.00006, 23.70006, 'x')
  await seedBar('mm', mmBar)
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue(String(23.70006))
  await expect(ui.rotarySolid.field(page, 'across-flats')).toHaveValue(String(20.00006 * 0.75))
  await expect(ui.rotarySolid.error(page)).toHaveCount(0)
  await expect(ui.rotarySolid.createButton(page)).toBeEnabled()
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
  const mmCreated = (await solidSnapshot(page)).modelBounds[0]!
  expect(mmCreated.maxX - mmCreated.minX).toBeCloseTo(23.70006, 3)
  expect(mmCreated.maxZ - mmCreated.minZ).toBeCloseTo(20.00006 * 0.75, 3)

  // ── inches ──
  // The same failure in inch units: 4.70006 rounds to 4.7001.
  const inchBar = roundStock(0.80001, 4.70006, 'x')
  await seedBar('inch', inchBar)
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue(String(4.70006))
  await expect(ui.rotarySolid.field(page, 'across-flats')).toHaveValue(String(0.80001 * 0.75))
  await expect(ui.rotarySolid.error(page)).toHaveCount(0)
  await expect(ui.rotarySolid.createButton(page)).toBeEnabled()
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
  const inchCreated = (await solidSnapshot(page)).modelBounds[0]!
  expect(inchCreated.maxX - inchCreated.minX).toBeCloseTo(4.70006, 4)

  // ── the square form's finished-diameter default ──
  // A 20.00006 side would have defaulted to 20.0001, past the side it may not
  // exceed, so the square-to-round form also opened disabled.
  const blank = squareStock(20.00006, 23.70006, 'x')
  await seedBar('mm', blank)
  await openCreationDrawer(page)
  await ui.rotarySolid.turnButton(page).click()
  await expect(ui.rotarySolid.field(page, 'diameter')).toHaveValue(String(20.00006))
  await expect(ui.rotarySolid.field(page, 'length')).toHaveValue(String(23.70006))
  await expect(ui.rotarySolid.error(page)).toHaveCount(0)
  await expect(ui.rotarySolid.createButton(page)).toBeEnabled()
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
  const squareCreated = (await solidSnapshot(page)).modelBounds[0]!
  expect(squareCreated.maxX - squareCreated.minX).toBeCloseTo(23.70006, 3)

  // The finished target physically: every stored vertex must sit on the
  // requested radius (side / 2) about the blank's own pivot. A finite-sided
  // ring's bbox across is a chord of the circle, not the diameter, so it
  // cannot stand in for the radius.
  const radial = await storedSolidRadialSummary(page)
  const blankBounds = getProfileBounds(blank.profile)
  const finishedRadius = blank.thickness / 2
  expect(radial.vertexCount).toBeGreaterThan(0)
  // Exactly two rings, equal and non-empty: no cap-centre vertices ride along.
  expect(radial.ringAlongs).toHaveLength(2)
  expect(radial.ringVertexCounts).toHaveLength(2)
  expect(radial.ringVertexCounts[0]).toBeGreaterThan(0)
  expect(radial.ringVertexCounts[1]).toBe(radial.ringVertexCounts[0])
  expect(radial.ringVertexCounts[0] + radial.ringVertexCounts[1]).toBe(radial.vertexCount)
  // Both axial ends are the blank's own absolute along ends.
  expect(radial.ringAlongs[0]).toBeCloseTo(blankBounds.minX, 5)
  expect(radial.ringAlongs[1]).toBeCloseTo(blankBounds.maxX, 5)
  // min/max over the stored vertices covers every one of them.
  expect(radial.minRadial).toBeGreaterThanOrEqual(finishedRadius - STORED_RADIAL_FLOAT32_SLACK)
  expect(radial.maxRadial).toBeLessThanOrEqual(finishedRadius + STORED_RADIAL_FLOAT32_SLACK)

  // Creating the round target never rewrites the real square blank.
  const preserved = await liveBar(page)
  expect(preserved.shape).toBe('square')
  expect(preserved.axis).toBe('x')
  expect(preserved.thickness).toBe(blank.thickness)
  expect(preserved.length).toBeCloseTo(blankBounds.maxX - blankBounds.minX, 6)
})

test('a loaded non-rotary file offers no Around solid, and restoring the type brings it back', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await seedFluteTools(page)
  await switchToAround(page)
  const baseline = await solidSnapshot(page)
  // A saved file never stores the provisional Around id, so the fixture that a
  // loaded file can actually contain has a real Around setup and that setup
  // active — the state the review found the command appearing in.
  const before = await getProject(page)
  const setups = before.setups as Array<Record<string, unknown>>
  const aroundProject = {
    ...before,
    setups: [...setups, { ...setups[0], id: 'around', name: 'Around', kind: 'around', orientation: { axis: 'x', angleDeg: 0 } }],
    activeSetupId: 'around',
  }
  const asMilling = {
    ...aroundProject,
    meta: { ...(aroundProject.meta as Record<string, unknown>), projectType: 'milling' },
  }

  // A form open across the workflow change must not create anything or survive.
  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await ui.rotarySolid.field(page, 'length').fill('5')
  await seedProject(page, JSON.stringify(asMilling))
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
  // The loaded file retains its bar and its Around setup as the workspace face…
  expect(await activeFaceOf(page)).toBe('around')
  // …but the bar workflow is unavailable, so both entries keep their place in
  // the drawer and say what is missing instead of vanishing (issue #1112 rt3-d
  // item 31). Nothing is created or offered by them: they are disabled, so the
  // no-mutation assertions below still hold.
  await openCreationDrawer(page)
  for (const entry of [ui.rotarySolid.polygonButton(page), ui.rotarySolid.turnButton(page)]) {
    await expect(entry).toBeVisible()
    await expect(entry).toBeDisabled()
    await expect(entry).toHaveAttribute('title', 'Needs a bar in a rotary project')
  }
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })

  // The same file opened with its rotary type restores the command, with a
  // fresh closed form — never the one that was open before the change.
  await seedProject(page, JSON.stringify(aroundProject))
  await openCreationDrawer(page)
  for (const entry of [ui.rotarySolid.polygonButton(page), ui.rotarySolid.turnButton(page)]) {
    await expect(entry).toBeVisible()
    await expect(entry).toBeEnabled()
    await expect(entry).not.toHaveAttribute('title', 'Needs a bar in a rotary project')
  }
  await expect(ui.rotarySolid.dialog(page)).toHaveCount(0)
})

test('an inline refusal disappears when the request it described is corrected', async ({ app, ui }) => {
  const { page } = app
  await prepareMmRoundBarWithRotary(page)
  await switchToAround(page)
  const baseline = await solidSnapshot(page)

  await openCreationDrawer(page)
  await ui.rotarySolid.polygonButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeVisible()
  // A polygon wider than the bar is refused by the form itself; nothing is
  // posted while the reason is on screen.
  await ui.rotarySolid.field(page, 'across-flats').fill('30')
  await expect(ui.rotarySolid.error(page)).toContainText('Across flats cannot exceed')
  await expect(ui.rotarySolid.createButton(page)).toBeDisabled()
  expect(await solidSnapshot(page)).toMatchObject({
    folderCount: baseline.folderCount,
    featureCount: baseline.featureCount,
    operationCount: baseline.operationCount,
    historyPast: baseline.historyPast,
  })

  // Correcting the value clears the reason immediately: it described the
  // request as it was, not the form now on screen.
  await ui.rotarySolid.field(page, 'across-flats').fill('10')
  await expect(ui.rotarySolid.error(page)).toHaveCount(0)
  await expect(ui.rotarySolid.createButton(page)).toBeEnabled()
  await ui.rotarySolid.createButton(page).click()
  await expect(ui.rotarySolid.dialog(page)).toBeHidden()
  const created = await solidSnapshot(page)
  expect(created.folderCount).toBe(baseline.folderCount)
  expect(created.featureCount).toBe(baseline.featureCount + 1)
  expect(created.operationCount).toBe(baseline.operationCount)
  expect(created.historyPast).toBe(baseline.historyPast + 1)
})

// ── Tablet geometry: the dialog must contain its own chrome ─────────────
//
// `toBeVisible()` and an element's own bounding box both pass for a control
// the dialog has clipped or pushed outside its frame: the box is reported in
// full while its pixels are cut off. These helpers compare the *complete*
// rectangle against the dialog and the viewport, then hit-test the centre and
// four points near the corners with `elementFromPoint`, so a control drawn
// outside its frame fails the test instead of passing on visibility alone.
//
// The header (title and close) and the footer actions are measured together
// from one frame snapshot and the footer is never scrolled into view first:
// `scrollIntoViewIfNeeded` on a clipped action can bring the whole frame into
// view and hide the regression (issue #1016 C1 correction, slice D2). Only a
// field or picker trigger inside the body may scroll, because the body is the
// one place scrolling is legitimate.

interface Box {
  x: number
  y: number
  width: number
  height: number
}

function inside(inner: Box, outer: Box, slack = 1): boolean {
  return (
    inner.x >= outer.x - slack &&
    inner.y >= outer.y - slack &&
    inner.x + inner.width <= outer.x + outer.width + slack &&
    inner.y + inner.height <= outer.y + outer.height + slack
  )
}

/** The centre and four points near the corners are all actually the element. */
async function expectUnoccluded(locator: Locator, label: string): Promise<void> {
  const missed = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const across = [0.5, 0.15, 0.85, 0.15, 0.85]
    const down = [0.5, 0.15, 0.15, 0.85, 0.85]
    const names = ['centre', 'top-left', 'top-right', 'bottom-left', 'bottom-right']
    const missedAt: string[] = []
    names.forEach((name, index) => {
      const top = document.elementFromPoint(
        rect.left + rect.width * across[index],
        rect.top + rect.height * down[index],
      )
      if (top === null || !(element === top || element.contains(top))) missedAt.push(name)
    })
    return missedAt
  })
  expect(missed, `${label} is unoccluded at its centre and corners`).toEqual([])
}

interface ChromeControl {
  label: string
  locator: Locator
}

/** The header, the title, the close button and both footer actions. */
/** Two chrome snapshots agree: nothing moved while the body scrolled. */
/** The header ends above the body, the body above the footer, all inside the frame. */
/**
 * A canvas panel's own chrome: its title and both actions. The rotary forms are
 * the page-level canvas panel the other canned shapes use since #1112 rt2-b, so
 * there is no dialog header, body or footer to measure — the panel and its
 * action row are the whole frame.
 */
function panelChrome(panel: Locator, cancel: Locator, create: Locator): ChromeControl[] {
  return [
    { label: 'title', locator: panel.locator('.canvas-workflow-panel__title') },
    { label: 'Cancel', locator: cancel },
    { label: 'Create', locator: create },
  ]
}

/** Every control is complete inside the panel and inside the viewport. */
async function expectPanelComplete(
  page: Page,
  panel: Locator,
  controls: ChromeControl[],
  label: string,
): Promise<Box> {
  const frame = await panel.boundingBox()
  expect(frame, `${label} panel has a layout box`).not.toBeNull()
  const viewport = page.viewportSize()
  expect(viewport, 'the test has a viewport').not.toBeNull()
  const screen = { x: 0, y: 0, width: viewport!.width, height: viewport!.height }
  expect(inside(frame!, screen), `${label} panel is complete inside the viewport`).toBe(true)
  for (const control of controls) {
    if (await control.locator.count() === 0) continue
    const box = await control.locator.boundingBox()
    expect(box, `${label} ${control.label} has a layout box`).not.toBeNull()
    expect(inside(box!, frame!), `${label} ${control.label} is complete inside the panel`).toBe(true)
    expect(inside(box!, screen), `${label} ${control.label} is complete inside the viewport`).toBe(true)
    await expectUnoccluded(control.locator, `${label} ${control.label}`)
  }
  return frame!
}

/**
 * Where the panel's fields are taller than the space it is given, the body is
 * the only scroller: its own offset moves while the title and the actions keep
 * the rectangles they opened with. A panel that pushed its actions out instead
 * would fail the chrome check above.
 *
 * `requireOverflow` is the short-window proof: it asserts the form really is
 * taller than the body before checking that scrolling works, so a test cannot
 * silently stop exercising the scroll path when the form gets shorter.
 */
async function expectPanelBodyScrolls(
  page: Page,
  panel: Locator,
  controls: ChromeControl[],
  label: string,
  options?: { requireOverflow?: boolean },
): Promise<void> {
  const before = await panel.evaluate((element) => {
    const body = element.querySelector('.canvas-workflow-panel__body') as HTMLElement | null
    return {
      scrollTop: body?.scrollTop ?? 0,
      clientHeight: body?.clientHeight ?? 0,
      scrollHeight: body?.scrollHeight ?? 0,
      frameScrollTop: (element as HTMLElement).scrollTop,
    }
  })
  expect(before.frameScrollTop, `${label} panel frame is not the scroller`).toBe(0)
  const overflows = before.scrollHeight > before.clientHeight
  if (options?.requireOverflow) {
    expect(overflows, `${label} body is taller than the space it is given`).toBe(true)
  }
  await panel.evaluate((element) => {
    const body = element.querySelector('.canvas-workflow-panel__body') as HTMLElement | null
    if (body !== null) body.scrollTop = body.scrollHeight
  })
  const after = await panel.evaluate((element) => {
    const body = element.querySelector('.canvas-workflow-panel__body') as HTMLElement | null
    return {
      scrollTop: body?.scrollTop ?? 0,
      frameScrollTop: (element as HTMLElement).scrollTop,
    }
  })
  expect(after.frameScrollTop, `${label} frame stays at scrollTop 0`).toBe(0)
  if (overflows) {
    expect(after.scrollTop, `${label} body owns the scroll`).toBeGreaterThan(0)
  } else {
    expect(after.scrollTop, `${label} a body that fits does not scroll`).toBe(0)
  }
  await expectPanelComplete(page, panel, controls, `${label} scrolled`)
}

/**
 * The panel caps its own height to the space **below its own top edge**, not to
 * the whole viewport (review finding 3). A page-level panel opens at the canvas
 * container's top, so a viewport-sized cap would let a tall form run past the
 * bottom of the window before its body began scrolling. The 12px is the same
 * margin the stylesheet subtracts.
 */
async function expectPanelCappedBelowItsTop(panel: Locator, label: string): Promise<void> {
  const geometry = await panel.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return {
      top: rect.top,
      bottom: rect.bottom,
      height: rect.height,
      maxHeight: Number.parseFloat(getComputedStyle(element).maxHeight),
      windowHeight: window.innerHeight,
    }
  })
  const available = geometry.windowHeight - geometry.top - 12
  expect(geometry.maxHeight, `${label} caps its height to the space below its own top`).toBeCloseTo(available, 0)
  expect(geometry.height, `${label} is never taller than that space`).toBeLessThanOrEqual(available + 1)
  expect(geometry.bottom, `${label} ends inside the window`).toBeLessThanOrEqual(geometry.windowHeight)
}

/**
 * Open a picker in the panel and prove the trigger and the open list are both
 * complete inside the panel and the viewport, then choose an option. The
 * trigger may legitimately be scrolled into the body first (it lives in the
 * scrolling body); the list is never scrolled into view, so a list the panel
 * cannot show in place fails instead of being rescued.
 */
async function expectPanelPickerComplete(
  page: Page,
  panel: Locator,
  trigger: Locator,
  option: Locator,
  chosen: string,
  label: string,
): Promise<void> {
  await trigger.scrollIntoViewIfNeeded()
  await expectPanelComplete(page, panel, [{ label: `${label} trigger`, locator: trigger }], label)
  await trigger.click()
  await expect(option).toBeVisible()
  await expectPanelComplete(page, panel, [{ label: `${label} option`, locator: option }], `${label} open`)
  await option.click()
  await expect(trigger).toContainText(chosen)
}

test.describe('tablet Thread and Flutes panels', () => {
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true })

  test('the tool rail opens both panels with reachable actions', async ({ app, ui }) => {
    const { page } = app
    await prepareMmRoundBarWithRotary(page)
    await switchToAround(page)

    // The rail variant of the entries carries the same stable command hook.
    await expect(rotaryEntry(page, ui, 'thread')).toBeVisible()
    await expect(rotaryEntry(page, ui, 'flutes')).toBeVisible()
    await rotaryEntry(page, ui, 'thread').click()

    const panel = ui.rotary.dialog(page)
    await expect(panel).toBeVisible()

    // The panel and its title plus both actions are complete at once, inside
    // the canvas panel the other canned shapes use.
    const frame = await expectPanelComplete(
      page,
      panel,
      panelChrome(panel, ui.rotary.cancelButton(page), ui.rotary.createButton(page)),
      'thread',
    )
    expect(frame.y, 'the panel starts on screen').toBeGreaterThanOrEqual(0)
    expect(frame.y + frame.height, 'the panel ends on screen').toBeLessThanOrEqual(820)

    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    // Closing returns focus to the canvas, the panel contract.
    const canvasFocused = await page.evaluate(() => document.activeElement?.classList.contains('sketch-canvas') ?? false)
    expect(canvasFocused).toBe(true)
  })

  test('both panels keep every action and picker complete', async ({ app, ui }) => {
    const { page } = app
    await prepareMmRoundBarWithRotary(page)
    await switchToAround(page)

    for (const kind of ['thread', 'flutes'] as const) {
      await openRotaryEntry(page, ui, kind)
      const panel = ui.rotary.dialog(page)
      await expect(panel).toBeVisible()

      const controls = panelChrome(panel, ui.rotary.cancelButton(page), ui.rotary.createButton(page))
      await expectPanelComplete(page, panel, controls, `${kind} fresh`)
      await expectPanelCappedBelowItsTop(panel, kind)

      // The one picker left is Direction: its trigger and its open list must
      // both be complete, and picking must leave the title and the actions
      // where they were (the panel has no dialog footer to scroll away).
      await expectPanelPickerComplete(
        page,
        panel,
        ui.rotary.directionTrigger(page),
        ui.rotary.directionOption(page, 'Left-hand'),
        'Left-hand',
        `${kind} Direction`,
      )
      await expectPanelComplete(page, panel, controls, `${kind} after pickers`)

      await expectPanelBodyScrolls(page, panel, controls, kind)

      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
    }
  })

  test('a Left flute created from the tablet panel reverses the hand and undoes in one step', async ({ app, ui }) => {
    const { page } = app
    await prepareMmRoundBarWithRotary(page)
    await switchToAround(page)
    const baseline = await rotarySnapshot(page)

    await openRotaryEntry(page, ui, 'flutes')
    const panel = ui.rotary.dialog(page)
    await expect(panel).toBeVisible()
    await ui.rotary.field(page, 'length').fill('30')
    await ui.rotary.field(page, 'count').fill('2')
    await ui.rotary.field(page, 'twist').fill('2')
    await ui.rotary.field(page, 'depth').fill('1')

    await ui.rotary.directionTrigger(page).click()
    await ui.rotary.directionOption(page, 'Left-hand').click()
    await expect(ui.rotary.directionTrigger(page)).toContainText('Left-hand')
    await expectPanelComplete(page, panel, panelChrome(panel, ui.rotary.cancelButton(page), ui.rotary.createButton(page)), 'Flutes Create')
    await ui.rotary.createButton(page).click()
    await expect(panel).toBeHidden()

    const geometry = await rotaryLineGeometry(page)
    expect(geometry.lineCount).toBe(2)
    expect(geometry.acrossPerLine.every((across) => across < 0)).toBe(true)
    expect((await rotarySnapshot(page)).params).toMatchObject({ twist: -2 })

    await undo(page)
    expect(await rotarySnapshot(page)).toMatchObject({
      folderCount: baseline.folderCount,
      featureCount: baseline.featureCount,
      operationCount: baseline.operationCount,
      historyPast: baseline.historyPast,
    })
  })
})

test.describe('tablet Thread and Flutes panels on a short viewport', () => {
  // A touch viewport below 500 px on its short side is a phone as far as
  // `isPhoneSizedTouchDevice` is concerned, and the app boots its "not
  // supported on phones" screen with no canvas at all, so this stays at 520.
  test.use({ viewport: { width: 1180, height: 520 }, hasTouch: true })

  test('both panels keep their actions and picker reachable at the tablet floor', async ({ app, ui }) => {
    const { page } = app
    await prepareMmRoundBarWithRotary(page)
    await switchToAround(page)

    for (const kind of ['thread', 'flutes'] as const) {
      await openRotaryEntry(page, ui, kind)
      const panel = ui.rotary.dialog(page)
      await expect(panel).toBeVisible()

      const controls = panelChrome(panel, ui.rotary.cancelButton(page), ui.rotary.createButton(page))
      await expectPanelComplete(page, panel, controls, `${kind} fresh`)
      // The panel opens at the canvas container's top, so its cap is the space
      // below that top — the reason a tall form can never end off screen
      // (review finding 3).
      await expectPanelCappedBelowItsTop(panel, kind)

      // Direction is the only picker left: its trigger and its open list must
      // both be complete, and picking must leave the title and the actions
      // where they were (review finding 4).
      await expectPanelPickerComplete(
        page,
        panel,
        ui.rotary.directionTrigger(page),
        ui.rotary.directionOption(page, 'Left-hand'),
        'Left-hand',
        `${kind} Direction`,
      )
      await expectPanelComplete(page, panel, controls, `${kind} after pickers`)

      // The body is the only scroller and the title and the actions keep their
      // rectangles. At this height the form happens to fit inside the cap, so
      // this case does not demand overflow; the short-window test below does,
      // where the same form is genuinely taller than the space it is given.
      await expectPanelBodyScrolls(page, panel, controls, kind)

      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
    }
  })
})

test.describe('Thread and Flutes panels on a short desktop window', () => {
  // A fine-pointer window this short is a normal small/split-screen window, and
  // it is where the rotary form is genuinely taller than the space below the
  // panel's top: the body has to scroll (review finding 4). The panel used to
  // be a dialog with a header and a footer, which needed the scroll already at
  // 520; the panel's own chrome is one row, so the shorter window is what
  // exercises the same path.
  test.use({ viewport: { width: 1180, height: 420 } })

  test('the body owns the scroll when the form is taller than the panel', async ({ app, ui }) => {
    const { page } = app
    await prepareMmRoundBarWithRotary(page)
    await switchToAround(page)

    for (const kind of ['thread', 'flutes'] as const) {
      await openRotaryEntry(page, ui, kind)
      const panel = ui.rotary.dialog(page)
      await expect(panel).toBeVisible()

      const controls = panelChrome(panel, ui.rotary.cancelButton(page), ui.rotary.createButton(page))
      await expectPanelComplete(page, panel, controls, `${kind} fresh`)
      await expectPanelCappedBelowItsTop(panel, kind)
      await expectPanelBodyScrolls(page, panel, controls, kind, { requireOverflow: true })

      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
    }
  })
})

/** True when the focused element matches `selector` and sits inside the solid panel. */
async function solidPanelHasFocus(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((sel) => {
    const active = document.activeElement
    return active instanceof HTMLElement
      && active.matches(sel)
      && active.closest('.rotary-solid-panel') !== null
  }, selector)
}

test.describe('tablet solid panels', () => {
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true })

  test('both solid panels keep their actions complete', async ({ app, ui }) => {
    const { page } = app
    await prepareMmRoundBarWithRotary(page)
    await seedFluteTools(page)
    await switchToAround(page)

    // Polygon, on a round bar.
    await openCreationDrawer(page)
    await ui.rotarySolid.polygonButton(page).click()
    const panel = ui.rotarySolid.dialog(page)
    await expect(panel).toBeVisible()
    await expectPanelComplete(
      page,
      panel,
      panelChrome(panel, ui.rotarySolid.cancelButton(page), ui.rotarySolid.createButton(page)),
      'polygon fresh',
    )
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()

    // Square to round, on a real blank.
    await prepareMmSquareBlankWithRotary(page)
    await switchToAround(page)
    await openCreationDrawer(page)
    await ui.rotarySolid.turnButton(page).click()
    const square = ui.rotarySolid.dialog(page)
    await expect(square).toBeVisible()
    await expectPanelComplete(
      page,
      square,
      panelChrome(square, ui.rotarySolid.cancelButton(page), ui.rotarySolid.createButton(page)),
      'square fresh',
    )
    await page.keyboard.press('Escape')
    await expect(square).toBeHidden()
  })

  test('the solid panel focuses its first field, traps Tab, and Escape closes it', async ({ app, ui }) => {
    const { page } = app
    await prepareMmRoundBarWithRotary(page)
    await seedFluteTools(page)
    await switchToAround(page)

    await openCreationDrawer(page)
    await ui.rotarySolid.polygonButton(page).click()
    const panel = ui.rotarySolid.dialog(page)
    await expect(panel).toBeVisible()

    // Opening focuses the first field the user fills.
    await expect.poll(
      async () => solidPanelHasFocus(page, '#rotary-solid-start'),
      { message: 'Start takes focus on open' },
    ).toBe(true)

    // Tab from the last field wraps to the first instead of leaving the panel:
    // the two actions carry their shortcuts and are not tab stops.
    await expect(ui.rotarySolid.createButton(page)).toBeEnabled()
    await ui.rotarySolid.field(page, 'rotation').focus()
    await page.keyboard.press('Tab')
    expect(await solidPanelHasFocus(page, '#rotary-solid-start'), 'Tab wraps to the first field').toBe(true)
    // Shift+Tab wraps the other way.
    await page.keyboard.press('Shift+Tab')
    expect(await solidPanelHasFocus(page, '#rotary-solid-rotation'), 'Shift+Tab wraps back to the last field').toBe(true)

    // Escape closes the form; there is no Tool picker to dismiss first.
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    // Closing returns focus to the canvas, the same contract the dialog had.
    await expect.poll(
      async () => page.evaluate(() => document.activeElement?.classList.contains('sketch-canvas') ?? false),
      { message: 'the canvas regains focus' },
    ).toBe(true)
  })
})

test.describe('tablet solid panels on a short viewport', () => {
  // The polygon form is taller than the panel at this height, so the fields
  // must scroll while the title and the actions stay put.
  test.use({ viewport: { width: 1180, height: 600 }, hasTouch: true })

  test('the polygon fields scroll and its actions stay reachable', async ({ app, ui }) => {
    const { page } = app
    await prepareMmRoundBarWithRotary(page)
    await seedFluteTools(page)
    await switchToAround(page)

    await openCreationDrawer(page)
    await ui.rotarySolid.polygonButton(page).click()
    const panel = ui.rotarySolid.dialog(page)
    await expect(panel).toBeVisible()
    const controls = panelChrome(panel, ui.rotarySolid.cancelButton(page), ui.rotarySolid.createButton(page))
    await expectPanelComplete(page, panel, controls, 'polygon short')
    await expectPanelCappedBelowItsTop(panel, 'polygon short')
    await expectPanelBodyScrolls(page, panel, controls, 'polygon short')

    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
  })
})
