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
 * Decides when the Simulation view shows its sharp stock (issue #1600). The
 * ordinary stock stays mounted; once the camera has stopped, the visible part is
 * cut again on the graphics card and swapped in. As soon as the camera shows
 * anything outside that part, the ordinary stock is back, so there is always a
 * complete picture of the current cut.
 *
 * Cells of `SHARP_CELL_PIXELS` come first. Unless those are very slow, cells of
 * `FINE_CELL_PIXELS` follow, and the time these take decides whether the stock
 * keeps them. A slow time is always taken again before it counts.
 */

import * as THREE from 'three'
import { createSharpStockCutter, sharpStockSupported, type SharpStock, type SharpStockCutter } from '../../engine/simulation/sharpStock'
import {
  FINE_CELL_PIXELS, SHARP_CELL_PIXELS, sharpWindowsFor, visibleStockRect, windowCovers, type SharpWindow,
} from '../../engine/simulation/sharpWindow'
import type { SimulationGrid } from '../../engine/simulation/types'
import type { ReliefShade } from '../../engine/simulation/reliefShade'
import type { WinnerShading } from '../../engine/simulation/winnerShading'

/** How long the camera must rest before the view sharpens. */
export const SHARP_SETTLE_MS = 120
/** Fine cells are tried only when the first cells were cut and drawn within this time. */
export const TRY_FINE_WITHIN_MS = 400
/** A stock keeps fine cells only when those were cut and drawn within this time. */
export const KEEP_FINE_WITHIN_MS = 300

/** The ordinary stock scene the sharp one stands in for. */
export interface SharpViewStock {
  grid: SimulationGrid
  winners: WinnerShading | null
  relief: ReliefShade | null
  group: THREE.Group
  color: THREE.Color
}

/**
 * `off`, `unsupported` (this stock keeps the ordinary picture), `waiting` for
 * the camera to rest or for finer cells, `sharp`, or `plain` when the ordinary grid is fine enough.
 */
export type SharpViewState = 'off' | 'unsupported' | 'waiting' | 'sharp' | 'plain'

export interface SharpView {
  readonly state: SharpViewState
  setEnabled(enabled: boolean): void
  /** Call with the new scene when the ordinary stock is replaced, and with null before it is disposed. */
  setStock(stock: SharpViewStock | null): void
  /** Drop the sharp stock and cut it again, for instance after a lost graphics context. */
  reset(): void
  /** Call on every animation frame, before drawing. True when the picture changed. */
  frame(renderer: THREE.WebGLRenderer, camera: THREE.Camera, now: number): boolean
  dispose(): void
}

function enlarged(windows: readonly SharpWindow[], factor: number): SharpWindow[] {
  return windows.map((window) => ({
    ...window, cellSize: window.cellSize * factor, cols: Math.ceil(window.cols / factor), rows: Math.ceil(window.rows / factor),
  }))
}

/** `createCutter` is for tests. */
export function createSharpView(
  onState: (state: SharpViewState) => void = () => {}, createCutter: () => SharpStockCutter = createSharpStockCutter,
): SharpView {
  let cutter: SharpStockCutter | null = null
  let stock: SharpViewStock | null = null
  let supported = false
  let enabled = false
  let sharp: SharpStock | null = null
  let state: SharpViewState = 'off'
  let movedAt = -Infinity
  let settled = false
  /** The cells this stock gets next, and whether that is settled. */
  let cells: 'first' | 'fine' = 'first'
  let decided = false
  /** The last time taken was too slow. One slow time can be shader preparation or a busy moment. */
  let slowBefore = false
  /** The cells being timed, until the graphics card has drawn them. */
  let timing: { startedAt: number; fence: WebGLSync | null; hidden: boolean } | null = null
  const lastCamera = { world: new THREE.Matrix4(), projection: new THREE.Matrix4() }
  const size = new THREE.Vector2()
  const lastSize = new THREE.Vector2()

  const setState = (next: SharpViewState): void => {
    if (next === state) return
    state = next
    onState(next)
  }
  const show = (visible: boolean): void => {
    if (stock) stock.group.visible = !visible
    if (sharp) sharp.group.visible = visible
  }
  const drop = (): void => {
    show(false)
    sharp?.dispose()
    sharp = null
    settled = false
    timing = null
  }
  const restart = (): void => {
    drop()
    setState(!enabled ? 'off' : stock && !supported ? 'unsupported' : 'waiting')
  }

  const cut = (renderer: THREE.WebGLRenderer, windows: readonly SharpWindow[], cellPixels: number): void => {
    if (!stock?.winners || !stock.relief) return
    const previous = sharp
    cutter ??= createCutter()
    sharp = cutter.cut(renderer, stock.grid, stock.winners, stock.relief, stock.color, windows, cellPixels)
    stock.group.parent?.add(sharp.group)
    previous?.dispose()
    show(true)
  }
  const keepPlain = (): void => {
    show(false)
    sharp?.dispose()
    sharp = null
  }
  /** Once the graphics card has drawn the cells being timed, decide what comes next. True when it has. */
  const timed = (gl: WebGL2RenderingContext, now: number): boolean => {
    if (!timing) return false
    // The frame that drew them has been sent by now.
    timing.fence ??= gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    gl.flush()
    if (!timing.fence || gl.getSyncParameter(timing.fence, gl.SYNC_STATUS) !== gl.SIGNALED) return false
    gl.deleteSync(timing.fence)
    const slow = now - timing.startedAt > (cells === 'fine' ? KEEP_FINE_WITHIN_MS : TRY_FINE_WITHIN_MS)
    // What is on screen stays when it is also what this stock will keep.
    settled = !timing.hidden && (slow ? slowBefore && cells === 'first' : cells === 'fine')
    timing = null
    if (slow && !slowBefore) {
      slowBefore = true
      return true
    }
    decided = slow || cells === 'fine'
    // A card too slow for the first cells needs only one more slow time on the next stock.
    slowBefore = slow && cells === 'first'
    cells = slow ? 'first' : 'fine'
    return true
  }

  return {
    get state() {
      return state
    },
    setEnabled(next) {
      if (next === enabled) return
      enabled = next
      restart()
    },
    setStock(next) {
      drop()
      if (cells === 'fine') slowBefore = false
      cells = 'first'
      decided = false
      stock = next
      supported = next !== null && next.winners !== null && next.relief !== null && sharpStockSupported(next.grid)
      restart()
    },
    reset: restart,
    frame(renderer, camera, now) {
      if (!enabled || !stock?.winners || !stock.relief || !supported || renderer.getContext().isContextLost()) return false
      renderer.getDrawingBufferSize(size)
      let changed = false
      if (!lastCamera.world.equals(camera.matrixWorld) || !lastCamera.projection.equals(camera.projectionMatrix) || !size.equals(lastSize)) {
        lastCamera.world.copy(camera.matrixWorld)
        lastCamera.projection.copy(camera.projectionMatrix)
        lastSize.copy(size)
        movedAt = now
        settled = false
        if (timing?.hidden) keepPlain()
        timing = null
        const rect = visibleStockRect(camera, stock.grid)
        const covered = sharp !== null && rect !== null && windowCovers(sharp.parts[0].window, rect)
        if (sharp && sharp.group.visible !== covered) {
          show(covered)
          changed = true
        }
        setState('waiting')
      }
      if (timing) {
        if (!timed(renderer.getContext() as WebGL2RenderingContext, now)) return changed
        if (settled) setState('sharp')
      }
      if (settled || now - movedAt < SHARP_SETTLE_MS) return changed
      settled = true
      const screen = { width: size.x, height: size.y }
      const able = renderer.extensions.has('EXT_color_buffer_float')
      const fine = able ? sharpWindowsFor(camera, stock.grid, screen, FINE_CELL_PIXELS) : null
      const first = able ? sharpWindowsFor(camera, stock.grid, screen) : null
      if (fine && cells === 'fine') {
        cut(renderer, fine, FINE_CELL_PIXELS)
      } else if (first) {
        cut(renderer, first, SHARP_CELL_PIXELS)
      } else if (fine && !decided) {
        // The ordinary grid is finer than the first cells would be: cut those only to time them.
        cut(renderer, enlarged(fine, SHARP_CELL_PIXELS / FINE_CELL_PIXELS), SHARP_CELL_PIXELS)
        show(false)
      } else {
        keepPlain()
      }
      if (fine && !decided) timing = { startedAt: now, fence: null, hidden: cells === 'first' && !first }
      setState(timing ? 'waiting' : sharp ? 'sharp' : 'plain')
      return true
    },
    dispose() {
      drop()
      stock = null
      cutter?.dispose()
      cutter = null
    },
  }
}
