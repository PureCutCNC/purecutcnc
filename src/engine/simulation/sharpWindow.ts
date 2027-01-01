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
 * Which part of the stock the sharp simulation view cuts again, and how finely
 * (issue #1600). Pure geometry: `sharpStock.ts` does the cutting.
 *
 * World space is the stock scene's: X is the grid's x, Z the grid's y, Y is up.
 */

import * as THREE from 'three'
import type { SimulationGrid } from './types'

export interface StockRect {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

/** A small grid laid over the visible stock. */
export type SharpWindow = Pick<SimulationGrid, 'originX' | 'originY' | 'cellSize' | 'cols' | 'rows'>

type StockBox = Pick<SimulationGrid, 'originX' | 'originY' | 'cellSize' | 'cols' | 'rows' | 'stockBottomZ' | 'stockTopZ'>

/**
 * Screen pixels per cell. The surface shader draws the exact cutter surface
 * inside a cell once a cell spans more than 3.3 pixels (`heightfieldShader.ts`),
 * so cells of this size show everything that is wider than a cell.
 */
export const SHARP_CELL_PIXELS = 3.5
/** The same for graphics cards that are quick enough: thin walls, engraved lines and stepped walls need it. */
export const FINE_CELL_PIXELS = 1.5
/** Cells past the visible part, so its border walls and shading stay off screen. */
const BORDER_CELLS = 2
/** Only worth showing when its cells are at least this much smaller than the grid's. */
const MIN_GAIN = 0.8
const MAX_AXIS_CELLS = 4096
const MAX_WINDOWS = 3
/** The cells of all windows together, as a multiple of the cells one would need to fill the screen. */
const CELL_BUDGET = 2
/** Stock nearer to the camera than this share of the farthest gets no smaller cells. */
const MAX_DEPTH_RATIO = 64
/** Another window is only worth it when the stock in it is at least this much nearer. */
const MIN_DEPTH_STEP = 1.15
/** How far a window reaches under the finer one inside it, in its own cells. */
const OVERLAP_CELLS = 2
/** Shader positions are 32-bit floats: stay well above their spacing across the stock. */
const FLOAT_CELLS = 2 ** 17

export function stockRect(grid: SharpWindow): StockRect {
  return {
    minX: grid.originX,
    maxX: grid.originX + grid.cols * grid.cellSize,
    minY: grid.originY,
    maxY: grid.originY + grid.rows * grid.cellSize,
  }
}

/** Corner indices (bit 0 = x, bit 1 = y, bit 2 = z) of the box's six faces, in order round each. */
const BOX_FACES = [[0, 1, 3, 2], [4, 5, 7, 6], [0, 1, 5, 4], [2, 3, 7, 6], [0, 2, 6, 4], [1, 3, 7, 5]]

interface ClipVertex {
  x: number
  y: number
  clip: THREE.Vector4
}

/** Signed distances to the frustum's sides and near plane; inside where all are positive. */
const FRUSTUM_PLANES: Array<(v: THREE.Vector4) => number> = [
  (v) => v.w + v.x, (v) => v.w - v.x, (v) => v.w + v.y, (v) => v.w - v.y, (v) => v.w + v.z,
]

interface VisibleStock {
  rect: StockRect
  /** Distance along the line of sight to the nearest and farthest visible part of the block. */
  nearDepth: number
  farDepth: number
}

/** The part of the stock block the camera can see, up to `maxDepth` away, or null when it sees none. */
function visibleStock(camera: THREE.Camera, grid: StockBox, maxDepth = Infinity): VisibleStock | null {
  const stock = stockRect(grid)
  const toClip = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  const rect: StockRect = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }
  let nearDepth = Infinity
  let farDepth = 0
  const add = (x: number, y: number, depth: number): void => {
    nearDepth = Math.min(nearDepth, depth)
    farDepth = Math.max(farDepth, depth)
    rect.minX = Math.min(rect.minX, x)
    rect.maxX = Math.max(rect.maxX, x)
    rect.minY = Math.min(rect.minY, y)
    rect.maxY = Math.max(rect.maxY, y)
  }
  const corners = Array.from({ length: 8 }, (_, i): ClipVertex => {
    const x = i & 1 ? stock.maxX : stock.minX
    const y = i & 2 ? stock.maxY : stock.minY
    const z = i & 4 ? grid.stockTopZ : grid.stockBottomZ
    return { x, y, clip: new THREE.Vector4(x, z, y, 1).applyMatrix4(toClip) }
  })
  const planes = Number.isFinite(maxDepth) ? [...FRUSTUM_PLANES, (v: THREE.Vector4) => maxDepth - v.w] : FRUSTUM_PLANES
  for (const face of BOX_FACES) {
    let polygon = face.map((i) => corners[i])
    for (const plane of planes) {
      const kept: ClipVertex[] = []
      polygon.forEach((from, i) => {
        const to = polygon[(i + 1) % polygon.length]
        const dFrom = plane(from.clip)
        const dTo = plane(to.clip)
        if (dFrom >= 0) kept.push(from)
        if (dFrom >= 0 !== dTo >= 0) {
          const t = dFrom / (dFrom - dTo)
          kept.push({
            x: from.x + (to.x - from.x) * t,
            y: from.y + (to.y - from.y) * t,
            clip: from.clip.clone().lerp(to.clip, t),
          })
        }
      })
      polygon = kept
    }
    for (const vertex of polygon) add(vertex.x, vertex.y, vertex.clip.w)
  }
  // Down inside a pocket the camera itself is in the block.
  const eye = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
  if (eye.x >= stock.minX && eye.x <= stock.maxX && eye.z >= stock.minY && eye.z <= stock.maxY
    && eye.y >= grid.stockBottomZ && eye.y <= grid.stockTopZ) add(eye.x, eye.z, 0)
  return rect.minX <= rect.maxX ? { rect, nearDepth, farDepth } : null
}

/** The rectangle around every part of the stock block the camera can see, or null when it sees none. */
export function visibleStockRect(camera: THREE.Camera, grid: StockBox): StockRect | null {
  return visibleStock(camera, grid)?.rect ?? null
}

/** The screen: drawing buffer pixels. */
export interface ScreenSize {
  width: number
  height: number
}

function windowOver(rect: StockRect, cellSize: number): SharpWindow {
  return {
    originX: rect.minX - BORDER_CELLS * cellSize,
    originY: rect.minY - BORDER_CELLS * cellSize,
    cellSize,
    cols: Math.ceil((rect.maxX - rect.minX) / cellSize) + 2 * BORDER_CELLS,
    rows: Math.ceil((rect.maxY - rect.minY) / cellSize) + 2 * BORDER_CELLS,
  }
}

/**
 * The windows to cut for a view, coarsest first, or null when the grid is
 * already as fine. The first holds all the visible stock. In a tilted view
 * nearby stock needs smaller cells than distant stock, so each next one holds
 * the visible stock up to a shorter distance, in smaller cells.
 *
 * One, two or three windows: whichever needs the fewest cells. Where even that
 * is more than the screen warrants, all cells grow by the same factor.
 */
export function sharpWindowsFor(
  camera: THREE.Camera, grid: StockBox, screen: ScreenSize, cellPixels = SHARP_CELL_PIXELS,
): SharpWindow[] | null {
  const visible = visibleStock(camera, grid)
  if (!visible || !(screen.width > 0 && screen.height > 0)) return null
  const projection = camera.projectionMatrix.elements
  const cellAt = (depth: number): number => cellPixels * 2 * depth / (projection[5] * screen.height)
  // Every point of an orthographic view has the same scale: clip w is 1.
  const near = Math.max(visible.nearDepth, visible.farDepth / MAX_DEPTH_RATIO)
  const stock = stockRect(grid)
  const reach = Math.max(Math.abs(stock.minX), Math.abs(stock.maxX), Math.abs(stock.minY), Math.abs(stock.maxY))

  let best: { cells: number; levels: Array<{ rect: StockRect; cellSize: number }> } | null = null
  for (let count = 1; count <= MAX_WINDOWS; count += 1) {
    const step = (visible.farDepth / near) ** (1 / count)
    if (count > 1 && step < MIN_DEPTH_STEP) break
    const levels: Array<{ rect: StockRect; cellSize: number }> = []
    let cells = 0
    for (let i = count; i >= 1; i -= 1) {
      const rect = i === count ? visible.rect : visibleStock(camera, grid, near * step ** i)?.rect
      if (!rect) continue
      const cellSize = cellAt(near * step ** (i - 1))
      cells += (rect.maxX - rect.minX) * (rect.maxY - rect.minY) / cellSize ** 2
      levels.push({ rect, cellSize })
    }
    if (!best || cells < best.cells) best = { cells, levels }
  }
  if (!best) return null
  const budget = CELL_BUDGET * screen.width * screen.height / cellPixels ** 2
  const grow = Math.max(1, Math.sqrt(best.cells / budget))
  const windows: SharpWindow[] = []
  for (const { rect, cellSize } of best.levels) {
    const window = windowOver(rect, Math.max(
      // Never coarser than the picture it replaces.
      Math.min(cellSize * grow, grid.cellSize),
      Math.max(rect.maxX - rect.minX, rect.maxY - rect.minY) / (MAX_AXIS_CELLS - 2 * BORDER_CELLS - 1),
      reach / FLOAT_CELLS,
    ))
    // A window that is hardly finer than the one around it adds nothing.
    const around = windows[windows.length - 1]
    if (!around || window.cellSize <= around.cellSize * MIN_GAIN) windows.push(window)
  }
  return windows[windows.length - 1].cellSize <= grid.cellSize * MIN_GAIN ? windows : null
}

/** Cells as `min x, min y, max x, max y`, in a window's own cell positions. */
export type CellRect = [number, number, number, number]

/** The part of a window to draw: all but the outer cells, which lack neighbours and end in a wall. */
export function drawnCells(window: SharpWindow): CellRect {
  const edge = BORDER_CELLS - 0.5
  return [edge, edge, window.cols - edge, window.rows - edge]
}

/**
 * The part of `window` left to the finer window `inner`. The two overlap by a
 * few cells: their heights differ slightly, and an overlap leaves no gap to see
 * through.
 */
export function cellsLeftTo(inner: SharpWindow, window: SharpWindow): CellRect {
  const drawn = drawnCells(inner)
  const toX = (x: number): number => (inner.originX + x * inner.cellSize - window.originX) / window.cellSize
  const toY = (y: number): number => (inner.originY + y * inner.cellSize - window.originY) / window.cellSize
  return [toX(drawn[0]) + OVERLAP_CELLS, toY(drawn[1]) + OVERLAP_CELLS, toX(drawn[2]) - OVERLAP_CELLS, toY(drawn[3]) - OVERLAP_CELLS]
}

/** Whether the window still holds everything visible. */
export function windowCovers(window: SharpWindow, rect: StockRect): boolean {
  const slack = window.cellSize
  const held = stockRect(window)
  return rect.minX >= held.minX + slack && rect.maxX <= held.maxX - slack
    && rect.minY >= held.minY + slack && rect.maxY <= held.maxY - slack
}
