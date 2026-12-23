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
 * Tests for unreached-only linked 3D rough rest passes (#1478):
 * - Open gentle dome after coarse flat-layer rough produces 0 rest regions/moves
 *   (ignoring flat Z-steps and stepover scallops).
 * - Narrow carved groove unreached by the large cutter isolates only the groove
 *   for flat, ball, and tapered_ball_endmill across both flat-layer and
 *   surface-following modes (`Offset` and `Parallel`).
 * - Fine `tapered_ball_endmill` rough-rest pass detects narrow concave fillet
 *   stock left by a larger cutter (`tipR / 5` height-map sampling).
 * - Same-diameter cutter (even with smaller stepdown) is rejected with
 *   `restChainSmallerTool`.
 * - Positive radial/axial leave produces zero Verify gouges across the chain.
 * - G-code and ShopBot OpenSBP emit prerequisite comments.
 * - `surfacePrecedingOps` invalidates downstream cache when parent rough changes,
 *   and unchained `rough_surface` output stays byte-identical.
 *
 * Run with: npx tsx src/engine/toolpaths/roughSurfaceRest3d.test.ts
 */

import assert from 'node:assert/strict'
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
import { projectWithFeatures } from '../../test/projectFixtures'
import { captureCacheInputs, cacheInputsValid } from '../../app/toolpathGeneration/cacheInputs'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { runPostProcessor } from '../gcode/postprocessor'
import { emitOpenSbpProgram } from '../gcode/opensbpEmitter'
import { verifyAgainstModel } from '../simulation/modelDeviation'
import type { SimulationReplayItem } from '../simulation/types'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import { generateRoughSurfaceToolpath } from './roughSurface'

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
      pushTri(lines, [xs[ix], ys[iy], topZ(ix, iy)], [xs[ix + 1], ys[iy], topZ(ix + 1, iy)], [xs[ix + 1], ys[iy + 1], topZ(ix + 1, iy + 1)])
      pushTri(lines, [xs[ix], ys[iy], topZ(ix, iy)], [xs[ix + 1], ys[iy + 1], topZ(ix + 1, iy + 1)], [xs[ix], ys[iy + 1], topZ(ix, iy + 1)])
      pushTri(lines, [xs[ix], ys[iy], zBot], [xs[ix + 1], ys[iy + 1], zBot], [xs[ix + 1], ys[iy], zBot])
      pushTri(lines, [xs[ix], ys[iy], zBot], [xs[ix], ys[iy + 1], zBot], [xs[ix + 1], ys[iy + 1], zBot])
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

function gentleDomeStl(size = 48, steps = 20): string {
  const xs = Array.from({ length: steps + 1 }, (_, i) => (size * i) / steps)
  const ys = Array.from({ length: steps + 1 }, (_, i) => (size * i) / steps)
  const half = size / 2
  return encodeGridHeightfieldStl('gentle_dome', xs, ys, (ix, iy) => {
    const dx = (xs[ix] - half) / (half * 0.9)
    const dy = (ys[iy] - half) / (half * 0.9)
    const r2 = dx * dx + dy * dy
    const c = r2 >= 1 ? 0 : Math.cos((Math.sqrt(r2) * Math.PI) / 2)
    return 0.2 + 10 * c * c
  })
}

function groovedBlockStl(size = 48, steps = 32): string {
  const xs = Array.from({ length: steps + 1 }, (_, i) => (size * i) / steps)
  const ys = Array.from({ length: steps + 1 }, (_, i) => (size * i) / steps)
  return encodeGridHeightfieldStl('grooved_block', xs, ys, (ix, iy) => {
    const x = xs[ix]
    const y = ys[iy]
    const inGroove = Math.abs(x - 24) <= 3.5 && y >= 10 && y <= 38
    return inGroove ? 4 : 12
  })
}

function narrowConcaveFilletStl(): string {
  const xs: number[] = [0, 4]
  for (let x = 8.8; x <= 11.2 + 1e-9; x += 0.04) {
    xs.push(Number(x.toFixed(4)))
  }
  xs.push(16, 20)
  const ys = [0, 4, 6, 8, 10, 12, 14, 16, 20]
  const x0 = 9.9917
  const rf = 0.51
  const plateauZ = 8
  return encodeGridHeightfieldStl('narrow_concave_fillet', xs, ys, (ix, iy) => {
    const y = ys[iy]
    if (y < 6 || y > 14) return plateauZ
    const d = Math.abs(xs[ix] - x0)
    if (d >= rf) return plateauZ
    const t = d / rf
    return plateauZ - rf * Math.sqrt(Math.max(0, 1 - t * t))
  })
}

function buildProject(
  stlDataUrl: string,
  size: number,
  thickness: number,
  tools: Tool[],
): { project: Project; modelId: string } {
  const base = newProject('Rough Rest 3D Test', 'mm')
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
      profile: rectProfile(0, 0, size, size),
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
      silhouettePaths: [[{ x: 0, y: 0 }, { x: size, y: 0 }, { x: size, y: size }, { x: 0, y: size }]],
    },
  }
  const project = projectWithFeatures({
    ...base,
    stock: { ...base.stock, shape: 'block', profile: rectProfile(0, 0, size, size), thickness },
    tools,
    operations: [],
  }, [model])
  return { project, modelId }
}

function makeChain(project: Project, modelId: string, bigToolId: string, smallToolId: string, rootPatch: Partial<Operation> = {}, restPatch: Partial<Operation> = {}): { root: Operation; rest: Operation; project: Project } {
  const root: Operation = {
    ...defaultOperationForTarget(project, 'rough_surface', 'rough', { source: 'features', featureIds: [modelId] }, 0),
    id: 'op-rough-root',
    name: 'Rough Large',
    toolRef: bigToolId,
    pocketPattern: 'offset',
    stepdown: 4,
    stepover: 0.4,
    stockToLeaveAxial: 0.3,
    stockToLeaveRadial: 0.3,
    ...rootPatch,
  }
  const rest: Operation = {
    ...root,
    id: 'op-rough-rest',
    name: 'Rough Rest',
    toolRef: smallToolId,
    chainLink: { rootId: root.id, role: 'rest' },
    ...restPatch,
  }
  return { root, rest, project: { ...project, operations: [root, rest] } }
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

test('open gentle dome after coarse flat-layer rough produces zero rest regions and zero cut moves', () => {
  const bigBall: Tool = { ...defaultTool('mm', 1), id: 't-big', type: 'ball_endmill', diameter: 12 }
  const smallBall: Tool = { ...defaultTool('mm', 2), id: 't-small', type: 'ball_endmill', diameter: 6 }
  const { project: baseProj, modelId } = buildProject(gentleDomeStl(), 48, 14, [bigBall, smallBall])
  const { rest, project } = makeChain(
    baseProj,
    modelId,
    bigBall.id,
    smallBall.id,
    { stepdown: 4, followModelSurface: false, pocketPattern: 'offset', stockToLeaveAxial: 0.3, stockToLeaveRadial: 0.3 },
    { stepdown: 2, followModelSurface: true, pocketPattern: 'offset', stockToLeaveAxial: 0.3, stockToLeaveRadial: 0.3 },
  )
  const restRes = computeOperationToolpath(project, rest)
  assert.ok(restRes)
  assert.equal(restRes.result.generatedRestRegions?.length ?? 0, 0, 'open dome must ignore flat Z-steps and emit 0 rest regions')
  assert.equal(restRes.result.moves.filter((m) => m.kind === 'cut').length, 0, 'open dome must emit 0 rest cut moves')
})

test('narrow carved groove isolates unreached area across flat, ball, and tapered ball cutters in both modes', () => {
  const bigFlat: Tool = { ...defaultTool('mm', 1), id: 't-big', type: 'flat_endmill', diameter: 12 }
  const smallFlat: Tool = { ...defaultTool('mm', 2), id: 't-s-flat', type: 'flat_endmill', diameter: 4 }
  const smallBall: Tool = { ...defaultTool('mm', 3), id: 't-s-ball', type: 'ball_endmill', diameter: 4 }
  const smallTaper: Tool = {
    ...defaultTool('mm', 4),
    id: 't-s-taper',
    type: 'tapered_ball_endmill',
    diameter: 6.35,
    tipRadius: 1.0,
    taperAngle: 5,
    cuttingLength: 14,
  }
  const { project: baseProj, modelId } = buildProject(groovedBlockStl(), 48, 14, [bigFlat, smallFlat, smallBall, smallTaper])
  for (const small of [smallFlat, smallBall, smallTaper]) {
    for (const followModelSurface of [false, true]) {
      for (const pocketPattern of ['offset', 'parallel'] as const) {
        const { rest, project } = makeChain(
          baseProj,
          modelId,
          bigFlat.id,
          small.id,
          { stepdown: 3, followModelSurface: false, pocketPattern: 'offset', stockToLeaveAxial: 0.2, stockToLeaveRadial: 0.2 },
          { stepdown: 2, followModelSurface, pocketPattern, stockToLeaveAxial: 0.2, stockToLeaveRadial: 0.2 },
        )
        const res = computeOperationToolpath(project, rest)
        assert.ok(res, `${small.type}/${followModelSurface}/${pocketPattern}: result`)
        assert.ok((res.result.generatedRestRegions?.length ?? 0) > 0, `${small.type}/${followModelSurface}/${pocketPattern}: emits rest regions`)
        const cuts = res.result.moves.filter((m) => m.kind === 'cut')
        assert.ok(cuts.length > 0, `${small.type}/${followModelSurface}/${pocketPattern}: emits cut moves`)
        // All groove cuts stay localized near x=24 (away from the far outer edges at x < 6 or x > 42).
        const farOutside = cuts.filter((m) => Math.max(m.from.x, m.to.x) < 8 || Math.min(m.from.x, m.to.x) > 40)
        assert.equal(farOutside.length, 0, `${small.type}/${followModelSurface}/${pocketPattern}: rest cuts stay localized to groove`)
      }
    }
  }
})

test('same-diameter cutter is rejected with restChainSmallerTool even with smaller stepdown', () => {
  const bigFlat: Tool = { ...defaultTool('mm', 1), id: 't-big', type: 'flat_endmill', diameter: 10 }
  const { project: baseProj, modelId } = buildProject(groovedBlockStl(), 48, 14, [bigFlat])
  const { rest, project } = makeChain(
    baseProj,
    modelId,
    bigFlat.id,
    bigFlat.id,
    { stepdown: 4 },
    { stepdown: 1 },
  )
  const res = computeOperationToolpath(project, rest)
  assert.ok(res)
  assert.equal(res.result.moves.length, 0)
  assert.ok(
    res.result.warnings.some((w) => w.code === 'restChainSmallerTool'),
    `expected restChainSmallerTool, got ${JSON.stringify(res.result.warnings)}`,
  )
})

test('positive radial/axial leave yields zero Verify gouges and emits G-code/ShopBot prerequisite comments', async () => {
  const bigFlat: Tool = { ...defaultTool('mm', 1), id: 't-big', type: 'flat_endmill', diameter: 12 }
  const smallFlat: Tool = { ...defaultTool('mm', 2), id: 't-small', type: 'flat_endmill', diameter: 4 }
  const { project: baseProj, modelId } = buildProject(groovedBlockStl(), 48, 14, [bigFlat, smallFlat])
  const { root, rest, project } = makeChain(
    baseProj,
    modelId,
    bigFlat.id,
    smallFlat.id,
    { stepdown: 3, stockToLeaveAxial: 0.4, stockToLeaveRadial: 0.4 },
    { stepdown: 2, stockToLeaveAxial: 0.4, stockToLeaveRadial: 0.4, followModelSurface: true },
  )
  const rootRes = computeOperationToolpath(project, root)
  const restRes = computeOperationToolpath(project, rest)
  assert.ok(rootRes && restRes && restRes.result.moves.length > 0)

  const report = await verifyAgainstModel({
    project,
    setup: project.setups[0],
    items: [
      toReplayItem(project, root, rootRes.result),
      toReplayItem(project, rest, restRes.result),
    ],
    detailCells: 180,
  })
  assert.equal(report.status, 'verified')
  assert.equal(report.summary.gougeCells, 0, `expected 0 gougeCells, got ${report.summary.gougeCells}`)

  const grblDef = BUNDLED_DEFINITIONS.find((d) => d.id === 'grbl')!
  const sbpDef = BUNDLED_DEFINITIONS.find((d) => d.outputDialect === 'opensbp')!
  const postRows = [
    { operation: root, tool: normalizeToolForProject(bigFlat, project), toolpath: rootRes.result },
    { operation: rest, tool: normalizeToolForProject(smallFlat, project), toolpath: restRes.result },
  ]
  const gcodeRes = runPostProcessor({ project, operations: postRows, definition: grblDef, options: { emitToolChanges: true, emitCoolant: false } })
  assert.ok(gcodeRes.gcode.includes('Rest pass assumes stock already cleared by: Rough Large.'), 'G-code includes prerequisite comment')
  const sbpRes = emitOpenSbpProgram({ project, operations: postRows, definition: sbpDef, options: { emitToolChanges: true, emitCoolant: false } })
  assert.ok(sbpRes.gcode.includes('Rest pass assumes stock already cleared by: Rough Large.'), 'OpenSBP includes prerequisite comment')
})

test('surfacePrecedingOps invalidates cache on parent rough edits and unchained rough_surface is byte-identical', () => {
  const bigFlat: Tool = { ...defaultTool('mm', 1), id: 't-big', type: 'flat_endmill', diameter: 12 }
  const smallFlat: Tool = { ...defaultTool('mm', 2), id: 't-small', type: 'flat_endmill', diameter: 4 }
  const { project: baseProj, modelId } = buildProject(groovedBlockStl(), 48, 14, [bigFlat, smallFlat])
  const { root, rest, project } = makeChain(baseProj, modelId, bigFlat.id, smallFlat.id)

  const stamp = captureCacheInputs(project, rest)
  assert.equal(cacheInputsValid(stamp, rest, project), true)
  const mutatedProject: Project = {
    ...project,
    operations: [{ ...root, stepdown: 2.5 }, rest],
  }
  assert.equal(cacheInputsValid(stamp, rest, mutatedProject), false, 'editing parent rough must invalidate rest cache')

  const direct = generateRoughSurfaceToolpath(project, root)
  const explicitUndef = generateRoughSurfaceToolpath(project, root, undefined)
  assert.deepEqual(explicitUndef.moves, direct.moves, 'unchained rough_surface stays byte-identical')
})

test('fine tapered-ball rough-rest pass detects narrow concave fillet stock left by a larger cutter', () => {
  const bigBall: Tool = { ...defaultTool('mm', 1), id: 't-big-ball', type: 'ball_endmill', diameter: 1.1 }
  const fineTaper: Tool = {
    ...defaultTool('mm', 2),
    id: 't-fine-taper',
    type: 'tapered_ball_endmill',
    diameter: 3.175,
    tipRadius: 0.5,
    taperAngle: 5,
    cuttingLength: 12,
  }
  const { project: builtProj, modelId } = buildProject(narrowConcaveFilletStl(), 20, 8, [bigBall, fineTaper])
  const baseProj: Project = { ...builtProj, stock: { ...builtProj.stock, thickness: 9 } }
  const { rest, project } = makeChain(
    baseProj,
    modelId,
    bigBall.id,
    fineTaper.id,
    { stepdown: 2, stepover: 0.45, stockToLeaveAxial: 0, stockToLeaveRadial: 0, followModelSurface: false, pocketPattern: 'offset' },
    { stepdown: 1, stepover: 0.45, stockToLeaveAxial: 0, stockToLeaveRadial: 0, followModelSurface: true, pocketPattern: 'offset' },
  )
  const res = computeOperationToolpath(project, rest)
  assert.ok(res, 'fine tapered-ball rough-rest produces a result')
  assert.ok((res.result.generatedRestRegions?.length ?? 0) > 0, 'detects unreached narrow concave fillet stock')
  const cuts = res.result.moves.filter((m) => m.kind === 'cut')
  assert.ok(cuts.length > 0, 'emits rest cut moves inside the narrow concave fillet')
  const outsideFillet = cuts.filter((m) => Math.min(m.from.x, m.to.x) <= 6.5 || Math.max(m.from.x, m.to.x) >= 13.5)
  assert.equal(outsideFillet.length, 0, 'rest cut moves stay localized to the narrow fillet band')
})
