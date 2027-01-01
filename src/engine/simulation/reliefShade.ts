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
 * How hollow or raised each cell of a flat stock lies (issue #1600, step 2).
 *
 * Lighting alone shows which way a surface faces, so a shallow step between two
 * level floors looks like nothing at all. This pass compares each cell with the
 * stock around it: cells in a hollow or at the foot of a step are drawn darker,
 * cells on a rim slightly lighter. A slope is compared with both of its sides,
 * which cancel out, so a plane of any tilt is left alone.
 *
 * It runs on the graphics card, once per change of the heights and not per
 * frame. The surface and the walls read the result with one lookup.
 */

import * as THREE from 'three'
import { stockRect, type CellRect, type SharpWindow, type StockRect } from './sharpWindow'
import type { DirtyRegion, SimulationGrid } from './types'

/** How far the comparison reaches, as a share of the stock's longer side. */
const REACH_SHARE = 0.012
/** The same in cells: enough to be smooth, few enough to stay local and cheap. */
const REACH_CELLS_MIN = 6
export const REACH_CELLS_MAX = 24
/** Pairs of opposite cells compared with each cell. */
const PAIRS = 32
/** The average rise towards the surroundings, as a sine, that gives half the effect. */
const HALF_EFFECT = 0.12
/** The darkest hollow and the brightest rim, as a change of brightness. */
export const HOLLOW_DARKEN = 0.55
export const RIM_LIGHTEN = 0.1

export function reliefReach(grid: Pick<SimulationGrid, 'cellSize'>, stockSide: number, maxCells = REACH_CELLS_MAX): number {
  return Math.max(REACH_CELLS_MIN, Math.min(maxCells, Math.round(REACH_SHARE * stockSide / grid.cellSize)))
}

/**
 * Whole-cell offsets to compare, and how much each counts. They spiral outwards,
 * dense near the cell, and fade to nothing at the reach, so that an edge coming
 * into reach leaves no visible band. Each stands for itself and its opposite.
 */
export function reliefOffsets(reach: number): Array<{ x: number; y: number; weight: number }> {
  const golden = Math.PI * (3 - Math.sqrt(5))
  return Array.from({ length: PAIRS }, (_, i) => {
    const radius = 1 + (reach - 1) * ((i + 0.5) / PAIRS)
    const x = Math.round(radius * Math.cos(i * golden))
    const y = Math.round(radius * Math.sin(i * golden))
    return { x, y, weight: 1 - (radius / (reach + 1)) ** 2 }
  })
}

/** `vec2 relief(cell)`: how hollow and how raised a cell lies, each 0 to 1. */
const RELIEF_GLSL = /* glsl */ `
  // Offset in cells, and its share of the whole.
  uniform vec3 uOffsets[${PAIRS}];
  // The first and last cell of the stock. Past its sides there is nothing to compare with.
  uniform ivec4 uStockCells;

  // The sine of the angle up to a cell, negative for one further down.
  float riseTo(ivec2 cell, float height, float distance) {
    float rise = (texelFetch(uHeightfield, clamp(cell, uStockCells.xy, uStockCells.zw), 0).r - height) / distance;
    return rise / sqrt(1.0 + rise * rise);
  }

  vec2 relief(ivec2 cell) {
    float height = texelFetch(uHeightfield, cell, 0).r;
    float total = 0.0;
    for (int i = 0; i < ${PAIRS}; i += 1) {
      ivec2 offset = ivec2(uOffsets[i].xy);
      float distance = length(uOffsets[i].xy) * uCellSize;
      total += uOffsets[i].z * (riseTo(cell + offset, height, distance) + riseTo(cell - offset, height, distance));
    }
    float effect = total / (abs(total) + ${HALF_EFFECT.toFixed(4)});
    return vec2(max(effect, 0.0), max(-effect, 0.0));
  }
`

/**
 * `reliefShade(positionInCells)`: the brightness factor, 1 on level stock. It is
 * also 1 in a material without the texture, and before the first `update`.
 */
export const RELIEF_SHADE_GLSL = /* glsl */ `
#ifdef RELIEF_SHADE
  uniform sampler2D uRelief;
  float reliefShade(vec2 positionInCells) {
    vec2 relief = texture(uRelief, positionInCells / vec2(textureSize(uRelief, 0))).rg;
    return 1.0 - ${HOLLOW_DARKEN.toFixed(4)} * relief.r + ${RIM_LIGHTEN.toFixed(4)} * relief.g;
  }
#else
  float reliefShade(vec2 positionInCells) {
    return 1.0;
  }
#endif
`

/** For a sharp window (issue #1600), which shows only a part of the stock. */
export interface ReliefWindow {
  /** The whole stock. */
  stock: StockRect
  /** The farthest to compare, in cells. */
  maxReach: number
  /** The part that is drawn. */
  drawn: CellRect
  /** The next coarser window, or the ordinary stock, and how many cells from the edge its relief fades out. */
  around: { window: SharpWindow; relief: THREE.Texture }
  blendCells: number
}

export interface ReliefShade {
  /** RG8, one texel per cell: how hollow, how raised. */
  readonly target: THREE.WebGLRenderTarget
  /** Mark it stale after the heights change, in a cell rectangle or everywhere. */
  invalidate(region?: DirtyRegion): void
  /** Work out what is stale; does nothing when nothing is. */
  update(renderer: THREE.WebGLRenderer): void
  dispose(): void
}

/** Let every stock material in `object` draw with `relief`. */
export function applyReliefShade(object: THREE.Object3D, relief: ReliefShade): void {
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh) || !(child.material instanceof THREE.ShaderMaterial)) return
    child.material.defines = { ...child.material.defines, RELIEF_SHADE: 1 }
    child.material.uniforms.uRelief = { value: relief.target.texture }
  })
}

export function createReliefShade(
  heightfieldTexture: THREE.Texture,
  grid: SimulationGrid,
  part?: ReliefWindow,
): ReliefShade {
  const { cols, rows } = grid
  const stock = part?.stock ?? stockRect(grid)
  const reach = reliefReach(grid, Math.max(stock.maxX - stock.minX, stock.maxY - stock.minY), part?.maxReach)
  // Cells whose centre is in the stock.
  const firstCell = (side: number, origin: number, count: number): number => (
    THREE.MathUtils.clamp(Math.ceil((side - origin) / grid.cellSize - 0.5), 0, count - 1)
  )
  const lastCell = (side: number, origin: number, count: number): number => (
    THREE.MathUtils.clamp(Math.floor((side - origin) / grid.cellSize - 0.5), 0, count - 1)
  )
  const offsets = reliefOffsets(reach)
  const total = offsets.reduce((sum, { weight }) => sum + 2 * weight, 0)
  const target = new THREE.WebGLRenderTarget(cols, rows, {
    format: THREE.RGFormat,
    type: THREE.UnsignedByteType,
    magFilter: THREE.LinearFilter,
    minFilter: THREE.LinearMipmapLinearFilter,
    generateMipmaps: true,
    depthBuffer: false,
    stencilBuffer: false,
  })
  target.texture.name = 'simulationReliefShade'
  const aroundWidth = part ? part.around.window.cols * part.around.window.cellSize : 1
  const aroundHeight = part ? part.around.window.rows * part.around.window.cellSize : 1
  const material = new THREE.ShaderMaterial({
    defines: part ? { SHARP_PART: 1 } : {},
    uniforms: {
      ...(part ? {
        uDrawnCells: { value: new THREE.Vector4(...part.drawn) },
        uBlendCells: { value: part.blendCells },
        uReliefAround: { value: part.around.relief },
        uToReliefAround: {
          value: new THREE.Vector4(
            grid.cellSize / aroundWidth, grid.cellSize / aroundHeight,
            (grid.originX - part.around.window.originX) / aroundWidth, (grid.originY - part.around.window.originY) / aroundHeight,
          ),
        },
      } : {}),
      uHeightfield: { value: heightfieldTexture },
      uCellSize: { value: grid.cellSize },
      uStockCells: {
        value: new THREE.Vector4(
          firstCell(stock.minX, grid.originX, cols), firstCell(stock.minY, grid.originY, rows),
          lastCell(stock.maxX, grid.originX, cols), lastCell(stock.maxY, grid.originY, rows),
        ),
      },
      uOffsets: { value: offsets.map(({ x, y, weight }) => new THREE.Vector3(x, y, weight / total)) },
    },
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: /* glsl */ `
  uniform sampler2D uHeightfield;
  uniform float uCellSize;
  out vec4 fragColor;
${RELIEF_GLSL}
#ifdef SHARP_PART
  // Near its edge a sharp window misses the stock beside it, and its smaller
  // cells reach less far than those of the window around it. Change over to that
  // one's values there, so the edge does not show. They are final: that window
  // has changed over to its own surroundings in the same way.
  uniform vec4 uDrawnCells;
  uniform float uBlendCells;
  uniform sampler2D uReliefAround;
  // Cells of this window to texture position: scale, then offset.
  uniform vec4 uToReliefAround;
#endif
  void main() {
    vec2 value = relief(ivec2(gl_FragCoord.xy));
#ifdef SHARP_PART
    vec2 toEdge = min(gl_FragCoord.xy - uDrawnCells.xy, uDrawnCells.zw - gl_FragCoord.xy);
    vec2 around = textureLod(uReliefAround, gl_FragCoord.xy * uToReliefAround.xy + uToReliefAround.zw, 0.0).rg;
    value = mix(around, value, smoothstep(0.0, uBlendCells, min(toEdge.x, toEdge.y)));
#endif
    fragColor = vec4(value, 0.0, 1.0);
  }
`,
    glslVersion: THREE.GLSL3,
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
  })
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material)
  quad.frustumCulled = false
  const scene = new THREE.Scene()
  scene.add(quad)
  const camera = new THREE.Camera()
  const whole: DirtyRegion = { colMin: 0, colMax: cols - 1, rowMin: 0, rowMax: rows - 1 }
  let stale: DirtyRegion | null = whole

  return {
    target,
    invalidate(region = whole) {
      stale = {
        colMin: Math.max(0, Math.min(stale?.colMin ?? cols, region.colMin - reach)),
        colMax: Math.min(cols - 1, Math.max(stale?.colMax ?? 0, region.colMax + reach)),
        rowMin: Math.max(0, Math.min(stale?.rowMin ?? rows, region.rowMin - reach)),
        rowMax: Math.min(rows - 1, Math.max(stale?.rowMax ?? 0, region.rowMax + reach)),
      }
    },
    update(renderer) {
      if (!stale) return
      const previousTarget = renderer.getRenderTarget()
      const previousAutoClear = renderer.autoClear
      // Every cell in the rectangle is written, so nothing needs clearing.
      renderer.autoClear = false
      target.scissor.set(stale.colMin, stale.rowMin, stale.colMax - stale.colMin + 1, stale.rowMax - stale.rowMin + 1)
      target.scissorTest = true
      renderer.setRenderTarget(target)
      renderer.render(scene, camera)
      stale = null
      renderer.setRenderTarget(previousTarget)
      renderer.autoClear = previousAutoClear
    },
    dispose() {
      target.dispose()
      material.dispose()
      quad.geometry.dispose()
    },
  }
}
