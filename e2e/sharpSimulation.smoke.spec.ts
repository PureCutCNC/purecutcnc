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
 * The sharp simulation view (issue #1600): what the graphics card cuts matches
 * the replay, and the picture is always complete and current.
 */

import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { seedGcodeExportProject } from './gcodeExport.helpers'
import type { SimulationGrid, SimulationReplayItem } from '../src/engine/simulation/types'

const VIEW = '#workspace-panel-simulation .simulation-viewport__canvas'

test('heights, through cuts and walls match the replay for every supported cutter', async ({ app }) => {
  const results = await app.page.evaluate(async () => {
    const load = (window as unknown as { __pcImport(path: string): Promise<unknown> }).__pcImport
    const THREE = await load('three') as typeof import('three')
    const { createSharpStockCutter } = await load('/src/engine/simulation/sharpStock.ts') as typeof import('../src/engine/simulation/sharpStock')
    const { createWinnerShading } = await load('/src/engine/simulation/winnerShading.ts') as typeof import('../src/engine/simulation/winnerShading')
    const plainRelief = { target: new THREE.WebGLRenderTarget(1, 1) }
    const { replayItemsIntoGrid } = await load('/src/engine/simulation/replay.ts') as typeof import('../src/engine/simulation/replay')
    const { createMoveTable, WINNER_NONE } = await load('/src/engine/simulation/moveTable.ts') as typeof import('../src/engine/simulation/moveTable')
    const renderer = new THREE.WebGLRenderer()
    const gl = renderer.getContext() as WebGL2RenderingContext
    const cutter = createSharpStockCutter()

    const side = 0.5
    const beta = (7 * Math.PI) / 180
    const tip = 0.03125
    const cot = 1 / Math.tan(beta)
    const csc = 1 / Math.sin(beta)
    const tan = tip * Math.cos(beta)
    const apex = tip * (1 - csc)
    const cutters: Array<Partial<SimulationReplayItem> & Pick<SimulationReplayItem, 'toolType' | 'toolRadius'>> = [
      { toolType: 'flat_endmill', toolRadius: 0.125 },
      { toolType: 'ball_endmill', toolRadius: 0.125 },
      { toolType: 'v_bit', toolRadius: 0.25, vBitAngle: 60 },
      {
        toolType: 'tapered_ball_endmill', toolRadius: 0.125,
        taperedBall: {
          outerRadius: 0.125, tipRadius: tip, taperAngle: 7, cuttingLength: 1, cotBeta: cot, tanRadius: tan, tanHeight: tip * (1 - Math.sin(beta)),
          apexOffset: apex, fluteTopRadius: Math.min(0.125, (1 - apex) / cot),
        } as SimulationReplayItem['taperedBall'],
      },
    ]
    const makeGrid = (window: Pick<SimulationGrid, 'originX' | 'originY' | 'cellSize' | 'cols' | 'rows'>): SimulationGrid => ({
      ...window, stockBottomZ: 0, stockTopZ: side,
      topZ: new Float32Array(window.cols * window.rows).fill(side),
      winners: new Uint32Array(window.cols * window.rows).fill(WINNER_NONE),
      edgeCrossings: new Uint8Array(window.cols * window.rows * 4),
      moveTable: createMoveTable(),
    })
    const out: Array<{ tool: string; cut: number; through: number; worst: number; throughDiffers: number; walls: number; wallsOff: number }> = []
    for (const tool of cutters) {
      // Level passes, a ramp, a plunge, and a slot through the bottom.
      const points: number[][] = [
        [0.4, 0.4, 0.3], [1.6, 0.5, 0.3], [1.5, 1.2, 0.3], [0.5, 1.1, 0.12], [1.0, 0.8, 0.25],
        [1.0, 0.8, 0.05], [2.2, 0.4, -0.03], [2.4, 1.4, -0.03], [2.0, 1.5, 0.2],
      ]
      const moves = points.slice(1).map((to, i) => ({
        kind: 'cut' as const,
        from: { x: points[i][0], y: points[i][1], z: points[i][2] },
        to: { x: to[0], y: to[1], z: to[2] },
      }))
      const item = {
        operationId: 'op', operationName: 'op', toolRef: null, vBitAngle: null, ...tool, toolpath: { moves, warnings: [] },
      } as unknown as SimulationReplayItem
      const coarse = makeGrid({ originX: 0, originY: 0, cellSize: 0.05, cols: 60, rows: 40 })
      replayItemsIntoGrid(coarse, [item])
      const window = { originX: 0.21, originY: 0.13, cellSize: 0.0071, cols: 350, rows: 220 }
      const fine = makeGrid(window)
      replayItemsIntoGrid(fine, [item])
      const shading = createWinnerShading(coarse)!
      const sharp = cutter.cut(renderer, coarse, shading, plainRelief, new THREE.Color(1, 1, 1), [window])
      const heights = new Float32Array(window.cols * window.rows)
      renderer.setRenderTarget(sharp.parts[0].heights)
      gl.readPixels(0, 0, window.cols, window.rows, gl.RED, gl.FLOAT, heights)
      const crossings = new Uint8Array(window.cols * window.rows * 4)
      renderer.setRenderTarget(sharp.parts[0].crossings)
      gl.readPixels(0, 0, window.cols, window.rows, gl.RGBA, gl.UNSIGNED_BYTE, crossings)
      renderer.setRenderTarget(null)
      const row = { tool: tool.toolType as string, cut: 0, through: 0, worst: 0, throughDiffers: 0, walls: 0, wallsOff: 0 }
      heights.forEach((height, i) => {
        const expected = fine.topZ[i]
        if (expected < side) row.cut += 1
        if (expected <= 1e-6) row.through += 1
        if ((expected <= 1e-6) !== (height <= 1e-6)) row.throughDiffers += 1
        row.worst = Math.max(row.worst, Math.abs(height - expected))
        for (const channel of [0, 2]) {
          const wall = fine.edgeCrossings![i * 4 + channel]
          if (wall === 0 && crossings[i * 4 + channel] === 0) continue
          row.walls += 1
          if (Math.abs(wall - crossings[i * 4 + channel]) > 13) row.wallsOff += 1
        }
      })
      out.push(row)
      sharp.dispose()
      shading.dispose()
    }
    cutter.dispose()
    renderer.dispose()
    return out
  })
  expect(results).toHaveLength(4)
  for (const result of results) {
    expect(result.cut, result.tool).toBeGreaterThan(5000)
    expect(result.through, result.tool).toBeGreaterThan(0)
    expect(result.throughDiffers, result.tool).toBeLessThanOrEqual(2)
    expect(result.worst, result.tool).toBeLessThan(0.0002)
    expect(result.walls, result.tool).toBeGreaterThan(200)
    expect(result.wallsOff / result.walls, result.tool).toBeLessThan(0.02)
  }
})

const state = (page: Page) => page.locator(`${VIEW}[data-sharp-view]`).getAttribute('data-sharp-view')
const expectState = (page: Page, value: string) => expect.poll(() => state(page), { timeout: 20_000 }).toBe(value)

/** These tests draw many pictures, which is slow where the processor does the drawing. */
const SMALL_VIEW = { width: 1100, height: 700 }

/** The view below its toolbar. */
async function stockPicture(page: Page): Promise<Buffer> {
  const box = (await page.locator(`${VIEW} canvas`).boundingBox())!
  return page.screenshot({ clip: { x: box.x + 10, y: box.y + 80, width: box.width - 20, height: box.height - 100 } })
}

async function zoomIn(page: Page): Promise<void> {
  const box = (await page.locator(`${VIEW} canvas`).boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (let step = 0; step < 6; step += 1) await page.mouse.wheel(0, -240)
}

/** Share of the picture that is not the plain background of its top-left corner. */
async function filled(page: Page): Promise<number> {
  const shot = await page.locator(`${VIEW} canvas`).screenshot()
  return page.evaluate(async (source) => {
    const image = new Image()
    image.src = source
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')!
    context.drawImage(image, 0, 0)
    const middle = context.getImageData(image.width * 0.3, image.height * 0.3, image.width * 0.4, image.height * 0.4).data
    const corner = context.getImageData(2, image.height - 3, 1, 1).data
    let count = 0
    for (let i = 0; i < middle.length; i += 4) {
      if (Math.abs(middle[i] - corner[0]) + Math.abs(middle[i + 1] - corner[1]) + Math.abs(middle[i + 2] - corner[2]) > 12) count += 1
    }
    return count / (middle.length / 4)
  }, `data:image/png;base64,${shot.toString('base64')}`)
}

test('a tilted view is cut in windows that meet without gaps or jumps in brightness', async ({ app }) => {
  const result = await app.page.evaluate(async () => {
    const load = (window as unknown as { __pcImport(path: string): Promise<unknown> }).__pcImport
    const THREE = await load('three') as typeof import('three')
    const { createSharpStockCutter } = await load('/src/engine/simulation/sharpStock.ts') as typeof import('../src/engine/simulation/sharpStock')
    const { buildSimulationStockScene } = await load('/src/engine/simulation/simulationScene.ts') as typeof import('../src/engine/simulation/simulationScene')
    const { replayItemsIntoGrid } = await load('/src/engine/simulation/replay.ts') as typeof import('../src/engine/simulation/replay')
    const { createMoveTable, WINNER_NONE } = await load('/src/engine/simulation/moveTable.ts') as typeof import('../src/engine/simulation/moveTable')
    const renderer = new THREE.WebGLRenderer()
    const size = 400
    renderer.setSize(size, size, false)
    const cols = 300
    const grid: SimulationGrid = {
      originX: 0, originY: 0, cellSize: 0.02, cols, rows: cols, stockBottomZ: 0, stockTopZ: 1,
      topZ: new Float32Array(cols * cols).fill(1), winners: new Uint32Array(cols * cols).fill(WINNER_NONE),
      edgeCrossings: new Uint8Array(cols * cols * 4), moveTable: createMoveTable(),
    }
    // A sloping ball-cut surface, with a deeper slot across it.
    const moves: SimulationReplayItem['toolpath']['moves'] = []
    for (let y = -0.2; y <= 6.2; y += 0.05) moves.push({ kind: 'cut', from: { x: -0.3, y, z: 0.8 }, to: { x: 6.3, y, z: 0.4 } })
    moves.push({ kind: 'cut', from: { x: -0.3, y: 3.1, z: 0.3 }, to: { x: 6.3, y: 2.7, z: 0.2 } })
    replayItemsIntoGrid(grid, [{
      operationId: 'op', operationName: 'op', toolRef: null, toolType: 'ball_endmill', toolRadius: 0.15, vBitAngle: null, toolpath: { moves, warnings: [] },
    } as unknown as SimulationReplayItem])
    const built = buildSimulationStockScene(grid, new THREE.Color('#9a9a9a'))
    built.outline!.update(renderer)
    built.relief!.update(renderer)
    built.winners!.update(renderer)

    const around = (x: number, y: number, half: number, cellSize: number) => ({
      originX: x - half, originY: y - half, cellSize, cols: Math.round(2 * half / cellSize), rows: Math.round(2 * half / cellSize),
    })
    const windows = [around(3, 3, 3.1, 0.02), around(3, 3.3, 1, 0.01), around(3, 3.6, 0.5, 0.005)]
    const cutter = createSharpStockCutter()
    const target = new THREE.WebGLRenderTarget(size, size)
    const scene = new THREE.Scene()
    // A colour the stock never has: any of it inside the stock is a gap.
    scene.background = new THREE.Color(0, 0, 1)
    const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 50)
    const draw = (object: THREE.Object3D, height: number): Uint8Array => {
      camera.position.set(3.4, height, 6.4)
      camera.lookAt(3, 0.4, 3.4)
      camera.updateMatrixWorld()
      scene.clear()
      scene.add(object)
      renderer.setRenderTarget(target)
      renderer.render(scene, camera)
      const pixels = new Uint8Array(size * size * 4)
      renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels)
      renderer.setRenderTarget(null)
      return pixels
    }
    const blue = (pixels: Uint8Array): number => {
      let count = 0
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] === 0 && pixels[i + 2] === 255) count += 1
      return count
    }
    const nested = cutter.cut(renderer, grid, built.winners!, built.relief!, new THREE.Color('#9a9a9a'), windows)
    const single = cutter.cut(renderer, grid, built.winners!, built.relief!, new THREE.Color('#9a9a9a'), [around(3, 3, 3.1, 0.008)])
    const views = [1.6, 2.5, 4].map((height) => {
      const a = draw(nested.group, height)
      const b = draw(single.group, height)
      let off = 0
      let total = 0
      for (let i = 0; i < a.length; i += 4) {
        const difference = Math.abs(a[i] - b[i])
        total += difference
        if (difference > 40) off += 1
      }
      return { nestedBlue: blue(a), singleBlue: blue(b), off: off / (size * size), mean: total / (size * size) }
    })
    nested.dispose()
    single.dispose()

    // Three areas so narrow that the middle one is still changing over to the
    // outer one's hollow shading where the inner one begins.
    const narrow = cutter.cut(renderer, grid, built.winners!, built.relief!, new THREE.Color('#9a9a9a'), [
      around(3, 2.9, 1.2, 0.012), around(3, 2.9, 0.62, 0.009), around(3, 2.9, 0.5, 0.006),
    ])
    const [, middle, inner] = narrow.parts
    const readRelief = (part: typeof inner): Uint8Array => {
      const { cols, rows } = part.window
      const pixels = new Uint8Array(cols * rows * 2)
      const gl = renderer.getContext()
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1)
      renderer.readRenderTargetPixels(part.relief.target, 0, 0, cols, rows, pixels)
      return pixels
    }
    const middleRelief = readRelief(middle)
    const innerRelief = readRelief(inner)
    let jump = 0
    let shaded = 0
    // Down the first drawn column of the inner area, 2 cells in.
    for (let row = 4; row < inner.window.rows - 4; row += 1) {
      const x = (inner.window.originX + 2.5 * inner.window.cellSize - middle.window.originX) / middle.window.cellSize - 0.5
      const y = (inner.window.originY + (row + 0.5) * inner.window.cellSize - middle.window.originY) / middle.window.cellSize - 0.5
      const at = (col: number, line: number) => middleRelief[2 * (line * middle.window.cols + col)]
      const [x0, y0] = [Math.floor(x), Math.floor(y)]
      const expected = (at(x0, y0) * (x0 + 1 - x) + at(x0 + 1, y0) * (x - x0)) * (y0 + 1 - y)
        + (at(x0, y0 + 1) * (x0 + 1 - x) + at(x0 + 1, y0 + 1) * (x - x0)) * (y - y0)
      jump = Math.max(jump, Math.abs(expected - innerRelief[2 * (row * inner.window.cols + 2)]))
      shaded = Math.max(shaded, expected)
    }
    narrow.dispose()
    cutter.dispose()
    return { views, jump, shaded, error: renderer.getContext().getError() }
  })
  expect(result.error).toBe(0)
  for (const view of result.views) {
    expect(Math.abs(view.nestedBlue - view.singleBlue)).toBeLessThan(40)
    expect(view.off).toBeLessThan(0.01)
    expect(view.mean).toBeLessThan(3)
  }
  expect(result.shaded).toBeGreaterThan(60)
  expect(result.jump).toBeLessThan(6)
})

test('no cracks between the surface and its many small walls', async ({ app }) => {
  const result = await app.page.evaluate(async () => {
    const load = (window as unknown as { __pcImport(path: string): Promise<unknown> }).__pcImport
    const THREE = await load('three') as typeof import('three')
    const { buildSimulationStockScene } = await load('/src/engine/simulation/simulationScene.ts') as typeof import('../src/engine/simulation/simulationScene')
    const renderer = new THREE.WebGLRenderer()
    const size = 800
    const cols = 400
    const grid: SimulationGrid = {
      originX: 0, originY: 0, cellSize: 0.01, cols, rows: cols, stockBottomZ: 0, stockTopZ: 1, topZ: new Float32Array(cols * cols),
    }
    for (let i = 0; i < cols * cols; i += 1) {
      const x = i % cols
      const y = Math.floor(i / cols)
      grid.topZ[i] = 0.5 + 0.1 * Math.sin(x / 9 + y / 23) + 0.08 * Math.cos(y / 7)
    }
    const built = buildSimulationStockScene(grid, new THREE.Color('#9a9a9a'))
    built.outline?.update(renderer)
    built.relief?.update(renderer)
    built.winners?.update(renderer)
    // Without the underside, a crack shows the blue background.
    const underside = built.boundary.children[built.boundary.children.length - 1]
    underside.visible = false
    const scene = new THREE.Scene()
    scene.background = new THREE.Color(0, 0, 1)
    scene.add(built.group)
    const target = new THREE.WebGLRenderTarget(size, size)
    const pixels = new Uint8Array(size * size * 4)
    const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 50)
    let cracks = 0
    for (const [x, height] of [[2, 4], [2.3, 3.5], [1.6, 3], [2.1, 2.5]]) {
      camera.position.set(x, height, 3.3)
      camera.lookAt(2, 0.5, 2)
      camera.updateMatrixWorld()
      renderer.setRenderTarget(target)
      renderer.render(scene, camera)
      renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels)
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] === 0 && pixels[i + 2] === 255) cracks += 1
    }
    return { cracks, error: renderer.getContext().getError() }
  })
  expect(result.error).toBe(0)
  // Software drawing rounds positions so coarsely that a few remain: 85 of 2.6
  // million pixels, against 994 without the overlap.
  expect(result.cracks).toBeLessThan(250)
})

test('hollows are darkened and rims lightened, level and sloping stock is not', async ({ app }) => {
  const result = await app.page.evaluate(async () => {
    const load = (window as unknown as { __pcImport(path: string): Promise<unknown> }).__pcImport
    const THREE = await load('three') as typeof import('three')
    const { buildSimulationStockScene } = await load('/src/engine/simulation/simulationScene.ts') as typeof import('../src/engine/simulation/simulationScene')
    const { uploadHeightfieldRegion } = await load('/src/engine/simulation/gpuMesh.ts') as typeof import('../src/engine/simulation/gpuMesh')
    const renderer = new THREE.WebGLRenderer()
    const size = 120
    const build = (height: (col: number, row: number) => number) => {
      const grid: SimulationGrid = {
        originX: 0, originY: 0, cellSize: 0.5, cols: size, rows: size, stockBottomZ: 0, stockTopZ: 30,
        topZ: Float32Array.from({ length: size * size }, (_, i) => height(i % size, Math.floor(i / size))),
      }
      const built = buildSimulationStockScene(grid, new THREE.Color('#c8c8c8'))
      const read = (): Uint8Array => {
        built.relief!.update(renderer)
        const bytes = new Uint8Array(size * size * 2)
        renderer.readRenderTargetPixels(built.relief!.target, 0, 0, size, size, bytes)
        return bytes
      }
      return { grid, built, read }
    }
    const slope = build((col, row) => 10 + col * 0.1 + row * 0.05).read()
    let slopeWorst = 0
    for (let row = 30; row < 90; row += 1) for (let col = 30; col < 90; col += 1) {
      const at = (row * size + col) * 2
      slopeWorst = Math.max(slopeWorst, slope[at], slope[at + 1])
    }
    // A step of one cell, then a deeper pocket cut beside it.
    const step = build((col) => (col < 60 ? 20 : 19.5))
    const before = step.read()
    const at = (bytes: Uint8Array, col: number, row: number) => ({ hollow: bytes[(row * size + col) * 2], rim: bytes[(row * size + col) * 2 + 1] })
    const region = { colMin: 20, colMax: 40, rowMin: 50, rowMax: 70 }
    for (let row = region.rowMin; row <= region.rowMax; row += 1) for (let col = region.colMin; col <= region.colMax; col += 1) step.grid.topZ[row * size + col] = 12
    const uploaded = uploadHeightfieldRegion(renderer, step.built.heightfieldTexture, step.grid, region)
    step.built.relief!.invalidate(region)
    const partial = step.read()
    step.built.relief!.invalidate()
    const whole = step.read()
    return {
      slopeWorst,
      level: at(before, 20, 20), foot: at(before, 60, 20), rim: at(before, 59, 20),
      pocketFoot: at(partial, 21, 60), uploaded,
      partialDiffers: partial.filter((byte, i) => byte !== whole[i]).length,
      error: renderer.getContext().getError(),
    }
  })
  expect(result.error).toBe(0)
  expect(result.uploaded).toBe(true)
  expect(result.slopeWorst).toBeLessThanOrEqual(1)
  expect(result.level).toEqual({ hollow: 0, rim: 0 })
  expect(result.foot.hollow).toBeGreaterThan(25)
  expect(result.foot.rim).toBe(0)
  expect(result.rim.rim).toBeGreaterThan(25)
  expect(result.rim.hollow).toBe(0)
  expect(result.pocketFoot.hollow).toBeGreaterThan(result.foot.hollow)
  expect(result.partialDiffers).toBe(0)
})

test('the view sharpens when the camera rests, and is never blank', async ({ app, ui }) => {
  test.setTimeout(180_000)
  const page = app.page
  await page.setViewportSize(SMALL_VIEW)
  await seedGcodeExportProject(page)
  await page.locator('.cam-operation-tree .tree-row--feature').first().click()
  await ui.viewMenu.tabSimulation(page).click()
  await expectState(page, 'off')
  const toggle = page.getByTestId('simulation-sharp-view')
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await toggle.click()
  // The whole small stock is on screen: the ordinary grid is already fine enough.
  await expectState(page, 'plain')
  expect(await filled(page)).toBeGreaterThan(0.2)

  const box = (await page.locator(`${VIEW} canvas`).boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  // Zoom in, then turn the view: a full picture at once, and sharp again at rest.
  for (let step = 0; step < 6; step += 1) {
    await page.mouse.wheel(0, -240)
    expect(await filled(page)).toBeGreaterThan(0.2)
  }
  await expectState(page, 'sharp')
  expect(await filled(page)).toBeGreaterThan(0.2)
  await page.mouse.down()
  for (let step = 1; step <= 5; step += 1) {
    await page.mouse.move(box.x + box.width / 2 + step * 12, box.y + box.height / 2 - step * 8)
    expect(await filled(page)).toBeGreaterThan(0.2)
  }
  await page.mouse.up()
  await expectState(page, 'sharp')
  expect(await filled(page)).toBeGreaterThan(0.2)

  await toggle.click()
  await expectState(page, 'off')
  expect(await filled(page)).toBeGreaterThan(0.2)
})

test('a new cut replaces the sharp picture, and a lost context brings it back', async ({ app, ui }) => {
  test.setTimeout(180_000)
  const page = app.page
  await page.setViewportSize(SMALL_VIEW)
  await seedGcodeExportProject(page)
  await page.locator('.cam-operation-tree .tree-row--feature').first().click()
  await ui.viewMenu.tabSimulation(page).click()
  await page.getByTestId('simulation-sharp-view').click()
  await page.evaluate(async () => {
    const load = (window as unknown as { __pcImport(path: string): Promise<unknown> }).__pcImport
    const { useProjectStore } = await load('/src/store/projectStore.ts') as typeof import('../src/store/projectStore')
    const store = useProjectStore.getState()
    for (const operation of store.project.operations) store.updateOperation(operation.id, { enabled: false })
  })
  await zoomIn(page)
  await expectState(page, 'sharp')
  await page.mouse.move(0, 0)
  const cut = await stockPicture(page)

  // Visible cuts nothing once the only operation is hidden: the old cut must not stay.
  const mode = (name: string) => page.locator(`[data-simulation-mode="${name}"]`).click()
  await mode('visible')
  await expect.poll(() => state(page), { timeout: 20_000 }).not.toBe('sharp')
  await expect.poll(async () => (await stockPicture(page)).equals(cut), { timeout: 20_000 }).toBe(false)
  await mode('selected')
  await expectState(page, 'sharp')
  await page.mouse.move(0, 0)
  await expect.poll(async () => (await stockPicture(page)).equals(cut), { timeout: 20_000 }).toBe(true)

  await page.evaluate((selector) => {
    const extension = document.querySelector<HTMLCanvasElement>(selector)!.getContext('webgl2')!.getExtension('WEBGL_lose_context')!
    Object.assign(window, { restoreLostContext: () => extension.restoreContext() })
    extension.loseContext()
  }, `${VIEW} canvas`)
  await expect(page.locator('#workspace-panel-simulation').getByRole('status').filter({ hasText: 'context lost' })).toBeVisible()
  await page.evaluate(() => (window as unknown as { restoreLostContext: () => void }).restoreLostContext())
  await expectState(page, 'sharp')
  await expect.poll(() => filled(page), { timeout: 20_000 }).toBeGreaterThan(0.2)
})
