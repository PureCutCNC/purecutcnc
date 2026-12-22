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
  rectProfile,
  type Operation,
  type Project,
  type SketchFeature,
  type Tool,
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
import { verifyAgainstModel } from '../simulation/modelDeviation'
import type { SimulationReplayItem } from '../simulation/types'
import { effectiveFeed } from './feed'
import { prepareSurfaceDomainAndSupport } from './finishSurface'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import { buildHeightMap, computeXYBounds, safeToolTipZAt } from './finishSurfaceParallel'
import { generateRoughSurfaceFollowToolpath, inflateToolForRadialLeave } from './roughSurfaceFollow'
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

test('warns surface3dFollowCleanupIncomplete when cleanup passes stop with capped stock still remaining', () => {
  const xs = Array.from({ length: 25 }, (_, i) => i * 2)
  const ys = Array.from({ length: 25 }, (_, i) => i * 2)
  const coneStl = encodeGridHeightfieldStl('steep_cone', xs, ys, (ix, iy) => {
    const r = Math.hypot(xs[ix] - 24, ys[iy] - 24)
    return Math.max(2, Math.min(15.5, 15.5 - r * 0.8))
  })
  const tool: Tool = { ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 10 }
  const { project, modelId } = buildProject(coneStl, 48, 48, 16, [tool])
  const op = makeRoughOp(project, modelId, tool.id, {
    pocketPattern: 'offset', stepdown: 1.5, stepover: 0.65, stockToLeaveAxial: 0.2, stockToLeaveRadial: 0.2, followModelSurface: true,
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
    `unconstrained cone cleanup must converge without warning: ${JSON.stringify(resAll.warnings)}`,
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

test('existing 3D Finish and Finish Cleanup toolpaths stay byte-identical to main (b3f0a38c)', () => {
  const raw = readFileSync(new URL('../test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')
  const base = normalizeProject(JSON.parse(raw))
  // Quantize to 1e-6 before hashing to avoid cross-platform libm ULP drift between darwin and linux;
  // full raw IEEE-754 digests were also verified bit-exact against b3f0a38c on darwin.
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
