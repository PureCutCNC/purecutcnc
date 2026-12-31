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
 * Tests for surface-following 3D roughing (`rough_surface` with
 * `followModelSurface: true`, #1486):
 * - Off/unset stays byte-identical to flat-layer `rough_surface`, and a saved
 *   `followModelSurface: true` has no effect on `seeded_offset`.
 * - Parallel and Offset follow slopes and reduce leftover stock.
 * - 1-cutter-wide perimeter lanes around committed 3D fixtures clear down to
 *   the flat-rough floor without riding up onto the model.
 * - Vertical and steep descending drops are limited to `plungeFeed`.
 * - Full-footprint stock cap prevents > `stepdown` bites on steep slopes.
 * - `cellSize` sampling + cliff refinement keeps zero Verify gouges with positive leave.
 * - Holding tabs (rect & smooth), operation booklet row, and cache invalidation.
 * - Undercut overhang models clear open stock without cutting under the lip.
 * - Raised features on a flat block leave no deep uncut collar.
 * - Cone Offset and Parallel lift counts and < 1 mm cuts stay bounded.
 * - Holes that rounding off the leftover outlines fills in are dropped first (#1582).
 * - Shaped stock with several top heights is roughed along its whole length.
 *
 * Run with: npx tsx src/engine/toolpaths/roughSurfaceFollow.test.ts
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  defaultTool,
  newProject,
  polygonProfile,
  rectProfile,
  type Operation,
  type Project,
  type SketchFeature,
  type Tool,
  type Point,
} from '../../types/project'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { normalizeProject } from '../../store/helpers/projectFormat'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { projectWithFeatures } from '../../test/projectFixtures'
import { operationComputationEquals } from '../../app/toolpathGeneration/cacheInputs'
import { translate } from '../../i18n/store'
import { toolpathWarningText } from '../../i18n/warningText'
import { findOperationTool } from '../../toolPolicy'
import { buildOperationBookletReport } from '../operationBooklet/report'
import { columnAt, shapeFromProfiles } from '../shapedStock'
import { verifyAgainstModel } from '../simulation/modelDeviation'
import type { SimulationReplayItem } from '../simulation/types'
import { effectiveFeed } from './feed'
import { prepareSurfaceDomainAndSupport } from './finishSurface'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject, toClipperPath } from './geometry'
import { calculateClipperArea, differenceClipperPaths, offsetClipperPaths, unionClipperPaths } from './modelProtection'
import { buildOffsetRegionTree, cutOffsetRegionRecursive } from './pocket'
import { buildHeightMap, computeXYBounds, safeToolTipZAt } from './finishSurfaceParallel'
import { modelMayHaveUndercut } from './modelSection'
import { buildSweptCoverage, type SweptCoverage } from './sweptCoverage'
import { collectOffsetTreeContours, dropFilledHoles, generateRoughSurfaceFollowToolpath, growInSteps, inflateToolForRadialLeave, regionAreas } from './roughSurfaceFollow'
import { applyToolpathToSurfaceStockMap, buildSurfaceInProcessStockMap, createSurfaceStockMap } from './surfaceStockMap'
import { warningSeverity } from './warningCodes'
import { loadSTLTransformedGeometry } from '../csg'
import type { ToolpathMove } from './types'

type Vertex = readonly [number, number, number]

function pushTri(lines: string[], a: Vertex, b: Vertex, c: Vertex): void {
  lines.push('  facet normal 0 0 0', '    outer loop')
  lines.push(`      vertex ${a[0]} ${a[1]} ${a[2]}`)
  lines.push(`      vertex ${b[0]} ${b[1]} ${b[2]}`)
  lines.push(`      vertex ${c[0]} ${c[1]} ${c[2]}`)
  lines.push('    endloop', '  endfacet')
}

function encodeGridHeightfieldStl(
  name: string,
  xs: readonly number[],
  ys: readonly number[],
  topZ: (ix: number, iy: number) => number,
  zBot = 0,
): string {
  const lines: string[] = []
  for (let iy = 0; iy < ys.length - 1; iy += 1) {
    for (let ix = 0; ix < xs.length - 1; ix += 1) {
      const a: Vertex = [xs[ix], ys[iy], topZ(ix, iy)]
      const b: Vertex = [xs[ix + 1], ys[iy], topZ(ix + 1, iy)]
      const c: Vertex = [xs[ix + 1], ys[iy + 1], topZ(ix + 1, iy + 1)]
      const d: Vertex = [xs[ix], ys[iy + 1], topZ(ix, iy + 1)]
      pushTri(lines, a, b, c)
      pushTri(lines, a, c, d)
      const ab: Vertex = [xs[ix], ys[iy], zBot]
      const bb: Vertex = [xs[ix + 1], ys[iy], zBot]
      const cb: Vertex = [xs[ix + 1], ys[iy + 1], zBot]
      const db: Vertex = [xs[ix], ys[iy + 1], zBot]
      pushTri(lines, ab, cb, bb)
      pushTri(lines, ab, db, cb)
    }
  }
  for (let ix = 0; ix < xs.length - 1; ix += 1) {
    pushTri(lines, [xs[ix], ys[0], zBot], [xs[ix + 1], ys[0], zBot], [xs[ix + 1], ys[0], topZ(ix + 1, 0)])
    pushTri(lines, [xs[ix], ys[0], zBot], [xs[ix + 1], ys[0], topZ(ix + 1, 0)], [xs[ix], ys[0], topZ(ix, 0)])
    const yb = ys.length - 1
    pushTri(lines, [xs[ix + 1], ys[yb], zBot], [xs[ix], ys[yb], zBot], [xs[ix], ys[yb], topZ(ix, yb)])
    pushTri(lines, [xs[ix + 1], ys[yb], zBot], [xs[ix], ys[yb], topZ(ix, yb)], [xs[ix + 1], ys[yb], topZ(ix + 1, yb)])
  }
  for (let iy = 0; iy < ys.length - 1; iy += 1) {
    pushTri(lines, [xs[0], ys[iy + 1], zBot], [xs[0], ys[iy], zBot], [xs[0], ys[iy], topZ(0, iy)])
    pushTri(lines, [xs[0], ys[iy + 1], zBot], [xs[0], ys[iy], topZ(0, iy)], [xs[0], ys[iy + 1], topZ(0, iy + 1)])
    const xr = xs.length - 1
    pushTri(lines, [xs[xr], ys[iy], zBot], [xs[xr], ys[iy + 1], zBot], [xs[xr], ys[iy + 1], topZ(xr, iy + 1)])
    pushTri(lines, [xs[xr], ys[iy], zBot], [xs[xr], ys[iy + 1], topZ(xr, iy + 1)], [xs[xr], ys[iy], topZ(xr, iy)])
  }
  const stl = [`solid ${name}`, ...lines, `endsolid ${name}`].join('\n')
  return `data:model/stl;base64,${Buffer.from(stl, 'utf8').toString('base64')}`
}

function domeReliefStl(size = 48, steps = 20): string {
  const xs = Array.from({ length: steps + 1 }, (_, i) => (size * i) / steps)
  const ys = Array.from({ length: steps + 1 }, (_, i) => (size * i) / steps)
  const half = size / 2
  return encodeGridHeightfieldStl('dome', xs, ys, (ix, iy) => {
    const dx = (xs[ix] - half) / (half * 0.85)
    const dy = (ys[iy] - half) / (half * 0.85)
    const r2 = dx * dx + dy * dy
    return r2 >= 1 ? 2 : 2 + 12 * Math.cos((Math.sqrt(r2) * Math.PI) / 2)
  })
}

function steepRidgeStl(): string {
  const xs = Array.from({ length: 25 }, (_, i) => i * 2)
  const ys = Array.from({ length: 25 }, (_, i) => i * 2)
  return encodeGridHeightfieldStl('steep_ridge', xs, ys, (ix, iy) => {
    const x = xs[ix]
    const y = ys[iy]
    const slope = Math.max(0, Math.min(1, (x - 10) / 14))
    const ridge = Math.abs(y - 24) < 3 ? 3 : 0
    return Math.min(15, 2 + 11 * slope + ridge)
  })
}

function buildProject(
  stlDataUrl: string,
  width: number,
  height: number,
  thickness: number,
  tools: Tool[],
): { project: Project; modelId: string } {
  const base = newProject('Follow Surface Test', 'mm')
  const modelId = 'model-1'
  const model: SketchFeature = {
    id: modelId,
    name: 'Relief',
    kind: 'stl',
    folderId: null,
    operation: 'model',
    z_top: thickness,
    z_bottom: 0,
    visible: true,
    locked: false,
    sketch: {
      profile: rectProfile(0, 0, width, height),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    stl: {
      format: 'stl',
      fileData: stlDataUrl,
      scale: 1,
      axisSwap: 'none',
      silhouettePaths: [[
        { x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height },
      ]],
    },
  }
  const project = projectWithFeatures({
    ...base,
    stock: { ...base.stock, shape: 'block', profile: rectProfile(0, 0, width, height), thickness },
    tools,
    operations: [],
  }, [model])
  return { project, modelId }
}

function toReplayItem(project: Project, op: Operation, toolpath: NonNullable<ReturnType<typeof computeOperationToolpath>>['result']): SimulationReplayItem {
  const rawTool = project.tools.find((t) => t.id === op.toolRef)!
  const tool = normalizeToolForProject(rawTool, project)
  return {
    operationId: op.id,
    operationName: op.name,
    toolRef: op.toolRef,
    toolType: tool.type,
    toolRadius: tool.radius,
    vBitAngle: tool.vBitAngle,
    taperedBall: tool.taperedBall ?? undefined,
    toolpath,
  }
}

function makeRoughOp(project: Project, modelId: string, toolId: string, overrides: Partial<Operation> = {}): Operation {
  return {
    ...defaultOperationForTarget(project, 'rough_surface', 'rough', { source: 'features', featureIds: [modelId] }, 0),
    id: 'op-rough',
    name: '3D Rough',
    toolRef: toolId,
    stepdown: 3.5,
    stepover: 0.4,
    stockToLeaveAxial: 0.3,
    stockToLeaveRadial: 0.3,
    ...overrides,
  }
}

function meanResidualOverDome(project: Project, modelId: string, moves: readonly ToolpathMove[], tool: Tool): number {
  const feat = resolvedProjectFeatures(project).find((f) => f.id === modelId)
  assert.ok(feat)
  const geom = loadSTLTransformedGeometry(feat, project)
  assert.ok(geom)
  const bbox = computeXYBounds(geom.positions)
  const pad = 10
  const map = buildHeightMap(geom.positions, geom.index, {
    minX: bbox.minX - pad, maxX: bbox.maxX + pad, minY: bbox.minY - pad, maxY: bbox.maxY + pad,
  }, 1.0)
  const stock = createSurfaceStockMap({
    width: map.width, height: map.height, minX: map.originX, minY: map.originY,
    cellSize: map.cellSize, initialStockZ: project.stock.thickness,
  })
  const norm = normalizeToolForProject(tool, project)
  applyToolpathToSurfaceStockMap(stock, norm, moves, 0)
  let sum = 0
  let count = 0
  for (let i = 0; i < map.data.length; i += 1) {
    const mz = map.data[i]
    if (!Number.isFinite(mz)) continue
    sum += Math.max(0, stock.stockZ[i] - mz)
    count += 1
  }
  return count > 0 ? sum / count : 0
}

test('followModelSurface off/unset matches legacy rough_surface byte-for-byte', () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(domeReliefStl(), 48, 48, 16, [tool])
  for (const pocketPattern of ['offset', 'parallel'] as const) {
    const unsetOp = makeRoughOp(project, modelId, tool.id, { pocketPattern })
    const falseOp = makeRoughOp(project, modelId, tool.id, { pocketPattern, followModelSurface: false })
    const rUnset = computeOperationToolpath({ ...project, operations: [unsetOp] }, unsetOp)
    const rFalse = computeOperationToolpath({ ...project, operations: [falseOp] }, falseOp)
    assert.ok(rUnset && rFalse)
    assert.deepEqual(rFalse.result.moves, rUnset.result.moves, `${pocketPattern}: false must match unset`)
  }
})

/**
 * Cut length with the remaining stock mostly on one side of the cutter. With a
 * clockwise spindle, stock on the left is conventional and on the right climb.
 */
function cutLengthByStockSide(project: Project, moves: readonly ToolpathMove[], tool: Tool, size: number): Record<'conventional' | 'climb', number> {
  const cellSize = 1
  const cells = size / cellSize
  const stock = createSurfaceStockMap({
    width: cells, height: cells, minX: 0, minY: 0, cellSize, initialStockZ: project.stock.thickness,
  })
  const norm = normalizeToolForProject(tool, project)
  const length = { conventional: 0, climb: 0 }
  for (const move of moves) {
    const { from, to } = move
    const dx = to.x - from.x
    const dy = to.y - from.y
    if (move.kind === 'cut' && Math.hypot(dx, dy) > 1e-6) {
      let left = 0
      let right = 0
      const z = Math.max(from.z, to.z)
      for (let i = 0; i < stock.stockZ.length; i += 1) {
        const height = stock.stockZ[i] - z
        const x = ((i % cells) + 0.5) * cellSize - to.x
        const y = (Math.floor(i / cells) + 0.5) * cellSize - to.y
        if (height <= 1e-6 || Math.hypot(x, y) > norm.radius) continue
        // Sketch Y points down on the machine, which mirrors left and right.
        if (dx * y - dy * x < 0) left += height
        else right += height
      }
      if (left > 1.5 * right) length.conventional += Math.hypot(dx, dy)
      else if (right > 1.5 * left) length.climb += Math.hypot(dx, dy)
    }
    applyToolpathToSurfaceStockMap(stock, norm, [move], 0)
  }
  return length
}

test('rough_surface rings keep the stock on the side Cut direction asks for (#1544)', () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6 }
  const { project, modelId } = buildProject(domeReliefStl(), 48, 48, 16, [tool])
  for (const [pocketPattern, followModelSurface] of [['offset', false], ['offset', true], ['seeded_offset', false]] as const) {
    for (const cutDirection of ['conventional', 'climb'] as const) {
      const op = makeRoughOp(project, modelId, tool.id, {
        pocketPattern, followModelSurface, cutDirection, movesBetweenCuts: 'full_retract',
      })
      const res = computeOperationToolpath({ ...project, operations: [op] }, op)
      assert.ok(res)
      const length = cutLengthByStockSide(project, res.result.moves, tool, 48)
      const other = cutDirection === 'climb' ? 'conventional' : 'climb'
      console.log(`${pocketPattern} follow=${followModelSurface} ${cutDirection}: ${length[cutDirection].toFixed(0)} mm as asked, ${length[other].toFixed(0)} mm the other way`)
      assert.ok(length[cutDirection] > 3 * length[other], `${pocketPattern} follow=${followModelSurface}: ${cutDirection} cut the other way`)
    }
  }
})

test('rough_surface cuts the outer rings inwards, then the island rings towards the island (#1545)', () => {
  const square = (min: number, max: number): Point[] => [{ x: min, y: min }, { x: max, y: min }, { x: max, y: max }, { x: min, y: max }]
  const region = { outer: square(0, 40), islands: [square(18, 22)], targetFeatureIds: [], islandFeatureIds: [] }
  const widthOf = (points: readonly Point[]): number => {
    const xs = points.map(({ x }) => x)
    return Math.round(Math.max(...xs) - Math.min(...xs))
  }
  const flat: ToolpathMove[] = []
  cutOffsetRegionRecursive(flat, region, 0, 10, 4, 'mm', 0, null)
  const flatWidths: number[] = []
  let ring: Point[] = []
  for (const move of [...flat, null]) {
    if (move?.kind === 'cut') ring.push(move.to)
    else if (ring.length > 0) {
      flatWidths.push(widthOf(ring))
      ring = []
    }
  }
  const following: Array<{ points: Point[]; anchor: Point }> = []
  collectOffsetTreeContours(buildOffsetRegionTree(region, 4, 'mm'), 'conventional', undefined, 1, 0, following)
  assert.deepEqual(flatWidths, [40, 32, 24, 20, 12, 4])
  assert.deepEqual(following.map(({ points }) => widthOf(points)), flatWidths)
})

test('followModelSurface reduces leftover stock across Parallel and Offset, and is inert on Seeded offset', () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(domeReliefStl(), 48, 48, 16, [tool])
  const flatOp = makeRoughOp(project, modelId, tool.id, { pocketPattern: 'offset', stepdown: 4, stepover: 0.35 })
  const flatRes = computeOperationToolpath({ ...project, operations: [flatOp] }, flatOp)
  assert.ok(flatRes)
  const flatResidual = meanResidualOverDome(project, modelId, flatRes.result.moves, tool)

  for (const pocketPattern of ['parallel', 'offset'] as const) {
    const followOp = makeRoughOp(project, modelId, tool.id, {
      pocketPattern, stepdown: 4, stepover: 0.35, followModelSurface: true,
    })
    const followRes = computeOperationToolpath({ ...project, operations: [followOp] }, followOp)
    assert.ok(followRes)
    assert.ok(followRes.result.moves.length > 0, `${pocketPattern} emits moves`)
    const slopedMoves = followRes.result.moves.filter(
      (m) => m.kind === 'cut' && Math.abs(m.to.z - m.from.z) > 0.05 && Math.hypot(m.to.x - m.from.x, m.to.y - m.from.y) > 0.05,
    )
    assert.ok(slopedMoves.length > 0, `${pocketPattern} emits 3D surface-following sloped cuts`)
    const followResidual = meanResidualOverDome(project, modelId, followRes.result.moves, tool)
    assert.ok(
      followResidual < flatResidual * 0.7,
      `${pocketPattern} leftover (${followResidual.toFixed(3)}) must be significantly below flat (${flatResidual.toFixed(3)})`,
    )
  }

  // A saved followModelSurface: true must have no effect on seeded_offset (including tabs).
  const tabbedProject: Project = {
    ...project,
    tabs: [{ id: 'tab-1', name: 'Tab', x: 12, y: 0, w: 6, h: 6, z_bottom: 0, z_top: 10, visible: true, shape: 'rect' }],
  }
  const seededOff = makeRoughOp(tabbedProject, modelId, tool.id, { pocketPattern: 'seeded_offset', stepdown: 4, stepover: 0.35, followModelSurface: false })
  const seededOn = makeRoughOp(tabbedProject, modelId, tool.id, { pocketPattern: 'seeded_offset', stepdown: 4, stepover: 0.35, followModelSurface: true })
  const rSeededOff = computeOperationToolpath({ ...tabbedProject, operations: [seededOff] }, seededOff)
  const rSeededOn = computeOperationToolpath({ ...tabbedProject, operations: [seededOn] }, seededOn)
  assert.ok(rSeededOff && rSeededOn)
  assert.deepEqual(rSeededOn.result.moves, rSeededOff.result.moves, 'seeded_offset ignores saved followModelSurface: true')
  assert.deepEqual(rSeededOn.result.warnings, rSeededOff.result.warnings, 'seeded_offset warnings ignore saved followModelSurface: true')
})

test('followModelSurface clears 1-cutter-wide perimeter lanes without leaving extra stock vs flat roughing', () => {
  const fixtures = [
    '../test-fixtures/3d-imported-block-test3.camj',
    '../test-fixtures/issue-401-cone-finish.camj',
    '../test-fixtures/model-in-pocket.camj',
  ] as const
  for (const rel of fixtures) {
    const raw = readFileSync(new URL(rel, import.meta.url), 'utf8')
    const project = normalizeProject(JSON.parse(raw))
    const units = project.meta.units
    const maxExtraTol = units === 'inch' ? 0.01 : 0.25
    const baseOp: Operation = project.operations.find((o) => o.kind === 'rough_surface') ?? {
      ...project.operations[0],
      kind: 'rough_surface',
      stepdown: units === 'inch' ? 0.1 : 2,
      stepover: 0.4,
      stockToLeaveAxial: 0,
      stockToLeaveRadial: 0,
    }
    const tool = normalizeToolForProject(findOperationTool(project, baseOp)!, project)
    const prep = prepareSurfaceDomainAndSupport(project, baseOp, {
      radialLeave: Math.max(0, baseOp.stockToLeaveRadial),
      transformSupportTool: inflateToolForRadialLeave,
      buildDomainAndSupport: true,
      boundsPadding: 2 * tool.radius + Math.max(0, baseOp.stockToLeaveRadial) + (units === 'inch' ? 0.05 : 1),
    })
    assert.ok(prep.ok && prep.data.heightMap, `${rel}: heightMap prepared`)
    const hm = prep.data.heightMap
    const stockTop = Math.min(prep.data.cutCeiling, Math.max(prep.data.modelTopZ, project.stock.thickness))
    const isPocketFixture = rel.includes('model-in-pocket')

    for (const pocketPattern of ['offset', 'parallel'] as const) {
      const offOp: Operation = { ...baseOp, pocketPattern, followModelSurface: false }
      const onOp: Operation = { ...baseOp, pocketPattern, followModelSurface: true }
      const offRes = computeOperationToolpath({ ...project, operations: [offOp] }, offOp)
      const onRes = computeOperationToolpath({ ...project, operations: [onOp] }, onOp)
      assert.ok(offRes && onRes)

      const offStock = buildSurfaceInProcessStockMap({
        heightMap: hm,
        initialStockZ: stockTop,
        passes: [{ tool, moves: offRes.result.moves }],
        stockFloorZ: prep.data.stockFloor,
      })
      const onStock = buildSurfaceInProcessStockMap({
        heightMap: hm,
        initialStockZ: stockTop,
        passes: [{ tool, moves: onRes.result.moves }],
        stockFloorZ: prep.data.stockFloor,
      })

      let perimeterCells = 0
      let maxExtra = 0
      for (let row = 0; row < hm.height; row += 1) {
        const rowBase = row * hm.width
        for (let col = 0; col < hm.width; col += 1) {
          const i = rowBase + col
          const zOff = offStock.stockZ[i]
          // Compare every cell outside the mesh that flat roughing cuts; on
          // model-in-pocket the flat pocket floor sits inside the mesh box.
          const isPerimeter = isPocketFixture
            ? (zOff < stockTop - 1e-4)
            : (!Number.isFinite(hm.data[i]) && zOff < stockTop - 1e-4)
          if (!isPerimeter) continue
          perimeterCells += 1
          let minNbOnZ = onStock.stockZ[i]
          for (let dr = -1; dr <= 1; dr += 1) {
            const rr = row + dr
            if (rr < 0 || rr >= hm.height) continue
            const rOff = rr * hm.width
            for (let dc = -1; dc <= 1; dc += 1) {
              const cc = col + dc
              if (cc < 0 || cc >= hm.width) continue
              const zNb = onStock.stockZ[rOff + cc]
              if (zNb < minNbOnZ) minNbOnZ = zNb
            }
          }
          const extra = minNbOnZ - zOff
          if (extra > maxExtra) maxExtra = extra
        }
      }
      assert.ok(perimeterCells > 0, `${rel} ${pocketPattern}: expected non-empty perimeter cells`)
      assert.ok(
        maxExtra <= maxExtraTol,
        `${rel} ${pocketPattern}: max extra stock around part ${maxExtra.toFixed(4)} exceeds ${maxExtraTol}`,
      )
      assert.ok(
        !onRes.result.warnings.some((w) => w.code === 'surface3dFollowCleanupIncomplete'),
        `${rel} ${pocketPattern}: unexpected surface3dFollowCleanupIncomplete warning: ${JSON.stringify(onRes.result.warnings)}`,
      )
    }
  }
})

test('rounding a ring keeps the tip no other ring cuts (#1535)', () => {
  // A long ellipse: its inner rings end in tips narrower than the rounding.
  const [radius, stepover] = [3, 2]
  const outer = Array.from({ length: 36 }, (_, i) => (
    { x: 40 * Math.cos((i * Math.PI) / 18), y: 6.5 * Math.sin((i * Math.PI) / 18) }
  ))
  const region = { outer, islands: [], targetFeatureIds: [], islandFeatureIds: [] }
  const tree = buildOffsetRegionTree(region, stepover, 'mm')
  const cut = (smoothRadius: number | undefined): SweptCoverage => {
    const rings: Array<{ points: Point[]; anchor: Point }> = []
    collectOffsetTreeContours(tree, 'conventional', smoothRadius, radius, 0, rings)
    return buildSweptCoverage(rings.map((ring) => ring.points), radius)
  }
  const [exact, rounded] = [cut(undefined), cut(stepover)]
  let missed = 0
  for (let x = -45; x < 45; x += 0.3) {
    for (let y = -10; y < 10; y += 0.3) if (exact.covers(x, y) && !rounded.covers(x, y)) missed += 1
  }
  assert.equal(missed, 0, `rounding left ${missed} spots that the exact rings cut`)
})

/** A plate whose right side bulges and rises to a thin rim, thinner than a height-grid cell. */
function rimmedPlateStl(width: number, depth: number, top: number): string {
  const n = 24
  const right = (i: number): number => width - 0.6 * (2 * i / n - 1) ** 2
  const lines: string[] = []
  // Cross-section at step i: floor, rim, foot of the rim, left edge.
  const section = (i: number): Vertex[] => {
    const y = (depth * i) / n
    return [[0, y, 0], [right(i), y, 0], [right(i), y, top + 2], [right(i) - 0.2, y, top], [0, y, top]]
  }
  for (let i = 0; i < n; i += 1) {
    const [a, b] = [section(i), section(i + 1)]
    for (let k = 0; k < 5; k += 1) {
      const m = (k + 1) % 5
      pushTri(lines, a[k], b[k], b[m])
      pushTri(lines, a[k], b[m], a[m])
    }
  }
  const [first, last] = [section(0), section(n)]
  for (const [u, v] of [[1, 3], [3, 4]]) {
    pushTri(lines, first[0], first[u], first[v])
    pushTri(lines, last[0], last[v], last[u])
  }
  pushTri(lines, first[1], first[2], first[3])
  pushTri(lines, last[1], last[3], last[2])
  const stl = ['solid plate', ...lines, 'endsolid plate'].join('\n')
  return `data:model/stl;base64,${Buffer.from(stl, 'utf8').toString('base64')}`
}

test('a lane the grid rounds shut is still cut to the floor beside a thin rim (#1535)', () => {
  const [width, depth, thickness] = [40.2, 40, 12]
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(rimmedPlateStl(width, depth, 6), width, depth, thickness, [tool])
  project.stock.profile = rectProfile(-15, -15, width + 30, depth + 30)
  for (const pocketPattern of ['offset', 'parallel'] as const) {
    const tallest = [false, true].map((followModelSurface) => {
      const op = makeRoughOp(project, modelId, tool.id, {
        pocketPattern, stepdown: 3, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0, followModelSurface,
      })
      const moves = computeOperationToolpath({ ...project, operations: [op] }, op)!.result.moves
      const stock = createSurfaceStockMap({ width: 400, height: 400, minX: -15, minY: -15, cellSize: 0.2, initialStockZ: thickness })
      applyToolpathToSurfaceStockMap(stock, normalizeToolForProject(tool, project), moves, 0)
      let top = 0
      for (let y = 5; y < depth - 5; y += 0.2) {
        for (let x = width + 0.5; x < width + 5.5; x += 0.2) {
          top = Math.max(top, stock.stockZ[Math.floor((y + 15) / 0.2) * 400 + Math.floor((x + 15) / 0.2)])
        }
      }
      return top
    })
    assert.ok(tallest[1] <= tallest[0] + 0.05, `${pocketPattern}: ${tallest[1].toFixed(2)} mm left, ${tallest[0].toFixed(2)} with the option off`)
  }
})

test('a region inside the island of another region keeps its area (#1555)', () => {
  const square = (from: number, to: number) => [
    { x: from, y: from }, { x: to, y: from }, { x: to, y: to }, { x: from, y: to },
  ]
  const ground = { outer: square(0, 40), islands: [square(5, 35)], targetFeatureIds: [], islandFeatureIds: [] }
  const ledge = { outer: square(10, 30), islands: [square(15, 25)], targetFeatureIds: [], islandFeatureIds: [] }
  assert.equal(calculateClipperArea(regionAreas([ground, ledge])), 40 ** 2 - 30 ** 2 + 20 ** 2 - 10 ** 2)
})

/**
 * A tray: the ledge is its floor, and the ground around the model has the whole tray as an island.
 * The floor rises by `tilt` from x = 10 to x = 70; a flat one gets a level of its own.
 */
function trayStl(floorZ: number, tilt = 0): string {
  const lines: string[] = []
  addBoxTris(lines, 10, 10, 0, 70, 70, floorZ)
  if (tilt > 0) {
    const [a, b, c, d]: Vertex[] = [
      [10, 10, floorZ], [70, 10, floorZ + tilt], [70, 70, floorZ + tilt], [10, 70, floorZ],
    ]
    pushTri(lines, a, b, c)
    pushTri(lines, a, c, d)
  }
  addBoxTris(lines, 10, 10, floorZ, 70, 13.3, 12)
  addBoxTris(lines, 10, 66.7, floorZ, 70, 70, 12)
  addBoxTris(lines, 10, 13.3, floorZ, 13.3, 66.7, 12)
  addBoxTris(lines, 66.7, 13.3, floorZ, 70, 66.7, 12)
  addBoxTris(lines, 28.3, 28.3, floorZ, 51.7, 51.7, 12)
  return `data:model/stl;base64,${Buffer.from(['solid ledge', ...lines, 'endsolid ledge'].join('\n'), 'utf8').toString('base64')}`
}

test('a flat ledge on a model is cleared to its edges (#1555)', async () => {
  const stl = trayStl(6)
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(stl, 80, 80, 12, [tool])
  for (const pocketPattern of ['offset', 'parallel'] as const) {
    const run = (followModelSurface: boolean) => {
      const op = makeRoughOp(project, modelId, tool.id, {
        pocketPattern, stepdown: 3, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0, followModelSurface,
      })
      const withOp = { ...project, operations: [op] }
      const result = computeOperationToolpath(withOp, op)!.result
      const stock = createSurfaceStockMap({ width: 400, height: 400, minX: 0, minY: 0, cellSize: 0.2, initialStockZ: 12 })
      applyToolpathToSurfaceStockMap(stock, normalizeToolForProject(tool, project), result.moves, 0)
      return { op, withOp, result, stockZ: stock.stockZ }
    }
    const off = run(false)
    const on = run(true)
    let ridges = 0
    for (let row = 50; row < 350; row += 1) {
      for (let col = 50; col < 350; col += 1) {
        if (on.stockZ[row * 400 + col] - off.stockZ[row * 400 + col] >= 0.3) ridges += 1
      }
    }
    assert.equal(ridges, 0, `${pocketPattern}: ${(ridges * 0.04).toFixed(1)} mm² of ridges`)
    const report = await verifyAgainstModel({
      project: on.withOp, setup: project.setups[0], items: [toReplayItem(on.withOp, on.op, on.result)], detailCells: 180,
    })
    assert.equal(report.summary?.gougeCells, 0, `${pocketPattern}: gouges`)
  }
})

test('a ledge with its floor between two levels has no shelf along its walls (#1555)', async () => {
  const floorZ = 4.7
  const tilt = 0.2
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(trayStl(floorZ, tilt), 80, 80, 12, [tool])
  for (const pocketPattern of ['offset', 'parallel'] as const) {
    const op = makeRoughOp(project, modelId, tool.id, {
      pocketPattern, stepdown: 3, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0, followModelSurface: true,
    })
    const withOp = { ...project, operations: [op] }
    const result = computeOperationToolpath(withOp, op)!.result
    const stock = createSurfaceStockMap({ width: 400, height: 400, minX: 0, minY: 0, cellSize: 0.2, initialStockZ: 12 })
    applyToolpathToSurfaceStockMap(stock, normalizeToolForProject(tool, project), result.moves, 0)
    let shelf = 0
    // The straight part of the four walls, clear of the corners the cutter cannot reach.
    for (let along = 100; along < 300; along += 1) {
      for (let off = 68; off < 80; off += 1) {
        for (const cell of [along * 400 + off, along * 400 + 399 - off, off * 400 + along, (399 - off) * 400 + along]) {
          if (stock.stockZ[cell] - (floorZ + tilt) >= 0.3) shelf += 1
        }
      }
    }
    assert.equal(shelf, 0, `${pocketPattern}: ${(shelf * 0.04).toFixed(1)} mm² of shelf`)
    const report = await verifyAgainstModel({
      project: withOp, setup: project.setups[0], items: [toReplayItem(withOp, op, result)], detailCells: 180,
    })
    assert.equal(report.summary?.gougeCells, 0, `${pocketPattern}: gouges`)
  }
})

test('vertical and steep descending moves are limited to plungeFeed', () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 10 }
  const { project, modelId } = buildProject(steepRidgeStl(), 48, 48, 16, [tool])
  for (const [pocketPattern, slotPercent] of [['parallel', 100], ['offset', 50]] as const) {
    const op = makeRoughOp(project, modelId, tool.id, {
      pocketPattern,
      stepdown: 3.0,
      stepover: 0.4,
      stockToLeaveAxial: 0.3,
      stockToLeaveRadial: 0.3,
      feed: 1200,
      plungeFeed: 240,
      pocketSlotFeedPercent: slotPercent,
      followModelSurface: true,
    })
    const res = computeOperationToolpath({ ...project, operations: [op] }, op)
    assert.ok(res && res.result.moves.length > 0)

    let verticalPlunges = 0
    for (const move of res.result.moves) {
      if (move.kind === 'rapid') continue
      const dz = move.to.z - move.from.z
      if (!(dz < -1e-9)) continue
      const xyLen = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
      if (xyLen <= 1e-9) {
        assert.equal(move.kind, 'plunge', `${pocketPattern}: vertical drop must be plunge, got ${move.kind}`)
        verticalPlunges += 1
      }
      const len3d = Math.hypot(xyLen, dz)
      const feed = effectiveFeed(move.kind, move.feedScale, op.feed, op.plungeFeed)
      const verticalRate = feed * (Math.abs(dz) / len3d)
      assert.ok(
        verticalRate <= op.plungeFeed + 1e-4,
        `${pocketPattern}: descending move vertical rate ${verticalRate.toFixed(2)} exceeds plungeFeed ${op.plungeFeed}`,
      )
    }
    assert.ok(verticalPlunges > 0, `${pocketPattern}: expected at least one vertical plunge drop`)
  }
})

test('full-footprint stock cap never exceeds stepdown on steep slopes with wide flat cutter', () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 12.7 }
  const { project, modelId } = buildProject(steepRidgeStl(), 48, 48, 16, [tool])
  const stepdown = 3.0
  const op = makeRoughOp(project, modelId, tool.id, {
    pocketPattern: 'parallel', stepdown, stepover: 0.4, followModelSurface: true,
  })
  const res = computeOperationToolpath({ ...project, operations: [op] }, op)
  assert.ok(res)
  assert.ok(res.result.moves.length > 0)

  // Replay each move sequentially against a fine stock map and confirm axial bite never exceeds stepdown + small tol.
  // Use a 0.01 mm radial rim inset on the probe so a 3-micron chord sagitta grazing an already-cleared outer corner
  // does not read as a full-depth vertical face cut.
  const norm = normalizeToolForProject(tool, project)
  const checkTool = { ...norm, radius: norm.radius - 0.01, diameter: norm.diameter - 0.02 }
  const stock = createSurfaceStockMap({
    width: 144, height: 144, minX: 0, minY: 0, cellSize: 0.5, initialStockZ: project.stock.thickness,
  })
  let maxBite = 0
  for (const move of res.result.moves) {
    if (move.kind === 'cut') {
      const grid = { data: stock.stockZ, width: stock.width, height: stock.height, originX: stock.minX, originY: stock.minY, cellSize: stock.cellSize }
      for (const t of [0, 0.5, 1]) {
        const x = move.from.x + (move.to.x - move.from.x) * t
        const y = move.from.y + (move.to.y - move.from.y) * t
        const z = move.from.z + (move.to.z - move.from.z) * t
        const highestStock = safeToolTipZAt(x, y, grid, checkTool)
        if (Number.isFinite(highestStock)) {
          maxBite = Math.max(maxBite, highestStock - z)
        }
      }
    }
    applyToolpathToSurfaceStockMap(stock, norm, [move], 0)
  }
  assert.ok(maxBite <= stepdown + 0.35, `expected full-footprint axial bite <= ${(stepdown + 0.35).toFixed(2)}, got ${maxBite.toFixed(3)}`)
})

test('positive radial/axial leave produces zero Verify gouges with wide cutter on steep ridge', async () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 10 }
  const { project, modelId } = buildProject(steepRidgeStl(), 48, 48, 16, [tool])
  for (const pocketPattern of ['parallel', 'offset'] as const) {
    const op = makeRoughOp(project, modelId, tool.id, {
      pocketPattern, stepdown: 3.0, stepover: 0.4, stockToLeaveAxial: 0.4, stockToLeaveRadial: 0.4, followModelSurface: true,
    })
    const fullProject = { ...project, operations: [op] }
    const res = computeOperationToolpath(fullProject, op)
    assert.ok(res)
    const report = await verifyAgainstModel({
      project: fullProject,
      setup: fullProject.setups[0],
      items: [toReplayItem(fullProject, op, res.result)],
      detailCells: 180,
    })
    assert.equal(report.status, 'verified')
    assert.equal(report.summary.gougeCells, 0, `${pocketPattern}: expected 0 gougeCells, got ${report.summary.gougeCells}`)
  }
})

test('a flat end mill with no stock to leave does not cut into a plain slope (#1560)', async () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6 }
  // About 27 degrees: far from the steep steps the exact check used to need.
  const slope = encodeGridHeightfieldStl('slope', [0, 6, 34, 40], [0, 40], (ix) => [2, 2, 16, 16][ix])
  const { project, modelId } = buildProject(slope, 40, 40, 16, [tool])
  for (const pocketPattern of ['parallel', 'offset'] as const) {
    const op = makeRoughOp(project, modelId, tool.id, {
      pocketPattern, stepdown: 3, stockToLeaveAxial: 0, stockToLeaveRadial: 0, followModelSurface: true,
    })
    const res = computeOperationToolpath({ ...project, operations: [op] }, op)
    assert.ok(res)
    const surfaceZ = (x: number): number => 2 + Math.max(0, Math.min(28, x - 6)) / 2
    let deepest = 0
    for (const move of res.result.moves) {
      if (move.kind === 'rapid') continue
      const steps = Math.max(1, Math.ceil(Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y) / 0.1))
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps
        const x = move.from.x + (move.to.x - move.from.x) * t
        const y = move.from.y + (move.to.y - move.from.y) * t
        // Beside the block the cutter is meant to go down to the floor.
        if (y < 0 || y > 40 || x < -2.9 || x > 42.9) continue
        deepest = Math.max(deepest, surfaceZ(Math.min(40, x + 3)) - (move.from.z + (move.to.z - move.from.z) * t))
      }
    }
    assert.ok(deepest < 0.05, `${pocketPattern}: ${deepest.toFixed(3)} mm into the slope`)
  }
})

test('holding tabs, booklet row, and cache invalidation work with followModelSurface', () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(domeReliefStl(), 48, 48, 16, [tool])
  project.tabs = [
    { id: 'tab-rect', name: 'Rect Tab', x: 12, y: 0, w: 6, h: 6, z_bottom: 0, z_top: 10, visible: true, shape: 'rect' },
    { id: 'tab-smooth', name: 'Smooth Tab', x: 30, y: 0, w: 6, h: 6, z_bottom: 0, z_top: 10, visible: true, shape: 'smooth' },
  ]
  const op = makeRoughOp(project, modelId, tool.id, { pocketPattern: 'parallel', stepdown: 4, followModelSurface: true })
  const res = computeOperationToolpath({ ...project, operations: [op] }, op)
  assert.ok(res && res.result.moves.length > 0)
  for (const tab of project.tabs) {
    const inside = res.result.moves.filter(
      (m) => m.kind === 'cut'
        && ((m.from.x + m.to.x) / 2) > tab.x && ((m.from.x + m.to.x) / 2) < tab.x + tab.w
        && ((m.from.y + m.to.y) / 2) > tab.y && ((m.from.y + m.to.y) / 2) < tab.y + tab.h,
    )
    for (const m of inside) {
      assert.ok(Math.min(m.from.z, m.to.z) >= tab.z_top - 0.15, `${tab.name} must keep tool >= tab top`)
    }
  }

  const booklet = buildOperationBookletReport({
    project: { ...project, operations: [op] },
    operation: op,
    tool: normalizeToolForProject(tool, project),
    toolpath: res.result,
    generatedAt: new Date('2026-12-22T12:00:00Z'),
  })
  assert.ok(
    booklet.settingRows.some((r) => r.label === translate('cam.operation.followModelSurface')),
    'booklet includes Follow the model surface when enabled',
  )
  assert.equal(operationComputationEquals(op, { ...op, followModelSurface: false }), false)
})

function makeModelFeature(id: string, name: string, stlDataUrl: string, x: number, y: number, w: number, h: number, thickness: number): SketchFeature {
  return {
    id,
    name,
    kind: 'stl',
    folderId: null,
    operation: 'model',
    z_top: thickness,
    z_bottom: 0,
    visible: true,
    locked: false,
    sketch: {
      profile: rectProfile(x, y, w, h),
      origin: { x, y },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    stl: {
      format: 'stl',
      fileData: stlDataUrl,
      scale: 1,
      axisSwap: 'none',
      silhouettePaths: [[
        { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h },
      ]],
    },
  }
}

test('collapsed flat-floor layers inside pocket and include region still follow surface with ramp/helix entry', async () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project: baseProj, modelId } = buildProject(domeReliefStl(48, 20), 48, 48, 16, [tool])

  // Tight pocket matching the dome footprint so flat insetRegions collapse at lower layers.
  const pocket: SketchFeature = {
    id: 'pocket-1',
    name: 'Pocket',
    kind: 'rect',
    folderId: null,
    operation: 'subtract',
    z_top: 16,
    z_bottom: 2,
    visible: true,
    locked: false,
    sketch: {
      profile: rectProfile(4, 4, 40, 40),
      origin: { x: 4, y: 4 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
  }
  const pocketProject = projectWithFeatures(baseProj, [...baseProj.features, pocket])
  for (const [pocketPattern, entryStrategy] of [['parallel', 'ramp'], ['offset', 'helix']] as const) {
    const op = makeRoughOp(pocketProject, modelId, tool.id, {
      pocketPattern, stepdown: 3.5, stepover: 0.35, entryStrategy, followModelSurface: true,
    })
    const fullProject = { ...pocketProject, operations: [op] }
    const res = computeOperationToolpath(fullProject, op)
    assert.ok(res && res.result.moves.length > 0, `${pocketPattern}/${entryStrategy}: emits moves inside tight pocket`)
    assert.ok(
      !res.result.warnings.some((w) => w.code === 'surface3dFloorCollapsed'),
      `${pocketPattern}/${entryStrategy}: must not emit surface3dFloorCollapsed when envelope stays active`,
    )
    const sloped = res.result.moves.filter(
      (m) => m.kind === 'cut' && Math.abs(m.to.z - m.from.z) > 0.05 && Math.hypot(m.to.x - m.from.x, m.to.y - m.from.y) > 0.05,
    )
    assert.ok(sloped.length > 0, `${pocketPattern}/${entryStrategy}: follows curved dome inside pocket`)
    const leadIns = res.result.moves.filter((m) => m.kind === 'lead_in')
    assert.ok(leadIns.length > 0, `${pocketPattern}/${entryStrategy}: emits ${entryStrategy} lead_in moves`)
    const report = await verifyAgainstModel({
      project: fullProject,
      setup: fullProject.setups[0],
      items: [toReplayItem(fullProject, op, res.result)],
      detailCells: 160,
    })
    assert.equal(report.status, 'verified')
    assert.equal(report.summary.gougeCells, 0, `${pocketPattern}/${entryStrategy}: zero Verify gouges`)
  }

  // Include region covering just the dome peak (no flat floor anywhere inside the region).
  const region: SketchFeature = {
    id: 'region-1',
    name: 'Peak Region',
    kind: 'rect',
    folderId: null,
    operation: 'region',
    z_top: 16,
    z_bottom: 0,
    visible: true,
    locked: false,
    sketch: {
      profile: rectProfile(14, 14, 20, 20),
      origin: { x: 14, y: 14 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
  }
  const regionProject = projectWithFeatures(baseProj, [...baseProj.features, region])
  const regionOp = makeRoughOp(regionProject, modelId, tool.id, {
    pocketPattern: 'parallel',
    stepdown: 3.5,
    stepover: 0.35,
    followModelSurface: true,
    target: { source: 'features', featureIds: [modelId, region.id] },
  })
  const regionRes = computeOperationToolpath({ ...regionProject, operations: [regionOp] }, regionOp)
  assert.ok(regionRes && regionRes.result.moves.length > 0, 'include region over dome peak emits surface-following moves')
  assert.ok(
    !regionRes.result.warnings.some((w) => w.code === 'surface3dFloorCollapsed'),
    'include region over dome peak must not warn surface3dFloorCollapsed',
  )
})

test('stepdown-cap cleanup converges with small stepdown over deep steep stock', () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 12.7 }
  const { project, modelId } = buildProject(steepRidgeStl(), 48, 48, 16, [tool])
  const stepdown = 1.5
  const op = makeRoughOp(project, modelId, tool.id, {
    pocketPattern: 'parallel', stepdown, stepover: 0.4, stockToLeaveAxial: 0.3, stockToLeaveRadial: 0.3, followModelSurface: true,
  })
  const res = computeOperationToolpath({ ...project, operations: [op] }, op)
  assert.ok(res && res.result.moves.length > 0)
  const followResidual = meanResidualOverDome(project, modelId, res.result.moves, tool)
  const flatOp = makeRoughOp(project, modelId, tool.id, {
    pocketPattern: 'parallel', stepdown, stepover: 0.4, stockToLeaveAxial: 0.3, stockToLeaveRadial: 0.3, followModelSurface: false,
  })
  const flatRes = computeOperationToolpath({ ...project, operations: [flatOp] }, flatOp)
  assert.ok(flatRes)
  const flatResidual = meanResidualOverDome(project, modelId, flatRes.result.moves, tool)
  assert.ok(
    followResidual <= flatResidual + 0.1,
    `cleanup passes must not leave extra shelves: follow=${followResidual.toFixed(3)} vs flat=${flatResidual.toFixed(3)}`,
  )
  assert.ok(
    !res.result.warnings.some((w) => w.code === 'surface3dFollowCleanupIncomplete'),
    `converged steep-ridge cleanup must not emit surface3dFollowCleanupIncomplete: ${JSON.stringify(res.result.warnings)}`,
  )

  // A smooth dome that converges cleanly must not emit surface3dFollowCleanupIncomplete.
  const domeTool: Tool = { ...defaultTool('mm', 1), id: 't-dome', type: 'flat_endmill', diameter: 6.35 }
  const { project: domeProj, modelId: domeId } = buildProject(domeReliefStl(), 48, 48, 16, [domeTool])
  const domeOp = makeRoughOp(domeProj, domeId, domeTool.id, {
    pocketPattern: 'parallel', stepdown: 3.5, stepover: 0.4, stockToLeaveAxial: 0.3, stockToLeaveRadial: 0.3, followModelSurface: true,
  })
  const domeRes = computeOperationToolpath({ ...domeProj, operations: [domeOp] }, domeOp)
  assert.ok(domeRes && domeRes.result.moves.length > 0)
  assert.ok(
    !domeRes.result.warnings.some((w) => w.code === 'surface3dFollowCleanupIncomplete'),
    'converged dome cleanup must not emit surface3dFollowCleanupIncomplete',
  )
})

function latheStl(
  name: string,
  cx: number,
  cy: number,
  profileRZ: ReadonlyArray<readonly [number, number]>,
  segs = 48,
): string {
  const lines: string[] = []
  for (let s = 0; s < segs; s += 1) {
    const a0 = (2 * Math.PI * s) / segs
    const a1 = (2 * Math.PI * (s + 1)) / segs
    const c0 = Math.cos(a0)
    const s0 = Math.sin(a0)
    const c1 = Math.cos(a1)
    const s1 = Math.sin(a1)
    pushTri(
      lines,
      [cx, cy, profileRZ[0][1]],
      [cx + profileRZ[0][0] * c1, cy + profileRZ[0][0] * s1, profileRZ[0][1]],
      [cx + profileRZ[0][0] * c0, cy + profileRZ[0][0] * s0, profileRZ[0][1]],
    )
    for (let k = 0; k < profileRZ.length - 1; k += 1) {
      const [r0, z0] = profileRZ[k]
      const [r1, z1] = profileRZ[k + 1]
      pushTri(lines, [cx + r0 * c0, cy + r0 * s0, z0], [cx + r0 * c1, cy + r0 * s1, z0], [cx + r1 * c1, cy + r1 * s1, z1])
      pushTri(lines, [cx + r0 * c0, cy + r0 * s0, z0], [cx + r1 * c1, cy + r1 * s1, z1], [cx + r1 * c0, cy + r1 * s0, z1])
    }
    const [rt, zt] = profileRZ[profileRZ.length - 1]
    if (rt > 0) {
      pushTri(lines, [cx, cy, zt], [cx + rt * c0, cy + rt * s0, zt], [cx + rt * c1, cy + rt * s1, zt])
    }
  }
  const stl = [`solid ${name}`, ...lines, `endsolid ${name}`].join('\n')
  return `data:model/stl;base64,${Buffer.from(stl, 'utf8').toString('base64')}`
}

function addBoxTris(lines: string[], x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
  const c: Vertex[] = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ]
  const faces = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
  ] as const
  for (const [i, j, k] of faces) pushTri(lines, c[i], c[j], c[k])
}

function addFrustumTris(
  lines: string[],
  cx: number,
  cy: number,
  r0: number,
  r1: number,
  z0: number,
  z1: number,
  segs = 48,
): void {
  for (let i = 0; i < segs; i += 1) {
    const a0 = (2 * Math.PI * i) / segs
    const a1 = (2 * Math.PI * (i + 1)) / segs
    const c0 = Math.cos(a0)
    const s0 = Math.sin(a0)
    const c1 = Math.cos(a1)
    const s1 = Math.sin(a1)
    pushTri(lines, [cx, cy, z1], [cx + r1 * c0, cy + r1 * s0, z1], [cx + r1 * c1, cy + r1 * s1, z1])
    pushTri(lines, [cx, cy, z0], [cx + r0 * c1, cy + r0 * s1, z0], [cx + r0 * c0, cy + r0 * s0, z0])
    pushTri(lines, [cx + r0 * c0, cy + r0 * s0, z0], [cx + r0 * c1, cy + r0 * s1, z0], [cx + r1 * c1, cy + r1 * s1, z1])
    pushTri(lines, [cx + r0 * c0, cy + r0 * s0, z0], [cx + r1 * c1, cy + r1 * s1, z1], [cx + r1 * c0, cy + r1 * s0, z1])
  }
}

function countLiftsAndShortCuts(moves: readonly ToolpathMove[], units: 'mm' | 'inch'): { lifts: number; shortCuts: number } {
  const oneMm = units === 'inch' ? 1 / 25.4 : 1
  let lifts = 0
  let shortCuts = 0
  let inCut = false
  let pieceLen = 0
  for (const m of moves) {
    if (m.kind === 'rapid') {
      if (m.to.z > m.from.z + 1e-6) lifts += 1
      if (inCut) {
        if (pieceLen < oneMm) shortCuts += 1
        inCut = false
        pieceLen = 0
      }
    } else if (m.kind === 'cut') {
      if (!inCut) {
        inCut = true
        pieceLen = 0
      }
      pieceLen += Math.hypot(m.to.x - m.from.x, m.to.y - m.from.y)
    }
  }
  if (inCut && pieceLen < oneMm) shortCuts += 1
  return { lifts, shortCuts }
}

test('warns surface3dFollowCleanupIncomplete when cleanup passes stop with capped stock still remaining', () => {
  // Crown overhang above a wide lower shoulder shields the shoulder on upper
  // levels and re-opens it on the deepest level, deterministically requiring
  // more than one cleanup pass before converging.
  const prof: ReadonlyArray<readonly [number, number]> = [
    [22, 0], [22, 2.0], [6, 3.2], [6, 13.5], [11, 14.5], [0, 15.8],
  ]
  const overhangStl = latheStl('overhang_shoulder', 24, 24, prof, 48)
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 10 }
  const { project, modelId } = buildProject(overhangStl, 48, 48, 16, [tool])
  const op = makeRoughOp(project, modelId, tool.id, {
    pocketPattern: 'offset', stepdown: 1.5, stepover: 0.5, stockToLeaveAxial: 0.2, stockToLeaveRadial: 0.2, followModelSurface: true,
  })
  const fullProject = { ...project, operations: [op] }

  const resOne = generateRoughSurfaceFollowToolpath(fullProject, op, { maxCleanupPasses: 1 })
  const warnOne = resOne.warnings.find((w) => w.code === 'surface3dFollowCleanupIncomplete')
  assert.ok(warnOne, 'expected surface3dFollowCleanupIncomplete when maxCleanupPasses=1')
  assert.equal(warnOne.params?.passes, 1)
  assert.ok(Number(warnOne.params?.remaining) > 0, `expected remaining > 0, got ${String(warnOne.params?.remaining)}`)
  assert.equal(warningSeverity('surface3dFollowCleanupIncomplete'), 'warning')
  const textOne = toolpathWarningText(warnOne)
  assert.ok(textOne.includes('1 extra passes'), `unexpected warning text: ${textOne}`)
  assert.ok(textOne.includes('mm'), `unexpected warning text: ${textOne}`)

  const resZero = generateRoughSurfaceFollowToolpath(fullProject, op, { maxCleanupPasses: 0 })
  const warnZero = resZero.warnings.find((w) => w.code === 'surface3dFollowCleanupIncomplete')
  assert.ok(warnZero, 'expected surface3dFollowCleanupIncomplete when maxCleanupPasses=0')
  assert.equal(warnZero.params?.passes, 0)
  assert.ok(Number(warnZero.params?.remaining) > 0, `expected remaining > 0, got ${String(warnZero.params?.remaining)}`)

  const resAll = generateRoughSurfaceFollowToolpath(fullProject, op)
  assert.ok(
    !resAll.warnings.some((w) => w.code === 'surface3dFollowCleanupIncomplete'),
    `unconstrained cleanup must converge without warning: ${JSON.stringify(resAll.warnings)}`,
  )
})

test('protected features and two models with default feature_first stay safe with zero Verify gouges', async () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const base = newProject('Two Models Test', 'mm')
  const domeStl = domeReliefStl(36, 14)
  const m1 = makeModelFeature('model-1', 'Dome A', domeStl, 0, 0, 36, 36, 16)
  const m2 = makeModelFeature('model-2', 'Dome B', domeStl, 48, 0, 36, 36, 16)
  // Place Dome B geometry at x=[48..84] via shifted STL vertices.
  const shiftedXs = Array.from({ length: 15 }, (_, i) => 48 + (36 * i) / 14)
  const shiftedYs = Array.from({ length: 15 }, (_, i) => (36 * i) / 14)
  const domeBStl = encodeGridHeightfieldStl('dome_b', shiftedXs, shiftedYs, (ix, iy) => {
    const dx = (shiftedXs[ix] - 66) / (18 * 0.85)
    const dy = (shiftedYs[iy] - 18) / (18 * 0.85)
    const r2 = dx * dx + dy * dy
    return r2 >= 1 ? 2 : 2 + 12 * Math.cos((Math.sqrt(r2) * Math.PI) / 2)
  })
  m2.stl!.fileData = domeBStl
  const boss: SketchFeature = {
    id: 'boss-1',
    name: 'Keepout Boss',
    kind: 'rect',
    folderId: null,
    operation: 'add',
    z_top: 16,
    z_bottom: 0,
    visible: true,
    locked: false,
    sketch: {
      profile: rectProfile(38, 12, 8, 12),
      origin: { x: 38, y: 12 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
  }
  const project = projectWithFeatures({
    ...base,
    stock: { ...base.stock, shape: 'block', profile: rectProfile(0, 0, 90, 44), thickness: 16 },
    tools: [tool],
    clamps: [{ id: 'clamp-1', name: 'Corner Clamp', type: 'step_clamp', x: 0, y: 0, w: 6, h: 6, height: 18, visible: true }],
    tabs: [{ id: 'tab-1', name: 'Tab A', x: 15, y: 0, w: 6, h: 5, z_bottom: 0, z_top: 10, visible: true, shape: 'rect' }],
    operations: [],
  }, [m1, m2, boss])

  const twoModelOp = makeRoughOp(project, m1.id, tool.id, {
    target: { source: 'features', featureIds: [m1.id, m2.id] },
    machiningOrder: 'feature_first',
    pocketPattern: 'offset',
    stepdown: 4,
    stepover: 0.4,
    stockToLeaveAxial: 0.3,
    stockToLeaveRadial: 0.3,
    followModelSurface: true,
  })
  const fullProject = { ...project, operations: [twoModelOp] }
  const res = computeOperationToolpath(fullProject, twoModelOp)
  assert.ok(res && res.result.moves.length > 0)
  assert.ok(
    res.result.warnings.some((w) => w.code === 'clampBlockedCut'),
    'visible clamp emits clampBlockedCut',
  )
  assert.equal(res.result.collidingMoveIndices?.length ?? 0, 0, 'no move collides with visible clamp')
  for (const m of res.result.moves) {
    if (m.kind !== 'cut') continue
    const mx = (m.from.x + m.to.x) / 2
    const my = (m.from.y + m.to.y) / 2
    if (mx > 15 && mx < 21 && my > 0 && my < 5) {
      assert.ok(Math.min(m.from.z, m.to.z) >= 10 - 0.15, 'holding tab keeps tool >= tab top')
    }
    assert.ok(
      !(mx > 39 && mx < 45 && my > 13 && my < 23 && Math.min(m.from.z, m.to.z) < 15.8),
      'non-target add boss stays protected',
    )
  }
  const report = await verifyAgainstModel({
    project: fullProject,
    setup: fullProject.setups[0],
    items: [toReplayItem(fullProject, twoModelOp, res.result)],
    detailCells: 180,
  })
  assert.equal(report.status, 'verified')
  assert.equal(report.summary.gougeCells, 0, `two-model feature_first: expected 0 gougeCells, got ${report.summary.gougeCells}`)
})

test('existing 3D Finish and Finish Cleanup toolpaths stay byte-identical to main (0c737ada)', () => {
  const raw = readFileSync(new URL('../test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')
  // Full retract, so the links between cuts can improve without moving these (#1528).
  const saved = normalizeProject(JSON.parse(raw))
  const base: Project = { ...saved, meta: { ...saved.meta, movesBetweenCuts: 'full_retract' } }
  // Quantize to 1e-6 before hashing to avoid cross-platform libm ULP drift between darwin and linux;
  // full raw IEEE-754 digests were also verified bit-exact against 0c737ada on darwin.
  const round = (n: number): number => Number(n.toFixed(6))
  const digest = (p: Project, op: Operation): string => {
    const res = computeOperationToolpath(p, op)
    assert.ok(res, `expected toolpath for ${op.id}`)
    const norm = res.result.moves.map((m) => [
      m.kind, round(m.from.x), round(m.from.y), round(m.from.z),
      round(m.to.x), round(m.to.y), round(m.to.z),
      m.feedScale === undefined ? null : round(m.feedScale),
    ])
    return createHash('sha256').update(JSON.stringify(norm)).digest('hex')
  }
  const opPar = base.operations.find((o) => o.id === 'op6792424')!
  const opWl = base.operations.find((o) => o.id === 'op6792425')!
  const ballTool: Tool = { ...base.tools[0], id: 't-ball', type: 'ball_endmill' }
  const opCs: Operation = { ...opPar, id: 'op-cs', toolRef: 't-ball', pocketPattern: 'constant_scallop', finishScallopHeight: 0.005 }
  const opRough = base.operations.find((o) => o.id === 'op6792423')!
  const opClean: Operation = { ...opRough, id: 'op-cleanup', kind: 'finish_surface_cleanup', pocketPattern: 'offset' }
  assert.equal(digest({ ...base, operations: [opPar] }, opPar), '8ad6642e362344608dd85d267b9e84201bc2fd0da626429b15f3451a3fcb10da', 'finish_surface parallel')
  assert.equal(digest({ ...base, operations: [opWl] }, opWl), '0ff9c26654a1cd897b86fe3f4b955a360fdf2d03881889d18f16d6d3a7f8a7af', 'finish_surface waterline')
  assert.equal(digest({ ...base, tools: [...base.tools, ballTool], operations: [opCs] }, opCs), 'fb1d638a17605e9a52c90d328bbeceff02143097183124475873029f76b24791', 'finish_surface constant_scallop')
  assert.equal(digest({ ...base, operations: [opClean] }, opClean), '5d789b7d8419de3065d083e17621012f0a2d492e1d70e021479e57f9b9cfc8a9', 'finish_surface_cleanup offset')
})

test('followModelSurface clears open stock around undercut models without cutting under the overhang', () => {
  const cx = 25
  const cy = 25
  const prof: ReadonlyArray<readonly [number, number]> = [
    [16, 0], [20, 1.4], [19.2, 3.0], [16, 7.0], [11, 11.5], [5, 14.5], [0, 16],
  ]
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(latheStl('curved_overhang', cx, cy, prof, 64), 50, 50, 16, [tool])
  const feat = resolvedProjectFeatures(project).find((f) => f.id === modelId)!
  const geom = loadSTLTransformedGeometry(feat, project)!
  assert.equal(modelMayHaveUndercut(geom, 0), true, 'fixture must trigger undercut detection')

  const norm = normalizeToolForProject(tool, project)
  for (const pocketPattern of ['offset', 'parallel'] as const) {
    const offOp = makeRoughOp(project, modelId, tool.id, {
      pocketPattern, stepdown: 3.0, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0, followModelSurface: false,
    })
    const onOp: Operation = { ...offOp, followModelSurface: true }
    const offRes = computeOperationToolpath({ ...project, operations: [offOp] }, offOp)
    const onRes = computeOperationToolpath({ ...project, operations: [onOp] }, onOp)
    assert.ok(offRes && onRes)
    assert.ok(
      !onRes.result.warnings.some((w) => w.code === 'surface3dFollowCleanupIncomplete'),
      `${pocketPattern}: unexpected cleanup warning: ${JSON.stringify(onRes.result.warnings)}`,
    )

    const prep = prepareSurfaceDomainAndSupport(project, onOp, {
      radialLeave: 0, transformSupportTool: inflateToolForRadialLeave, buildDomainAndSupport: true, boundsPadding: 10,
    })
    assert.ok(prep.ok && prep.data.heightMap)
    const hm = prep.data.heightMap
    const offS = buildSurfaceInProcessStockMap({ heightMap: hm, initialStockZ: 16, passes: [{ tool: norm, moves: offRes.result.moves }], stockFloorZ: 0 })
    const onS = buildSurfaceInProcessStockMap({ heightMap: hm, initialStockZ: 16, passes: [{ tool: norm, moves: onRes.result.moves }], stockFloorZ: 0 })
    let extraVolCm3 = 0
    let maxNbExtra = 0
    const cellArea = hm.cellSize * hm.cellSize
    for (let r = 0; r < hm.height; r += 1) {
      for (let c = 0; c < hm.width; c += 1) {
        const i = r * hm.width + c
        const diff = onS.stockZ[i] - offS.stockZ[i]
        if (diff > 1e-4) extraVolCm3 += (diff * cellArea) / 1000
        let minNb = onS.stockZ[i]
        for (let dr = -1; dr <= 1; dr += 1) {
          const rr = r + dr
          if (rr < 0 || rr >= hm.height) continue
          for (let dc = -1; dc <= 1; dc += 1) {
            const cc = c + dc
            if (cc < 0 || cc >= hm.width) continue
            const zNb = onS.stockZ[rr * hm.width + cc]
            if (zNb < minNb) minNb = zNb
          }
        }
        if (minNb - offS.stockZ[i] > maxNbExtra) maxNbExtra = minNb - offS.stockZ[i]
      }
    }
    assert.ok(extraVolCm3 < 0.05, `${pocketPattern}: extra leftover volume ${extraVolCm3.toFixed(3)} cm3 exceeds 0.05 cm3`)
    assert.ok(maxNbExtra <= 0.35, `${pocketPattern}: max 3x3 extra leftover ${maxNbExtra.toFixed(3)} mm exceeds 0.35 mm`)

    // 3D undercut clearance: cutter cylinder must never drop below the Z=1.4 mm lip while overlapping r < 20 mm.
    for (const move of onRes.result.moves) {
      if (move.kind !== 'cut' && move.kind !== 'plunge' && move.kind !== 'lead_in') continue
      const segLen = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y, move.to.z - move.from.z)
      const steps = Math.max(1, Math.ceil(segLen / 0.5))
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps
        const x = move.from.x + (move.to.x - move.from.x) * t
        const y = move.from.y + (move.to.y - move.from.y) * t
        const z = move.from.z + (move.to.z - move.from.z) * t
        if (z < 1.35) {
          const r = Math.hypot(x - cx, y - cy)
          assert.ok(
            r - norm.radius >= 20 - 0.08,
            `${pocketPattern}: cutter dropped under overhang at (${x.toFixed(2)}, ${y.toFixed(2)}, z=${z.toFixed(2)}, r-R=${(r - norm.radius).toFixed(2)})`,
          )
        }
      }
    }
  }
})

test('followModelSurface leaves no uncut collar around raised features on a flat block', async () => {
  const lines: string[] = []
  addBoxTris(lines, 0, 0, 0, 60, 60, 8)
  addFrustumTris(lines, 20, 30, 8, 8, 8, 14, 48)
  addFrustumTris(lines, 43, 30, 8, 7.2, 8, 14, 48)
  const stl = `data:model/stl;base64,${Buffer.from(['solid block_boss', ...lines, 'endsolid block_boss'].join('\n'), 'utf8').toString('base64')}`
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(stl, 60, 60, 14, [tool])
  const norm = normalizeToolForProject(tool, project)

  for (const pocketPattern of ['offset', 'parallel'] as const) {
    for (const leave of [0, 0.4] as const) {
      const offOp = makeRoughOp(project, modelId, tool.id, {
        pocketPattern, stepdown: 2.5, stepover: 0.4, stockToLeaveAxial: leave, stockToLeaveRadial: leave, followModelSurface: false,
      })
      const onOp: Operation = { ...offOp, followModelSurface: true }
      const offRes = computeOperationToolpath({ ...project, operations: [offOp] }, offOp)
      const onRes = computeOperationToolpath({ ...project, operations: [onOp] }, onOp)
      assert.ok(offRes && onRes)
      const prep = prepareSurfaceDomainAndSupport(project, onOp, {
        radialLeave: leave, transformSupportTool: inflateToolForRadialLeave, buildDomainAndSupport: true, boundsPadding: 10,
      })
      assert.ok(prep.ok && prep.data.heightMap)
      const hm = prep.data.heightMap
      const offS = buildSurfaceInProcessStockMap({ heightMap: hm, initialStockZ: 14, passes: [{ tool: norm, moves: offRes.result.moves }], stockFloorZ: 0 })
      const onS = buildSurfaceInProcessStockMap({ heightMap: hm, initialStockZ: 14, passes: [{ tool: norm, moves: onRes.result.moves }], stockFloorZ: 0 })
      let maxNbExtra = 0
      for (let r = 0; r < hm.height; r += 1) {
        for (let c = 0; c < hm.width; c += 1) {
          const i = r * hm.width + c
          if (!Number.isFinite(hm.data[i])) continue
          let minNb = onS.stockZ[i]
          for (let dr = -1; dr <= 1; dr += 1) {
            const rr = r + dr
            if (rr < 0 || rr >= hm.height) continue
            for (let dc = -1; dc <= 1; dc += 1) {
              const cc = c + dc
              if (cc < 0 || cc >= hm.width) continue
              const zNb = onS.stockZ[rr * hm.width + cc]
              if (zNb < minNb) minNb = zNb
            }
          }
          if (minNb - offS.stockZ[i] > maxNbExtra) maxNbExtra = minNb - offS.stockZ[i]
        }
      }
      assert.ok(
        maxNbExtra <= 0.35,
        `${pocketPattern} leave=${leave}: max 3x3 extra collar on flat block ${maxNbExtra.toFixed(3)} mm exceeds 0.35 mm`,
      )
      if (leave > 0) {
        const fullProject = { ...project, operations: [onOp] }
        const report = await verifyAgainstModel({
          project: fullProject,
          setup: fullProject.setups[0],
          items: [toReplayItem(fullProject, onOp, onRes.result)],
          detailCells: 180,
        })
        assert.equal(report.status, 'verified')
        assert.equal(report.summary.gougeCells, 0, `${pocketPattern} leave=${leave}: expected 0 gougeCells`)
      }
    }
  }

  // Also guard the committed inch block fixture across all finite model cells.
  const raw = readFileSync(new URL('../test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')
  const blockProj = normalizeProject(JSON.parse(raw))
  const blockOp = blockProj.operations.find((o) => o.kind === 'rough_surface')!
  const blockTool = normalizeToolForProject(findOperationTool(blockProj, blockOp)!, blockProj)
  const blockPrep = prepareSurfaceDomainAndSupport(blockProj, blockOp, {
    radialLeave: Math.max(0, blockOp.stockToLeaveRadial),
    transformSupportTool: inflateToolForRadialLeave,
    buildDomainAndSupport: true,
    boundsPadding: 2 * blockTool.radius + Math.max(0, blockOp.stockToLeaveRadial) + 0.05,
  })
  assert.ok(blockPrep.ok && blockPrep.data.heightMap)
  const bhm = blockPrep.data.heightMap
  const bStockTop = Math.min(blockPrep.data.cutCeiling, Math.max(blockPrep.data.modelTopZ, blockProj.stock.thickness))
  for (const pocketPattern of ['offset', 'parallel'] as const) {
    const offOp: Operation = { ...blockOp, pocketPattern, followModelSurface: false }
    const onOp: Operation = { ...blockOp, pocketPattern, followModelSurface: true }
    const offRes = computeOperationToolpath({ ...blockProj, operations: [offOp] }, offOp)!
    const onRes = computeOperationToolpath({ ...blockProj, operations: [onOp] }, onOp)!
    const offS = buildSurfaceInProcessStockMap({ heightMap: bhm, initialStockZ: bStockTop, passes: [{ tool: blockTool, moves: offRes.result.moves }], stockFloorZ: blockPrep.data.stockFloor })
    const onS = buildSurfaceInProcessStockMap({ heightMap: bhm, initialStockZ: bStockTop, passes: [{ tool: blockTool, moves: onRes.result.moves }], stockFloorZ: blockPrep.data.stockFloor })
    let maxNbExtra = 0
    for (let r = 0; r < bhm.height; r += 1) {
      for (let c = 0; c < bhm.width; c += 1) {
        const i = r * bhm.width + c
        if (!Number.isFinite(bhm.data[i])) continue
        let minNb = onS.stockZ[i]
        for (let dr = -1; dr <= 1; dr += 1) {
          const rr = r + dr
          if (rr < 0 || rr >= bhm.height) continue
          for (let dc = -1; dc <= 1; dc += 1) {
            const cc = c + dc
            if (cc < 0 || cc >= bhm.width) continue
            const zNb = onS.stockZ[rr * bhm.width + cc]
            if (zNb < minNb) minNb = zNb
          }
        }
        if (minNb - offS.stockZ[i] > maxNbExtra) maxNbExtra = minNb - offS.stockZ[i]
      }
    }
    assert.ok(
      maxNbExtra <= 0.015,
      `3d-imported-block-test3 ${pocketPattern}: max 3x3 extra on model ${maxNbExtra.toFixed(4)} in exceeds 0.015 in`,
    )
  }
})

test('followModelSurface keeps Offset and Parallel lift counts bounded without micro-cut storms on cones', () => {
  const raw = readFileSync(new URL('../test-fixtures/issue-401-cone-finish.camj', import.meta.url), 'utf8')
  const coneProj = normalizeProject(JSON.parse(raw))
  const baseOp: Operation = {
    ...coneProj.operations[0],
    kind: 'rough_surface',
    stepdown: 0.1,
    stepover: 0.4,
    stockToLeaveAxial: 0,
    stockToLeaveRadial: 0,
  }
  const coneTool = normalizeToolForProject(findOperationTool(coneProj, baseOp)!, coneProj)
  const conePrep = prepareSurfaceDomainAndSupport(coneProj, baseOp, {
    radialLeave: 0, transformSupportTool: inflateToolForRadialLeave, buildDomainAndSupport: true, boundsPadding: 2 * coneTool.radius + 0.05,
  })
  assert.ok(conePrep.ok && conePrep.data.heightMap)
  const chm = conePrep.data.heightMap
  const cStockTop = Math.min(conePrep.data.cutCeiling, Math.max(conePrep.data.modelTopZ, coneProj.stock.thickness))
  const inchToCm3 = (25.4 * 25.4 * 25.4) / 1000

  for (const [pocketPattern, maxLifts] of [['offset', 250], ['parallel', 750]] as const) {
    const offOp: Operation = { ...baseOp, pocketPattern, followModelSurface: false }
    const onOp: Operation = { ...baseOp, pocketPattern, followModelSurface: true }
    const offRes = computeOperationToolpath({ ...coneProj, operations: [offOp] }, offOp)!
    const onRes = computeOperationToolpath({ ...coneProj, operations: [onOp] }, onOp)!
    const { lifts, shortCuts } = countLiftsAndShortCuts(onRes.result.moves, coneProj.meta.units)
    assert.ok(lifts <= maxLifts, `issue-401-cone-finish ${pocketPattern}: lifts ${lifts} exceeds ${maxLifts}`)
    assert.ok(shortCuts <= 15, `issue-401-cone-finish ${pocketPattern}: <1mm cuts ${shortCuts} exceeds 15`)

    const offS = buildSurfaceInProcessStockMap({ heightMap: chm, initialStockZ: cStockTop, passes: [{ tool: coneTool, moves: offRes.result.moves }], stockFloorZ: conePrep.data.stockFloor })
    const onS = buildSurfaceInProcessStockMap({ heightMap: chm, initialStockZ: cStockTop, passes: [{ tool: coneTool, moves: onRes.result.moves }], stockFloorZ: conePrep.data.stockFloor })
    let extraVolCm3 = 0
    const cellArea = chm.cellSize * chm.cellSize
    for (let i = 0; i < chm.data.length; i += 1) {
      const d = onS.stockZ[i] - offS.stockZ[i]
      if (d > 1e-4) extraVolCm3 += d * cellArea * inchToCm3
    }
    assert.ok(extraVolCm3 < 0.05, `issue-401-cone-finish ${pocketPattern}: extraVol ${extraVolCm3.toFixed(3)} cm3 exceeds 0.05 cm3`)
  }

  // Procedural 48x48x16 mm cone with Offset: bounded lifts, minimal <1mm cuts, bite <= stepdown.
  const xs = Array.from({ length: 25 }, (_, i) => i * 2)
  const ys = Array.from({ length: 25 }, (_, i) => i * 2)
  const procConeStl = encodeGridHeightfieldStl('proc_cone', xs, ys, (ix, iy) => (
    Math.max(2, Math.min(15.5, 15.5 - Math.hypot(xs[ix] - 24, ys[iy] - 24) * 0.65))
  ))
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6.35 }
  const { project, modelId } = buildProject(procConeStl, 48, 48, 16, [tool])
  const stepdown = 2.5
  const op = makeRoughOp(project, modelId, tool.id, {
    pocketPattern: 'offset', stepdown, stepover: 0.4, stockToLeaveAxial: 0.2, stockToLeaveRadial: 0.2, followModelSurface: true,
  })
  const res = computeOperationToolpath({ ...project, operations: [op] }, op)!
  const stats = countLiftsAndShortCuts(res.result.moves, 'mm')
  assert.ok(stats.lifts <= 120, `procedural cone offset: lifts ${stats.lifts} exceeds 120`)
  assert.ok(stats.shortCuts <= 10, `procedural cone offset: <1mm cuts ${stats.shortCuts} exceeds 10`)

  const norm = normalizeToolForProject(tool, project)
  const checkTool = { ...norm, radius: norm.radius - 0.02, diameter: norm.diameter - 0.04 }
  const stock = createSurfaceStockMap({ width: 144, height: 144, minX: -12, minY: -12, cellSize: 0.5, initialStockZ: 16 })
  let maxBite = 0
  for (const move of res.result.moves) {
    if (move.kind === 'cut') {
      const grid = { data: stock.stockZ, width: stock.width, height: stock.height, originX: stock.minX, originY: stock.minY, cellSize: stock.cellSize }
      for (const t of [0, 0.5, 1]) {
        const x = move.from.x + (move.to.x - move.from.x) * t
        const y = move.from.y + (move.to.y - move.from.y) * t
        const z = move.from.z + (move.to.z - move.from.z) * t
        const highest = safeToolTipZAt(x, y, grid, checkTool)
        if (Number.isFinite(highest)) maxBite = Math.max(maxBite, highest - z)
      }
    }
    applyToolpathToSurfaceStockMap(stock, norm, [move], 0)
  }
  assert.ok(maxBite <= stepdown + 0.35, `procedural cone offset: max bite ${maxBite.toFixed(3)} mm exceeds ${(stepdown + 0.35).toFixed(2)} mm`)
})

// Three top heights and an angled end with a sloping underside, like a guitar
// neck blank. Only the angled tip was cut before #1551, without a warning.
test('followModelSurface roughs the whole length of shaped stock (#1551)', async () => {
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 6 }
  const length = 85
  const width = 24
  const xs = Array.from({ length: 35 }, (_, i) => i * 2.5)
  const ys = Array.from({ length: 13 }, (_, i) => i * 2)
  const stl = encodeGridHeightfieldStl('neck', xs, ys, (ix, iy) =>
    4 + Math.max(0, (xs[ix] - 55) / 3) + (Math.abs(ys[iy] - 12) < 5 ? 1.5 : 0))
  const { project: flat, modelId } = buildProject(stl, length, width, 15.5, [tool])
  const side = [[0, 6], [25, 6], [25, 12], [55, 12], [85, 0], [85, 8], [60, 20], [0, 20]].map(([x, y]) => ({ x, y }))
  const shape = shapeFromProfiles(rectProfile(0, 0, length, width), polygonProfile(side), { ...flat.features[0], id: 'side' },
    { axis: 'x', reverse: false, offset: 0 })
  assert.ok(typeof shape !== 'string')
  const project = { ...flat, stock: { ...flat.stock, ...shape } }
  const stepdown = 2
  const norm = normalizeToolForProject(tool, project)
  // The generator's stock map has 0.5 mm cells, so a thinner sliver left beside
  // the 6 mm step can go in one cut. Anything wider must respect the stepdown.
  const probe = { ...norm, radius: norm.radius - 0.5, diameter: norm.diameter - 1 }

  for (const pocketPattern of ['offset', 'parallel'] as const) {
    const run = (followModelSurface: boolean) => {
      const op = makeRoughOp(project, modelId, tool.id, { pocketPattern, stepdown, followModelSurface })
      const res = computeOperationToolpath({ ...project, operations: [op] }, op)
      assert.ok(res)
      assert.ok(res.result.moves.length > 0, `${pocketPattern}: no toolpath: ${JSON.stringify(res.result.warnings)}`)
      // The real blank, sampled independently of the generator's own map.
      const stock = createSurfaceStockMap({
        width: length * 2, height: width * 2, minX: 0, minY: 0, cellSize: 0.5, initialStockZ: 0,
      })
      for (let i = 0; i < stock.stockZ.length; i += 1) {
        const x = (i % stock.width + 0.5) * 0.5
        const y = (Math.floor(i / stock.width) + 0.5) * 0.5
        stock.stockZ[i] = columnAt(project.stock, { x, y })?.high ?? 0
      }
      const initial = stock.stockZ.slice()
      let maxBite = 0
      for (const move of res.result.moves) {
        if (move.kind === 'cut') {
          const grid = { data: stock.stockZ, width: stock.width, height: stock.height, originX: 0, originY: 0, cellSize: 0.5 }
          for (const t of [0, 0.5, 1]) {
            const x = move.from.x + (move.to.x - move.from.x) * t
            const y = move.from.y + (move.to.y - move.from.y) * t
            const z = move.from.z + (move.to.z - move.from.z) * t
            const top = safeToolTipZAt(x, y, grid, probe)
            if (Number.isFinite(top)) maxBite = Math.max(maxBite, top - z)
          }
        }
        applyToolpathToSurfaceStockMap(stock, norm, [move], 0)
      }
      // Mean height removed along the middle of the blank, per 5 mm of length.
      const removed = Array.from({ length: length / 5 }, (_, slice) => {
        let sum = 0
        for (let row = 16; row < 32; row += 1) {
          for (let col = slice * 10; col < slice * 10 + 10; col += 1) {
            const i = row * stock.width + col
            sum += initial[i] - stock.stockZ[i]
          }
        }
        return sum / 160
      })
      return { op, res, maxBite, removed }
    }
    const off = run(false)
    const on = run(true)
    console.log(`${pocketPattern} shaped: bite ${on.maxBite.toFixed(3)}, removed on ${on.removed.map((v) => v.toFixed(1))}, off ${off.removed.map((v) => v.toFixed(1))}`)
    on.removed.forEach((height, slice) => assert.ok(height >= off.removed[slice] - 0.25,
      `${pocketPattern}: x ${slice * 5} removed ${height.toFixed(2)} mm, flat layers removed ${off.removed[slice].toFixed(2)} mm`))
    assert.ok(on.maxBite <= stepdown + 0.35, `${pocketPattern}: bite ${on.maxBite.toFixed(3)} is deeper than the stepdown`)
    const fullProject = { ...project, operations: [on.op] }
    const report = await verifyAgainstModel({
      project: fullProject,
      setup: fullProject.setups[0],
      items: [toReplayItem(fullProject, on.op, on.res.result)],
      detailCells: 180,
    })
    assert.equal(report.status, 'verified')
    assert.equal(report.summary.gougeCells, 0, `${pocketPattern}: gouged the model`)
  }
})

/** A rectangle as a Clipper outline. */
function box(x: number, y: number, width: number, height: number) {
  return toClipperPath([{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }])
}

test('only holes that growing fills in are dropped, with the pieces inside them (#1582)', () => {
  const radius = 2
  const holes = {
    small: box(5, 5, 3, 3),
    longSlot: box(5, 20, 50, 3),
    wide: box(40, 40, 6, 6),
  }
  const ground = differenceClipperPaths([box(0, 0, 100, 100)], Object.values(holes))
  const leftover = unionClipperPaths([...ground, box(6, 6, 1, 1), box(42, 42, 1, 1)])
  assert.equal(leftover.length, 6)

  const kept = dropFilledHoles(leftover, radius)
  assert.equal(kept.length, 3, 'the ground, the wide hole and the piece inside it')
  const missing = calculateClipperArea(differenceClipperPaths([box(0, 0, 100, 100)], kept))
  assert.equal(missing, calculateClipperArea(differenceClipperPaths([holes.wide], [box(42, 42, 1, 1)])))
})

test('many tiny holes give the same cleared ground when dropped (#1582)', () => {
  const holes = Array.from({ length: 400 }, (_, i) => box(4 + (i % 20) * 4.7, 4 + Math.floor(i / 20) * 4.7, 1 + (i % 3) * 0.8, 1 + (i % 4) * 0.6))
  const wide = box(105, 10, 15, 60)
  const leftover = differenceClipperPaths([box(0, 0, 130, 100)], [...holes, wide])
  assert.equal(leftover.length, 402)
  const kept = dropFilledHoles(leftover, 2)
  assert.equal(kept.length, 2, 'only the outer edge and the wide hole are left to offset')

  const slow = offsetClipperPaths(offsetClipperPaths(leftover, 2), -2)
  const fast = offsetClipperPaths(growInSteps(kept, 2, 0.5), -2)
  const area = (paths: ReturnType<typeof box>[]) => calculateClipperArea(paths)
  assert.ok(area(slow) > 0)
  assert.equal(area(differenceClipperPaths(slow, fast)), 0, 'ground was lost')
  assert.equal(area(differenceClipperPaths(fast, slow)), 0, 'ground was added')
})

test('growing in steps grows by the whole distance and no more (#1582)', () => {
  for (const [distance, firstStep] of [[3, 0.5], [3, 1], [3, 5], [0.3, 0.02]]) {
    const grown = growInSteps([box(0, 0, 10, 10)], distance, firstStep)
    const expected = box(-distance, -distance, 10 + 2 * distance, 10 + 2 * distance)
    assert.equal(calculateClipperArea(differenceClipperPaths(grown, [expected])), 0, `${distance} in steps from ${firstStep} grew too far`)
    assert.equal(calculateClipperArea(differenceClipperPaths([expected], grown)), 0, `${distance} in steps from ${firstStep} fell short`)
  }
})
