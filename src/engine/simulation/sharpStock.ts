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
 * Cuts the visible part of the stock again on the graphics card, on a fine grid
 * of its own (issue #1600).
 *
 * Every move in the simulation's move table is drawn as a rectangle over its
 * reach, seen from straight above. A fragment is one cell: it works out the
 * cutter's height there with the replay kernel's own formula (`winnerShader.ts`)
 * and the depth test keeps the lowest. What remains is the move that won each
 * cell. Two more passes turn that into the heights and wall crossings the replay
 * would have recorded, and the ordinary stock meshes draw them.
 */

import * as THREE from 'three'
import { createStockPlaneGeometry } from './gpuMesh'
import { createHeightfieldMaterial, SHALLOW_SLOPE_CELLS } from './heightfieldShader'
import { createInstancedBoundaryGroup } from './instancedBoundary'
import { WINNER_UNKNOWN } from './moveTable'
import { createOutlineCorners } from './outlineCorners'
import { applyReliefShade, createReliefShade, REACH_CELLS_MAX, type ReliefShade, type ReliefWindow } from './reliefShade'
import { applySharpPart } from './sharpPart'
import { cellsLeftTo, drawnCells, SHARP_CELL_PIXELS, stockRect, type SharpWindow, type StockRect } from './sharpWindow'
import type { SimulationGrid } from './types'
import { WINNER_CUT_GLSL, WINNER_NO_CUT, WINNER_SURFACE_GLSL } from './winnerShader'
import type { WinnerShading } from './winnerShading'

/**
 * Whether the move table alone describes this stock: a flat block, cut from one
 * side, by cutters the shader knows. Anything else keeps the ordinary picture.
 */
export function sharpStockSupported(grid: SimulationGrid): boolean {
  if (!grid.winners || !grid.moveTable || grid.moveTable.count === 0 || grid.moveTable.incomplete) return false
  if (grid.wrap || grid.bottomZ || grid.initialTopZ || grid.profiledCutterReplay) return false
  return solidStockRect(grid) !== null
}

/**
 * The rectangle the stock fills, or null when it is another shape. A cell whose
 * centre lies outside the stock's outline is marked unknown. The grid is a whole
 * number of cells, so even a rectangular outline can leave out its last column
 * or row; those are all that may be missing.
 */
export function solidStockRect(grid: SimulationGrid): StockRect | null {
  const { winners, cols, rows, originX, originY, cellSize } = grid
  if (!winners) return null
  const known = (col: number, row: number): boolean => winners[row * cols + col] !== WINNER_UNKNOWN
  const first = winners.findIndex((winner) => winner !== WINNER_UNKNOWN)
  if (first < 0) return null
  const colMin = first % cols
  const rowMin = Math.floor(first / cols)
  let colEnd = colMin
  let rowEnd = rowMin
  while (colEnd < cols && known(colEnd, rowMin)) colEnd += 1
  while (rowEnd < rows && known(colMin, rowEnd)) rowEnd += 1
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const inside = col >= colMin && col < colEnd && row >= rowMin && row < rowEnd
      if (known(col, row) !== inside) return null
    }
  }
  return {
    minX: originX + colMin * cellSize,
    maxX: originX + colEnd * cellSize,
    minY: originY + rowMin * cellSize,
    maxY: originY + rowEnd * cellSize,
  }
}

/**
 * Moves that reach a cell at the same depth differ by up to this share of the
 * stock's thickness, so that, as in the replay, the one reaching deepest over
 * the cell wins. It is the move that places the wall beside the cell. Heights
 * are worked out again from the winner, so none of this ends up in them.
 */
const TIE_SHARE = 1e-6
/** How much of a window its hollow shading takes to change over from the window around it. */
const BLEND_SHARE = 0.25

const COMMON_GLSL = /* glsl */ `
  uniform vec2 uOrigin;
  uniform vec2 uSize;
  uniform float uCellSize;
  uniform float uStockTopZ;
  uniform float uStockBottomZ;
  // The stock's own sides: min x, min y, max x, max y.
  uniform vec4 uStockSides;
${WINNER_CUT_GLSL}
${WINNER_SURFACE_GLSL}
  vec2 cellCentre(ivec2 cell) {
    return uOrigin + (vec2(cell) + 0.5) * uCellSize;
  }
`

const FULL_VERTEX = /* glsl */ `
  void main() {
    gl_Position = vec4(position.xy, 1.0, 1.0);
  }
`

/** Uncut stock, and nothing at all past its sides. */
const START_FRAGMENT = /* glsl */ `
  ${COMMON_GLSL}
  out highp uint winner;
  void main() {
    vec2 p = cellCentre(ivec2(gl_FragCoord.xy));
    bool inside = p.x > uStockSides.x && p.y > uStockSides.y && p.x < uStockSides.z && p.y < uStockSides.w;
    winner = inside ? 0xffffffffu : 0xfffffffeu;
  }
`

const MOVE_VERTEX = /* glsl */ `
  ${COMMON_GLSL}
  flat out int vEntry;
  void main() {
    vEntry = gl_InstanceID;
    vec4 from = moveTableTexel(2 * vEntry);
    vec4 to = moveTableTexel(2 * vEntry + 1);
    float reach = uMoveTools[int(from.w)].y + 0.5 * uCellSize;
    vec2 path = to.xy - from.xy;
    float pathLength = length(path);
    vec2 along = pathLength > 1e-6 ? path / pathLength : vec2(1.0, 0.0);
    vec2 p = position.x < 0.0 ? from.xy - along * reach : to.xy + along * reach;
    p += vec2(-along.y, along.x) * position.y * reach;
    gl_Position = vec4((p - uOrigin) / uSize * 2.0 - 1.0, 0.0, 1.0);
  }
`

const MOVE_FRAGMENT = /* glsl */ `
  ${COMMON_GLSL}
  uniform float uLargestRadius;
  flat in int vEntry;
  out highp uint winner;
  void main() {
    vec2 p = cellCentre(ivec2(gl_FragCoord.xy));
    if (p.x <= uStockSides.x || p.y <= uStockSides.y || p.x >= uStockSides.z || p.y >= uStockSides.w) discard;
    float cut = winnerEntryCut(vEntry, p, uStockBottomZ);
    if (cut >= uStockTopZ) discard;
    vec4 from = moveTableTexel(2 * vEntry);
    vec4 to = moveTableTexel(2 * vEntry + 1);
    float t = winnerMoveT(from.x, from.y, to.x, to.y, p.x, p.y, 1.0);
    float inside = uMoveTools[int(from.w)].y - distance(p, mix(from.xy, to.xy, t));
    float tie = ${TIE_SHARE.toExponential()} * (1.0 - clamp(inside / uLargestRadius, 0.0, 1.0));
    gl_FragDepth = (cut - uStockBottomZ) / (uStockTopZ - uStockBottomZ) + tie;
    winner = uint(vEntry);
  }
`

const HEIGHT_FRAGMENT = /* glsl */ `
  ${COMMON_GLSL}
  out float height;
  void main() {
    ivec2 cell = ivec2(gl_FragCoord.xy);
    uint winner = texelFetch(uWinners, cell, 0).r;
    height = winner == 0xfffffffeu ? uStockBottomZ
      : winner == 0xffffffffu ? uStockTopZ
      : winnerEntryCut(int(winner), cellCentre(cell), uStockBottomZ);
  }
`

/**
 * The same crossings `refineEdgeCrossings` records after a replay (layout in
 * `edgeCrossings.ts`): on the line between two cell centres, where the cut that
 * made the lower one ends. The replay tries every move; here the candidates are
 * the winners of the lower cell and of the cells beside it along the wall, and
 * the moves just before and after the first.
 */
const CROSSING_FRAGMENT = /* glsl */ `
  ${COMMON_GLSL}
  uniform sampler2D uHeights;
  out vec4 crossings;

  // How far from a to n the move stays at or below level, 0..1.
  float exitFraction(int entry, vec2 a, vec2 n, float level, out vec2 normal) {
    float low = 0.0;
    float high = 1.0;
    float cutHigh = winnerEntryCut(entry, n, uStockBottomZ);
    if (cutHigh <= level) {
      low = 1.0;
    } else {
      for (int i = 0; i < 10; i += 1) {
        float middle = 0.5 * (low + high);
        float cut = winnerEntryCut(entry, mix(a, n, middle), uStockBottomZ);
        if (cut <= level) {
          low = middle;
        } else {
          high = middle;
          cutHigh = cut;
        }
      }
    }
    float fraction = 0.5 * (low + high);
    vec2 p = mix(a, n, fraction);
    vec4 from = moveTableTexel(2 * entry);
    vec4 to = moveTableTexel(2 * entry + 1);
    vec4 tool = uMoveTools[int(from.w)];
    // Past the rim the wall faces away from the path; on a slope, from where the cutter touches.
    float t = cutHigh > ${(WINNER_NO_CUT / 10).toExponential()}
      ? winnerMoveT(from.x, from.y, to.x, to.y, p.x, p.y, 1.0)
      : winnerSweptT(from.x, from.y, from.z, to.x, to.y, to.z, tool.x, tool.y, tool.z, tool.w,
          uMoveToolCutLengths[int(from.w)], p.x, p.y, 1.0);
    normal = p - mix(from.xy, to.xy, t);
    return fraction;
  }

  vec2 crossingToward(ivec2 owner, ivec2 toward) {
    ivec2 size = textureSize(uHeights, 0);
    ivec2 other = owner + toward;
    if (other.x >= size.x || other.y >= size.y) return vec2(0.0);
    float ownerHeight = texelFetch(uHeights, owner, 0).r;
    float otherHeight = texelFetch(uHeights, other, 0).r;
    bool ownerIsLow = ownerHeight < otherHeight;
    float lowHeight = min(ownerHeight, otherHeight);
    float rise = abs(otherHeight - ownerHeight);
    bool through = lowHeight <= uStockBottomZ + 0.000001;
    if (rise == 0.0 || (!through && rise <= ${SHALLOW_SLOPE_CELLS.toFixed(4)} * uCellSize)) return vec2(0.0);

    ivec2 lowCell = ownerIsLow ? owner : other;
    vec2 a = cellCentre(lowCell);
    vec2 n = cellCentre(ownerIsLow ? other : owner);
    vec2 outward = (n - a) / uCellSize;
    float best = 0.0;
    vec2 bestNormal = outward;
    if (texelFetch(uWinners, lowCell, 0).r == 0xfffffffeu) {
      // Beside the stock, not cut: the wall is the stock's own side.
      vec2 side = vec2(outward.x > 0.0 ? uStockSides.x : uStockSides.z, outward.y > 0.0 ? uStockSides.y : uStockSides.w);
      best = clamp(dot(side - a, outward) / uCellSize, 0.0, 1.0);
    } else {
      float level = through ? uStockBottomZ + 0.000001 : lowHeight + 0.5 * rise;
      float same = lowHeight + 0.000002 * (uStockTopZ - uStockBottomZ);
      for (int k = 0; k < 5; k += 1) {
        ivec2 cell = k < 3 ? lowCell : lowCell + (k == 3 ? toward.yx : -toward.yx);
        if (cell.x < 0 || cell.y < 0 || cell.x >= size.x || cell.y >= size.y) continue;
        uint winner = texelFetch(uWinners, cell, 0).r;
        if (winner >= 0xfffffffeu) continue;
        int entry = int(winner) + (k == 1 ? -1 : k == 2 ? 1 : 0);
        if (entry < 0 || entry >= uMoveCount || winnerEntryCut(entry, a, uStockBottomZ) > same) continue;
        vec2 normal;
        float fraction = exitFraction(entry, a, n, level, normal);
        if (fraction > best) {
          best = fraction;
          bestNormal = dot(normal, normal) > 1e-20 ? normal : outward;
        }
      }
    }
    float turn = atan(bestNormal.y, bestNormal.x) / 6.283185307179586;
    return vec2(
      1.0 + floor((ownerIsLow ? best : 1.0 - best) * 254.0 + 0.5),
      mod(floor((turn < 0.0 ? turn + 1.0 : turn) * 256.0 + 0.5), 256.0)
    );
  }

  void main() {
    ivec2 cell = ivec2(gl_FragCoord.xy);
    crossings = vec4(crossingToward(cell, ivec2(1, 0)), crossingToward(cell, ivec2(0, 1))) / 255.0;
  }
`

function cellTarget(
  window: SharpWindow, format: THREE.PixelFormat, type: THREE.TextureDataType, internalFormat: THREE.PixelFormatGPU, depth = false,
): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(window.cols, window.rows, {
    format,
    type,
    internalFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
    stencilBuffer: false,
    depthBuffer: depth,
    ...(depth ? { depthTexture: new THREE.DepthTexture(window.cols, window.rows, THREE.FloatType) } : {}),
  })
}

/** One window of a sharp stock. */
export interface SharpPart {
  readonly window: SharpWindow
  /** R32F heights, R32UI winners and RGBA8 crossings, one texel per cell. */
  readonly heights: THREE.WebGLRenderTarget
  readonly winners: THREE.WebGLRenderTarget
  readonly crossings: THREE.WebGLRenderTarget
  readonly relief: Pick<ReliefShade, 'target'>
}

export interface SharpStock {
  readonly group: THREE.Group
  /** Coarsest first; the first holds everything visible. */
  readonly parts: readonly SharpPart[]
  dispose(): void
}

/** Holds the compiled passes, so a new window costs no shader work. */
export interface SharpStockCutter {
  /**
   * `shading` and `relief` are the ordinary scene's and must outlive the result.
   * `windows` lie inside each other, coarsest first. `cellPixels` is the cell size
   * they were chosen for: hollows keep their width on screen when it changes.
   */
  cut(
    renderer: THREE.WebGLRenderer, grid: SimulationGrid, shading: Pick<WinnerShading, 'uniforms'>, relief: Pick<ReliefShade, 'target'>,
    stockColor: THREE.Color, windows: readonly SharpWindow[], cellPixels?: number,
  ): SharpStock
  dispose(): void
}

export function createSharpStockCutter(): SharpStockCutter {
  const uniforms: Record<string, THREE.IUniform> = {
    uOrigin: { value: new THREE.Vector2() },
    uSize: { value: new THREE.Vector2() },
    uCellSize: { value: 1 },
    uStockTopZ: { value: 1 },
    uStockBottomZ: { value: 0 },
    uStockSides: { value: new THREE.Vector4() },
    uLargestRadius: { value: 1 },
    uHeights: { value: null },
    uWinners: { value: null },
    uMoveTable: { value: null },
    uMoveTools: { value: [] },
    uMoveToolCutLengths: { value: [] },
    uMoveCount: { value: 0 },
    uMoveCurrent: { value: 0 },
    uMoveElapsed: { value: 1 },
  }
  const pass = (vertexShader: string, fragmentShader: string, depthFunc?: THREE.DepthModes): THREE.ShaderMaterial => (
    new THREE.ShaderMaterial({
      uniforms,
      vertexShader,
      fragmentShader,
      glslVersion: THREE.GLSL3,
      blending: THREE.NoBlending,
      side: THREE.DoubleSide,
      depthTest: depthFunc !== undefined,
      depthWrite: depthFunc !== undefined,
      depthFunc: depthFunc ?? THREE.AlwaysDepth,
    })
  )
  const quad = new THREE.PlaneGeometry(2, 2)
  const moves = new THREE.InstancedBufferGeometry()
  moves.setAttribute('position', quad.getAttribute('position'))
  moves.setIndex(quad.getIndex())
  const camera = new THREE.Camera()
  const sceneOf = (...meshes: THREE.Mesh[]): THREE.Scene => {
    const scene = new THREE.Scene()
    meshes.forEach((mesh, order) => {
      mesh.frustumCulled = false
      mesh.renderOrder = order
      scene.add(mesh)
    })
    return scene
  }
  const cutScene = sceneOf(
    new THREE.Mesh(quad, pass(FULL_VERTEX, START_FRAGMENT, THREE.AlwaysDepth)),
    new THREE.Mesh(moves, pass(MOVE_VERTEX, MOVE_FRAGMENT, THREE.LessDepth)),
  )
  const heightScene = sceneOf(new THREE.Mesh(quad, pass(FULL_VERTEX, HEIGHT_FRAGMENT)))
  const crossingScene = sceneOf(new THREE.Mesh(quad, pass(FULL_VERTEX, CROSSING_FRAGMENT)))

  const cutPart = (
    renderer: THREE.WebGLRenderer, grid: SimulationGrid, shading: Pick<WinnerShading, 'uniforms'>, stockColor: THREE.Color,
    window: SharpWindow, reliefWindow: ReliefWindow,
  ): SharpPart & { group: THREE.Group; relief: ReliefShade; dispose(): void } => {
    const sides = reliefWindow.stock
    const table = grid.moveTable
    if (!table) throw new Error('sharp stock: the grid has no move table')
    const winners = cellTarget(window, THREE.RedIntegerFormat, THREE.UnsignedIntType, 'R32UI', true)
    const heights = cellTarget(window, THREE.RedFormat, THREE.FloatType, 'R32F')
    const crossings = cellTarget(window, THREE.RGBAFormat, THREE.UnsignedByteType, 'RGBA8')
    for (const name of ['uMoveTable', 'uMoveTools', 'uMoveToolCutLengths', 'uMoveCount', 'uMoveCurrent', 'uMoveElapsed']) {
      uniforms[name].value = shading.uniforms[name].value
    }
    uniforms.uOrigin.value.set(window.originX, window.originY)
    uniforms.uSize.value.set(window.cols * window.cellSize, window.rows * window.cellSize)
    uniforms.uCellSize.value = window.cellSize
    uniforms.uStockTopZ.value = grid.stockTopZ
    uniforms.uStockBottomZ.value = grid.stockBottomZ
    uniforms.uStockSides.value.set(sides.minX, sides.minY, sides.maxX, sides.maxY)
    uniforms.uLargestRadius.value = Math.max(...table.tools.map((tool) => tool.toolRadius))
    moves.instanceCount = table.count

    const previousTarget = renderer.getRenderTarget()
    const previousAutoClear = renderer.autoClear
    // Every pass writes every cell, so nothing needs clearing.
    renderer.autoClear = false
    // A pass must not have the texture it writes bound for reading.
    uniforms.uWinners.value = null
    uniforms.uHeights.value = null
    renderer.setRenderTarget(winners)
    renderer.render(cutScene, camera)
    uniforms.uWinners.value = winners.texture
    renderer.setRenderTarget(heights)
    renderer.render(heightScene, camera)
    uniforms.uHeights.value = heights.texture
    renderer.setRenderTarget(crossings)
    renderer.render(crossingScene, camera)
    renderer.setRenderTarget(previousTarget)
    renderer.autoClear = previousAutoClear

    const windowGrid: SimulationGrid = {
      ...window, stockBottomZ: grid.stockBottomZ, stockTopZ: grid.stockTopZ, topZ: new Float32Array(0),
    }
    const outline = createOutlineCorners(heights.texture, windowGrid, crossings.texture)
    outline.update(renderer)
    const material = createHeightfieldMaterial(
      heights.texture, windowGrid, stockColor, undefined, undefined, undefined, outline.texture,
      { uniforms: { ...shading.uniforms, uWinners: { value: winners.texture } } },
    )
    const surface = new THREE.Mesh(createStockPlaneGeometry(windowGrid), material)
    const boundary = createInstancedBoundaryGroup(
      heights.texture, windowGrid, stockColor, undefined, undefined, undefined, undefined, outline,
    )
    const group = new THREE.Group()
    group.add(surface, boundary)
    const relief = createReliefShade(heights.texture, windowGrid, reliefWindow)
    relief.update(renderer)
    applyReliefShade(group, relief)
    return {
      group,
      relief,
      window,
      heights,
      winners,
      crossings,
      dispose() {
        group.removeFromParent()
        group.traverse((object) => {
          if (!(object instanceof THREE.Mesh)) return
          object.geometry.dispose()
          object.material.dispose()
        })
        outline.dispose()
        relief.dispose()
        for (const target of [winners, heights, crossings]) {
          target.depthTexture?.dispose()
          target.dispose()
        }
      },
    }
  }

  return {
    cut(renderer, grid, shading, relief, stockColor, windows, cellPixels = SHARP_CELL_PIXELS) {
      const stock: StockRect = solidStockRect(grid) ?? stockRect(grid)
      const maxReach = Math.round(REACH_CELLS_MAX * SHARP_CELL_PIXELS / cellPixels)
      const group = new THREE.Group()
      group.name = 'sharpStock'
      let around: ReliefWindow['around'] = { window: grid, relief: relief.target.texture }
      const parts = windows.map((window, i) => {
        const drawn = drawnCells(window)
        const inner = windows[i + 1]
        // The edge of the first window is out of sight. The others meet in view, where
        // hollows change width: gradually, so that it does not show.
        const blendCells = i === 0 ? maxReach : Math.max(maxReach, BLEND_SHARE * Math.min(window.cols, window.rows))
        const part = cutPart(renderer, grid, shading, stockColor, window, { stock, maxReach, drawn, around, blendCells })
        applySharpPart(part.group, drawn, inner ? cellsLeftTo(inner, window) : null, windows.length - 1 - i)
        around = { window, relief: part.relief.target.texture }
        group.add(part.group)
        return part
      })
      return {
        group,
        parts,
        dispose() {
          group.removeFromParent()
          for (const part of parts) part.dispose()
        },
      }
    },
    dispose() {
      quad.dispose()
      moves.dispose()
      for (const scene of [cutScene, heightScene, crossingScene]) {
        scene.traverse((object) => {
          if (object instanceof THREE.Mesh) object.material.dispose()
        })
      }
    },
  }
}
