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
 * so smaller cells would cost more and show less.
 */
export const SHARP_CELL_PIXELS = 3.5
/** Cells past the visible part, so its border walls and shading stay off screen. */
const BORDER_CELLS = 2
/** Only worth showing when its cells are at least this much smaller than the grid's. */
const MIN_GAIN = 0.8
const MAX_AXIS_CELLS = 4096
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

/** The rectangle around every part of the stock block the camera can see, or null when it sees none. */
export function visibleStockRect(camera: THREE.Camera, grid: StockBox): StockRect | null {
  const stock = stockRect(grid)
  const toClip = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  const rect: StockRect = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }
  const add = (x: number, y: number): void => {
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
  for (const face of BOX_FACES) {
    let polygon = face.map((i) => corners[i])
    for (const plane of FRUSTUM_PLANES) {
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
    for (const vertex of polygon) add(vertex.x, vertex.y)
  }
  // Down inside a pocket the camera itself is in the block.
  const eye = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
  if (eye.x >= stock.minX && eye.x <= stock.maxX && eye.z >= stock.minY && eye.z <= stock.maxY
    && eye.y >= grid.stockBottomZ && eye.y <= grid.stockTopZ) add(eye.x, eye.z)
  return rect.minX <= rect.maxX ? rect : null
}

/** The window for a visible rectangle on a screen of `pixels`, or null when the grid is already as fine. */
export function sharpWindowFor(rect: StockRect, grid: SharpWindow, pixels: number): SharpWindow | null {
  const width = rect.maxX - rect.minX
  const height = rect.maxY - rect.minY
  const cells = Math.max(1, pixels / (SHARP_CELL_PIXELS * SHARP_CELL_PIXELS))
  const stock = stockRect(grid)
  const reach = Math.max(Math.abs(stock.minX), Math.abs(stock.maxX), Math.abs(stock.minY), Math.abs(stock.maxY))
  const cellSize = Math.max(
    Math.sqrt((width * height) / cells),
    Math.max(width, height) / (MAX_AXIS_CELLS - 2 * BORDER_CELLS - 1),
    reach / FLOAT_CELLS,
  )
  if (!(cellSize > 0) || cellSize > grid.cellSize * MIN_GAIN) return null
  return {
    originX: rect.minX - BORDER_CELLS * cellSize,
    originY: rect.minY - BORDER_CELLS * cellSize,
    cellSize,
    cols: Math.ceil(width / cellSize) + 2 * BORDER_CELLS,
    rows: Math.ceil(height / cellSize) + 2 * BORDER_CELLS,
  }
}

/** Whether the window still holds everything visible. */
export function windowCovers(window: SharpWindow, rect: StockRect): boolean {
  const slack = window.cellSize
  const held = stockRect(window)
  return rect.minX >= held.minX + slack && rect.maxX <= held.maxX - slack
    && rect.minY >= held.minY + slack && rect.maxY <= held.maxY - slack
}
