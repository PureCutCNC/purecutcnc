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
 */

import * as THREE from 'three'
import { createSharpStockCutter, sharpStockSupported, type SharpStock, type SharpStockCutter } from '../../engine/simulation/sharpStock'
import { sharpWindowsFor, visibleStockRect, windowCovers } from '../../engine/simulation/sharpWindow'
import type { SimulationGrid } from '../../engine/simulation/types'
import type { ReliefShade } from '../../engine/simulation/reliefShade'
import type { WinnerShading } from '../../engine/simulation/winnerShading'

/** How long the camera must rest before the view sharpens. */
export const SHARP_SETTLE_MS = 120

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
 * the camera to rest, `sharp`, or `plain` when the ordinary grid is fine enough.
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

export function createSharpView(onState: (state: SharpViewState) => void = () => {}): SharpView {
  let cutter: SharpStockCutter | null = null
  let stock: SharpViewStock | null = null
  let supported = false
  let enabled = false
  let sharp: SharpStock | null = null
  let state: SharpViewState = 'off'
  let movedAt = -Infinity
  let settled = false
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
  }
  const restart = (): void => {
    drop()
    setState(!enabled ? 'off' : stock && !supported ? 'unsupported' : 'waiting')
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
        const rect = visibleStockRect(camera, stock.grid)
        const covered = sharp !== null && rect !== null && windowCovers(sharp.parts[0].window, rect)
        if (sharp && sharp.group.visible !== covered) {
          show(covered)
          changed = true
        }
        setState('waiting')
      }
      if (settled || now - movedAt < SHARP_SETTLE_MS) return changed
      settled = true
      const windows = sharpWindowsFor(camera, stock.grid, { width: size.x, height: size.y })
      const previous = sharp
      sharp = null
      if (windows && renderer.extensions.has('EXT_color_buffer_float')) {
        cutter ??= createSharpStockCutter()
        sharp = cutter.cut(renderer, stock.grid, stock.winners, stock.relief, stock.color, windows)
        stock.group.parent?.add(sharp.group)
      }
      previous?.dispose()
      show(sharp !== null)
      setState(sharp ? 'sharp' : 'plain')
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
